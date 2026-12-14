#!/usr/bin/env node
/**
 * Inventory of every native form control in the SPA (step 6.5c-2, TD-62).
 *
 * The "white dropdown with white text" bug was not a one-off: it came from a
 * control that referenced two tokens that did not exist (--surface-raised /
 * --border), so the background silently fell back to the UA default while the
 * colour stayed light. This script makes the inventory explicit, so a new
 * control cannot be added without someone looking at the list and at the
 * single styling layer (src/index.css, "native form controls").
 *
 * Usage: npm run audit:controls        (exit 1 if a control has no covering
 *                                       rule in index.css or is unstyled)
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = new URL('../src/', import.meta.url).pathname;
const CSS = join(SRC, 'index.css');

/** Every .tsx/.ts file under src. */
function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'test' || entry === 'node_modules') continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

const JSX_TAG = /<(select|option|optgroup|textarea|datalist|details|summary|input)\b([^>]*)>/g;
const TYPE = /type=(?:\{\s*)?['"]?([a-z-]+)?/;

const found = [];
for (const file of walk(SRC)) {
  const text = readFileSync(file, 'utf8');
  for (const match of text.matchAll(JSX_TAG)) {
    const tag = match[1];
    const attrs = match[2] ?? '';
    const kind =
      tag === 'input' ? (TYPE.exec(attrs)?.[1] ?? 'dynamic/other') : null;
    const line = text.slice(0, match.index).split('\n').length;
    found.push({
      file: relative(join(SRC, '..'), file),
      line,
      control: kind ? `input[type=${kind}]` : tag,
    });
  }
}

const css = readFileSync(CSS, 'utf8');
/** Is there at least one rule for this control in the shared layer? */
function styled(control) {
  if (control === 'input[type=dynamic/other]') {
    // `type={field.type}` (auth) — covered by the generic input rule.
    return /input:not\(\[type='checkbox'\]\)/.test(css);
  }
  if (control.startsWith('input[type=')) {
    const type = control.slice(11, -1);
    return (
      css.includes(`input[type='${type}']`) ||
      new RegExp(`input:not\\(\\[type='checkbox'\\]\\)`).test(css)
    );
  }
  return new RegExp(`(^|[,\\s{])${control}(\\s*[,\\[{:]|\\s*$)`, 'm').test(css);
}

const groups = new Map();
for (const item of found) {
  const list = groups.get(item.control) ?? [];
  list.push(item);
  groups.set(item.control, list);
}

let missing = 0;
console.log('Native form controls in the SPA (src/**/*.tsx):\n');
for (const [control, items] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
  const covered = styled(control);
  if (!covered) missing += 1;
  console.log(`  ${covered ? '✓' : '✗'} ${control} — ${items.length} use(s)`);
  for (const item of items) console.log(`      ${item.file}:${item.line}`);
}
console.log(
  `\n${found.length} control(s), ${groups.size} kind(s); ` +
    `${missing === 0 ? 'all covered by src/index.css' : `${missing} kind(s) WITHOUT a rule`}.`,
);
process.exit(missing === 0 ? 0 : 1);
