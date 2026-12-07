import { test, before, after, beforeEach } from 'node:test';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { startFakeTelegram, apiError, rateLimit } from '../testlib/fake-telegram.js';
import { makeEnv } from '../testlib/util.js';
import { createTelegram } from '../telegram.js';
import { createCards, parsePayload, formatButton, wrapLines } from '../cards.js';
import { businessSend } from '../send.js';

let fake;
let env;
before(async () => { fake = await startFakeTelegram(); });
after(async () => { await fake.close(); });
beforeEach(() => { fake.requests.length = 0; env?.cleanup(); env = makeEnv(fake); });

const T = () => env.target;
const payEvent = (offerId, charge = 'charge1', over = {}, sp = {}) => ({
  update_id: 1,
  message: {
    from: { id: 777 }, chat: { id: 777 },
    successful_payment: { currency: 'XTR', total_amount: 50, invoice_payload: `v4c:${offerId}`, telegram_payment_charge_id: charge, provider_payment_charge_id: 'p' + charge, ...sp },
    ...over,
  },
});
const preEvent = (offerId, over = {}) => ({ id: 'pq1', from: { id: 777 }, currency: 'XTR', total_amount: 50, invoice_payload: `v4c:${offerId}`, ...over });
const offer = id => env.db.prepare('SELECT * FROM offers WHERE id=?').get(id);
const ledger = () => env.db.prepare('SELECT * FROM ledger').all();

test('telegram style sends native paid media with the right fields', async () => {
  const it = env.item({ style: 'telegram', stars: 50 });
  const r = await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.equal(r.ok, true);
  assert.equal(r.style, 'telegram');
  const calls = fake.calls('sendPaidMedia');
  assert.equal(calls.length, 1);
  const f = calls[0].fields;
  assert.equal(f.chat_id, 777);
  assert.equal(f.business_connection_id, 'bc_1');
  assert.equal(f.star_count, 50);
  assert.equal(f.payload, `v4o:${r.offerId}`);
  assert.deepEqual(f.media, [{ type: 'photo', media: 'attach://f0' }]);
  assert.equal(calls[0].files.length, 1);
  assert.equal(offer(r.offerId).status, 'sent');
  assert.ok(offer(r.offerId).message_id);
  assert.equal(fake.calls('sendPhoto').length, 0);
});

test('telegram style video is sent as a video paid media', async () => {
  const it = env.item({ style: 'telegram', type: 'video' });
  await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.deepEqual(fake.calls('sendPaidMedia')[0].fields.media, [{ type: 'video', media: 'attach://f0', supports_streaming: true }]);
});

test('custom style: invoice link, then the approved preview with our own URL button', async () => {
  const it = env.item({ style: 'custom', stars: 50 });
  const r = await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.equal(r.ok, true);
  assert.equal(r.style, 'custom');
  const inv = fake.calls('createInvoiceLink');
  assert.equal(inv.length, 1);
  assert.equal(inv[0].fields.currency, 'XTR');
  assert.equal(inv[0].fields.business_connection_id, 'bc_1');
  assert.equal(inv[0].fields.payload, `v4c:${r.offerId}`);
  assert.ok(Buffer.byteLength(inv[0].fields.payload) <= 128);
  assert.deepEqual(inv[0].fields.prices, [{ label: 'Unlock', amount: 50 }]);
  const photo = fake.calls('sendPhoto');
  assert.equal(photo.length, 1);
  assert.equal(photo[0].fields.business_connection_id, 'bc_1');
  assert.equal(photo[0].files[0].field, 'photo');
  const btn = photo[0].fields.reply_markup.inline_keyboard[0][0];
  assert.equal(btn.text, 'Open it 🔞• ☆50');
  assert.match(btn.url, /^https:\/\/t\.me\/\$fakeinvoice/);
  assert.equal(offer(r.offerId).invoice_link, btn.url);
  assert.equal(fake.calls('sendPaidMedia').length, 0);
});

