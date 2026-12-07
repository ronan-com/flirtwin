import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import { makeEnv } from '../testlib/util.js';
import { startFakeTelegram } from '../testlib/fake-telegram.js';
import { createStore } from '../templates.js';
import { createRuntime } from '../runtime.js';
import { createUploadServer } from '../upload-server.js';
import { loadConfig } from '../config.js';

const ACC = 9001;
const FAN = 555;
const TOKEN = 'test-token-123';
let tg, llm, env, store, runtime, said, answer, updateId, messageId;

const startModel = () => new Promise(resolve => {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    said.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: answer } }] }));
  });
  server.listen(0, '127.0.0.1', () => resolve(server));
});

const boot = () => {
  const cfg = loadConfig({
    V4_DATA_DIR: env.dir, V4_BOT_TOKEN: '4242:TESTTOKEN', V4_TELEGRAM_BASE_URL: tg.url,
    V4_MODEL_API_KEY: 'test', V4_MODEL_BASE_URL: `http://127.0.0.1:${llm.address().port}`,
  });
  return createRuntime({ cfg, db: env.db, media: env.media, store, now: env.clock.now, sleep: env.clock.sleep, random: () => 0 });
};

beforeEach(async () => {
  said = []; answer = 'hey you'; updateId = 1; messageId = 100;
  tg = await startFakeTelegram();
  llm = await startModel();
  env = makeEnv(tg);
  store = createStore(env.db, { now: env.clock.now, mediaCreator: id => env.media.get(id)?.creator ?? null });
  store.createCreator({ name: 'amy', template: 'gold', who: 'dashboard' });
  runtime = boot();
});
afterEach(async () => {
  await tg.close();
  await new Promise(r => llm.close(r));
  env.cleanup();
});

function configure(style = 'custom', change = () => {}) {
  const item = env.item({ style, stars: 199 });
  const doc = store.getConfig('creator', 'amy');
  const config = structuredClone(doc.config);
  Object.assign(config.features, { bot: true, bundle: false, tips: false, followups: false });
  config.ladder.steps = [{ media: [item.id], stars: 199, line: 'for you', card: style }];
  config.timing.first_offer_after = 1;
  change(config);
  store.save('creator', 'amy', { config, base_version: doc.version, who: 'dashboard' });
}
function connect({ listed = true } = {}) {
  runtime.accounts.add({ accountUserId: ACC, creator: 'amy', agreed: true });
  if (listed) runtime.control.setTestMode({ fans: [FAN] });
  return runtime.bot.handleUpdate({ update_id: updateId++, business_connection: { id: 'bc_1', user: { id: ACC }, is_enabled: true, can_reply: true } });
}
const fanSays = text => runtime.bot.handleUpdate({
  update_id: updateId++,
  business_message: { business_connection_id: 'bc_1', message_id: messageId++, date: Math.floor(env.clock.t / 1000), chat: { id: FAN, type: 'private' }, from: { id: FAN }, text },
});
const run = async () => { env.clock.t += 60000; await runtime.bot.tick(); };
const texts = () => tg.calls('sendMessage').map(r => r.fields.text);
const cards = () => [...tg.calls('sendPhoto'), ...tg.calls('sendPaidMedia')];

test('a fan message gets a reply and then the offer, capped in test mode', async () => {
  configure();
  await connect();
  await fanSays('hi');
  await run();
  assert.deepEqual(texts(), ['hey you']);
  assert.equal(tg.calls('sendPhoto').length, 1);
  assert.equal(tg.calls('createInvoiceLink')[0].fields.prices[0].amount, 5);
  assert.equal(tg.calls('sendMessage')[0].fields.business_connection_id, 'bc_1');
  assert.ok(env.clock.sleeps.some(ms => ms >= 19000), 'the card waits for the 20 second gap');
});

