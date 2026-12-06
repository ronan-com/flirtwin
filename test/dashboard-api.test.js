import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { makeEnv, JPEG } from '../testlib/util.js';
import { createUploadServer } from '../upload-server.js';
import { createStore } from '../templates.js';
import { GOLD } from '../gold.js';

const TOKEN = 'test-token-123';
const READ = 'read-key-0123456789';
const WRITE = 'write-key-0123456789';
let env, app, base, store;

async function boot(opts = {}) {
  env = makeEnv(null);
  store = createStore(env.db, { now: env.clock.now, mediaCreator: id => env.media.get(id)?.creator ?? null });
  const runPreview = async job => { writeFileSync(job.output, JPEG); return { status: 'made', boxes: 1, cover: 0.1 }; };
  app = createUploadServer({ media: env.media, store, runPreview, token: TOKEN, tmpDir: path.join(env.dir, 'tmp'), port: 0, apiReadKey: READ, apiWriteKey: WRITE, ...opts });
  base = `http://127.0.0.1:${(await app.listen()).port}`;
}
beforeEach(() => boot());
afterEach(async () => { await app.close(); env.cleanup(); });

const dash = { 'x-v4-token': TOKEN };
const bearer = k => ({ authorization: `Bearer ${k}` });
const call = (method, p, body, headers = dash) => fetch(base + p, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
const get = (p, h) => call('GET', p, undefined, h);
const post = (p, b, h) => call('POST', p, b ?? {}, h);
const json = async r => r.json();
const mkCreator = async (name = 'Demo Creator', h) => json(await post('/api/creators', { name }, h));
const doc = async (slug = 'demo-creator') => json(await get(`/api/creators/${slug}/config`));

test('every settings route needs the token or a key; a token in the URL is not accepted', async () => {
  await mkCreator();
  const routes = [['GET', '/api/me'], ['GET', '/api/schema'], ['GET', '/api/creators'], ['POST', '/api/creators'], ['GET', '/api/creators/demo-creator/config'], ['POST', '/api/creators/demo-creator/check'],
    ['POST', '/api/creators/demo-creator/save'], ['POST', '/api/creators/demo-creator/toggle'], ['POST', '/api/creators/demo-creator/rollback'], ['GET', '/api/creators/demo-creator/history'],
    ['GET', '/api/creators/demo-creator/assemble'], ['POST', '/api/creators/demo-creator/apply-template'], ['POST', '/api/assemble'], ['GET', '/api/templates'], ['POST', '/api/templates'],
    ['GET', '/api/templates/gold/config'], ['POST', '/api/templates/gold/save'], ['GET', '/api/templates/gold/history'], ['GET', '/api/log'], ['GET', '/api/sales'], ['GET', '/api/settings']];
  for (const [m, p] of routes) {
    assert.equal((await call(m, p, m === 'POST' ? {} : undefined, {})).status, 401, `${m} ${p}`);
    assert.equal((await call(m, p, m === 'POST' ? {} : undefined, { 'x-v4-token': 'wrong-token-1' })).status, 401, `${m} ${p}`);
    assert.equal((await call(m, p, m === 'POST' ? {} : undefined, bearer('nope-nope-nope-nope'))).status, 401, `${m} ${p}`);
  }
  assert.equal((await get(`/api/creators?token=${TOKEN}`, {})).status, 401);
  assert.equal((await get('/api/me')).status, 200);
});

test('keys must be long, different from the token and from each other', () => {
  const mk = o => () => createUploadServer({ media: env.media, runPreview() {}, token: TOKEN, tmpDir: env.dir, ...o });
  assert.throws(mk({ apiReadKey: 'short' }), /at least 16/);
  assert.throws(mk({ apiWriteKey: 'short' }), /at least 16/);
  assert.throws(mk({ apiReadKey: READ, apiWriteKey: READ }), /differ/);
  const long = 'a-long-shared-secret-1234';
  assert.throws(() => createUploadServer({ media: env.media, runPreview() {}, token: long, apiWriteKey: long, tmpDir: env.dir }), /different from/);
});

test('schema route sends bounds; creators list merges settings and media', async () => {
  const s = await json(await get('/api/schema'));
  assert.deepEqual([s.blocks.timing.fields.send_gap_seconds.min, s.blocks.timing.fields.send_gap_seconds.max], [20, 120]);
  assert.equal(s.limits.prompt_total, 12000);
  env.item({ creator: 'only-media', preview: 'none' });
  const c = await mkCreator();
  assert.deepEqual([c.creator, c.version, c.bot_on], ['demo-creator', 1, false]);
  const list = (await json(await get('/api/creators'))).creators;
  assert.deepEqual(list.map(x => [x.creator, x.configured, x.items]), [['demo-creator', true, 0], ['only-media', false, 1]]);
  assert.equal(list[0].needs_media, 6);
  assert.equal((await post('/api/creators', { name: 'Demo Creator' })).status, 409);
  const bad = await post('/api/creators', { name: '' });
  assert.equal(bad.status, 400);
  assert.ok((await bad.json()).error);
  assert.equal((await post('/api/creators', { name: 'x', template: 'nope' })).status, 404);
  assert.equal((await get('/api/creators/missing/config')).status, 404);
  assert.equal((await get('/api/creators/Bad%20Name!/config')).status, 400);
});

test('get a config and a given version; save, 409 on a stale base, 400 messages', async () => {
  await mkCreator();
  const d = await doc();
  assert.equal(d.version, 1);
  const c = structuredClone(d.config); c.timing.first_offer_after = 7;
  const ok = await post('/api/creators/demo-creator/save', { config: c, base_version: 1, note: 'slower' });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).version, 2);
  assert.equal((await json(await get('/api/creators/demo-creator/config?version=1'))).config.timing.first_offer_after, 4);
  assert.equal((await get('/api/creators/demo-creator/config?version=9')).status, 404);
  assert.equal((await get('/api/creators/demo-creator/config?version=x')).status, 400);
  const stale = await post('/api/creators/demo-creator/save', { config: c, base_version: 1 });
  assert.equal(stale.status, 409);
  const sb = await stale.json();
  assert.deepEqual([sb.code, sb.current_version], ['stale', 2]);
  assert.match(sb.error, /Reload/);
  const bad = structuredClone(c); bad.timing.send_gap_seconds = 19;
  const r = await post('/api/creators/demo-creator/save', { config: bad, base_version: 2 });
  assert.equal(r.status, 400);
  const rb = await r.json();
  assert.match(rb.error, /whole number from 20 to 120/);
  assert.equal(rb.errors[0].path, 'timing.send_gap_seconds');
  assert.equal((await post('/api/creators/demo-creator/save', { base_version: 2 })).status, 400);
  assert.equal((await post('/api/creators/demo-creator/save', { config: c })).status, 400);
  assert.equal((await call('POST', '/api/creators/demo-creator/save', null, dash)).status, 400);
  const raw = await fetch(base + '/api/creators/demo-creator/save', { method: 'POST', headers: dash, body: '{nope' });
  assert.equal(raw.status, 400);
  assert.equal((await doc()).version, 2);
});