test('button text is configurable and may not contain dashes', async () => {
  assert.equal(formatButton('Open {stars} now', 5), 'Open 5 now');
  env.cleanup();
  env = makeEnv(fake, { cardOpts: { buttonText: 'Get it for {stars} Stars' } });
  const it = env.item({ style: 'custom', stars: 7 });
  await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.equal(fake.calls('sendPhoto')[0].fields.reply_markup.inline_keyboard[0][0].text, 'Get it for 7 Stars');
  assert.throws(() => createCards({ db: env.db, media: env.media, tg: env.tg, buttonText: 'Unlock — now' }), /dash/);
});

test('the offer row exists, with its payload id, BEFORE Telegram is called', async () => {
  const it = env.item({ style: 'telegram' });
  const seen = [];
  fake.script('sendPaidMedia', rec => {
    const id = Number(String(rec.fields.payload).split(':')[1]);
    seen.push(env.db.prepare('SELECT status, stars, item_id FROM offers WHERE id=?').get(id));
  });
  await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.equal(seen.length, 1);
  assert.deepEqual({ ...seen[0] }, { status: 'created', stars: 50, item_id: it.id });

  const c = env.item({ style: 'custom' });
  const seen2 = [];
  fake.script('createInvoiceLink', rec => { seen2.push(env.db.prepare('SELECT status FROM offers WHERE id=?').get(Number(rec.fields.payload.split(':')[1]))); });
  fake.script('sendPhoto', rec => { seen2.push(env.db.prepare('SELECT status, invoice_link FROM offers ORDER BY id DESC LIMIT 1').get()); });
  await env.cards.sendCard({ itemId: c.id, ...T() });
  assert.equal(seen2[0].status, 'created');
  assert.equal(seen2[1].status, 'created'); // still not marked sent while the photo request is in flight
  assert.equal(seen2[1].invoice_link, fake.requests.find(r => r.method === 'sendPhoto').fields.reply_markup.inline_keyboard[0][0].url);
});

test('custom item without an approved preview falls back to telegram style and says why', async () => {
  for (const preview of ['none', 'made', 'needs_check', 'rejected']) {
    fake.requests.length = 0;
    const it = env.item({ style: 'custom', preview });
    const r = await env.cards.sendCard({ itemId: it.id, ...T() });
    assert.equal(r.style, 'telegram', preview);
    assert.match(r.fallbackReason, /approved preview/);
    assert.equal(fake.calls('sendPaidMedia').length, 1);
    assert.equal(fake.calls('createInvoiceLink').length, 0);
    const o = offer(r.offerId);
    assert.equal(o.requested_style, 'custom');
    assert.equal(o.style, 'telegram');
    assert.ok(o.fallback_reason);
  }
  assert.ok(env.logs.some(l => l.startsWith('fallback:')));
});

test('pre-checkout: accepts a good one and rejects each bad reason', async () => {
  const it = env.item({ stars: 50 });
  const { offerId } = await env.cards.sendCard({ itemId: it.id, ...T() });
  const tele = env.item({ style: 'telegram' });
  const tOffer = (await env.cards.sendCard({ itemId: tele.id, ...T() })).offerId;

  const ok = await env.cards.handleUpdate({ pre_checkout_query: preEvent(offerId) });
  assert.deepEqual(ok, { ok: true, reason: null });
  assert.deepEqual(fake.calls('answerPreCheckoutQuery').at(-1).fields, { pre_checkout_query_id: 'pq1', ok: true });

  const cases = {
    bad_payload: preEvent(offerId, { invoice_payload: 'hello' }),
    bad_payload2: preEvent(offerId, { invoice_payload: `v4o:${tOffer}` }),
    offer_not_found: preEvent(offerId, { invoice_payload: 'v4c:99999' }),
    wrong_currency: preEvent(offerId, { currency: 'USD' }),
    wrong_amount: preEvent(offerId, { total_amount: 49 }),
    wrong_payer: preEvent(offerId, { from: { id: 12 } }),
  };
  for (const [name, q] of Object.entries(cases)) {
    const r = await env.cards.handleUpdate({ pre_checkout_query: q });
    assert.equal(r.ok, false, name);
    assert.equal(r.reason, name.replace(/\d$/, ''), name);
    const sent = fake.calls('answerPreCheckoutQuery').at(-1).fields;
    assert.equal(sent.ok, false);
    assert.ok(sent.error_message && !/[–—]/.test(sent.error_message));
  }
  // already paid
  await env.cards.handleUpdate(payEvent(offerId));
  const r = await env.cards.handleUpdate({ pre_checkout_query: preEvent(offerId) });
  assert.equal(r.reason, 'already_paid');
});

