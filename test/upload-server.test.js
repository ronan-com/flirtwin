import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeEnv, JPEG, MP4 } from '../testlib/util.js';
import { createUploadServer, LIMITS } from '../upload-server.js';
import { createStore } from '../templates.js';

const TOKEN = 'test-token-123';
let env, app, base, runs, active, maxActive, nextResult;

async function boot() {
  env = makeEnv(null);
  runs = [];
  active = 0;
  maxActive = 0;
  nextResult = null;
  const runPreview = async job => {
    runs.push(job);
    active++; maxActive = Math.max(maxActive, active);
    await new Promise(r => setTimeout(r, 20));
    active--;
    const r = nextResult ?? { status: 'made', boxes: 2, cover: 0.12 };
    if (r.status !== 'not_done') writeFileSync(job.output, JPEG);
    return r;
  };
  const store = createStore(env.db, { mediaCreator: id => env.media.get(id)?.creator ?? null });
  app = createUploadServer({ media: env.media, store, runPreview, token: TOKEN, tmpDir: path.join(env.dir, 'tmp'), port: 0 });
  const addr = await app.listen();
  base = `http://127.0.0.1:${addr.port}`;
}
beforeEach(async () => { if (app) { await app.close(); env.cleanup(); } await boot(); });
after(async () => { await app?.close(); env?.cleanup(); });

const auth = { 'x-v4-token': TOKEN };
const up = (params = {}, body = JPEG, headers = auth) => {
  const q = new URLSearchParams({ creator: 'amy', label: 'Pool', stars: '50', style: 'custom', name: 'a.jpg', ...params });
  return fetch(`${base}/api/upload?${q}`, { method: 'POST', headers, body });
};
const post = (p, body, headers = auth) => fetch(base + p, { method: 'POST', headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
const get = (p, headers = auth) => fetch(base + p, { headers });

test('binds to 127.0.0.1 by default and refuses to start without a token', async () => {
  assert.equal(app.server.address().address, '127.0.0.1');
  assert.throws(() => createUploadServer({ media: env.media, runPreview() {}, token: '', tmpDir: env.dir }), /V4_UPLOAD_TOKEN/);
  assert.throws(() => createUploadServer({ media: env.media, runPreview() {}, token: 'short', tmpDir: env.dir }), /V4_UPLOAD_TOKEN/);
});

test('the pages load without a token; every API call needs it', async () => {
  for (const p of ['/', '/index.html', '/list.html', '/item.html', '/app.js', '/style.css']) assert.equal((await get(p, {})).status, 200, p);
  const it = env.item({ preview: 'made' });
  const gets = ['/api/creators', '/api/items', `/api/items/${it.id}`, `/api/items/${it.id}/preview`, `/api/items/${it.id}/clean`];
  for (const p of gets) {
    assert.equal((await get(p, {})).status, 401, p);
    assert.equal((await get(p, { 'x-v4-token': 'wrong-token-1' })).status, 401, p);
    assert.equal((await get(p, { 'x-v4-token': TOKEN.slice(0, -1) })).status, 401, p);
  }
  for (const a of ['approve', 'reject', 'redo', 'update']) assert.equal((await post(`/api/items/${it.id}/${a}`, a === 'update' ? { stars: 5 } : null, {})).status, 401, a);
  assert.equal((await up({}, JPEG, {})).status, 401);
  assert.equal((await up({}, JPEG, { 'x-v4-token': 'nope' })).status, 401);
  assert.equal(env.media.list().length, 1);
  assert.equal(runs.length, 0);
  // a token in the URL is not accepted
  assert.equal((await get(`/api/items?token=${TOKEN}`, {})).status, 401);
});

test('wrong Host header and foreign Origin are refused', async () => {
  const raw = (headers, method = 'GET', p = '/api/items') => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: new URL(base).port, path: p, method, headers: { ...auth, ...headers } }, res => { res.resume(); resolve(res.statusCode); });
    r.on('error', reject); r.end();
  });
  assert.equal(await raw({ host: 'evil.example' }), 403);
  assert.equal(await raw({ host: `localhost:${new URL(base).port}` }), 200);
  assert.equal(await raw({ origin: 'http://evil.example' }, 'POST', '/api/items/1/reject'), 403);
});

