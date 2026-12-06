// Paid cards for Business chats: two styles, payments, delivery outbox.
//   telegram: native paid media (payload v4o:<offer_id>)
//   custom:   our approved preview photo + inline URL button to a Stars invoice link (payload v4c:<offer_id>)
// Money state (ledger) is written in one transaction and never depends on a send succeeding.
import { existsSync } from 'node:fs';
import { tx } from './db.js';
import { businessSend } from './send.js';
import { TelegramError } from './telegram.js';

const DASH = /[\u2013\u2014]/;
export const PAYLOAD_RE = /^v4([oc]):(\d{1,15})$/;
const FILE_ID_REJECTED = /wrong (remote )?file identifier|file identifier|file_id|failed to get http url|wrong type of the web page/i;

export function parsePayload(p) {
  const m = typeof p === 'string' ? PAYLOAD_RE.exec(p) : null;
  return m ? { style: m[1] === 'o' ? 'telegram' : 'custom', offerId: Number(m[2]) } : null;
}
export function formatButton(template, stars) {
  return String(template).replaceAll('{stars}', String(stars));
}
const backoff = attempts => Math.min(300000, 1000 * 2 ** Math.max(0, attempts - 1));

function extractFileId(kind, result) {
  if (kind === 'photo') return result?.photo?.at?.(-1)?.file_id ?? null;
  if (kind === 'video') return result?.video?.file_id ?? null;
  const pm = result?.paid_media?.paid_media?.[0];
  return pm?.photo?.at?.(-1)?.file_id ?? pm?.video?.file_id ?? null;
}