test('payment: ledger row, then clean photo delivered with protect_content, then marked delivered', async () => {
  const it = env.item({ stars: 50 });
  const { offerId } = await env.cards.sendCard({ itemId: it.id, ...T() });
  const out = await env.cards.handleUpdate(payEvent(offerId));
  assert.equal(out.duplicate, false);
  const rows = ledger();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].charge_id, 'charge1');
  assert.equal(rows[0].offer_id, offerId);
  assert.equal(rows[0].anomaly, null);
  const del = fake.calls('sendPhoto')[1];
  assert.equal(del.fields.protect_content, true);
  assert.equal(del.fields.business_connection_id, 'bc_1');
  assert.equal(del.fields.chat_id, 777);
  assert.equal(del.fields.reply_markup, undefined);
  assert.equal(del.files[0].field, 'photo');
  const o = offer(offerId);
  assert.equal(o.status, 'delivered');
  assert.ok(o.paid_at && o.delivered_at);
  assert.equal(env.db.prepare("SELECT status FROM outbox WHERE offer_id=?").get(offerId).status, 'done');
});

test('payment: video items are delivered with sendVideo; protect_content can be turned off', async () => {
  env.cleanup();
  env = makeEnv(fake, { cardOpts: { protectContent: false } });
  const it = env.item({ type: 'video', stars: 50 });
  const { offerId } = await env.cards.sendCard({ itemId: it.id, ...T() });
  await env.cards.handleUpdate(payEvent(offerId));
  const v = fake.calls('sendVideo');
  assert.equal(v.length, 1);
  assert.equal(v[0].fields.protect_content, false);
  assert.equal(offer(offerId).status, 'delivered');
});

test('duplicate payment update does not deliver or record twice', async () => {
  const it = env.item();
  const { offerId } = await env.cards.sendCard({ itemId: it.id, ...T() });
  const a = await env.cards.handleUpdate(payEvent(offerId, 'same'));
  const b = await env.cards.handleUpdate(payEvent(offerId, 'same'));
  const c = await env.cards.handleUpdate(payEvent(offerId, 'same'));
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(c.duplicate, true);
  assert.equal(ledger().length, 1);
  assert.equal(fake.calls('sendPhoto').length, 2); // 1 card + 1 delivery
});

test('concurrent duplicate updates still deliver once', async () => {
  const it = env.item();
  const { offerId } = await env.cards.sendCard({ itemId: it.id, ...T() });
  await Promise.all([env.cards.handleUpdate(payEvent(offerId, 'x')), env.cards.handleUpdate(payEvent(offerId, 'x'))]);
  assert.equal(ledger().length, 1);
  assert.equal(fake.calls('sendPhoto').length, 2);
});

test('a second payment with another charge id for a paid offer is recorded but not delivered again', async () => {
  const it = env.item();
  const { offerId } = await env.cards.sendCard({ itemId: it.id, ...T() });
  await env.cards.handleUpdate(payEvent(offerId, 'c1'));
  const r = await env.cards.handleUpdate(payEvent(offerId, 'c2'));
  assert.equal(r.anomaly, 'already_paid');
  assert.equal(ledger().length, 2);
  assert.equal(fake.calls('sendPhoto').length, 2);
});

test('odd payments are still written to the ledger but never delivered', async () => {
  const it = env.item({ stars: 50 });
  const { offerId } = await env.cards.sendCard({ itemId: it.id, ...T() });
  const cases = [
    ['wrong_amount', payEvent(offerId, 'a1', {}, { total_amount: 10 })],
    ['wrong_currency', payEvent(offerId, 'a2', {}, { currency: 'USD' })],
    ['wrong_payer', payEvent(offerId, 'a3', { from: { id: 5 } })],
    ['offer_not_found', payEvent(99999, 'a4')],
    ['bad_payload', payEvent(1, 'a5', {}, { invoice_payload: 'junk' })],
  ];
  for (const [anomaly, ev] of cases) assert.equal((await env.cards.handleUpdate(ev)).anomaly, anomaly);
  assert.deepEqual(ledger().map(r => r.anomaly), cases.map(c => c[0]));
  assert.equal(offer(offerId).status, 'sent');
  assert.equal(fake.calls('sendPhoto').length, 1);
});

