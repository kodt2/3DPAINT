#!/usr/bin/env node
// Stage timing report for scripts/verify.sh (verify-speed work, step 0).
//
// Inputs:
//   --tsv   .tmp/verify-<mode>.tsv   "stage<TAB>seconds<TAB>rc"
//   --log   .tmp/verify-<mode>.log  the full run log (sub-stage markers, counts)
//   --pw    comma-separated Playwright JSON reports (slowest specs/tests)
//   --out   .tmp/verify-timing-<mode>.txt
//
// Output: one plain-text report (table of stages, sub-stages from the
// "[MAKE-TIME]" markers, test counts per group, slowest Playwright specs and
// tests). It is written to --out and also printed, so both .tmp/verify-timing.txt
// and the end of the verify output carry the same numbers.
//
// No dependencies: node:* only. A missing/garbled input is reported as such
// instead of failing the whole verification run.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const mode = arg('mode', 'fast');
const tsvPath = arg('tsv');
const logPath = arg('log');
const outPath = arg('out');
const pwPaths = arg('pw')
  .split(',')
  .map((p) => p.trim())
  .filter(Boolean);

const read = (p) => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
};

/** Format seconds as "1m 23s" / "7s". */
function dur(seconds) {
  const s = Math.round(Number(seconds) || 0);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  if (m < 60) return `${m}m ${String(rest).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

const pad = (s, n) => String(s).padEnd(n);
const padl = (s, n) => String(s).padStart(n);

// ---- top-level stages ------------------------------------------------------
// Rows prefixed with "∥ " are groups that ran CONCURRENTLY inside a phase: their
// times overlap, so they are reported as sub-stages and never added to the
// total (the phase rows carry the wall clock).
const rows = read(tsvPath)
  .split('\n')
  .filter(Boolean)
  .map((line) => {
    const [name, seconds, rc] = line.split('\t');
    return { name, seconds: Number(seconds), rc: Number(rc) };
  });
const stages = rows.filter((r) => !r.name.startsWith('∥ '));
const parallelStages = rows
  .filter((r) => r.name.startsWith('∥ '))
  .map((r) => ({ ...r, name: `∥ ${r.name.slice(2)}` }));

// ---- sub-stages from the [MAKE-TIME] markers -------------------------------
const subStages = [];
for (const line of read(logPath).split('\n')) {
  const m = line.match(/\[MAKE-TIME\]\s+(\S+)\s+(\d+)s/);
  if (m) subStages.push({ name: m[1], seconds: Number(m[2]) });
}

// ---- test counts -----------------------------------------------------------
const log = read(logPath);
const counts = [];
function count(label, re, { sum = false } = {}) {
  const all = [...log.matchAll(re)];
  if (all.length === 0) return;
  const total = sum
    ? all.reduce((a, m) => a + Number(m[1]), 0)
    : Math.max(...all.map((m) => Number(m[1])));
  counts.push(`${pad(label, 38)} ${total}`);
}
// vitest: "      Tests  123 passed (123)"
count('frontend vitest', /Tests\s+(\d+) passed/g);
// pytest: "1234 passed in 12.34s"
count('processing pytest', /^(\d+) passed/gm);
// dotnet: "Passed!  - Failed:     0, Passed:   121, Skipped: ..." (one line per suite)
count('dotnet tests (sum of suites)', /Passed!\s+-\s+Failed:\s+\d+,\s+Passed:\s+(\d+)/g, { sum: true });
const dotnetSuites = [...log.matchAll(/Passed!\s+-\s+Failed:/g)].length;
if (dotnetSuites) counts.push(`${pad('dotnet suites', 38)} ${dotnetSuites}`);

// ---- Playwright JSON reports ----------------------------------------------
function playwrightReport(path) {
  if (!existsSync(path)) return null;
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  const specs = [];
  const walk = (suites, file) => {
    for (const suite of suites ?? []) {
      const suiteFile = suite.file ?? file;
      for (const spec of suite.specs ?? []) {
        const specFile = spec.file ?? suiteFile ?? '?';
        // A spec runs once per project; take the longest attempt per project.
        const perProject = new Map();
        for (const test of spec.tests ?? []) {
          const project = test.projectName ?? test.projectId ?? '?';
          const results = test.results ?? [];
          const longest = results.reduce((a, r) => Math.max(a, r.duration ?? 0), 0);
          const status = results.length ? results[results.length - 1].status : (test.status ?? 'unknown');
          const prev = perProject.get(project);
          if (!prev || longest > prev.duration) perProject.set(project, { duration: longest, status });
        }
        for (const [project, info] of perProject) {
          specs.push({ title: `${specFile} › ${spec.title}`, file: specFile, project, ...info });
        }
      }
      walk(suite.suites, suiteFile);
    }
  };
  walk(data.suites, undefined);

  const perFile = new Map();
  for (const s of specs) {
    const e = perFile.get(s.file) ?? { duration: 0, count: 0 };
    e.duration += s.duration;
    e.count += 1;
    perFile.set(s.file, e);
  }
  const failed = specs.filter((s) => s.status !== 'passed' && s.status !== 'skipped');

  return {
    path,
    totalDurationMs: data.stats?.duration ?? specs.reduce((a, s) => a + s.duration, 0),
    expected: data.stats?.expected ?? 0,
    unexpected: data.stats?.unexpected ?? 0,
    skipped: data.stats?.skipped ?? 0,
    flaky: data.stats?.flaky ?? 0,
    specs,
    files: [...perFile.entries()].map(([file, e]) => ({ file, ...e })),
    failed,
  };
}

const pwReports = pwPaths.map(playwrightReport).filter(Boolean);
for (const r of pwReports) {
  const label = r.path.includes('https') ? 'playwright https' : 'playwright http';
  counts.push(
    `${pad(label, 38)} ${r.specs.length} runs (expected ${r.expected}, unexpected ${r.unexpected}, skipped ${r.skipped}, flaky ${r.flaky})`,
  );
}

// ---- report ----------------------------------------------------------------
const lines = [];
const hostFile = `${dirname(outPath)}/verify-host.txt`;
lines.push(`=== verify-${mode} — stage timing (${new Date().toISOString()}) ===`);
if (existsSync(hostFile)) {
  for (const line of read(hostFile).split('\n')) {
    if (line.trim()) lines.push(`host ${line}`);
  }
}
lines.push('');

const total = stages.reduce((a, s) => a + s.seconds, 0);
lines.push(`${pad('STAGE', 42)} ${padl('SECONDS', 8)}  ${padl('%', 5)}`);
const sorted = [...stages].sort((a, b) => b.seconds - a.seconds);
for (const s of sorted) {
  const pct = total > 0 ? Math.round((s.seconds / total) * 100) : 0;
  lines.push(`${pad(s.name, 42)} ${padl(s.seconds, 8)}  ${padl(`${pct}%`, 5)}${s.rc ? '  FAILED' : ''}`);
}
lines.push(`${pad('TOTAL', 42)} ${padl(total, 8)}  ${padl('100%', 5)}   (${dur(total)})`);

if (parallelStages.length > 0) {
  lines.push('');
  lines.push('--- groups that ran concurrently inside a phase (times overlap) ---');
  for (const s of [...parallelStages].sort((a, b) => b.seconds - a.seconds)) {
    lines.push(`${pad(s.name, 42)} ${padl(s.seconds, 8)}${s.rc ? '  FAILED' : ''}`);
  }
}

if (subStages.length > 0) {
  lines.push('');
  lines.push('--- sub-stages ([MAKE-TIME] markers) ---');
  const byName = new Map();
  for (const s of subStages) byName.set(s.name, (byName.get(s.name) ?? 0) + s.seconds);
  for (const [name, seconds] of [...byName.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`${pad(name, 42)} ${padl(seconds, 8)}`);
  }
}

if (counts.length > 0) {
  lines.push('');
  lines.push('--- test counts ---');
  lines.push(...counts);
}

for (const r of pwReports) {
  const label = r.path.includes('https') ? 'https' : 'http';
  lines.push('');
  lines.push(`--- playwright ${label}: total ${dur(r.totalDurationMs / 1000)} (wall clock of the test phase is the stage above) ---`);
  lines.push(`slowest specs (spec file, sum of its runs):`);
  for (const f of r.files.sort((a, b) => b.duration - a.duration).slice(0, 20)) {
    lines.push(`  ${padl(`${(f.duration / 1000).toFixed(1)}s`, 9)}  ${pad(`${f.count} run(s)`, 10)} ${f.file}`);
  }
  lines.push(`slowest tests (top 20):`);
  for (const s of r.specs.sort((a, b) => b.duration - a.duration).slice(0, 20)) {
    lines.push(`  ${padl(`${(s.duration / 1000).toFixed(1)}s`, 9)}  ${pad(s.status, 8)} ${s.title} [${s.project}]`);
  }
  if (r.failed.length > 0) {
    lines.push(`failed: ${r.failed.length}`);
    for (const s of r.failed.slice(0, 20)) lines.push(`  ${pad(s.status, 8)} ${s.title} [${s.project}]`);
  }
}

const report = lines.join('\n') + '\n';
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, report);
}
process.stdout.write(report);
