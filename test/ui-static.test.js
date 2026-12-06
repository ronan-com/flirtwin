import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');
const files = readdirSync(PUB);
const text = f => readFileSync(path.join(PUB, f), 'utf8');
const pages = files.filter(f => f.endsWith('.html'));

test('the expected screens exist', () => {
  for (const f of ['index.html', 'creator.html', 'advanced.html', 'more.html', 'template.html', 'templates.html', 'log.html', 'sales.html', 'settings.html', 'upload.html', 'list.html', 'item.html']) assert.ok(pages.includes(f), f);
});

test('every screen except Home has a Back control; Home has none', () => {
  for (const f of pages) {
    const t = text(f);
    if (f === 'index.html') { assert.ok(!/class="back"/.test(t), 'Home has no Back'); continue; }
    assert.match(t, /<a class="back" href="[^"]+">« Back<\/a>/, f);
  }
});

test('every screen is mobile ready, loads the shell first, and only local scripts', () => {
  for (const f of pages) {
    const t = text(f);
    assert.match(t, /name="viewport"/, f);
    assert.match(t, /<nav id="nav"/, f);
    const scripts = [...t.matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);
    assert.equal(scripts[0], '/shell.js', f);
    for (const s of scripts) assert.ok(existsSync(path.join(PUB, s.slice(1))), `${f} loads missing ${s}`);
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(t), `${f} has an inline script`);
    assert.ok(!/\sstyle=/.test(t), `${f} has an inline style`);
  }
});

test('no long dashes anywhere the user can read', () => {
  for (const f of [...files.filter(x => /\.(html|js|css)$/.test(x)).map(x => 'public/' + x), 'schema.json', 'gold.js', 'prompt.js', 'README.md', 'THIRD_PARTY.md']) {
    assert.ok(!/[\u2013\u2014]/.test(readFileSync(path.join(ROOT, f), 'utf8')), `${f} has a long dash`);
  }
});

test('nothing depends on an outside address, CDN or font', () => {
  for (const f of files) {
    const t = text(f);
    assert.ok(!/https?:\/\//i.test(t), `${f} has a web address`);
    assert.ok(!/(^|[^:])\/\/[a-z0-9.-]+\.[a-z]{2,}\//i.test(t.replace(/\/\/ .*$/gm, '')), `${f} has a protocol-relative address`);
    assert.ok(!/@import|@font-face|(^|[^A-Za-z])url\(/i.test(t), `${f} loads a font or import`);
  }
});

test('the app name is one constant and the sidebar has four sections: Creators, Media, Sales, More', () => {
  const shell = text('shell.js');
  assert.equal([...shell.matchAll(/const APP_NAME = 'Flirtwin';/g)].length, 1);
  for (const f of files) if (f !== 'shell.js') assert.ok(!/Flirtwin/.test(text(f)), `${f} spells the app name`);
  const labels = [...shell.matchAll(/\['(\w+)', '([A-Za-z]+)', '([^']+)'\]/g)].map(m => m[2]);
  assert.deepEqual(labels, ['Creators', 'Media', 'Sales', 'More']);
  // More holds Templates, Log and Settings
  const pagesJs = text('pages.js');
  for (const l of ['/templates.html', '/log.html', '/settings.html']) assert.ok(pagesJs.includes(l), l);
  for (const f of ['templates.html', 'log.html', 'settings.html', 'template.html', 'more.html']) assert.match(text(f), /data-section="more"/, f);
  assert.match(shell, /APP_NAME/);
});

test('the word for people is "creator" in the UI', () => {
  const word = new RegExp('gi' + 'rl', 'i');
  for (const f of files) assert.ok(!word.test(text(f)), `${f} uses the old word`);
});

test('the simple creator page has only what the owner asked for', () => {
  const html = text('creator.html');
  assert.match(html, /id="botswitch"/);
  assert.ok(html.includes('simple-model.js') && html.includes('simple.js') && !html.includes('editor.js'));
  const sj = text('simple.js');
  for (const s of ['Her voice', 'What she sells', 'Bundle (optional)', 'Add item', 'Remove', 'Save', 'Saved.', 'Undo', 'Advanced settings', 'History', 'What is running',
    'Upload new', 'Some steps have extra settings in Advanced', 'Add at least one item first.', 'Turn the bot on?', 'Price (Stars)']) assert.ok(sj.includes(s), s);
  // none of the advanced fields are on this page
  for (const s of ['Review changes', 'Card style', 'Move up', 'Follow-up', 'Welcome back', 'Timing', 'Tips', 'Credits']) assert.ok(!sj.includes(s), 'simple page shows ' + s);
  // the picker only offers approved previews
  assert.match(sj, /preview_status === 'approved'/);
  assert.ok(!/\/clean/.test(sj));
  assert.match(sj, /guardLeave/);
});

test('the advanced page is the full editor with its sections and controls', () => {
  assert.match(text('advanced.html'), /editor\.js/);
  const ed = text('editor.js');
  for (const s of ['Switches', 'Prompts', 'Sales flow', 'Timing and follow-ups', 'Media', 'History', 'What is running', 'Review changes', 'Undo', 'Roll back to this', 'Turn the bot on?', '#history', '#running']) assert.ok(ed.includes(s), s);
  assert.match(ed, /fw_open_/);
  assert.ok(!/\/clean/.test(ed));
  // the version label is refreshed after every save, toggle and undo
  assert.ok([...ed.matchAll(/setVersion\(\)/g)].length >= 4);
  assert.match(text('core.js'), /beforeunload/);
});

test('Home table has name, on or off and items only; New creator asks for the name only', () => {
  const p = text('pages.js');
  assert.ok(p.includes("table(['Name', 'Bot', 'Items']"));
  assert.ok(!p.includes('newtpl'), 'no template picker');
  assert.ok(!/template:/.test(p), 'the template is never sent from the page');
});

test('the upload page asks only for the creator and the file, then shows the preview with Approve, Redo and Reject', () => {
  const t = text('upload.html');
  for (const id of ['label', 'stars', 'style']) assert.ok(!new RegExp('id="' + id + '"').test(t), id);
  for (const w of ['id="file"', 'id="approve"', 'id="redo"', 'id="reject"', 'id="preview"']) assert.ok(t.includes(w), w);
  assert.ok(!/Card style|Price in Stars/.test(t));
  assert.match(text('app.js'), /return/);
});

test('a toast can not cover an open sheet', () => {
  const css = text('style.css');
  const z = sel => Number(new RegExp('\\' + sel.replace('.', '.') + ' \\{[^}]*z-index: (\\d+)').exec(css)?.[1]);
  const toasts = z('.toasts');
  const overlay = z('.overlay');
  assert.ok(toasts > 0 && overlay > toasts, `toasts ${toasts}, overlay ${overlay}`);
});

test('the page style has a dark variant, one accent colour and no gradients', () => {
  const css = text('style.css');
  assert.match(css, /prefers-color-scheme: dark/);
  assert.match(css, /--accent: #2563eb/);
  assert.ok(!/gradient/i.test(css));
  assert.match(css, /max-width: 799px/);
});