test('crash between ledger and delivery: resumePending finishes it once', async () => {
  env.cleanup();
  env = makeEnv(fake, { cardOpts: { deliverInline: false } });
  const it = env.item();
  const { offerId } = await env.cards.sendCard({ itemId: it.id, ...T() });
  await env.cards.handleUpdate(payEvent(offerId));
  assert.equal(ledger().length, 1);
  assert.equal(offer(offerId).status, 'paid');
  assert.equal(fake.calls('sendPhoto').length, 1); // only the card, "process dies here"
  env.db.close();

  const env2 = makeEnv(fake, { dir: env.dir }); // fresh process over the same sqlite file
  assert.equal(env2.cards.pendingCount(), 1);
  const r = await env2.cards.resumePending();
  assert.equal(r.pending, 0);
  assert.equal(fake.calls('sendPhoto').length, 2);
  assert.equal(env2.db.prepare('SELECT status FROM offers WHERE id=?').get(offerId).status, 'delivered');
  await env2.cards.resumePending();
  assert.equal(fake.calls('sendPhoto').length, 2); // a second boot does not deliver again
  env2.db.close();
});

test('resumePending also repairs a paid offer that has no outbox row', async () => {
  env.cleanup();
  env = makeEnv(fake, { cardOpts: { deliverInline: false } });
  const it = env.item();
  const { offerId } = await env.cards.sendCard({ itemId: it.id, ...T() });
  await env.cards.handleUpdate(payEvent(offerId));
  env.db.prepare('DELETE FROM outbox').run();
  await env.cards.resumePending();
  assert.equal(offer(offerId).status, 'delivered');
});

test('delivery failures are retried with backoff until they work; the ledger never depends on them', async () => {
  const it = env.item();
  const { offerId } = await env.cards.sendCard({ itemId: it.id, ...T() });
  fake.script('sendPhoto', apiError(500, 'Internal'), { status: 502, body: 'bad gateway' }, apiError(400, 'Bad Request: chat not found'));
  await env.cards.handleUpdate(payEvent(offerId));
  assert.equal(ledger().length, 1);
  assert.equal(offer(offerId).status, 'paid');
  assert.equal(env.cards.pendingCount(), 1);
  env.clock.sleeps.length = 0;
  const r = await env.cards.drain();
  assert.equal(r.pending, 0);
  assert.equal(offer(offerId).status, 'delivered');
  assert.equal(fake.calls('sendPhoto').length, 5); // card + 3 failures + success
  const ob = env.db.prepare('SELECT * FROM outbox').get();
  assert.equal(ob.attempts, 3);
  assert.deepEqual(env.clock.sleeps, [1000, 2000, 4000]); // first failure was inline, then three waits
  assert.equal(ledger().length, 1);
});

test('429 waits retry_after and retries; repeated 429 gives up as not sent', async () => {
  const it = env.item({ style: 'telegram' });
  fake.script('sendPaidMedia', rateLimit(3));
  const r = await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.equal(r.ok, true);
  assert.equal(fake.calls('sendPaidMedia').length, 2);
  assert.deepEqual(env.clock.sleeps, [3000]);

  fake.requests.length = 0;
  env.clock.sleeps.length = 0;
  fake.script('sendPaidMedia', rateLimit(1), rateLimit(1), rateLimit(1), rateLimit(1));
  const r2 = await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 'send_failed'); // 429 means Telegram did not process it
  assert.equal(fake.calls('sendPaidMedia').length, 4);
});

