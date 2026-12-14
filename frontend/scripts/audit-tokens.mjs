#!/usr/bin/env node
/**
 * Every `var(--x)` must resolve (step 6.5c-3).
 *
 * The «white dropdown on a white popup» bug (TD-62) had a boring root cause:
 * `.viewer-version select` read `var(--surface-raised)` / `var(--border)`, two
 * tokens that never existed. A missing custom property is not an error in CSS
 * or TypeScript — the declaration is simply dropped and the UA default wins, so
 * nobody notices until a user does. This script turns "silently ignored" into a
 * failing check.
 *
 * Definitions are collected from:
 *   - src/styles/tokens.css (the palette, ADR 0022);
 *   - any `--x:` declaration in src/**\/*.css (component-local scopes);
 *   - `'--x': value` inside inline `style` objects in src/**\/*.ts(x);
 *   - `--x` string literals used with setProperty(…) in src.
 * Uses are collected from `var(--x…)` in CSS and TS(X), plus `var(--x)` inside
 * inline style strings.
 *
 * Anything that legitimately cannot be resolved statically goes to
 * scripts/token-allowlist.txt, one `--name` per line with a `#` comment — an
 * explicit file, reviewed in the PR, instead of a mute regex in the script.
 *
 * Usage: npm run audit:tokens   (exit 1 with file:line for every unknown use)
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = new URL('../src/', import.meta.url).pathname;
const ALLOWLIST = new URL('./token-allowlist.txt', import.meta.url).pathname;

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules') continue;
      walk(full, out);
    } else if (/\.(css|ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

const files = walk(SRC);
const definitions = new Set();
const uses = [];

const VAR_USE = /var\(\s*(--[a-zA-Z0-9-]+)/g;
const DECL = /(?<![\w-])(--[a-z0-9-]+)\s*:/gi;
const SET_PROPERTY = /setProperty\(\s*['"](--[a-z0-9-]+)['"]/gi;
const INLINE_KEY = /['"](--[a-z0-9-]+)['"]\s*:/gi;

for (const file of files) {
  const text = readFileSync(file, 'utf8');
  const rel = relative(join(SRC, '..'), file);

  if (file.endsWith('.css')) {
    for (const match of text.matchAll(DECL)) definitions.add(match[1]);
    for (const match of text.matchAll(VAR_USE)) {
      const line = text.slice(0, match.index).split('\n').length;
      uses.push({ name: match[1], file: rel, line });
    }
    continue;
  }

  // .ts / .tsx: inline style objects and setProperty define tokens too.
  for (const match of text.matchAll(INLINE_KEY)) definitions.add(match[1]);
  for (const match of text.matchAll(SET_PROPERTY)) definitions.add(match[1]);
  for (const match of text.matchAll(VAR_USE)) {
    const line = text.slice(0, match.index).split('\n').length;
    uses.push({ name: match[1], file: rel, line });
  }
}

const allow = new Set();
if (existsSync(ALLOWLIST)) {
  for (const line of readFileSync(ALLOWLIST, 'utf8').split('\n')) {
    const name = line.replace(/#.*/, '').trim();
    if (name) allow.add(name);
  }
}

const unknown = uses.filter((use) => !definitions.has(use.name) && !allow.has(use.name));
const byName = new Map();
for (const use of unknown) {
  const list = byName.get(use.name) ?? [];
  list.push(`${use.file}:${use.line}`);
  byName.set(use.name, list);
}

console.log(
  `CSS custom properties: ${definitions.size} defined, ${uses.length} use(s) in ${files.length} file(s).`,
);
if (byName.size === 0) {
  console.log('All var(--x) uses resolve (or are allow-listed in scripts/token-allowlist.txt).');
  process.exit(0);
}

console.error(`\n${byName.size} undefined custom property(ies):`);
for (const [name, places] of [...byName].sort((a, b) => a[0].localeCompare(b[0]))) {
  console.error(`  ${name}`);
  for (const place of places) console.error(`      ${place}`);
}
console.error('\nDefine them in src/styles/tokens.css (or a component scope), or add the name to scripts/token-allowlist.txt.');
process.exit(1);