test('check shows the difference, errors and warnings and writes nothing', async () => {
  await mkCreator();
  const c = structuredClone((await doc()).config);
  c.prompts.selling = 'Say it costs 99 stars';
  c.timing.max_per_day = 99;
  const r = await json(await post('/api/creators/demo-creator/check', { config: c, base_version: 1 }));
  assert.equal(r.ok, false);
  assert.deepEqual(r.diff.map(d => d.path).sort(), ['prompts.selling', 'timing.max_per_day']);
  assert.equal(r.errors[0].path, 'timing.max_per_day');
  assert.equal(r.warnings.length, 1);
  assert.equal(r.diff[0].label.length > 3, true);
  assert.equal((await doc()).version, 1);
  assert.equal((await json(await get('/api/creators/demo-creator/history'))).history.length, 1);
});

test('toggle is a one field save; rollback makes a new version; history and log say who', async () => {
  await mkCreator();
  const t = await json(await post('/api/creators/demo-creator/toggle', { feature: 'tips', value: false, base_version: 1 }));
  assert.equal(t.version, 2);
  assert.equal((await post('/api/creators/demo-creator/toggle', { feature: 'tips', value: true, base_version: 1 })).status, 409);
  assert.equal((await post('/api/creators/demo-creator/toggle', { feature: 'nope', value: true })).status, 400);
  const bot = await post('/api/creators/demo-creator/toggle', { feature: 'bot', value: true });
  assert.equal(bot.status, 400);
  assert.ok((await bot.json()).errors.length >= 6);
  const rb = await json(await post('/api/creators/demo-creator/rollback', { to_version: 1 }));
  assert.equal(rb.version, 3);
  assert.equal((await doc()).config.features.tips, true);
  assert.equal((await post('/api/creators/demo-creator/rollback', { to_version: 3 })).status, 400);
  assert.equal((await post('/api/creators/demo-creator/rollback', { to_version: 40 })).status, 404);
  const h = (await json(await get('/api/creators/demo-creator/history'))).history;
  assert.deepEqual(h.map(x => [x.version, x.kind, x.who]), [[3, 'rollback', 'dashboard'], [2, 'toggle', 'dashboard'], [1, 'create', 'dashboard']]);
  const log = (await json(await get('/api/log'))).log;
  assert.ok(log.length >= 4);
  assert.equal(log[0].target, 'demo-creator');
  assert.ok((await json(await get('/api/log?limit=1'))).log.length === 1);
});