test('paid card: timeout or 5xx marks the offer unknown and is NOT resent', async () => {
  env.cleanup();
  env = makeEnv(fake, { tgOpts: { timeoutMs: 150 } });
  const tele = env.item({ style: 'telegram' });
  fake.script('sendPaidMedia', { hang: true });
  const r = await env.cards.sendCard({ itemId: tele.id, ...T() });
  assert.equal(r.status, 'unknown');
  assert.equal(r.ok, false);
  assert.equal(fake.calls('sendPaidMedia').length, 1);
  assert.equal(offer(r.offerId).status, 'unknown');

  fake.script('sendPaidMedia', apiError(502, 'Bad Gateway'));
  const r2 = await env.cards.sendCard({ itemId: tele.id, ...T() });
  assert.equal(r2.status, 'unknown');
  assert.equal(fake.calls('sendPaidMedia').length, 2); // one per call, no hidden retry

  const cust = env.item({ style: 'custom' });
  fake.script('sendPhoto', { hang: true });
  const r3 = await env.cards.sendCard({ itemId: cust.id, ...T() });
  assert.equal(r3.status, 'unknown');
  assert.equal(fake.calls('sendPhoto').length, 1);
  assert.equal(fake.calls('createInvoiceLink').length, 1);

  fake.script('sendPaidMedia', apiError(400, 'Bad Request: nope'));
  assert.equal((await env.cards.sendCard({ itemId: tele.id, ...T() })).status, 'send_failed');
});

test('no send without a business connection', async () => {
  const it = env.item({ style: 'telegram' });
  await assert.rejects(env.cards.sendCard({ itemId: it.id, chatId: 777 }), /business_connection_id/);
  await assert.rejects(env.cards.sendCard({ itemId: it.id, chatId: 777, connectionId: '' }), /business_connection_id/);
  assert.equal(env.db.prepare('SELECT COUNT(*) AS c FROM offers').get().c, 0);
  for (const bad of [undefined, '', null, 5]) {
    assert.throws(() => businessSend(env.tg, 'photo', { chat_id: 1, business_connection_id: bad }), /business_connection_id/);
  }
  assert.throws(() => businessSend(env.tg, 'paid_media', { chat_id: 1 }), /business_connection_id/);
  assert.throws(() => businessSend(env.tg, 'sendMessage', { chat_id: 1, business_connection_id: 'x' }), /Unknown send kind/);
  // the raw client refuses send methods that do not come through send.js
  await assert.rejects(env.tg.call('sendPhoto', { chat_id: 1 }), /only be called through send\.js/);
  await assert.rejects(env.tg.call('sendMessage', { chat_id: 1, text: 'x' }), /only be called through send\.js/);
  assert.equal(fake.requests.length, 0);
});

test('payload helper', () => {
  assert.deepEqual(parsePayload('v4c:12'), { style: 'custom', offerId: 12 });
  assert.deepEqual(parsePayload('v4o:3'), { style: 'telegram', offerId: 3 });
  for (const bad of ['', 'v4x:1', 'v4c:', 'v4c:-1', 'v4c:1;', null, 5]) assert.equal(parsePayload(bad), null);
});

// ---- stored Telegram file ids ----

test('custom card: preview is uploaded once, later cards reuse the stored file id', async () => {
  const it = env.item({ style: 'custom' });
  await env.cards.sendCard({ itemId: it.id, ...T() });
  const first = fake.calls('sendPhoto')[0];
  assert.equal(first.multipart, true);
  assert.equal(first.files.length, 1);
  const stored = env.media.getFileId(it.id, 'preview', '4242');
  assert.match(stored, /^PHOTO\d+$/);

  await env.cards.sendCard({ itemId: it.id, chatId: 888, connectionId: 'bc_2', fanId: 888 });
  const second = fake.calls('sendPhoto')[1];
  assert.equal(second.multipart, false);
  assert.equal(second.files.length, 0);
  assert.equal(second.fields.photo, stored);
  assert.equal(second.fields.chat_id, 888);
  assert.equal(second.fields.reply_markup.inline_keyboard[0][0].text, 'Open it 🔞• ☆50');
});

test('a rejected stored file id falls back to a fresh upload and replaces the id', async () => {
  const it = env.item({ style: 'custom' });
  await env.cards.sendCard({ itemId: it.id, ...T() });
  const old = env.media.getFileId(it.id, 'preview', '4242');
  fake.script('sendPhoto', apiError(400, 'Bad Request: wrong file identifier/HTTP URL specified'));
  const r = await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.equal(r.ok, true);
  const calls = fake.calls('sendPhoto');
  assert.equal(calls.length, 3);
  assert.equal(calls[1].fields.photo, old);
  assert.equal(calls[2].multipart, true);
  assert.equal(calls[2].files.length, 1);
  const fresh = env.media.getFileId(it.id, 'preview', '4242');
  assert.notEqual(fresh, old);
  assert.ok(env.logs.some(l => /was rejected, uploading again/.test(l)));
});