test('custom card: payment is delivered after a restart', async () => {
  configure();
  await connect();
  await fanSays('hi');
  await run();
  const invoice = tg.calls('createInvoiceLink')[0].fields;
  await runtime.bot.handleUpdate({
    update_id: updateId++,
    message: { from: { id: FAN }, chat: { id: FAN }, successful_payment: { currency: 'XTR', total_amount: 5, invoice_payload: invoice.payload, telegram_payment_charge_id: 'ch1' } },
  });
  assert.equal(tg.calls('sendPhoto').length, 1, 'not delivered before the restart');
  runtime = boot();
  await runtime.bot.recover();
  await run();
  assert.equal(tg.calls('sendPhoto').length, 2);
  assert.equal(env.db.prepare('SELECT status FROM offers').get().status, 'delivered');
});

test('Telegram card: the locked media is sent and the purchase is recorded', async () => {
  configure('telegram');
  await connect();
  await fanSays('hi');
  await run();
  const sent = tg.calls('sendPaidMedia')[0].fields;
  assert.equal(Number(sent.star_count), 5);
  await runtime.bot.handleUpdate({ update_id: updateId++, purchased_paid_media: { from: { id: FAN }, paid_media_payload: sent.payload } });
  assert.match(env.db.prepare('SELECT status FROM offers').get().status, /paid|delivered/);
});

test('nothing is sent when the fan is not listed, the bot is off or the stop is on', async () => {
  configure();
  await connect({ listed: false });
  await fanSays('hi');
  await run();
  assert.equal(texts().length + cards().length, 0);

  runtime.control.setTestMode({ fans: [FAN] });
  await fanSays('hi again');
  runtime.control.setStop(true);
  await run();
  assert.equal(texts().length + cards().length, 0);
});

test('an account nobody registered is ignored', async () => {
  configure();
  runtime.control.setTestMode({ fans: [FAN] });
  tg.script('getBusinessConnection', { result: { id: 'bc_1', user: { id: ACC }, is_enabled: true, can_reply: true } });
  await fanSays('hi');
  await run();
  assert.equal(texts().length + cards().length, 0);
});

test('under 18: no reply, no offer, and the fan stays blocked', async () => {
  configure();
  await connect();
  await fanSays("i'm 16");
  await run();
  await fanSays('send me a pic');
  await run();
  assert.equal(texts().length + cards().length + said.length, 0);
});

test('asking if it is an AI: honest prompt, no offer, and a denial never leaves', async () => {
  configure();
  await connect();
  answer = "no babe, I'm not a bot";
  await fanSays('are you a bot?');
  await run();
  assert.match(said[0].messages[0].content, /answer honestly/);
  assert.equal(texts().length + cards().length, 0);
  answer = 'yes, I am an AI chat assistant';
  await run();
  assert.deepEqual(texts(), ['yes, I am an AI chat assistant']);
  assert.equal(cards().length, 0);
});

test('the API shows the bot and changes test mode, stop and accounts', async () => {
  const app = createUploadServer({ media: env.media, store, runtime, runPreview() {}, token: TOKEN, tmpDir: path.join(env.dir, 'tmp'), port: 0, apiReadKey: 'read-key-0123456789' });
  const base = `http://127.0.0.1:${(await app.listen()).port}`;
  const call = (p, body, headers = { 'x-v4-token': TOKEN }) => fetch(base + p, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) });
  try {
    assert.equal((await call('/api/bot', undefined, {})).status, 401);
    assert.equal((await call('/api/bot/stop', { on: true }, { authorization: 'Bearer read-key-0123456789' })).status, 403);
    assert.equal((await call('/api/accounts', { account_user_id: ACC, creator: 'amy' })).status, 400);
    assert.equal((await call('/api/accounts', { account_user_id: ACC, creator: 'amy', agreed: true })).status, 200);
    assert.equal((await call('/api/bot/test-mode', { on: false })).status, 400);
    await call('/api/bot/test-mode', { fans: [FAN] });
    const view = await (await call('/api/bot/stop', { on: true })).json();
    assert.equal(view.stopped, true);
    assert.deepEqual(view.test_mode.fans, [FAN]);
    assert.equal(view.accounts[0].creator, 'amy');
    assert.ok(!JSON.stringify(view).includes('TESTTOKEN'));
  } finally {
    await app.close();
  }
});
