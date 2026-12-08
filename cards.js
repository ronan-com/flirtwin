// Paid cards for Business chats: two styles, invoices (tips, message packs), payments, refunds, delivery outbox.
//   telegram: native paid media (payload v4o:<offer_id>), Telegram unlocks it itself
//   custom:   our approved preview photo + inline URL button to a Stars invoice link (payload v4c:<offer_id>)
//   tip:      invoice link, payload v4t:<invoice_id>      pack of messages: payload v4p:<invoice_id>
// Money state (ledger) is written in one transaction and never depends on a send succeeding.
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { tx } from './db.js';
import { businessSend, SendBlocked } from './send.js';
import { TelegramError } from './telegram.js';

const DASH = /[\u2013\u2014]/;
export const PAYLOAD_RE = /^v4([octp]):(\d{1,15})$/;
const STYLE_OF = { o: 'telegram', c: 'custom', t: 'tip', p: 'credits' };
const FILE_ID_REJECTED = /wrong (remote )?file identifier|file identifier|file_id|failed to get http url|wrong type of the web page/i;
const PAID = ['paid', 'delivered', 'refunded'];

export class CardError extends Error {
  constructor(status, message) { super(message); this.name = 'CardError'; this.status = status; }
}

export function parsePayload(p) {
  const m = typeof p === 'string' ? PAYLOAD_RE.exec(p) : null;
  if (!m) return null;
  const style = STYLE_OF[m[1]];
  return style === 'telegram' || style === 'custom' ? { style, offerId: Number(m[2]) } : { style, invoiceId: Number(m[2]) };
}
export function formatButton(template, stars) {
  return String(template).replaceAll('{stars}', String(stars));
}
// The two buttons a custom card can carry.
export const BUTTONS = {
  open: { text: 'Open it 🔞• ☆{stars}', style: 'primary' },
  unlock: { text: 'Unlock now 🔓• ☆{stars}', style: 'danger' },
};
// No break spaces, so the ">" can never drop to a line of its own.
const SHOP_WORDS = 'vip\u00a0app\u00a0>';

// Telegram on iPhone widens a card when a caption line is wider than the picture (and widens videos
// further than photos). Short lines keep every card at the picture's own size.
const LINE_MAX = 24; // an emoji counts as two
const widthOf = t => [...t].reduce((n, c) => n + (c.codePointAt(0) > 0x2000 ? 2 : 1), 0);
export function wrapLines(text, max = LINE_MAX) {
  return String(text).split('\n').map(line => {
    const out = [];
    for (const word of line.split(' ')) {
      const last = out.length - 1;
      if (last >= 0 && widthOf(`${out[last]} ${word}`) <= max) out[last] += ` ${word}`;
      else out.push(word);
    }
    return out.join('\n');
  }).join('\n');
}

// Bold line, then the catalogue link right under it. HTML, not entity offsets: an upload turns line
// breaks into two characters, which would shift an offset.
const html = t => t.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
export function cardCaption(line, shopLink) {
  const parts = [];
  if (line) parts.push(`<b>${html(wrapLines(line))}</b>`);
  if (shopLink) parts.push(`<a href="${html(shopLink)}">${html(SHOP_WORDS)}</a>`);
  return parts.length ? { caption: parts.join('\n'), parse_mode: 'HTML' } : {};
}

const backoff = attempts => Math.min(300000, 1000 * 2 ** Math.max(0, attempts - 1));

function extractFileId(kind, result) {
  if (kind === 'photo') return result?.photo?.at?.(-1)?.file_id ?? null;
  if (kind === 'video') return result?.video?.file_id ?? null;
  return null;
}
const paidFileId = pm => pm?.photo?.at?.(-1)?.file_id ?? pm?.video?.file_id ?? null;
const fileIdRejected = e => e instanceof TelegramError && e.kind === 'api' && e.code === 400 && FILE_ID_REJECTED.test(e.description);

