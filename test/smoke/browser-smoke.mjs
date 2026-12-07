// Optional browser smoke test (not part of `npm test`).
// Starts the server on a free port with a temporary data folder, drives Chromium or Chrome over the
// DevTools protocol (no library), and fails on any console error.
// Set V4_BROWSER to a browser binary, and SMOKE_SHOTS to a folder to keep screenshots.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOKEN = 'smoke-token-12345';

function findBrowser() {
  const names = [process.env.V4_BROWSER, 'chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome', '/snap/bin/chromium'].filter(Boolean);
  for (const n of names) {
    const r = spawnSync(n, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return { bin: n, version: r.stdout.trim() };
  }
  return null;
}
const browser = findBrowser();
if (!browser) { console.log('SMOKE SKIPPED: no Chromium or Chrome binary found. Nothing was run.'); process.exit(0); }

const work = mkdtempSync(path.join(tmpdir(), 'flirtwin-smoke-'));
const children = [];
const failures = [];
const log = m => console.log(m);
const fail = m => { failures.push(m); console.log('FAIL: ' + m); };
const cleanup = () => { for (const c of children) try { c.kill('SIGKILL'); } catch { /* gone */ } try { rmSync(work, { recursive: true, force: true }); } catch { /* busy */ } };
process.on('exit', cleanup);

function waitLine(child, stream, re, ms = 20000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${re}`)), ms);
    child[stream].on('data', d => { buf += d; const m = re.exec(buf); if (m) { clearTimeout(t); resolve(m); } });
    child.on('exit', () => { clearTimeout(t); reject(new Error(`process ended before ${re}: ${buf.slice(-300)}`)); });
  });
}

// 1. the server, on a free port, with its own data folder
const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'upload-server.js')], {
  cwd: ROOT, env: { ...process.env, V4_ENV_FILE: 'none', V4_BOT_TOKEN: '', V4_DATA_DIR: path.join(work, 'data'), V4_UPLOAD_PORT: '0', V4_UPLOAD_TOKEN: TOKEN, V4_UPLOAD_HOST: '127.0.0.1' },
});
children.push(server);
const [, base] = await waitLine(server, 'stdout', /Dashboard: (http:\/\/127\.0\.0\.1:\d+)\//);
log(`server: ${base}`);

// 2. the browser
const chrome = spawn(browser.bin, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${path.join(work, 'profile')}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-extensions', 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
children.push(chrome);
const [, wsUrl] = await waitLine(chrome, 'stderr', /DevTools listening on (ws:\/\/\S+)/);
log(`browser: ${browser.version}`);

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('DevTools connection failed')); });
let nextId = 0;
const pending = new Map();
const consoleErrors = [];
let sessionId = null;
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); return; }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push('console.error: ' + m.params.args.map(a => a.value ?? a.description).join(' '));
  if (m.method === 'Runtime.exceptionThrown') consoleErrors.push('exception: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !/favicon/.test(m.params.entry.url || '')) consoleErrors.push(`log: ${m.params.entry.text} ${m.params.entry.url || ''}`);
};
const send = (method, params = {}, sid = sessionId) => new Promise((res, rej) => { const id = ++nextId; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) })); });
const { targetId } = await send('Target.createTarget', { url: 'about:blank' }, null);
sessionId = (await send('Target.attachToTarget', { targetId, flatten: true }, null)).sessionId;
for (const d of ['Runtime', 'Log', 'Page']) await send(d + '.enable');
const { identifier: tokenScript } = await send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('v4token', ${JSON.stringify(TOKEN)})` });

const evaluate = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('evaluate failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + ' in ' + expr);
  return r.result.value;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(expr, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await evaluate(expr)) return; } catch { /* page is loading */ } await sleep(100); }
  throw new Error('timed out waiting for ' + what);
}
const click = sel => evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error('missing ${sel}'); e.click(); return true; })()`);
const setValue = (sel, v) => evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
const text = sel => evaluate(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? null`);
const go = async p => { await send('Page.navigate', { url: base + p }); await sleep(150); };
const shots = process.env.SMOKE_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
async function shot(name, scrollTo) {
  if (!shots) return;
  if (scrollTo) await evaluate(`document.querySelector(${JSON.stringify(scrollTo)}).scrollIntoView()`);
  for (const [tag, w, h, mobile] of [['desktop', 1280, 800, false], ['phone', 390, 844, true]]) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile });
    await sleep(250);
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(shots, `${name}-${tag}.png`), Buffer.from(data, 'base64'));
  }
  await send('Emulation.clearDeviceMetricsOverride');
}
const step = async (name, fn) => { try { await fn(); log('ok: ' + name); } catch (e) { fail(`${name}: ${e.message}`); } };