test('upload: stores the file, runs the preview maker, returns details', async () => {
  const res = await up();
  assert.equal(res.status, 200);
  const { item } = await res.json();
  assert.deepEqual([item.creator, item.type, item.label, item.stars, item.card_style, item.preview_status, item.box_count], ['amy', 'photo', 'Pool', 50, 'custom', 'made', 2]);
  assert.equal(item.has_preview, true);
  const row = env.media.get(item.id);
  assert.ok(existsSync(env.media.abs(row.clean_path)));
  assert.ok(existsSync(env.media.abs(row.preview_path)));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].type, 'photo');
  assert.equal(runs[0].strength, 1);
  assert.equal(readdirSync(path.join(env.dir, 'tmp')).length, 0);
  const prev = await get(`/api/items/${item.id}/preview`);
  assert.equal(prev.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await prev.arrayBuffer()), JPEG);
  const clean = await get(`/api/items/${item.id}/clean`);
  assert.deepEqual(Buffer.from(await clean.arrayBuffer()), JPEG);
  assert.equal((await (await get('/api/creators')).json()).creators[0].creator, 'amy');
  assert.equal((await (await get('/api/items?creator=amy')).json()).items.length, 1);
  assert.equal((await get('/api/items?creator=../x')).status, 400);
});

test('upload: video accepted; zero regions gives needs_check; tool failure keeps the item with status none', async () => {
  const v = await (await up({ name: 'clip.mp4', style: 'telegram' }, MP4)).json();
  assert.equal(v.item.type, 'video');
  assert.equal(runs[0].type, 'video');
  nextResult = { status: 'needs_check', boxes: 0, cover: 1, note: 'No regions found' };
  const z = await (await up()).json();
  assert.equal(z.item.preview_status, 'needs_check');
  assert.equal(z.item.preview_note, 'No regions found');
  nextResult = { status: 'not_done', note: 'ffmpeg is not installed, video preview not done' };
  const n = await (await up({ name: 'c2.mp4' }, MP4)).json();
  assert.equal(n.item.preview_status, 'none');
  assert.equal(n.item.has_preview, false);
  assert.match(n.item.preview_note, /ffmpeg/);
});

test('upload validation: price, style, creator, name, file type, empty, too big', async () => {
  const bad = [
    [{ stars: '0' }], [{ stars: '25001' }], [{ stars: '1.5' }], [{ stars: 'abc' }], [{ stars: '' }],
    [{ style: 'fancy' }], [{ style: '' }], [{ creator: '' }], [{ creator: '../x' }], [{ name: 'a.exe' }], [{ name: 'noext' }],
    [{ label: 'x'.repeat(40) }], [{}, Buffer.from('this is text, not a jpeg at all')], [{ name: 'a.mp4' }, JPEG], [{}, Buffer.alloc(0)],
  ];
  for (const [params, body] of bad) {
    const r = await up(params, body);
    assert.equal(r.status, 400, JSON.stringify(params));
    assert.ok((await r.json()).error);
  }
  const big = await up({}, Buffer.concat([JPEG, Buffer.alloc(LIMITS.photo)]));
  assert.equal(big.status, 413);
  for (const ok of ['1', '25000']) assert.equal((await up({ stars: ok })).status, 200);
  assert.equal(env.media.list().length, 2);
  assert.equal(runs.length, 2);
  assert.equal(readdirSync(path.join(env.dir, 'tmp')).length, 0);
});