export function createCards({
  db, media, tg, now = () => Date.now(),
  sleep = ms => new Promise(r => setTimeout(r, ms)), log = () => {},
  buttonText = 'Unlock for {stars} Stars', protectContent = true, deliverInline = true,
}) {
  if (DASH.test(buttonText)) throw new Error('Button text must not contain dashes');
  const inflight = new Set();
  const offer = id => db.prepare('SELECT * FROM offers WHERE id=?').get(id);
  const setOffer = (id, f) => {
    const keys = Object.keys(f);
    db.prepare(`UPDATE offers SET ${keys.map(k => `${k}=?`).join(',')}, updated_at=? WHERE id=?`).run(...keys.map(k => f[k]), now(), id);
  };

  // Send one media file, using the stored Telegram file id when there is one.
  // build(fileRef) -> { fields, files }. fileRef is a file id string, or null for a fresh upload.
  async function sendMedia(kind, item, which, build) {
    const cached = media.getFileId(item.id, which, tg.botId);
    if (cached) {
      try {
        return await businessSend(tg, kind, build(cached).fields, []);
      } catch (e) {
        // 400 = Telegram refused before doing anything, so a fresh upload cannot double-send.
        if (e instanceof TelegramError && e.kind === 'api' && e.code === 400 && FILE_ID_REJECTED.test(e.description)) {
          log(`stored file id for item ${item.id} (${which}) was rejected, uploading again`);
          media.dropFileId(item.id, which, tg.botId);
        } else throw e;
      }
    }
    const { fields, files } = build(null);
    const result = await businessSend(tg, kind, fields, files);
    const fid = extractFileId(kind, result);
    if (fid) media.setFileId(item.id, which, tg.botId, fid);
    return result;
  }

  async function sendPaid(o, item) {
    const file = media.abs(item.clean_path);
    return sendMedia('paid_media', item, 'clean', ref => ({
      fields: {
        chat_id: o.chat_id, business_connection_id: o.connection_id, star_count: o.stars, payload: `v4o:${o.id}`,
        media: [{ type: item.type, media: ref ?? 'attach://f0', ...(item.type === 'video' ? { supports_streaming: true } : {}) }],
      },
      files: ref ? [] : [{ field: 'f0', path: file }],
    }));
  }

  async function createLink(o, item) {
    const payload = `v4c:${o.id}`;
    if (Buffer.byteLength(payload) > 128) throw new Error('Invoice payload too long');
    const link = await tg.call('createInvoiceLink', {
      business_connection_id: o.connection_id,
      title: item.label || 'Unlock', description: `Unlock this ${item.type}`,
      payload, currency: 'XTR', prices: [{ label: 'Unlock', amount: o.stars }],
    });
    if (typeof link !== 'string' || !link) throw new Error('createInvoiceLink returned no link');
    return link;
  }

  async function sendCustom(o, item, link, caption) {
    const file = media.abs(item.preview_path);
    return sendMedia('photo', item, 'preview', ref => ({
      fields: {
        chat_id: o.chat_id, business_connection_id: o.connection_id,
        ...(ref ? { photo: ref } : {}), ...(caption ? { caption } : {}),
        reply_markup: { inline_keyboard: [[{ text: formatButton(buttonText, o.stars), url: link }]] },
      },
      files: ref ? [] : [{ field: 'photo', path: file }],
    }));
  }

  // The one entry point. Records the offer BEFORE anything is sent.
  async function sendCard({ itemId, chatId, connectionId, fanId = chatId, caption }) {
    if (typeof connectionId !== 'string' || !connectionId) throw new Error('business_connection_id is required');
    const item = media.get(itemId);
    if (!item) throw new Error(`Item ${itemId} not found`);
    let style = item.card_style;
    let fallback = null;
    if (style === 'custom' && !(item.preview_status === 'approved' && item.preview_path && existsSync(media.abs(item.preview_path)))) {
      fallback = `custom card needs an approved preview (item ${item.id} is "${item.preview_status}"), sent as telegram style`;
      log(`fallback: ${fallback}`);
      style = 'telegram';
    }
    const t = now();
    const id = Number(db.prepare(
      `INSERT INTO offers (item_id,fan_id,chat_id,connection_id,requested_style,style,fallback_reason,stars,status,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,'created',?,?)`,
    ).run(item.id, fanId, chatId, connectionId, item.card_style, style, fallback, item.stars, t, t).lastInsertRowid);
    const o = offer(id);
    let stage = 'link';
    try {
      let result;
      if (style === 'telegram') {
        stage = 'send';
        result = await sendPaid(o, item);
      } else {
        const link = await createLink(o, item);
        setOffer(id, { invoice_link: link });
        stage = 'send';
        result = await sendCustom(o, item, link, caption);
      }
      setOffer(id, { status: 'sent', message_id: result?.message_id ?? null, sent_at: now() });
      return { ok: true, offerId: id, style, status: 'sent', fallbackReason: fallback, messageId: result?.message_id ?? null };
    } catch (e) {
      // Timeout / 5xx / network on the send itself: it may have gone out. Never resend blindly.
      const unknown = stage === 'send' && e instanceof TelegramError && e.ambiguous;
      const status = unknown ? 'unknown' : 'send_failed';
      setOffer(id, { status, error: String(e.message).slice(0, 300) });
      log(`offer ${id} ${status}: ${e.message}`);
      return { ok: false, offerId: id, style, status, fallbackReason: fallback, error: e.message };
    }
  }

  // ---- payments (custom style) ----

  function checkPreCheckout(q) {
    const p = parsePayload(q?.invoice_payload);
    if (!p || p.style !== 'custom') return 'bad_payload';
    const o = offer(p.offerId);
    if (!o) return 'offer_not_found';
    if (o.status === 'paid' || o.status === 'delivered') return 'already_paid';
    if (q.currency !== 'XTR') return 'wrong_currency';
    if (q.total_amount !== o.stars) return 'wrong_amount';
    if (q.from?.id !== o.fan_id) return 'wrong_payer';
    return null;
  }
  const FAN_TEXT = {
    bad_payload: 'This purchase link is not valid.', offer_not_found: 'This offer no longer exists.',
    already_paid: 'This was already unlocked.', wrong_currency: 'Only Telegram Stars can be used here.',
    wrong_amount: 'The price changed. Please open the latest card.', wrong_payer: 'This card was sent to someone else.',
  };
  async function handlePreCheckout(q) {
    const reason = checkPreCheckout(q);
    await tg.call('answerPreCheckoutQuery', reason
      ? { pre_checkout_query_id: q.id, ok: false, error_message: FAN_TEXT[reason] }
      : { pre_checkout_query_id: q.id, ok: true });
    if (reason) log(`pre_checkout rejected: ${reason}`);
    return { ok: !reason, reason };
  }

  async function handleSuccessfulPayment(msg) {
    const sp = msg?.successful_payment;
    if (!sp?.telegram_payment_charge_id) throw new Error('successful_payment without a charge id');
    const p = parsePayload(sp.invoice_payload);
    const o = p ? offer(p.offerId) : null;
    let anomaly = null;
    if (!p || p.style !== 'custom') anomaly = 'bad_payload';
    else if (!o) anomaly = 'offer_not_found';
    else if (sp.currency !== 'XTR') anomaly = 'wrong_currency';
    else if (sp.total_amount !== o.stars) anomaly = 'wrong_amount';
    else if (msg.from?.id !== o.fan_id) anomaly = 'wrong_payer';
    else if (o.status === 'paid' || o.status === 'delivered') anomaly = 'already_paid';

    const out = tx(db, () => {
      const ins = db.prepare(
        `INSERT OR IGNORE INTO ledger (charge_id,provider_charge_id,offer_id,fan_id,stars,currency,payload,anomaly,created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run(sp.telegram_payment_charge_id, sp.provider_payment_charge_id ?? null, o?.id ?? null, msg.from?.id ?? null,
        sp.total_amount ?? null, sp.currency ?? null, sp.invoice_payload ?? null, anomaly, now());
      if (!ins.changes) return { duplicate: true, anomaly: null, offerId: o?.id ?? null };
      if (!anomaly) {
        setOffer(o.id, { status: 'paid', paid_at: now() });
        db.prepare("INSERT OR IGNORE INTO outbox (offer_id,status,next_attempt_at,created_at) VALUES (?,'pending',?,?)").run(o.id, now(), now());
      }
      return { duplicate: false, anomaly, offerId: o?.id ?? null };
    });
    if (out.anomaly) log(`payment ${sp.telegram_payment_charge_id} recorded with anomaly ${out.anomaly}`);
    if (!out.duplicate && !out.anomaly && deliverInline) await processDue();
    return out;
  }

  async function handleUpdate(update) {
    if (update?.pre_checkout_query) return handlePreCheckout(update.pre_checkout_query);
    if (update?.message?.successful_payment) return handleSuccessfulPayment(update.message);
    return null;
  }

  // ---- delivery outbox ----

  async function deliver(row) {
    const o = offer(row.offer_id);
    const item = media.get(o.item_id);
    const file = media.abs(item.clean_path);
    return sendMedia(item.type, item, 'clean', ref => ({
      fields: {
        chat_id: o.chat_id, business_connection_id: o.connection_id, protect_content: protectContent,
        ...(ref ? { [item.type]: ref } : {}),
        ...(item.type === 'video' ? { supports_streaming: true } : {}),
      },
      files: ref ? [] : [{ field: item.type, path: file }],
    }));
  }

  async function attempt(row) {
    try {
      await deliver(row);
    } catch (e) {
      const attempts = row.attempts + 1;
      db.prepare('UPDATE outbox SET attempts=?, next_attempt_at=?, last_error=? WHERE id=?')
        .run(attempts, now() + backoff(attempts), String(e.message).slice(0, 300), row.id);
      log(`delivery for offer ${row.offer_id} failed (attempt ${attempts}): ${e.message}`);
      return false;
    }
    tx(db, () => {
      db.prepare("UPDATE outbox SET status='done', done_at=?, last_error=NULL WHERE id=?").run(now(), row.id);
      setOffer(row.offer_id, { status: 'delivered', delivered_at: now() });
    });
    return true;
  }

  // Try every due outbox row once. Returns how many were delivered.
  async function processDue() {
    const rows = db.prepare("SELECT * FROM outbox WHERE status='pending' AND next_attempt_at<=? ORDER BY id").all(now());
    let delivered = 0;
    for (const row of rows) {
      if (inflight.has(row.id)) continue;
      inflight.add(row.id);
      try {
        const fresh = db.prepare('SELECT * FROM outbox WHERE id=?').get(row.id);
        if (fresh.status === 'pending' && (await attempt(fresh))) delivered++;
      } finally { inflight.delete(row.id); }
    }
    return delivered;
  }

  function ensureOutbox() {
    db.prepare("INSERT OR IGNORE INTO outbox (offer_id,status,next_attempt_at,created_at) SELECT id,'pending',?,? FROM offers WHERE status='paid'").run(now(), now());
  }
  const pendingCount = () => db.prepare("SELECT COUNT(*) AS c FROM outbox WHERE status='pending'").get().c;

  // Keep trying (with backoff) until nothing is pending, or maxRounds is used up.
  async function drain({ maxRounds = Infinity } = {}) {
    ensureOutbox();
    for (let round = 0; round < maxRounds; round++) {
      await processDue();
      const next = db.prepare("SELECT MIN(next_attempt_at) AS m, COUNT(*) AS c FROM outbox WHERE status='pending'").get();
      if (!next.c) return { pending: 0 };
      await sleep(Math.max(next.m - now(), 10));
    }
    return { pending: pendingCount() };
  }

  // Call at boot: finishes every paid-but-undelivered offer.
  const resumePending = opts => drain(opts);

  // Runtime helper: keeps retrying in the background. Returns a stop function.
  function startOutboxTimer(intervalMs = 5000) {
    const h = setInterval(() => { processDue().catch(e => log(`outbox timer: ${e.message}`)); }, intervalMs);
    h.unref?.();
    return () => clearInterval(h);
  }

  return { sendCard, handleUpdate, handlePreCheckout, handleSuccessfulPayment, processDue, drain, resumePending, startOutboxTimer, pendingCount };
}
