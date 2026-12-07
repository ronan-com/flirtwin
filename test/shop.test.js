import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startFakeTelegram } from '../testlib/fake-telegram.js';
import { makeEnv } from '../testlib/util.js';
import { createAccounts } from '../accounts.js';
import { createControl } from '../control.js';
import { createShopServer, checkInitData } from '../shop-server.js';

const TOKEN = '4242:TESTTOKEN';
function initData({ user = 777, start = '900', age = 0, token = TOKEN } = {}) {
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - age), user: JSON.stringify({ id: user }), start_param: start });
  const key = createHmac('sha256', 'WebAppData').update(token).digest();
  p.set('hash', createHmac('sha256', key).update([...p].map(([k, v]) => `${k}=${v}`).sort().join('\n')).digest('hex'));
  return p.toString();
}

let fake, env, server, base, control;
before(async () => {
  fake = await startFakeTelegram();
  env = makeEnv(fake);
  const accounts = createAccounts(env.db);
  accounts.add({ accountUserId: 900, creator: 'amy', agreed: true });
  accounts.onConnection({ id: 'bc_1', user: { id: 900 }, is_enabled: true, rights: { can_reply: true } });
  env.db.prepare('INSERT INTO fans (account_user_id,fan_id,chat_id,created_at) VALUES (900,777,777,1)').run();
  control = createControl(env.db, { dataDir: env.dir });
  control.setTestMode({ fans: [777], price_cap: 5 });
  const a = env.item({ stars: 50 });
  const b = env.item({ stars: 50 });
  const hidden = env.item({ preview: 'made' });
  mkdirSync(path.join(env.dir, 'shop'));
  writeFileSync(path.join(env.dir, 'shop', 'amy.json'), JSON.stringify({ name: 'amy', bundles: [
    { title: 'Set', stars: 40, items: [a.id, b.id] }, { title: 'Unapproved', stars: 3, items: [hidden.id] },
  ] }));
  server = createShopServer({ db: env.db, media: env.media, accounts, control, cards: env.cards, botToken: TOKEN, dataDir: env.dir });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/`;
});
after(async () => { server.close(); await fake.close(); env.cleanup(); });

const post = async (p, body) => {
  const res = await fetch(base + p, { method: 'POST', body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

test('initData must be signed for this bot and fresh', () => {
  assert.equal(checkInitData(initData(), TOKEN).userId, 777);
  assert.equal(checkInitData(initData({ token: '1:OTHER' }), TOKEN), null);
  assert.equal(checkInitData(initData({ age: 90000 }), TOKEN), null);
  assert.equal(checkInitData(initData().replace('777', '778'), TOKEN), null);
});

test('strangers and fans off the test list see nothing', async () => {
  assert.equal((await post('api/bundles', { initData: 'x' })).status, 401);
  assert.equal((await post('api/bundles', { initData: initData({ user: 555 }) })).status, 403);
  assert.equal((await post('api/bundles', { initData: initData({ start: '901' }) })).status, 404);
});

test('the list has capped prices, only approved bundles and signed preview pictures', async () => {
  const r = await post('api/bundles', { initData: initData() });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.bundles.map(b => [b.title, b.stars, b.photos]), [['Set', 5, 2]]);
  assert.deepEqual(r.body.bundles[0].media.map(m => m.video), [false, false]);
  const pic = r.body.bundles[0].cover;
  assert.equal((await fetch(base + pic)).status, 200);
  assert.equal((await fetch(base + pic.replace(/s=\w+/, 's=bad'))).status, 404);
});

test('buy makes one invoice, payment marks it owned and delivers into the chat', async () => {
  const first = await post('api/buy', { initData: initData(), bundle: 0 });
  const again = await post('api/buy', { initData: initData(), bundle: 0 });
  assert.equal(first.body.link, again.body.link);
  const inv = fake.calls('createInvoiceLink');
  assert.equal(inv.length, 1);
  assert.equal(inv[0].fields.business_connection_id, 'bc_1');
  assert.equal(inv[0].fields.prices[0].amount, 5);
  await env.cards.handleSuccessfulPayment({ from: { id: 777 }, successful_payment: {
    currency: 'XTR', total_amount: 5, invoice_payload: inv[0].fields.payload, telegram_payment_charge_id: 'c1' } });
  assert.equal(fake.calls('sendPhoto').length, 2);
  assert.equal(fake.calls('sendPhoto')[0].fields.chat_id, 777);
  assert.deepEqual((await post('api/buy', { initData: initData(), bundle: 0 })).body, { owned: true });
});

test('the emergency stop closes the shop', async () => {
  control.setStop(true);
  assert.equal((await post('api/bundles', { initData: initData() })).status, 503);
  control.setStop(false);
});

test('a second bot can open the shop while the main bot still sells', async () => {
  const opener = '5151:OPENERTOKEN';
  const s = createShopServer({ db: env.db, media: env.media, accounts: createAccounts(env.db), control, cards: env.cards, botToken: TOKEN, openerToken: opener, dataDir: env.dir });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const ask = data => fetch(`http://127.0.0.1:${s.address().port}/api/bundles`, { method: 'POST', body: JSON.stringify({ initData: data }) });
  assert.equal((await ask(initData({ token: opener }))).status, 200);
  assert.equal((await ask(initData())).status, 401);
  s.close();
});

test('the start parameter can name the bundle to open', async () => {
  assert.equal((await post('api/bundles', { initData: initData({ start: '900_0' }) })).body.open, 0);
  assert.equal((await post('api/bundles', { initData: initData() })).body.open, null);
  assert.equal((await post('api/bundles', { initData: initData({ start: '900_x' }) })).status, 404);
});