test('templates: list, get, save, save as, history, apply with a dry run', async () => {
  await mkCreator();
  assert.deepEqual((await json(await get('/api/templates'))).templates.map(x => x.name), ['gold']);
  const g = await json(await get('/api/templates/gold/config'));
  const c = structuredClone(g.config); c.prompts.style = 'Brief.';
  assert.equal((await post('/api/templates/gold/save', { config: c, base_version: 1, note: 'brief' })).status, 200);
  assert.equal((await post('/api/templates/gold/save', { config: c, base_version: 1 })).status, 409);
  const sa = await post('/api/templates', { name: 'Fast', from_template: 'gold' });
  assert.equal(sa.status, 200);
  assert.equal((await post('/api/templates', { name: 'Fast', from_template: 'gold' })).status, 409);
  assert.equal((await post('/api/templates', { name: 'x2', config: { nope: 1 } })).status, 400);
  assert.equal((await json(await get('/api/templates/gold/history'))).history.length, 2);
  const dry = await json(await post('/api/creators/demo-creator/apply-template', { template: 'gold', section: 'prompts', dry_run: true }));
  assert.deepEqual(dry.diff.map(d => d.path), ['prompts.style']);
  assert.equal((await doc()).version, 1);
  const ap = await json(await post('/api/creators/demo-creator/apply-template', { template: 'gold', section: 'prompts' }));
  assert.equal(ap.version, 2);
  assert.equal((await post('/api/creators/demo-creator/apply-template', { template: 'gold', section: 'x' })).status, 400);
  assert.equal((await post('/api/creators/demo-creator/apply-template', { template: 'nope', section: 'all' })).status, 404);
});

test('assembled prompt and plain rules for a saved version, a given version and an unsaved document', async () => {
  await mkCreator();
  const a = await json(await get('/api/creators/demo-creator/assemble?offer_due=1'));
  assert.equal(a.version, 1);
  assert.match(a.prompt, /offer card follows this reply: yes/);
  assert.ok(a.rules.includes('First offer after 4 fan messages.'));
  const c = structuredClone((await doc()).config); c.timing.first_offer_after = 9; c.prompts.persona = 'Draft persona text ' + 'x'.repeat(40);
  const u = await json(await post('/api/assemble', { config: c }));
  assert.match(u.prompt, /Draft persona text/);
  assert.ok(u.rules.includes('First offer after 9 fan messages.'));
  assert.match(u.prompt, /offer card follows this reply: no/);
  assert.equal((await post('/api/assemble', { config: 5 })).status, 400);
  assert.equal((await post('/api/assemble', {})).status, 400);
  assert.ok((await json(await get('/api/templates/gold/assemble'))).prompt.includes('PERSONA'));
});