await step('Home loads with the empty state', async () => {
  await go('/');
  await waitFor(`!!document.querySelector('#newcreator')`, 'New creator button');
  await waitFor(`/No creators yet/.test(document.body.textContent)`, 'empty state');
  if (await text('h1') !== 'Creators') throw new Error('title is ' + await text('h1'));
  await shot('home-empty');
});
// A few generated pictures for the creator, added straight to the temporary database (no explicit media is used).
const JPEG_1PX = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
await step('add placeholder media to the temporary library', async () => {
  const { openDb } = await import(pathToFileURL(path.join(ROOT, 'db.js')));
  const { createMedia } = await import(pathToFileURL(path.join(ROOT, 'media.js')));
  const db = openDb(path.join(work, 'data', 'v4.sqlite'));
  const media = createMedia(db, { dataDir: path.join(work, 'data') });
  for (let i = 1; i <= 7; i++) {
    const src = path.join(work, `p${i}.jpg`);
    writeFileSync(src, JPEG_1PX);
    const it = media.addItem({ creator: 'demo-creator', type: 'photo', label: `Demo ${i}`, stars: 50 + i, cardStyle: 'custom', srcPath: src });
    if (i <= 6) { const pv = media.previewTarget(it.id); writeFileSync(pv, JPEG_1PX); media.setPreview(it.id, { previewPath: pv, status: 'made', boxes: 1, cover: 0.1 }); }
    if (i <= 4) media.approve(it.id); // 1 to 4 approved, 5 and 6 made but not approved, 7 has no preview
  }
  db.close();
});
const clickButton = label => evaluate(`[...document.querySelectorAll('.sheetfoot button')].find(b => b.textContent === ${JSON.stringify(label)}).click()`);
const toastText = () => evaluate(`[...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ')`);
await step('create a creator by name only', async () => {
  await click('#newcreator');
  await waitFor(`!!document.querySelector('#newname')`, 'the form');
  if (await evaluate(`!!document.querySelector('#newtpl')`)) throw new Error('the form still asks for a template');
  await setValue('#newname', 'Demo Creator');
  await clickButton('Create');
  await waitFor(`location.pathname === '/creator.html'`, 'her page');
});
await step('the simple page shows only the simple controls', async () => {
  await waitFor(`!!document.querySelector('#persona') && !!document.querySelector('#additem') && !!document.querySelector('#save')`, 'simple page');
  if (await text('#title') !== 'Demo Creator') throw new Error('title is ' + await text('#title'));
  if (await text('#version') !== 'Version 1') throw new Error('version is ' + await text('#version'));
  if (await evaluate(`document.querySelectorAll('button.switch').length`) !== 1) throw new Error('more than the one bot switch');
  if (await evaluate(`document.querySelectorAll('textarea').length`) !== 1) throw new Error('more than one text box');
  await waitFor(`/No items yet/.test(document.body.textContent)`, 'empty item list');
  await waitFor(`/Bundle \\(optional\\)/.test(document.body.textContent) && /Her voice/.test(document.body.textContent) && /What she sells/.test(document.body.textContent)`, 'the three cards');
  await shot('simple-empty');
});
await step('the bot refuses with no items, in plain words', async () => {
  await click('#botswitch');
  await waitFor(`/Turn the bot on\?/.test(document.querySelector('.sheet')?.textContent || '')`, 'confirm');
  await clickButton('Turn on');
  await waitFor(`/Add at least one item first\./.test(document.body.textContent)`, 'the plain refusal');
  if (await evaluate(`document.querySelector('#botswitch').getAttribute('aria-checked')`) !== 'false') throw new Error('bot went on');
});
await step('Advanced settings: change two advanced values and save; the version label updates', async () => {
  await click('#advlink');
  await waitFor(`location.pathname === '/advanced.html' && !!document.querySelector('#sec-switches') && document.querySelectorAll('button.switch').length >= 10`, 'advanced page');
  if (!/Advanced settings\. Version 1/.test(await text('#version'))) throw new Error('version label: ' + await text('#version'));
  await setValue('#f-timing-first_offer_after', '9');
  await setValue('#f-prompts-style', 'Smoke style.');
  await waitFor(`!document.querySelector('#savebar').hidden`, 'save bar');
  await click('#review');
  await waitFor(`!!document.querySelector('.sheet table.diff')`, 'review');
  await clickButton('Confirm');
  await waitFor(`/Saved as version 2/.test(document.body.textContent)`, 'saved');
  await waitFor(`/Advanced settings\. Version 2/.test(document.querySelector('#version').textContent)`, 'the version label moves to 2');
  await shot('advanced', '#sec-switches');
  await click('button.switch[data-feature="followups"]');
  await waitFor(`/Advanced settings\. Version 3/.test(document.querySelector('#version').textContent)`, 'a toggle moves the label to 3');
  await evaluate(`document.querySelector('.toast button.link').click()`);
  await waitFor(`/Advanced settings\. Version 4/.test(document.querySelector('#version').textContent)`, 'the undo moves the label to 4');
  await evaluate(`document.querySelector('a.back').click()`);
  await waitFor(`location.pathname === '/creator.html'`, 'back on the simple page');
});
await step('add an item: only approved previews are offered, with a suggested price', async () => {
  await waitFor(`!!document.querySelector('#additem')`, 'simple page');
  await click('#additem');
  await waitFor(`document.querySelectorAll('.sheet .tile').length === 4`, 'four approved tiles');
  if (!await evaluate(`!!document.querySelector('.sheet a#uploadnew')`)) throw new Error('no Upload new link');
  await shot('simple-picker');
  // a toast must not cover the sheet buttons
  await evaluate(`toast('A toast while the sheet is open')`);
  await waitFor(`!!document.querySelector('.toast')`, 'toast');
  const covered = await evaluate(`(() => { const b = [...document.querySelectorAll('.sheetfoot button')].find(x => x.textContent === 'Done'); const r = b.getBoundingClientRect(); return !document.querySelector('.sheet').contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); })()`);
  if (covered) throw new Error('a toast covers the Done button');
  await click('.sheet .tile[data-item]:nth-child(1)');
  await clickButton('Done');
  await waitFor(`document.querySelectorAll('.itemrow2').length === 1`, 'one row');
  if (await evaluate(`document.querySelector('.itemrow2 input').value`) !== '199') throw new Error('suggested price is ' + await evaluate(`document.querySelector('.itemrow2 input').value`));
  await waitFor(`document.querySelectorAll('.itemrow2 img').length === 1`, 'a thumbnail');
  await setValue('.itemrow2 input', '150');
  await waitFor(`!document.querySelector('#unsaved').hidden`, 'unsaved note');
  await setValue('.itemrow2 input', '0');
  await waitFor(`/Price must be a whole number from 1 to 25000/.test(document.querySelector('.itemrow2').textContent)`, 'the field error next to the price');
  await shot('simple-error');
  await setValue('.itemrow2 input', '150');
  await waitFor(`!/whole number/.test(document.querySelector('.itemrow2').textContent)`, 'the error goes away');
});
await step('Save applies at once and says Saved with Undo; Undo rolls back', async () => {
  await click('#save');
  await waitFor(`/Saved\./.test(document.body.textContent) && !!document.querySelector('.toast button.link')`, 'Saved toast with Undo');
  await waitFor(`document.querySelector('#version').textContent === 'Version 5'`, 'the version label moves to 5');
  if (/Review/.test(await evaluate(`document.body.textContent`))) throw new Error('a review sheet appeared');
  await shot('simple-saved');
  await evaluate(`document.querySelector('.toast button.link').click()`);
  await waitFor(`document.querySelectorAll('.itemrow2').length === 0 && document.querySelector('#version').textContent === 'Version 6'`, 'the item is gone and the label is 6');
});
await step('add the item again plus a bundle, save, and turn the bot on', async () => {
  await click('#additem');
  await waitFor(`document.querySelectorAll('.sheet .tile').length === 4`, 'tiles');
  await click('.sheet .tile[data-item]:nth-child(1)');
  await clickButton('Done');
  await waitFor(`document.querySelectorAll('.itemrow2').length === 1`, 'a row');
  await click('#additem');
  await waitFor(`document.querySelectorAll('.sheet .tile').length === 3`, 'three tiles, the first is used');
  await click('.sheet .tile[data-item]:nth-child(1)');
  await clickButton('Done');
  await waitFor(`document.querySelectorAll('.itemrow2').length === 2`, 'two rows');
  const prices = await evaluate(`[...document.querySelectorAll('.itemrow2 input')].map(i => i.value).join()`);
  if (prices !== '199,299') throw new Error('suggested prices ' + prices);
  await setValue('.itemrow2 input', '500');
  await click('#pickbundle');
  await waitFor(`document.querySelectorAll('.sheet .tile').length === 4`, 'bundle tiles');
  await click('.sheet .tile[data-item]:nth-child(1)');
  await click('.sheet .tile[data-item]:nth-child(2)');
  await clickButton('Done');
  if (await evaluate(`document.querySelector('#bundleprice').value`) !== '250') throw new Error('bundle price is not 250');
  await click('#save');
  await waitFor(`document.querySelector('#version').textContent === 'Version 7'`, 'saved as 7');
  // sorted on save: 299 first, then 500
  await waitFor(`[...document.querySelectorAll('.itemrow2 input')].map(i => i.value).join() === '299,500'`, 'rows sorted cheapest first');
  await click('#botswitch');
  await waitFor(`/Turn the bot on\?/.test(document.querySelector('.sheet')?.textContent || '')`, 'confirm');
  await clickButton('Turn on');
  await waitFor(`document.querySelector('#botswitch').getAttribute('aria-checked') === 'true' && document.querySelector('#botstate').textContent === 'Bot on'`, 'bot on');
  await waitFor(`document.querySelector('#version').textContent === 'Version 8'`, 'label 8');
  await shot('simple-on');
});
await step('Advanced still has the advanced values, the bundle, and one step per item', async () => {
  await click('#advlink');
  await waitFor(`location.pathname === '/advanced.html' && !!document.querySelector('#f-timing-first_offer_after')`, 'advanced page');
  const v = await evaluate(`[document.querySelector('#f-timing-first_offer_after').value, document.querySelector('#f-prompts-style').value, document.querySelector('button.switch[data-feature="bundle"]').getAttribute('aria-checked'), document.querySelector('button.switch[data-feature="followups"]').getAttribute('aria-checked'), document.querySelectorAll('[data-step]').length, document.querySelector('button.switch[data-feature="bot"]').getAttribute('aria-checked')].join()`);
  if (v !== '9,Smoke style.,true,true,2,true') throw new Error('advanced values: ' + v);
  await evaluate(`document.querySelector('a.back').click()`);
  await waitFor(`location.pathname === '/creator.html'`, 'back');
  await waitFor(`!!document.querySelector('#histlink')`, 'the links');
  await click('#histlink');
  await waitFor(`location.pathname === '/advanced.html' && document.querySelector('#sec-history').open && document.querySelectorAll('#sec-history tbody tr').length >= 8`, 'history opened from the link');
  await evaluate(`document.querySelector('a.back').click()`);
  await waitFor(`location.pathname === '/creator.html'`, 'back');
  await waitFor(`!!document.querySelector('#runlink')`, 'the links');
  await click('#runlink');
  await waitFor(`/FIXED PART/.test(document.querySelector('#promptview')?.textContent || '')`, 'what is running from the link');
  await shot('running');
});
await step('upload page: only creator and file, then the preview with Approve, Redo and Reject', async () => {
  await go('/upload.html?creator=demo-creator&return=' + encodeURIComponent('/creator.html?c=demo-creator'));
  await waitFor(`!!document.querySelector('#file')`, 'the form');
  const t = await evaluate(`['#label', '#stars', '#style'].filter(s => document.querySelector(s)).join()`);
  if (t) throw new Error('still has ' + t);
  if (!await evaluate(`document.querySelector('#creatorbox').hidden && document.querySelector('a.back').getAttribute('href') === '/creator.html?c=demo-creator'`)) throw new Error('creator box or back link');
  await shot('upload');
  // a file made inside the page (a browser snap can not read the temp folder)
  await evaluate(`(() => { const bin = atob(${JSON.stringify(JPEG_1PX.toString('base64'))}); const bytes = Uint8Array.from(bin, c => c.charCodeAt(0)); const dt = new DataTransfer(); dt.items.add(new File([bytes], 'Smoke photo.jpg', { type: 'image/jpeg' })); document.querySelector('#file').files = dt.files; return true; })()`);
  await evaluate(`document.querySelector('#form').requestSubmit()`);
  await waitFor(`!document.querySelector('#result').hidden`, 'the result card', 90000);
  for (const id of ['#approve', '#redo', '#reject', '#done']) if (!await evaluate(`!!document.querySelector('${id}')`)) throw new Error('missing ' + id);
  if (!await evaluate(`document.querySelector('#form').hidden`)) throw new Error('the form is still shown');
  await shot('upload-result');
});
await step('sidebar has four sections and More holds the rest', async () => {
  await go('/more.html');
  await waitFor(`document.querySelectorAll('.linkrow').length === 3`, 'three links');
  const nav = await evaluate(`[...document.querySelectorAll('.navlist a')].map(a => a.textContent).join()`);
  if (nav !== 'Creators,Media,Sales,More') throw new Error('sidebar is ' + nav);
  await shot('more');
});
await step('Home lists her; the other sections load', async () => {
  await go('/');
  await waitFor(`!!document.querySelector('table.creators')`, 'the table');
  if (!/Demo Creator/.test(await text('table.creators'))) throw new Error('not listed');
  const heads = await evaluate(`[...document.querySelectorAll('table.creators th')].map(t => t.textContent).join()`);
  if (heads !== 'Name,Bot,Items') throw new Error('columns: ' + heads);
  await shot('home');
  for (const [p, h] of [['/templates.html', 'Templates'], ['/log.html', 'Log'], ['/sales.html', 'Sales'], ['/settings.html', 'Settings'], ['/list.html', 'Media'], ['/template.html?n=gold', 'gold']]) {
    await go(p);
    await waitFor(`document.querySelector('h1')?.textContent === ${JSON.stringify(h)} || ${JSON.stringify(h)} === 'gold'`, 'title ' + h);
    await waitFor(`document.querySelector('#root, #items, #form')?.children.length > 0 || document.querySelector('#msg')`, 'content on ' + p);
    await sleep(400);
    if (p === '/template.html?n=gold') await waitFor(`!!document.querySelector('#sec-switches')`, 'template editor');
    if (p === '/sales.html') await waitFor(`/No sales yet/.test(document.body.textContent)`, 'sales empty state');
    await shot(p.replace(/[^a-z]/g, '') || 'home');
  }
});
await step('the token screen shows when there is no token', async () => {
  await evaluate(`localStorage.removeItem('v4token')`);
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: tokenScript });
  await go('/settings.html');
  await waitFor(`!!document.querySelector('#signin')`, 'the sign in box');
  await setValue('#token', 'wrong-token-999');
  await click('#signin');
  await waitFor(`/not accepted/.test(document.querySelector('.msg')?.textContent || '')`, 'a refusal message');
  await setValue('#token', TOKEN);
  await click('#signin');
  await waitFor(`!!document.querySelector('table.settings')`, 'the settings table after signing in');
});

// The browser logs every 4xx answer. Two are deliberate: the bot switch refused (400) and the wrong token (401).
const expected = e => /status of 400.*\/toggle|status of 401.*\/api\/me/.test(e);
const real = consoleErrors.filter(e => !expected(e));
real.forEach(e => fail(e));
const ignored = consoleErrors.length - real.length;
log(`console errors: ${real.length}${ignored ? ` (${ignored} deliberate 400/401 answers ignored)` : ''}`);
log(failures.length ? `SMOKE FAILED (${failures.length})` : 'SMOKE PASSED');
ws.close();
process.exitCode = failures.length ? 1 : 0;
setTimeout(() => process.exit(process.exitCode), 200);