test('approve, reject, redo with stronger blur', async () => {
  const { item } = await (await up()).json();
  let r = await (await post(`/api/items/${item.id}/approve`)).json();
  assert.equal(r.item.preview_status, 'approved');
  const firstPath = env.media.get(item.id).preview_path;

  nextResult = { status: 'made', boxes: 4, cover: 0.3 };
  r = await (await post(`/api/items/${item.id}/redo`)).json();
  assert.equal(r.item.preview_status, 'made'); // a redo must be approved again
  assert.equal(r.item.redo_count, 1);
  assert.equal(r.item.box_count, 4);
  assert.equal(runs.at(-1).strength, 1.5);
  const secondPath = env.media.get(item.id).preview_path;
  assert.notEqual(secondPath, firstPath);
  assert.ok(!existsSync(env.media.abs(firstPath)));
  assert.ok(existsSync(env.media.abs(secondPath)));

  await post(`/api/items/${item.id}/redo`);
  assert.equal(runs.at(-1).strength, 2);

  r = await (await post(`/api/items/${item.id}/reject`)).json();
  assert.equal(r.item.preview_status, 'rejected');
  assert.equal((await post(`/api/items/${item.id}/approve`)).status, 400);

  // a failed redo keeps the earlier preview
  nextResult = { status: 'not_done', note: 'broke' };
  r = await (await post(`/api/items/${item.id}/redo`)).json();
  assert.equal(r.item.preview_status, 'rejected');
  assert.equal(r.item.has_preview, true);

  assert.equal((await post('/api/items/9999/approve')).status, 404);
  assert.equal((await post(`/api/items/${item.id}/explode`)).status, 404);
});

test('approve is refused when there is no preview', async () => {
  nextResult = { status: 'not_done', note: 'no tool' };
  const { item } = await (await up()).json();
  assert.equal((await post(`/api/items/${item.id}/approve`)).status, 400);
  assert.equal((await post(`/api/items/${item.id}/reject`)).status, 400);
  assert.equal((await get(`/api/items/${item.id}/preview`)).status, 404);
});

test('update validates label, price and style', async () => {
  const { item } = await (await up()).json();
  const ok = await (await post(`/api/items/${item.id}/update`, { label: 'Day — one', stars: 120, card_style: 'telegram' })).json();
  assert.deepEqual([ok.item.label, ok.item.stars, ok.item.card_style], ['Day - one', 120, 'telegram']);
  for (const b of [{ stars: 0 }, { stars: 25001 }, { stars: 1.5 }, { stars: 'x' }, { card_style: 'x' }, { label: 'y'.repeat(33) }]) {
    assert.equal((await post(`/api/items/${item.id}/update`, b)).status, 400, JSON.stringify(b));
  }
  const bad = await fetch(`${base}/api/items/${item.id}/update`, { method: 'POST', headers: auth, body: '{nope' });
  assert.equal(bad.status, 400);
  assert.equal(env.media.get(item.id).stars, 120);
});

test('previews are made one at a time', async () => {
  await Promise.all([up(), up(), up()]);
  assert.equal(runs.length, 3);
  assert.equal(maxActive, 1);
});

test('pages: Back link on every non-root page, no em or en dashes, mobile viewport', () => {
  const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
  for (const f of readdirSync(pub)) {
    const text = readFileSync(path.join(pub, f), 'utf8');
    assert.ok(!/[–—]/.test(text), `${f} has a dash`);
    if (f.endsWith('.html')) assert.match(text, /name="viewport"/, f);
  }
  for (const f of ['list.html', 'item.html']) assert.match(readFileSync(path.join(pub, f), 'utf8'), /class="back" href="[^"]+">« Back</, f);
  // the sidebar (public/shell.js) links to the media pages
  assert.match(readFileSync(path.join(pub, 'shell.js'), 'utf8'), /'\/list\.html'/);
  for (const w of ['Approve', 'Redo with stronger blur', 'Reject', 'View the clean file']) assert.match(readFileSync(path.join(pub, 'item.html'), 'utf8'), new RegExp(w));
});