export function createCards({
  db, media, tg, now = () => Date.now(),
  sleep = ms => new Promise(r => setTimeout(r, ms)), log = () => {},
  buttonText = '', protectContent = true, deliverInline = true,
  maxAttempts = 12,
  connectionFor = row => row.connection_id, // the live connection id for a stored offer, or null
  canSell = () => true, // may this stored offer or invoice still be paid
  onPurchase = () => {},
  makeBundle = null, // ({ inputs, output }) => made: one picture or clip for a bundle card
}) {
  if (DASH.test(buttonText)) throw new Error('Button text must not contain dashes');
  const inflight = new Set();
  const refunding = new Set();
  const offer = id => db.prepare('SELECT * FROM offers WHERE id=?').get(id);
  const invoice = id => db.prepare('SELECT * FROM invoices WHERE id=?').get(id);
  const setOffer = (id, f) => {
    const keys = Object.keys(f);
    db.prepare(`UPDATE offers SET ${keys.map(k => `${k}=?`).join(',')}, updated_at=? WHERE id=?`).run(...keys.map(k => f[k]), now(), id);
  };
  // Items of an offer, in order, with delivery progress. Offers made before multi item support have one.
  const offerItems = o => {
    const rows = db.prepare('SELECT * FROM offer_items WHERE offer_id=? ORDER BY pos').all(o.id);
    return rows.length ? rows : [{ offer_id: o.id, pos: null, item_id: o.item_id, delivered_at: null }];
  };

  // Send one media file, using the stored Telegram file id when there is one.
  // build(fileRef) -> { fields, files }. fileRef is a file id string, or null for a fresh upload.
  async function sendMedia(kind, item, which, build, opts) {
    const cached = media.getFileId(item.id, which, tg.botId);
    if (cached) {
      try {
        return await businessSend(tg, kind, build(cached).fields, [], opts);
      } catch (e) {
        // 400 = Telegram refused before doing anything, so a fresh upload cannot double-send.
        if (!fileIdRejected(e)) throw e;
        log(`stored file id for item ${item.id} (${which}) was rejected, uploading again`);
        media.dropFileId(item.id, which, tg.botId);
      }
    }
    const { fields, files } = build(null);
    const result = await businessSend(tg, kind, fields, files, opts);
    const fid = extractFileId(kind, result);
    if (fid) media.setFileId(item.id, which, tg.botId, fid);
    return result;
  }

  // Native paid media, one to ten items in one message.
  async function sendPaid(o, items, caption, opts) {
    const attempt = async useCache => {
      const files = [];
      let cached = 0;
      const list = items.map((item, i) => {
        const ref = useCache ? media.getFileId(item.id, 'clean', tg.botId) : null;
        if (ref) cached++;
        else files.push({ field: `f${i}`, path: media.abs(item.clean_path) });
        return { type: item.type, media: ref ?? `attach://f${i}`, ...(item.type === 'video' ? { supports_streaming: true } : {}) };
      });
      try {
        const result = await businessSend(tg, 'paid_media', {
          chat_id: o.chat_id, business_connection_id: o.connection_id, star_count: o.stars, payload: `v4o:${o.id}`,
          media: list, ...(caption ? { caption } : {}),
        }, files, opts);
        items.forEach((item, i) => {
          const fid = paidFileId(result?.paid_media?.paid_media?.[i]);
          if (fid && !media.getFileId(item.id, 'clean', tg.botId)) media.setFileId(item.id, 'clean', tg.botId, fid);
        });
        return result;
      } catch (e) {
        if (!(cached && fileIdRejected(e))) throw e;
        log(`stored file id for offer ${o.id} was rejected, uploading again`);
        items.forEach(item => media.dropFileId(item.id, 'clean', tg.botId));
        return attempt(false);
      }
    };
    return attempt(true);
  }

  async function invoiceLink({ connectionId, title, description, payload, stars }) {
    if (Buffer.byteLength(payload) > 128) throw new Error('Invoice payload too long');
    const link = await tg.call('createInvoiceLink', {
      business_connection_id: connectionId, title, description,
      payload, currency: 'XTR', prices: [{ label: title.slice(0, 32), amount: stars }],
    });
    if (typeof link !== 'string' || !link) throw new Error('createInvoiceLink returned no link');
    return link;
  }

  async function createLink(o, items) {
    const payload = `v4c:${o.id}`;
    if (Buffer.byteLength(payload) > 128) throw new Error('Invoice payload too long');
    const link = await tg.call('createInvoiceLink', {
      business_connection_id: o.connection_id,
      title: items[0].label || 'Unlock', description: items.length > 1 ? `Unlock these ${items.length} items` : `Unlock this ${items[0].type}`,
      payload, currency: 'XTR', prices: [{ label: 'Unlock', amount: o.stars }],
    });
    if (typeof link !== 'string' || !link) throw new Error('createInvoiceLink returned no link');
    return link;
  }

  // 'open' or 'unlock' as chosen; 'cycle' takes turns with every custom card this fan got.
  function pickButton(choice, accountUserId, fanId) {
    if (BUTTONS[choice]) return BUTTONS[choice];
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM offers WHERE fan_id=? AND account_user_id IS ?
      AND style='custom' AND kind<>'shop' AND status NOT IN ('send_failed','replaced')`).get(fanId, accountUserId);
    return n % 2 ? BUTTONS.unlock : BUTTONS.open;
  }

  // One picture for a whole bundle, moving when it holds a video. Made once, then reused. null = could not.
  async function bundleCover(items) {
    if (!makeBundle) return null;
    const inputs = items.map(it => media.clipPath(it) ?? media.abs(it.preview_path));
    const kind = inputs.some(p => p.endsWith('.mp4')) ? 'video' : 'photo';
    const name = createHash('sha1').update(inputs.map(p => path.basename(p)).join('|')).digest('hex').slice(0, 16);
    const file = path.join(path.dirname(media.abs(items[0].preview_path)), `bundle-${name}.${kind === 'video' ? 'mp4' : 'jpg'}`);
    if (!existsSync(file) && !(await makeBundle({ inputs, output: file }))) return null;
    return { kind, file };
  }

  async function sendCustom(o, item, link, caption, { button, shopLink, cover, ...opts }) {
    const clip = cover ? null : media.clipPath(item);
    const kind = cover?.kind ?? (clip ? 'video' : 'photo');
    // A button text set by the owner (V4_BUTTON_TEXT) wins over the two built in buttons.
    const key = buttonText
      ? { text: formatButton(buttonText, o.stars), url: link }
      : { text: formatButton(button.text, o.stars), style: button.style, url: link };
    const build = ref => ({
      fields: {
        chat_id: o.chat_id, business_connection_id: o.connection_id,
        ...(ref ? { [kind]: ref } : {}), ...cardCaption(caption, shopLink),
        ...(kind === 'video' ? { width: 1024, height: 1280, duration: 3, supports_streaming: true } : {}),
        reply_markup: { inline_keyboard: [[key]] },
      },
      files: ref ? [] : [{ field: kind, path: cover?.file ?? clip ?? media.abs(item.preview_path) }],
    });
    // A bundle picture belongs to no single item, so no stored file id for it.
    if (cover) { const { fields, files } = build(null); return businessSend(tg, kind, fields, files, opts); }
    return sendMedia(kind, item, 'preview', build, opts);
  }

  // The one entry point for locked media. Records the offer BEFORE anything is sent.
  async function sendCard({
    itemId, itemIds, chatId, connectionId, fanId = chatId, caption, stars, cardStyle,
    kind = 'manual', step = null, why = null, configVersion = null, accountUserId = null, guard,
    button = 'cycle', shopLink = null,
  }) {
    if (typeof connectionId !== 'string' || !connectionId) throw new Error('business_connection_id is required');
    const ids = itemIds ?? [itemId];
    if (!ids.length || ids.length > 10) throw new Error('An offer needs 1 to 10 items');
    const items = ids.map(id => {
      const it = media.get(id);
      if (!it) throw new Error(`Item ${id} not found`);
      return it;
    });
    const price = stars ?? items[0].stars;
    if (!Number.isInteger(price) || price < 1 || price > 25000) throw new Error('Price must be from 1 to 25000 Stars');
    const requested = cardStyle ?? items[0].card_style;
    const item = items[0];
    let style = requested;
    let fallback = null;
    let cover = null;
    if (style === 'custom') {
      const bad = items.find(it => !(it.preview_status === 'approved' && it.preview_path && existsSync(media.abs(it.preview_path))));
      if (bad) fallback = `custom card needs an approved preview (item ${bad.id} is "${bad.preview_status}"), sent as telegram style`;
      else if (items.length > 1) {
        cover = await bundleCover(items);
        if (!cover) fallback = 'the bundle picture could not be made, sent as telegram style';
      }
      if (fallback) {
        log(`fallback: ${fallback}`);
        style = 'telegram';
      }
    }
    const look = pickButton(button, accountUserId, fanId); // before this offer is counted
    const t = now();
    const id = tx(db, () => {
      const offerId = Number(db.prepare(
        `INSERT INTO offers (item_id,fan_id,chat_id,connection_id,requested_style,style,fallback_reason,stars,status,created_at,updated_at,
           kind,step,why,config_version,account_user_id,caption)
         VALUES (?,?,?,?,?,?,?,?,'created',?,?,?,?,?,?,?,?)`,
      ).run(item.id, fanId, chatId, connectionId, requested, style, fallback, price, t, t,
        kind, step, why, configVersion, accountUserId, caption || null).lastInsertRowid);
      items.forEach((it, pos) => db.prepare('INSERT INTO offer_items (offer_id,pos,item_id) VALUES (?,?,?)').run(offerId, pos, it.id));
      return offerId;
    });
    const o = offer(id);
    let stage = 'link';
    try {
      let result;
      if (style === 'telegram') {
        stage = 'send';
        result = await sendPaid(o, items, caption, { guard });
      } else {
        const link = await createLink(o, items);
        setOffer(id, { invoice_link: link });
        stage = 'send';
        result = await sendCustom(o, item, link, caption, { guard, button: look, shopLink, cover });
      }
      setOffer(id, { ...(PAID.includes(offer(id).status) ? {} : { status: 'sent' }), message_id: result?.message_id ?? null, sent_at: now() });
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

  // A buy from the shop page: no card is sent, the offer is recorded and its Stars invoice link returned.
  // An unpaid offer for the same fan, items and price is used again.
  async function shopOffer({ itemIds, fanId, chatId, connectionId, accountUserId, stars, title }) {
    if (!itemIds?.length || itemIds.length > 10) throw new Error('An offer needs 1 to 10 items');
    if (!Number.isInteger(stars) || stars < 1 || stars > 25000) throw new Error('Price must be from 1 to 25000 Stars');
    const mine = db.prepare("SELECT * FROM offers WHERE kind='shop' AND account_user_id=? AND fan_id=? ORDER BY id DESC").all(accountUserId, fanId)
      .filter(o => offerItems(o).map(x => x.item_id).join() === itemIds.join());
    if (mine.some(o => o.status === 'paid' || o.status === 'delivered')) return { owned: true };
    const open = mine.find(o => o.status === 'sent' && o.stars === stars && o.connection_id === connectionId && o.invoice_link);
    if (open) return { offerId: open.id, link: open.invoice_link };
    const t = now();
    const id = tx(db, () => {
      const offerId = Number(db.prepare(
        `INSERT INTO offers (item_id,fan_id,chat_id,connection_id,requested_style,style,stars,status,created_at,updated_at,kind,why,account_user_id)
         VALUES (?,?,?,?,'custom','custom',?,'created',?,?,'shop','opened in the shop',?)`,
      ).run(itemIds[0], fanId, chatId, connectionId, stars, t, t, accountUserId).lastInsertRowid);
      itemIds.forEach((itemId, pos) => db.prepare('INSERT INTO offer_items (offer_id,pos,item_id) VALUES (?,?,?)').run(offerId, pos, itemId));
      return offerId;
    });
    try {
      const link = await invoiceLink({
        connectionId, stars, payload: `v4c:${id}`, title: String(title || 'Unlock').slice(0, 32),
        description: itemIds.length > 1 ? `Unlock these ${itemIds.length} items` : 'Unlock this item',
      });
      setOffer(id, { invoice_link: link, status: 'sent' });
      return { offerId: id, link };
    } catch (e) {
      setOffer(id, { status: 'send_failed', error: String(e.message).slice(0, 300) });
      throw e;
    }
  }

  // A tip or a message pack: the row is written first, then the Stars invoice link is made.
  async function createInvoice({ kind, creator, accountUserId, fanId, chatId, connectionId, stars, packMessages = null, why = null }) {
    if (!Number.isInteger(stars) || stars < 1 || stars > 25000) throw new Error('Price must be from 1 to 25000 Stars');
    const id = Number(db.prepare(
      `INSERT INTO invoices (kind,creator,account_user_id,fan_id,chat_id,connection_id,stars,pack_messages,why,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(kind, creator, accountUserId, fanId, chatId, connectionId, stars, packMessages, why, now()).lastInsertRowid);
    const link = await invoiceLink({
      connectionId, stars,
      title: kind === 'tip' ? 'Tip' : 'Message pack',
      description: kind === 'tip' ? `A tip of ${stars} Stars` : `${packMessages} more messages`,
      payload: `${kind === 'tip' ? 'v4t' : 'v4p'}:${id}`,
    });
    db.prepare('UPDATE invoices SET link=? WHERE id=?').run(link, id);
    return { id, link };
  }

  // ---- payments ----

  // The stored row a payment payload points at, or null.
  function target(p) {
    if (!p || p.style === 'telegram') return null;
    if (p.style === 'custom') return offer(p.offerId) ?? null;
    const inv = invoice(p.invoiceId);
    return inv && inv.kind === p.style ? inv : null;
  }
  function paymentProblem(p, row, currency, amount, payer) {
    if (!p || p.style === 'telegram') return 'bad_payload';
    if (!row) return 'offer_not_found';
    if (currency !== 'XTR') return 'wrong_currency';
    if (amount !== row.stars) return 'wrong_amount';
    if (payer !== row.fan_id) return 'wrong_payer';
    return null;
  }

  function checkPreCheckout(q) {
    const p = parsePayload(q?.invoice_payload);
    if (!p || p.style === 'telegram') return 'bad_payload';
    const row = target(p);
    if (!row) return 'offer_not_found';
    if (PAID.includes(row.status)) return 'already_paid';
    return paymentProblem(p, row, q.currency, q.total_amount, q.from?.id) ?? (canSell(row) ? null : 'unavailable');
  }
  const FAN_TEXT = {
    bad_payload: 'This purchase link is not valid.', offer_not_found: 'This offer no longer exists.',
    already_paid: 'This was already unlocked.', wrong_currency: 'Only Telegram Stars can be used here.',
    wrong_amount: 'The price changed. Please open the latest card.', wrong_payer: 'This card was sent to someone else.',
    unavailable: 'This is not available right now. Please try again later.',
  };
  async function handlePreCheckout(q) {
    const reason = checkPreCheckout(q);
    await tg.call('answerPreCheckoutQuery', reason
      ? { pre_checkout_query_id: q.id, ok: false, error_message: FAN_TEXT[reason] }
      : { pre_checkout_query_id: q.id, ok: true });
    if (reason) log(`pre_checkout rejected: ${reason}`);
    return { ok: !reason, reason };
  }

  const creatorOfItem = id => media.get(id)?.creator ?? null;
  function writeLedger(f) {
    return db.prepare(
      `INSERT OR IGNORE INTO ledger (charge_id,provider_charge_id,offer_id,fan_id,stars,currency,payload,anomaly,created_at,kind,invoice_id,creator,account_user_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(f.charge, f.provider ?? null, f.offerId ?? null, f.fanId ?? null, f.stars ?? null, f.currency ?? null, f.payload ?? null, f.anomaly ?? null, now(),
      f.kind ?? null, f.invoiceId ?? null, f.creator ?? null, f.accountUserId ?? null).changes > 0;
  }
  const bought = row => onPurchase({ kind: row.kind, fanId: row.fan_id, accountUserId: row.account_user_id });

  async function handleSuccessfulPayment(msg) {
    const sp = msg?.successful_payment;
    if (!sp?.telegram_payment_charge_id) throw new Error('successful_payment without a charge id');
    const p = parsePayload(sp.invoice_payload);
    const row = target(p);
    const isInvoice = Boolean(p && (p.style === 'tip' || p.style === 'credits'));
    let anomaly = paymentProblem(p, row, sp.currency, sp.total_amount, msg.from?.id);
    if (!anomaly && PAID.includes(row.status)) anomaly = 'already_paid';
    const o = row && !isInvoice ? row : null;
    const inv = row && isInvoice ? row : null;

    const out = tx(db, () => {
      const fresh = writeLedger({
        charge: sp.telegram_payment_charge_id, provider: sp.provider_payment_charge_id, offerId: o?.id, invoiceId: inv?.id,
        fanId: msg.from?.id, stars: sp.total_amount, currency: sp.currency, payload: sp.invoice_payload, anomaly,
        kind: inv ? inv.kind : 'media', creator: inv ? inv.creator : o ? creatorOfItem(o.item_id) : null, accountUserId: row?.account_user_id,
      });
      if (!fresh) return { duplicate: true, anomaly: null, offerId: o?.id ?? null, invoiceId: inv?.id ?? null };
      if (!anomaly && o) {
        setOffer(o.id, { status: 'paid', paid_at: now() });
        db.prepare("INSERT OR IGNORE INTO outbox (offer_id,status,next_attempt_at,created_at) VALUES (?,'pending',?,?)").run(o.id, now(), now());
      }
      if (!anomaly && inv) {
        db.prepare("UPDATE invoices SET status='paid', paid_at=? WHERE id=?").run(now(), inv.id);
        if (inv.kind === 'credits') {
          db.prepare('UPDATE fans SET credit_balance = credit_balance + ?, wall_at = NULL WHERE account_user_id=? AND fan_id=?')
            .run(inv.pack_messages ?? 0, inv.account_user_id, inv.fan_id);
        }
      }
      if (!anomaly) bought(inv ?? o);
      return { duplicate: false, anomaly, offerId: o?.id ?? null, invoiceId: inv?.id ?? null };
    });
    if (out.anomaly) log(`payment ${sp.telegram_payment_charge_id} recorded with anomaly ${out.anomaly}`);
    if (!out.duplicate && !out.anomaly && o && deliverInline) await processDue();
    return out;
  }

  // A fan bought native paid media. Telegram unlocks it itself, we only record it.
  // The update carries no charge id, so the row is keyed on offer and fan.
  function handlePurchasedMedia(pm) {
    const payer = pm?.from?.id;
    const payload = pm?.paid_media_payload;
    if (!Number.isInteger(payer) || typeof payload !== 'string') throw new Error('purchased_paid_media without a payer or payload');
    const p = parsePayload(payload);
    const o = p?.style === 'telegram' ? offer(p.offerId) : null;
    const anomaly = p?.style !== 'telegram' ? 'bad_payload' : !o ? 'offer_not_found' : payer !== o.fan_id ? 'wrong_payer' : null;
    return tx(db, () => {
      const fresh = writeLedger({
        charge: `pm:${payload}:${payer}`, offerId: o?.id, fanId: payer, stars: o?.stars, currency: 'XTR', payload, anomaly,
        kind: 'media', creator: o ? creatorOfItem(o.item_id) : null, accountUserId: o?.account_user_id,
      });
      if (!fresh) return { duplicate: true, anomaly: null, offerId: o?.id ?? null };
      if (!anomaly) {
        const t = now();
        setOffer(o.id, { status: 'delivered', paid_at: t, delivered_at: t, error: null });
        bought(o);
      }
      if (anomaly) log(`paid media purchase recorded with anomaly ${anomaly}`);
      return { duplicate: false, anomaly, offerId: o?.id ?? null };
    });
  }

  async function handleUpdate(update) {
    if (update?.pre_checkout_query) return handlePreCheckout(update.pre_checkout_query);
    const msg = update?.message?.successful_payment ? update.message : update?.business_message?.successful_payment ? update.business_message : null;
    if (msg) return handleSuccessfulPayment(msg);
    if (update?.purchased_paid_media) return handlePurchasedMedia(update.purchased_paid_media);
    return null;
  }

  // ---- refunds ----

  // Records that a charge was refunded (by us, or reported by Telegram). Stops delivery of that offer.
  function markRefunded(ledgerId) {
    return tx(db, () => {
      const r = db.prepare('SELECT * FROM ledger WHERE id=?').get(ledgerId);
      if (!r || r.refunded_at) return false;
      db.prepare('UPDATE ledger SET refunded_at=? WHERE id=?').run(now(), r.id);
      if (r.anomaly) return true; // an extra or odd charge: the offer itself is untouched
      if (r.offer_id) {
        setOffer(r.offer_id, { status: 'refunded' });
        db.prepare("UPDATE outbox SET gave_up_at=?, last_error='refunded' WHERE offer_id=? AND status='pending'").run(now(), r.offer_id);
      }
      if (r.invoice_id) {
        const inv = invoice(r.invoice_id);
        db.prepare("UPDATE invoices SET status='refunded' WHERE id=?").run(inv.id);
        if (inv.kind === 'credits') {
          db.prepare('UPDATE fans SET credit_balance = MAX(0, credit_balance - ?) WHERE account_user_id=? AND fan_id=?')
            .run(inv.pack_messages ?? 0, inv.account_user_id, inv.fan_id);
        }
      }
      return true;
    });
  }
  function handleRefundedPayment(rp) {
    const r = db.prepare('SELECT id FROM ledger WHERE charge_id=?').get(rp?.telegram_payment_charge_id ?? '');
    return r ? markRefunded(r.id) : false;
  }

  // Native paid media has no charge id in its update: find it in the bot's Star transactions.
  async function findPaidMediaCharge(row) {
    for (let offset = 0; offset < 20000; offset += 100) {
      const page = await tg.call('getStarTransactions', { offset, limit: 100 });
      const list = page?.transactions ?? [];
      const hit = list.find(t => t.source?.user?.id === row.fan_id && t.source?.paid_media_payload === row.payload);
      if (hit) return hit.id;
      if (list.length < 100) break;
    }
    return null;
  }

  async function refund(ledgerId) {
    const r = db.prepare('SELECT * FROM ledger WHERE id=?').get(ledgerId);
    if (!r) throw new CardError(404, 'No such payment.');
    if (r.refunded_at) throw new CardError(409, 'This payment was already refunded.');
    if (refunding.has(r.id)) throw new CardError(409, 'A refund for this payment is already running.');
    refunding.add(r.id);
    try {
      const charge = r.charge_id.startsWith('pm:') ? await findPaidMediaCharge(r) : r.charge_id;
      if (!charge) throw new CardError(409, 'Telegram lists no charge for this purchase, so it can not be refunded from here.');
      try {
        await tg.call('refundStarPayment', { user_id: r.fan_id, telegram_payment_charge_id: charge });
      } catch (e) {
        if (!/ALREADY_REFUNDED/i.test(e.description ?? '')) {
          throw new CardError(502, e.ambiguous ? 'Telegram did not answer. The refund may or may not have happened. Try again: a second refund is refused by Telegram.' : `Telegram refused the refund: ${e.description || e.message}`);
        }
      }
      markRefunded(r.id);
      return { refunded: true, payment_id: r.id, stars: r.stars };
    } finally { refunding.delete(r.id); }
  }

  // ---- manual actions on stuck offers ----

  // unknown or send_failed: send a new card. paid or delivered: send the clean files again.
  async function resend(offerId) {
    const o = offer(offerId);
    if (!o) throw new CardError(404, 'No such offer.');
    const cid = connectionFor(o);
    if (!cid) throw new CardError(409, 'That account is not connected right now.');
    if (o.status === 'unknown' || o.status === 'send_failed') {
      const was = o.status;
      setOffer(o.id, { status: 'replaced' }); // claimed first, so two calls can not both send
      const r = await sendCard({
        itemIds: offerItems(o).map(x => x.item_id), chatId: o.chat_id, connectionId: cid, fanId: o.fan_id,
        caption: o.caption ?? undefined, stars: o.stars, cardStyle: o.requested_style, kind: o.kind, step: o.step,
        why: `resent by the owner (offer ${o.id} was ${was})`, configVersion: o.config_version, accountUserId: o.account_user_id,
      });
      setOffer(o.id, { replaced_by: r.offerId });
      return { action: 'card', offer_id: r.offerId, status: r.status, error: r.error ?? null };
    }
    if (o.status === 'paid' || o.status === 'delivered') {
      tx(db, () => {
        db.prepare('UPDATE offer_items SET delivered_at=NULL WHERE offer_id=?').run(o.id);
        db.prepare(
          `INSERT INTO outbox (offer_id,status,next_attempt_at,created_at) VALUES (?,'pending',?,?)
           ON CONFLICT(offer_id) DO UPDATE SET status='pending', attempts=0, next_attempt_at=excluded.next_attempt_at, gave_up_at=NULL, last_error=NULL, done_at=NULL`,
        ).run(o.id, now(), now());
        setOffer(o.id, { status: 'paid' });
      });
      await processDue();
      return { action: 'delivery', offer_id: o.id, status: offer(o.id).status, error: null };
    }
    throw new CardError(409, `An offer in state "${o.status}" can not be resent.`);
  }

  // The owner looked at the chat and says what really happened.
  function resolve(offerId, outcome) {
    const o = offer(offerId);
    if (!o) throw new CardError(404, 'No such offer.');
    if (o.status === 'unknown' && (outcome === 'sent' || outcome === 'not_sent')) {
      setOffer(o.id, outcome === 'sent' ? { status: 'sent', sent_at: now(), error: null } : { status: 'send_failed' });
    } else if (o.status === 'paid' && outcome === 'delivered') {
      tx(db, () => {
        db.prepare("UPDATE outbox SET status='done', done_at=?, gave_up_at=NULL, last_error=NULL WHERE offer_id=?").run(now(), o.id);
        setOffer(o.id, { status: 'delivered', delivered_at: now() });
      });
    } else throw new CardError(409, `An offer in state "${o.status}" can not be marked "${outcome}". Use sent or not_sent for unknown offers, delivered for paid ones.`);
    return { offer_id: o.id, status: offer(o.id).status };
  }

  // ---- delivery outbox ----

  // Sends every item not yet delivered, marking each one right after it goes out.
  async function deliver(row) {
    const o = offer(row.offer_id);
    const cid = connectionFor(o);
    if (!cid) throw new SendBlocked('the account is not connected');
    for (const part of offerItems(o)) {
      if (part.delivered_at) continue;
      const item = media.get(part.item_id);
      const file = media.abs(item.clean_path);
      await sendMedia(item.type, item, 'clean', ref => ({
        fields: {
          chat_id: o.chat_id, business_connection_id: cid, protect_content: protectContent,
          ...(ref ? { [item.type]: ref } : {}),
          ...(item.type === 'video' ? { supports_streaming: true } : {}),
        },
        files: ref ? [] : [{ field: item.type, path: file }],
      }), { urgent: true });
      if (part.pos !== null) db.prepare('UPDATE offer_items SET delivered_at=? WHERE offer_id=? AND pos=?').run(now(), o.id, part.pos);
    }
  }

  async function attempt(row) {
    try {
      await deliver(row);
    } catch (e) {
      // Refused by us (emergency stop, account not connected): hold it, do not use up a try.
      const held = e instanceof SendBlocked;
      const attempts = row.attempts + (held ? 0 : 1);
      const gaveUp = !held && attempts >= maxAttempts ? now() : null;
      db.prepare('UPDATE outbox SET attempts=?, next_attempt_at=?, last_error=?, gave_up_at=? WHERE id=?')
        .run(attempts, now() + (held ? 30000 : backoff(attempts)), String(e.message).slice(0, 300), gaveUp, row.id);
      log(`delivery for offer ${row.offer_id} ${held ? 'held' : `failed (attempt ${attempts})`}: ${e.message}`);
      if (gaveUp) log(`delivery for offer ${row.offer_id} gave up after ${attempts} tries. Use resend.`);
      return false;
    }
    tx(db, () => {
      db.prepare("UPDATE outbox SET status='done', done_at=?, last_error=NULL WHERE id=?").run(now(), row.id);
      if (offer(row.offer_id).status !== 'refunded') setOffer(row.offer_id, { status: 'delivered', delivered_at: now() });
    });
    return true;
  }

  const OPEN = "status='pending' AND gave_up_at IS NULL";

  // Try every due outbox row once. Returns how many were delivered.
  async function processDue() {
    const rows = db.prepare(`SELECT * FROM outbox WHERE ${OPEN} AND next_attempt_at<=? ORDER BY id`).all(now());
    let delivered = 0;
    for (const row of rows) {
      if (inflight.has(row.id)) continue;
      inflight.add(row.id);
      try {
        const fresh = db.prepare('SELECT * FROM outbox WHERE id=?').get(row.id);
        if (fresh.status === 'pending' && !fresh.gave_up_at && (await attempt(fresh))) delivered++;
      } finally { inflight.delete(row.id); }
    }
    return delivered;
  }

  function ensureOutbox() {
    db.prepare("INSERT OR IGNORE INTO outbox (offer_id,status,next_attempt_at,created_at) SELECT id,'pending',?,? FROM offers WHERE status='paid'").run(now(), now());
  }
  const pendingCount = () => db.prepare(`SELECT COUNT(*) AS c FROM outbox WHERE ${OPEN}`).get().c;

  // Keep trying (with backoff) until nothing is pending, or maxRounds is used up.
  async function drain({ maxRounds = Infinity } = {}) {
    ensureOutbox();
    for (let round = 0; round < maxRounds; round++) {
      await processDue();
      const next = db.prepare(`SELECT MIN(next_attempt_at) AS m, COUNT(*) AS c FROM outbox WHERE ${OPEN}`).get();
      if (!next.c) return { pending: 0 };
      if (round + 1 < maxRounds) await sleep(Math.max(next.m - now(), 10));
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

  return {
    sendCard, shopOffer, createInvoice, handleUpdate, handlePreCheckout, handleSuccessfulPayment, handlePurchasedMedia, handleRefundedPayment,
    refund, resend, resolve, ensureOutbox, processDue, drain, resumePending, startOutboxTimer, pendingCount,
  };
}
