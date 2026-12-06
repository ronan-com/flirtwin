import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['data', '.venv', 'node_modules', '__pycache__', '.git', 'docs']);
function walk(dir) {
  return readdirSync(dir).flatMap(f => {
    if (SKIP.has(f)) return [];
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const files = walk(ROOT).filter(f => /\.(js|json|md|html|css|py|yml|example|txt)$|Dockerfile$|\.dockerignore$|\.gitignore$/.test(f));
const paths = new RegExp(['/ho' + 'me/', '/Us' + 'ers/', 'C:' + '\\\\'].join('|'));
const origin = new RegExp(['adapted' + ' from', 'copied' + ' from', 'ported' + ' from', 'PLAN' + '\\.txt'].join('|'), 'i');
const read = f => readFileSync(f, 'utf8');
const rel = f => path.relative(ROOT, f);

test('the scan sees the project files', () => {
  assert.ok(files.length > 30);
  assert.ok(files.some(f => rel(f) === 'README.md'));
});

test('no machine paths and no old word for creators in any file', () => {
  const word = new RegExp('gi' + 'rl', 'i');
  for (const f of files) {
    const t = read(f);
    assert.ok(!paths.test(t), `${rel(f)} has a machine path`);
    assert.ok(!word.test(t), `${rel(f)} uses the old word`);
  }
});

test('no comments about where code came from, and no pointers to the internal plan', () => {
  for (const f of files) {
    const t = read(f);
    assert.ok(!origin.test(t), `${rel(f)} says where code came from or points at the internal plan`);
  }
});

test('public docs: licence undecided, third party list present, no LICENSE file', () => {
  assert.match(read(path.join(ROOT, 'README.md')), /Licence: to be decided/);
  assert.ok(existsSync(path.join(ROOT, 'THIRD_PARTY.md')));
  assert.ok(!readdirSync(ROOT).some(f => /^licen[cs]e/i.test(f)));
});

test('secrets and data stay out of the repo', () => {
  const ignore = read(path.join(ROOT, '.gitignore'));
  for (const x of ['.env', 'data/', '.venv/']) assert.ok(ignore.includes(x), x);
});