test('an unrelated 400 with a stored id is NOT turned into an upload', async () => {
  const it = env.item({ style: 'custom' });
  await env.cards.sendCard({ itemId: it.id, ...T() });
  fake.script('sendPhoto', apiError(400, 'Bad Request: chat not found'));
  const r = await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.equal(r.status, 'send_failed');
  assert.equal(fake.calls('sendPhoto').length, 2);
});

test('a timeout when sending a stored id is unknown, never re-uploaded', async () => {
  env.cleanup();
  env = makeEnv(fake, { tgOpts: { timeoutMs: 150 } });
  const it = env.item({ style: 'custom' });
  await env.cards.sendCard({ itemId: it.id, ...T() });
  fake.script('sendPhoto', { hang: true });
  const r = await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.equal(r.status, 'unknown');
  assert.equal(fake.calls('sendPhoto').length, 2);
});

test('clean delivery stores a file id; the next delivery and a telegram style card reuse it', async () => {
  const it = env.item({ style: 'custom' });
  const o1 = (await env.cards.sendCard({ itemId: it.id, ...T() })).offerId;
  await env.cards.handleUpdate(payEvent(o1, 'k1'));
  const stored = env.media.getFileId(it.id, 'clean', '4242');
  assert.match(stored, /^PHOTO\d+$/);

  const o2 = (await env.cards.sendCard({ itemId: it.id, ...T() })).offerId;
  await env.cards.handleUpdate(payEvent(o2, 'k2'));
  const deliveries = fake.calls('sendPhoto').filter(c => !c.fields.reply_markup);
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[1].multipart, false);
  assert.equal(deliveries[1].fields.photo, stored);
  assert.equal(deliveries[1].fields.protect_content, true);

  env.media.update(it.id, { cardStyle: 'telegram' });
  await env.cards.sendCard({ itemId: it.id, ...T() });
  const paid = fake.calls('sendPaidMedia')[0];
  assert.equal(paid.multipart, false);
  assert.deepEqual(paid.fields.media, [{ type: 'photo', media: stored }]);
});

test('telegram card stores a file id when Telegram returns one, and none when it does not', async () => {
  const it = env.item({ style: 'telegram' });
  await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.match(env.media.getFileId(it.id, 'clean', '4242'), /^PAID\d+$/);

  const it2 = env.item({ style: 'telegram' });
  fake.script('sendPaidMedia', { result: { message_id: 5, paid_media: { star_count: 5, paid_media: [{ type: 'preview', width: 1, height: 1 }] } } });
  await env.cards.sendCard({ itemId: it2.id, ...T() });
  assert.equal(env.media.getFileId(it2.id, 'clean', '4242'), null);
});

