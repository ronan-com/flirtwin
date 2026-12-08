// The ONLY module that talks to Telegram send and edit methods.
// Business only: it throws when there is no business_connection_id.
// A client may carry a pacer (tg.pacer): then every send waits for its turn (20 s gap per account) and is
// checked against the gate (emergency stop, registered account) right before it leaves.
import { SENDER_KEY } from './telegram.js';
import { kvGet, kvSet } from './db.js';

const KINDS = { photo: 'sendPhoto', video: 'sendVideo', paid_media: 'sendPaidMedia', message: 'sendMessage' };
export const MIN_GAP_MS = 20000;

// Thrown when a send was refused by us before it reached Telegram. Nothing was sent.
export class SendBlocked extends Error {
  constructor(reason) { super(`not sent: ${reason}`); this.name = 'SendBlocked'; this.reason = reason; }
}

function need(fields) {
  const cid = fields?.business_connection_id;
  if (typeof cid !== 'string' || !cid) throw new Error('business_connection_id is required: this bot only sends inside Business chats');
  if (fields.chat_id === undefined || fields.chat_id === null) throw new Error('chat_id is required');
  return cid;
}

// keyOf(connectionId): what the gap is counted per (the account). gapMs(connectionId): never below 20 s.
// gate(connectionId): a reason string to refuse, or null. The next free slot is stored, so a restart keeps the gap.
export function createPacer({ db, now = () => Date.now(), sleep = ms => new Promise(r => setTimeout(r, ms)), keyOf = c => c, gapMs = () => MIN_GAP_MS, gate = () => null }) {
  const blocked = (cid, guard) => {
    const reason = gate(cid) ?? guard?.() ?? null;
    if (reason) throw new SendBlocked(reason);
  };
  return {
    check: blocked,
    // urgent: no waiting (he has paid). The gate still applies and later sends keep their gap.
    async run(cid, fn, guard, urgent = false) {
      blocked(cid, guard);
      const key = `slot:${keyOf(cid)}`;
      const t = now();
      const gap = Math.max(MIN_GAP_MS, gapMs(cid) || 0);
      const next = kvGet(db, key, 0);
      const slot = urgent ? t : Math.max(t, next);
      kvSet(db, key, Math.max(next, slot + gap));
      if (slot > t) await sleep(slot - t);
      blocked(cid, guard); // things may have changed while waiting
      return fn();
    },
  };
}

// opts.guard(): a reason string to drop this send after the wait, or null.
export function businessSend(tg, kind, fields, files = [], { guard, urgent } = {}) {
  const method = KINDS[kind];
  if (!method) throw new Error(`Unknown send kind: ${kind}`);
  const cid = need(fields);
  const go = () => tg.call(method, fields, files, { sender: SENDER_KEY });
  return tg.pacer ? tg.pacer.run(cid, go, guard, urgent) : go();
}

// Change the text and buttons of a message the bot sent in a Business chat. No new message, so no gap.
export function businessEdit(tg, fields) {
  const cid = need(fields);
  if (!Number.isInteger(fields.message_id)) throw new Error('message_id is required');
  tg.pacer?.check(cid);
  return tg.call('editMessageText', fields, [], { sender: SENDER_KEY });
}

// Read receipt and "typing…". Not messages, so no gap, but the gate (emergency stop, account) still applies.
// Best effort: a failure here never holds up a reply.
export async function showSeen(tg, { business_connection_id, chat_id }, messageId) {
  try {
    tg.pacer?.check(business_connection_id);
    if (messageId) await tg.call('readBusinessMessage', { business_connection_id, chat_id, message_id: messageId });
  } catch { /* best effort */ }
}
export function showTyping(tg, { business_connection_id, chat_id }, everyMs = 4500) {
  const once = async () => {
    try {
      tg.pacer?.check(business_connection_id);
      await tg.call('sendChatAction', { business_connection_id, chat_id, action: 'typing' }, [], { sender: SENDER_KEY });
    } catch { /* best effort */ }
  };
  once();
  const timer = setInterval(once, everyMs);
  return () => clearInterval(timer);
}