test('the read key reads, cannot write; checks and dry runs still work for it', async () => {
  await mkCreator();
  const r = bearer(READ);
  for (const p of ['/api/me', '/api/schema', '/api/creators', '/api/creators/demo-creator/config', '/api/creators/demo-creator/history', '/api/log', '/api/templates', '/api/items', '/api/sales']) assert.equal((await get(p, r)).status, 200, p);
  assert.equal((await json(await get('/api/me', r))).can_write, false);
  const c = structuredClone((await doc()).config); c.timing.max_per_day = 7;
  for (const [p, b] of [['/api/creators', { name: 'Zed' }], ['/api/creators/demo-creator/save', { config: c, base_version: 1 }], ['/api/creators/demo-creator/toggle', { feature: 'tips', value: false }], ['/api/creators/demo-creator/rollback', { to_version: 1 }],
    ['/api/creators/demo-creator/apply-template', { template: 'gold', section: 'all' }], ['/api/templates', { name: 'q', from_template: 'gold' }], ['/api/templates/gold/save', { config: c, base_version: 1 }]]) {
    const res = await post(p, b, r);
    assert.equal(res.status, 403, p);
    assert.match((await res.json()).error, /only read/);
  }
  assert.equal((await post('/api/creators/demo-creator/check', { config: c, base_version: 1 }, r)).status, 200);
  assert.equal((await post('/api/creators/demo-creator/apply-template', { template: 'gold', section: 'all', dry_run: true }, r)).status, 200);
  assert.equal((await post('/api/assemble', { config: c }, r)).status, 200);
  // media changes are writes too
  const it = env.item({ creator: 'demo-creator' });
  assert.equal((await post(`/api/items/${it.id}/reject`, null, r)).status, 403);
  assert.equal((await get(`/api/items/${it.id}/preview`, r)).status, 200);
  assert.equal((await doc()).version, 1);
});

test('the write key can do everything and its saves are logged as api; the dashboard token is logged as dashboard', async () => {
  const w = bearer(WRITE);
  assert.equal((await json(await get('/api/me', w))).can_write, true);
  await mkCreator('Api Made', w);
  const c = structuredClone((await doc('api-made')).config); c.timing.max_per_day = 7;
  assert.equal((await post('/api/creators/api-made/save', { config: c, base_version: 1 }, w)).status, 200);
  assert.equal((await post('/api/creators/api-made/toggle', { feature: 'tips', value: false }, w)).status, 200);
  assert.equal((await post('/api/creators/api-made/rollback', { to_version: 1 }, w)).status, 200);
  assert.equal((await post('/api/creators/api-made/apply-template', { template: 'gold', section: 'all' }, w)).status, 200);
  assert.deepEqual((await json(await get('/api/creators/api-made/history'))).history.map(x => x.who), ['api', 'api', 'api', 'api']);
  await mkCreator('Dash Made');
  assert.equal((await json(await get('/api/creators/dash-made/history'))).history[0].who, 'dashboard');
  // a Bearer key does not work on a route for the other header, and the token works with no key set
  assert.equal((await get('/api/me', { authorization: WRITE })).status, 401);
});

