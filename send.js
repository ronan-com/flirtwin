// The ONLY module that talks to Telegram send methods.
// Business only: it throws when there is no business_connection_id.
import { SENDER_KEY } from './telegram.js';

const KINDS = { photo: 'sendPhoto', video: 'sendVideo', paid_media: 'sendPaidMedia' };

export function businessSend(tg, kind, fields, files = []) {
  const method = KINDS[kind];
  if (!method) throw new Error(`Unknown send kind: ${kind}`);
  const cid = fields?.business_connection_id;
  if (typeof cid !== 'string' || !cid) throw new Error('business_connection_id is required: this bot only sends inside Business chats');
  if (fields.chat_id === undefined || fields.chat_id === null) throw new Error('chat_id is required');
  return tg.call(method, fields, files, { sender: SENDER_KEY });
}