test('file ids are per bot, and a new preview drops the stored preview id', async () => {
  const it = env.item({ style: 'custom' });
  await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.ok(env.media.getFileId(it.id, 'preview', '4242'));
  assert.equal(env.media.getFileId(it.id, 'preview', '999'), null);

  const tg2 = createTelegram({ token: '999:OTHER', baseUrl: fake.url, sleep: env.clock.sleep });
  const cards2 = createCards({ db: env.db, media: env.media, tg: tg2, now: env.clock.now, sleep: env.clock.sleep });
  await cards2.sendCard({ itemId: it.id, ...T() });
  const last = fake.calls('sendPhoto').at(-1);
  assert.equal(last.multipart, true); // other bot: uploaded, not a foreign id
  assert.equal(last.token, 'bot999:OTHER');
  assert.ok(env.media.getFileId(it.id, 'preview', '999'));

  const pv = env.media.previewTarget(it.id, 9);
  (await import('node:fs')).writeFileSync(pv, Buffer.from([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  env.media.setPreview(it.id, { previewPath: pv, status: 'made', redo: true });
  assert.equal(env.media.getFileId(it.id, 'preview', '4242'), null);
  assert.equal(env.media.getFileId(it.id, 'preview', '999'), null);
});

const button = call => call.fields.reply_markup.inline_keyboard[0][0];

test('buttons: cycle takes turns per fan, or one is picked, each with its colour', async () => {
  const it = env.item({ style: 'custom', stars: 50 });
  for (let n = 0; n < 3; n++) await env.cards.sendCard({ itemId: it.id, ...T() });
  assert.deepEqual(fake.calls('sendPhoto').map(c => [button(c).text, button(c).style]), [
    ['Open it 🔞• ☆50', 'primary'], ['Unlock now 🔓• ☆50', 'danger'], ['Open it 🔞• ☆50', 'primary'],
  ]);
  fake.requests.length = 0;
  await env.cards.sendCard({ itemId: it.id, ...T(), button: 'unlock' });
  await env.cards.sendCard({ itemId: it.id, ...T(), button: 'unlock' });
  await env.cards.sendCard({ itemId: it.id, ...T(), button: 'open' });
  assert.deepEqual(fake.calls('sendPhoto').map(c => button(c).style), ['danger', 'danger', 'primary']);
});

test('caption: bold line, the shop link right under it, short lines', async () => {
  const it = env.item({ style: 'custom' });
  await env.cards.sendCard({ itemId: it.id, ...T(), caption: 'for u <3 🙈', shopLink: 'https://t.me/some_shop_bot?startapp=1&mode=compact' });
  await env.cards.sendCard({ itemId: it.id, ...T() });
  const [full, bare] = fake.calls('sendPhoto').map(c => c.fields);
  assert.equal(full.parse_mode, 'HTML');
  assert.equal(full.caption.replace(/\r/g, ''),
    '<b>for u &lt;3 🙈</b>\n<a href="https://t.me/some_shop_bot?startapp=1&amp;mode=compact">vip\u00a0app\u00a0&gt;</a>');
  assert.equal(bare.caption, undefined);
});

test('a video with a moving preview goes out as a video, and reuses its file id', async () => {
  const it = env.item({ style: 'custom', type: 'video' });
  writeFileSync(env.media.abs(env.media.get(it.id).preview_path.replace(/\.jpg$/, '.mp4')), 'clip');
  await env.cards.sendCard({ itemId: it.id, ...T() });
  await env.cards.sendCard({ itemId: it.id, ...T() });
  const [first, second] = fake.calls('sendVideo');
  assert.equal(first.files[0].field, 'video');
  assert.deepEqual([first.fields.width, first.fields.height, first.fields.duration].map(Number), [1024, 1280, 3]);
  assert.match(second.fields.video, /^VIDEO\d+$/);
  assert.equal(fake.calls('sendPhoto').length, 0);
});

test('caption lines stay narrower than the picture, so a card is never stretched', () => {
  const long = 'new set just landed and u get it first, dont tell anyone 💜';
  const wrapped = wrapLines(long);
  assert.equal(wrapped.replaceAll('\n', ' '), long);
  assert.ok(wrapped.split('\n').every(l => [...l].length <= 24), wrapped);
  assert.equal(wrapLines('hi 🙈'), 'hi 🙈');
});

test('a bundle goes out as one picture made from every approved preview', async () => {
  const made = [];
  env.cleanup();
  env = makeEnv(fake, { cardOpts: { makeBundle: async ({ inputs, output }) => { made.push(inputs.length); writeFileSync(output, 'card'); return true; } } });
  const ids = [env.item({ style: 'custom' }).id, env.item({ style: 'custom' }).id];
  const a = await env.cards.sendCard({ itemIds: ids, ...T() });
  const b = await env.cards.sendCard({ itemIds: ids, ...T() });
  assert.deepEqual([a.style, b.style], ['custom', 'custom']);
  assert.deepEqual(made, [2]); // made once, then reused
  const calls = fake.calls('sendPhoto');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].files.length, 1);
  assert.equal(env.media.getFileId(ids[0], 'preview', '4242'), null); // never stored as one item's own preview
});

test('a bundle with no picture or an unapproved item falls back to telegram style', async () => {
  const ids = [env.item({ style: 'custom' }).id, env.item({ style: 'custom' }).id];
  const none = await env.cards.sendCard({ itemIds: ids, ...T() }); // no maker
  assert.equal(none.style, 'telegram');
  assert.match(none.fallbackReason, /bundle picture/);
  env.media.reject(ids[1]);
  const bad = await env.cards.sendCard({ itemIds: ids, ...T() });
  assert.match(bad.fallbackReason, /approved preview/);
});