test('read-only mode refuses every write with a clear message and still reads', async () => {
  await app.close(); env.cleanup();
  await boot({ readOnly: true });
  store.createCreator({ name: 'Demo Creator', who: 'dashboard' });
  const me = await json(await get('/api/me'));
  assert.deepEqual([me.read_only, me.can_write], [true, false]);
  const c = structuredClone((await doc()).config);
  for (const h of [dash, bearer(WRITE)]) {
    for (const [p, b] of [['/api/creators', { name: 'Zed' }], ['/api/creators/demo-creator/save', { config: c, base_version: 1 }], ['/api/creators/demo-creator/toggle', { feature: 'tips', value: false }], ['/api/creators/demo-creator/rollback', { to_version: 1 }],
      ['/api/creators/demo-creator/apply-template', { template: 'gold', section: 'all' }], ['/api/templates', { name: 'q', from_template: 'gold' }], ['/api/templates/gold/save', { config: c, base_version: 1 }]]) {
      const res = await post(p, b, h);
      assert.equal(res.status, 403, p);
      assert.match((await res.json()).error, /read-only mode/);
    }
  }
  const it = env.item({ creator: 'demo-creator' });
  for (const a of ['approve', 'reject', 'redo', 'update']) assert.equal((await post(`/api/items/${it.id}/${a}`, a === 'update' ? { stars: 5 } : null)).status, 403, a);
  const up = await fetch(`${base}/api/upload?creator=demo-creator&stars=5&style=custom&name=a.jpg`, { method: 'POST', headers: dash, body: JPEG });
  assert.equal(up.status, 403);
  assert.equal(env.media.list().length, 1);
  for (const p of ['/api/creators', '/api/creators/demo-creator/config', '/api/log', '/api/templates', '/api/items']) assert.equal((await get(p)).status, 200, p);
  assert.equal((await post('/api/creators/demo-creator/check', { config: c, base_version: 1 })).status, 200);
  assert.equal((await post('/api/creators/demo-creator/apply-template', { template: 'gold', section: 'all', dry_run: true })).status, 200);
  assert.equal((await doc()).version, 1);
});

test('sales: empty at first, then offers and payments with totals', async () => {
  let s = await json(await get('/api/sales'));
  assert.deepEqual(s.totals, { offers: 0, paid: 0, delivered: 0, payments: 0, stars: 0 });
  assert.deepEqual([s.offers, s.payments, s.by_creator], [[], [], []]);
  const it = env.item({ creator: 'demo-creator', stars: 100, label: 'Pool' });
  const o = (status, stars) => env.db.prepare("INSERT INTO offers (item_id,fan_id,chat_id,connection_id,requested_style,style,stars,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run(it.id, 1, 1, 'c', 'custom', 'custom', stars, status, 5, 5);
  o('sent', 100); const paid = o('delivered', 100); o('paid', 50);
  env.db.prepare("INSERT INTO ledger (charge_id,offer_id,fan_id,stars,currency,created_at) VALUES ('c1',?,1,100,'XTR',6)").run(Number(paid.lastInsertRowid));
  s = await json(await get('/api/sales'));
  assert.deepEqual(s.totals, { offers: 3, paid: 2, delivered: 1, payments: 1, stars: 100 });
  assert.deepEqual(s.by_creator, [{ creator: 'demo-creator', offers: 3, paid: 2, stars: 150 }]);
  assert.deepEqual([s.offers[0].creator, s.offers[0].label, s.offers[0].style], ['demo-creator', 'Pool', 'custom']);
  assert.deepEqual([s.payments[0].creator, s.payments[0].stars], ['demo-creator', 100]);
});

test('settings: shows what is configured, keys only as yes or no', async () => {
  const s = await json(await get('/api/settings'));
  assert.deepEqual([s.read_only, s.api_read_key_set, s.api_write_key_set, s.upload_token_set, s.bot_token_set], [false, true, true, true, false]);
  assert.equal(s.data_dir, env.dir);
  const text = JSON.stringify(s);
  for (const secret of [TOKEN, READ, WRITE]) assert.ok(!text.includes(secret));
  await app.close(); env.cleanup();
  await boot({ apiReadKey: '', apiWriteKey: '', settingsInfo: { botTokenSet: true, host: '127.0.0.1', port: 3100 } });
  const t = await json(await get('/api/settings'));
  assert.deepEqual([t.api_read_key_set, t.api_write_key_set, t.bot_token_set, t.port], [false, false, true, 3100]);
  assert.equal((await get('/api/me', bearer(READ))).status, 401);
});

test('gold in the API is the same as the built-in default', async () => {
  const g = await json(await get('/api/templates/gold/config'));
  assert.deepEqual(g.config.ladder.steps.map(s => s.stars), GOLD.ladder.steps.map(s => s.stars));
});
