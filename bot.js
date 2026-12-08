// The bot runtime: long polling, chat replies, selling, follow-ups, tips, message packs and delivery.
// It serves only registered Business accounts and only ever sends inside Business chats (send.js).
// Everything it must remember is in the database, so a restart carries on where it stopped.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { tx, kvGet, kvSet } from './db.js';
import { createCards } from './cards.js';
import { createPacer, businessSend, businessEdit, showSeen, showTyping, MIN_GAP_MS } from './send.js';
import { validate } from './schema.js';
import { assemblePrompt } from './prompt.js';
import { cleanReply, toMessages, ModelError } from './model.js';
import { decideOffer, followupDue, wantsToBuy } from './selling.js';

export const ALLOWED_UPDATES = ['message', 'business_connection', 'business_message', 'edited_business_message',
  'deleted_business_messages', 'pre_checkout_query', 'purchased_paid_media', 'callback_query'];
const DAY = 86400000;
const STALE_MS = 2 * 3600000; // a message older than this (after downtime or a stop) is not answered
const MODEL_RETRY_MS = [30000, 120000]; // then give up on that turn
const TIP_WAIT_MS = 600000;
const BACK = '« Back';

const UNDERAGE = /\b(?:i\s*am|i['’]?m)\s+(?:only\s+|just\s+)?(?:a\s+minor|under\s*age|under\s*18|(?:1[0-7]|[7-9])(?![\d'’])(?!\s*(?:[.:\/]\d|\/|%|mins?\b|minutes?|hours?|hrs?\b|seconds?|secs?\b|days?|weeks?|months?|inch|cm\b|km\b|miles?|feet|ft\b|lbs?\b|kg\b|years? (?:older|younger|into|in\b)|out of|times)))/i;
const ASKS_IF_AI = /\b(?:are|r)\s+(?:you|u|this)\s+(?:even\s+|really\s+|actually\s+)?(?:a\s+|an\s+)?(?:real\b|bot|ai\b|a\.i\.|robot|human|chat ?bot|computer)|\bis (?:this|that) (?:a |an )?(?:bot|ai\b|robot|real person|automated)|\bam i (?:talking|chatting|speaking|texting) (?:to|with)\b|\b(?:you(?:'|’)?re|ur|youre) (?:a |an )?(?:bot|ai|robot)\b|\b(?:you|u) (?:a |an )(?:bot|ai|robot|real person|real human|human)\b|\b(?:you|u) real\s*(?:\?|$)|\bthis (?:is )?(?:a |an )?(?:bot|ai|robot|automated)\b|^\s*(?:a )?(?:bot|ai|robot)\s*\?+\s*$/i;
export const saysUnderage = text => UNDERAGE.test(String(text ?? ''));
export const asksIfAi = text => ASKS_IF_AI.test(String(text ?? ''));

const KIND_WORDS = ['photo', 'video', 'voice', 'video_note', 'sticker', 'animation', 'audio', 'document', 'location', 'contact'];
function describe(msg) {
  if (typeof msg.text === 'string' && msg.text) return msg.text.slice(0, 2000);
  const kind = KIND_WORDS.find(k => msg[k]);
  const what = kind ? `[sent a ${kind.replace('_', ' ')}]` : '[sent something]';
  return msg.caption ? `${what} ${msg.caption}`.slice(0, 2000) : what;
}

// Ask the model once, then once more if the first answer failed a check.
async function writeReply(model, config, messages, offerDue) {
  const system = assemblePrompt(config, { offerDue });
  const words = config.model.reply_words;
  let problem = null;
  for (let i = 0; i < 2; i++) {
    const raw = await model.complete({ model: config.model.id, system, messages, maxTokens: 400 + words * 6 });
    const r = cleanReply(raw, { words });
    if (r.text) return r.text;
    problem = r.problem;
  }
  throw new ModelError(`the reply was refused: ${problem}`);
}

// "Try a fan line": the same prompt, model and checks as a real turn. Nothing is stored or sent.
export async function testLine({ model, config, message, history = [], offerDue }) {
  const lines = [...history, { role: 'fan', text: message }];
  const count = lines.filter(l => l.role === 'fan').length;
  const decision = asksIfAi(message)
    ? { offer: null, why: 'he asks if it is an AI, no offer on that turn' }
    : decideOffer({ config, fan: { msg_count: count, msgs_since_offer: count }, offers: [], now: Date.now(), text: message });
  const due = offerDue ?? Boolean(decision.offer);
  const out = {
    reply: null, problem: null, offer_due: due,
    offer: decision.offer ? { kind: decision.offer.kind, step: decision.offer.step === null ? null : decision.offer.step + 1, stars: decision.offer.stars, line: decision.offer.line } : null,
    why: decision.why, prompt: assemblePrompt(config, { offerDue: due }),
  };
  if (saysUnderage(message)) return { ...out, offer: null, offer_due: false, why: 'he says he is under 18: the bot stops answering him', problem: 'blocked' };
  try { out.reply = await writeReply(model, config, toMessages(lines), due); } catch (e) {
    if (!(e instanceof ModelError)) throw e;
    out.problem = e.message;
  }
  return out;
}

export function createBot({
  db, store, media, accounts, control, tg, model,
  now = () => Date.now(), sleep = ms => new Promise(r => setTimeout(r, ms)), random = Math.random, log = () => {},
  buttonText, protectContent = true, shopLink = '', dataDir = '', makeBundle = null,
}) {
  const state = { running: false, stopping: false, bot_username: null, started_at: null, last_poll_at: null, last_update_at: null, last_error: null, last_model_error: null };
  const lanes = new Map(); // account -> { tail, keys }
  const good = new Map(); // creator -> last settings that passed the checks
  const unknownConnections = new Map(); // connection id -> when we last asked Telegram
  const failures = new Map(); // update id -> times it threw
  const abort = new AbortController();
  let timer = null;
  let deliveries = Promise.resolve();

  // ---- live settings ----
  // Read on every use, so a save applies at once. A document that no longer passes keeps the last good one.
  function live(creator) {
    let doc;
    try { doc = store.getConfig('creator', creator); } catch { return { config: null, version: null }; }
    const have = good.get(creator);
    if (have?.version === doc.version) return have;
    const r = validate(doc.config, { mediaOk: id => media.get(id)?.creator === creator });
    if (r.errors.length) {
      log(`settings v${doc.version} of ${creator} do not pass the checks (${r.errors[0].message}), keeping the last good ones`);
      if (doc.config?.features?.bot !== true || !have) return { config: null, version: have?.version ?? null };
      return have;
    }
    const next = { config: r.clean, version: doc.version };
    good.set(creator, next);
    kvSet(db, `applied:${creator}`, { version: doc.version, at: now() });
    return next;
  }

  // ---- sending ----
  tg.pacer = createPacer({
    db, now, sleep,
    keyOf: cid => accounts.byConnection(cid)?.account_user_id ?? cid,
    gapMs: cid => {
      const row = accounts.byConnection(cid);
      return row ? (live(row.creator).config?.timing.send_gap_seconds ?? 20) * 1000 : MIN_GAP_MS;
    },
    gate: cid => (state.stopping ? 'shutting down' : control.stopped() ? 'emergency stop' : accounts.byConnection(cid) ? null : 'not a registered, connected account'),
  });

  const accountOf = o => (o.account_user_id ? accounts.get(o.account_user_id) : accounts.byConnection(o.connection_id));
  const connectionFor = o => { const a = accountOf(o); return a?.active === 1 ? a.connection_id : null; };

  const cards = createCards({
    db, media, tg, now, sleep, log, protectContent, makeBundle, ...(buttonText ? { buttonText } : {}), deliverInline: false,
    connectionFor,
    canSell: row => !control.stopped() && connectionFor(row) !== null,
    onPurchase: ({ kind, fanId, accountUserId }) => {
      if (kind !== 'tip' && kind !== 'credits' && accountUserId) {
        db.prepare('UPDATE fans SET tips_due=1 WHERE account_user_id=? AND fan_id=?').run(accountUserId, fanId);
      }
    },
  });

  // ---- fans and chat lines ----
  const fanRow = (acc, fan) => db.prepare('SELECT * FROM fans WHERE account_user_id=? AND fan_id=?').get(acc, fan);
  function ensureFan(acc, fan) {
    db.prepare('INSERT OR IGNORE INTO fans (account_user_id,fan_id,chat_id,created_at) VALUES (?,?,?,?)').run(acc, fan, fan, now());
    return fanRow(acc, fan);
  }
  function setFan(acc, fan, f) {
    const keys = Object.keys(f);
    db.prepare(`UPDATE fans SET ${keys.map(k => `${k}=?`).join(',')} WHERE account_user_id=? AND fan_id=?`).run(...keys.map(k => f[k]), acc, fan);
  }
  const addLine = (acc, fan, messageId, role, text, at = now()) => db.prepare(
    'INSERT OR IGNORE INTO messages (account_user_id,fan_id,message_id,role,text,created_at) VALUES (?,?,?,?,?,?)',
  ).run(acc, fan, messageId ?? null, role, text, at).changes > 0;
  const recentLines = (acc, fan, n = 20) => db.prepare(
    'SELECT id, role, text FROM messages WHERE account_user_id=? AND fan_id=? ORDER BY id DESC LIMIT ?',
  ).all(acc, fan, n).reverse();
  const delayMs = config => {
    const t = config.timing;
    return Math.round((t.reply_delay_min + random() * (t.reply_delay_max - t.reply_delay_min)) * 1000);
  };

  // Everything a turn needs, with the reason when the bot must stay quiet.
  function context(acc, fanId) {
    const row = accounts.get(acc);
    const fan = fanRow(acc, fanId);
    if (!row || row.active !== 1 || !fan) return { reason: 'account not connected', row, fan };
    const { config, version } = live(row.creator);
    const reason = !config?.features.bot ? 'bot is off'
      : !control.fanAllowed(fanId) ? 'not on the test list'
        : fan.blocked_reason ? 'fan is blocked'
          : fan.paused_until > now() ? 'the creator took over' : null;
    return { reason, row, fan, config, version };
  }
  const guardFor = (acc, fanId) => () => context(acc, fanId).reason;

  async function say(ctx, text, role, replyMarkup) {
    const { row, fan } = ctx;
    const result = await businessSend(tg, 'message', {
      business_connection_id: row.connection_id, chat_id: fan.chat_id, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    }, [], { guard: guardFor(row.account_user_id, fan.fan_id) });
    addLine(row.account_user_id, fan.fan_id, result?.message_id, role, text);
    return result;
  }

  // ---- incoming ----
  // The registered account behind a connection id. If we missed the connection update, ask Telegram once.
  async function accountFor(connectionId) {
    let row = accounts.byConnection(connectionId);
    if (row || typeof connectionId !== 'string' || !connectionId) return row;
    if (now() - (unknownConnections.get(connectionId) ?? -Infinity) < 300000) return null;
    try {
      const bc = await tg.call('getBusinessConnection', { business_connection_id: connectionId });
      if (!accounts.onConnection(bc).ok) log(`message for an account that is not registered (account ${bc?.user?.id})`);
    } catch (e) {
      if (e.ambiguous || e.kind === 'rate_limit') throw e;
    }
    row = accounts.byConnection(connectionId);
    if (!row) {
      if (unknownConnections.size > 500) unknownConnections.clear();
      unknownConnections.set(connectionId, now());
    }
    return row;
  }

  async function onMessage(msg) {
    const row = await accountFor(msg.business_connection_id);
    if (!row || (msg.chat?.type && msg.chat.type !== 'private')) return;
    const fanId = msg.chat?.id;
    const acc = row.account_user_id;
    if (!Number.isInteger(fanId) || fanId <= 0 || fanId === acc || msg.sender_business_bot) return;
    const { config } = live(row.creator);
    if (!control.fanAllowed(fanId)) return void (msg.from?.id === fanId && log(`not on the test list: fan ${fanId} wrote to ${row.creator}`));
    if (!config?.features.bot) return;
    const sentAt = Math.min(now(), msg.date ? msg.date * 1000 : now());

    if (msg.from?.id === acc) { // typed on the account itself
      tx(db, () => {
        ensureFan(acc, fanId);
        if (!addLine(acc, fanId, msg.message_id, 'creator', describe(msg), sentAt)) return;
        if (msg.is_from_offline || !config.features.takeover_pause) return; // away and greeting messages are not her typing
        setFan(acc, fanId, { paused_until: now() + control.testMode().takeover_minutes * 60000, reply_due_at: null, tip_wait_until: null, tips_due: 0, welcome_due: 0 });
      });
      return;
    }
    if (msg.from?.id !== fanId || msg.from.is_bot) return;

    tx(db, () => {
      const fan = ensureFan(acc, fanId);
      const text = describe(msg);
      if (!addLine(acc, fanId, msg.message_id, 'fan', text, sentAt)) return; // already handled
      if (fan.blocked_reason) return;
      if (saysUnderage(text)) {
        setFan(acc, fanId, { blocked_reason: 'said he is under 18', reply_due_at: null, tips_due: 0, tip_typed: null, tip_wait_until: null, last_fan_at: null });
        log(`fan ${fanId} of ${row.creator} blocked: said he is under 18`);
        return;
      }
      if (fan.tip_wait_until > now()) {
        const m = /^\s*(\d{1,6})\s*(?:stars?|⭐)?\s*$/i.exec(text);
        const amount = m ? Number(m[1]) : 0;
        if (amount >= 1 && amount <= 10000) return setFan(acc, fanId, { tip_typed: amount, tip_wait_until: null, last_fan_at: sentAt });
      }
      const w = config.welcome_back;
      const back = config.features.welcome_back && w.quiet_hours > 0 && fan.last_fan_at && sentAt - fan.last_fan_at >= w.quiet_hours * 3600000;
      const quiet = fan.paused_until > now() || now() - sentAt > STALE_MS;
      setFan(acc, fanId, {
        msg_count: fan.msg_count + 1, msgs_since_offer: fan.msgs_since_offer + 1, last_fan_at: Math.max(sentAt, fan.last_fan_at ?? 0),
        followups_since_msg: 0, tip_wait_until: null, reply_attempts: 0,
        welcome_due: back || fan.welcome_due ? 1 : 0,
        reply_due_at: quiet ? null : fan.reply_due_at ?? now() + delayMs(config),
      });
    });
  }

  function onEdited(msg) {
    const row = accounts.byConnection(msg.business_connection_id);
    if (!row || !msg.chat) return;
    db.prepare("UPDATE messages SET text=? WHERE account_user_id=? AND fan_id=? AND message_id=? AND role IN ('fan','creator')")
      .run(describe(msg), row.account_user_id, msg.chat.id, msg.message_id);
  }
  function onDeleted(d) {
    const row = accounts.byConnection(d.business_connection_id);
    if (!row || !d.chat) return;
    for (const id of d.message_ids ?? []) {
      db.prepare('DELETE FROM messages WHERE account_user_id=? AND fan_id=? AND message_id=?').run(row.account_user_id, d.chat.id, id);
    }
  }

  // ---- tips ----
  const tipAmounts = config => [...new Set(config.tips.amounts.map(a => control.price(a)))];
  function tipMenu(config) {
    const buttons = tipAmounts(config).map(a => ({ text: `${a} Stars`, callback_data: `tip:${a}` }));
    const rows = [];
    for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
    if (config.tips.allow_custom) rows.push([{ text: 'Name your amount', callback_data: 'tip:c' }]);
    return { text: config.tips.line || 'Pick an amount', reply_markup: { inline_keyboard: rows } };
  }
  async function tipView(ctx, amount) {
    const stars = control.price(amount);
    const { row, fan } = ctx;
    const inv = await cards.createInvoice({
      kind: 'tip', creator: row.creator, accountUserId: row.account_user_id, fanId: fan.fan_id, chatId: fan.chat_id,
      connectionId: row.connection_id, stars, why: 'he picked a tip amount',
    });
    return {
      text: `A tip of ${stars} Stars`,
      reply_markup: { inline_keyboard: [[{ text: `Send ${stars} Stars`, url: inv.link }], [{ text: BACK, callback_data: 'tip:b' }]] },
    };
  }

  async function onCallback(cq) {
    await tg.call('answerCallbackQuery', { callback_query_id: cq.id }).catch(e => log(`callback answer: ${e.message}`));
    const m = cq.message;
    if (!m?.business_connection_id || !Number.isInteger(m.message_id)) return;
    const row = await accountFor(m.business_connection_id);
    if (!row || cq.from?.id !== m.chat?.id) return;
    const acc = row.account_user_id;
    const ctx = context(acc, m.chat.id);
    if (ctx.reason || control.stopped() || !ctx.config.features.selling || !ctx.config.features.tips) return;
    const data = String(cq.data ?? '');
    let view = null;
    if (data === 'tip:b') {
      setFan(acc, m.chat.id, { tip_wait_until: null });
      view = tipMenu(ctx.config);
    } else if (data === 'tip:c' && ctx.config.tips.allow_custom) {
      setFan(acc, m.chat.id, { tip_wait_until: now() + TIP_WAIT_MS });
      view = { text: 'Type the amount in Stars, 1 to 10000.', reply_markup: { inline_keyboard: [[{ text: BACK, callback_data: 'tip:b' }]] } };
    } else {
      const a = /^tip:(\d{1,5})$/.exec(data);
      if (a && tipAmounts(ctx.config).includes(Number(a[1]))) view = await tipView(ctx, Number(a[1]));
    }
    if (!view) return;
    try {
      await businessEdit(tg, { business_connection_id: m.business_connection_id, chat_id: m.chat.id, message_id: m.message_id, ...view });
    } catch (e) {
      if (!/not modified/i.test(e.description ?? '')) log(`tip screen: ${e.message}`);
    }
  }

  async function handleUpdate(u) {
    state.last_update_at = now();
    if (u.business_connection) {
      const r = accounts.onConnection(u.business_connection);
      if (!r.ok) log(`business connection ignored: ${r.reason} (account ${u.business_connection.user?.id})`);
      unknownConnections.delete(u.business_connection.id);
      return;
    }
    // Money is recorded whatever the switches say.
    const paid = u.message?.successful_payment ? u.message : u.business_message?.successful_payment ? u.business_message : null;
    if (paid) return void await cards.handleSuccessfulPayment(paid);
    const refunded = u.message?.refunded_payment ?? u.business_message?.refunded_payment;
    if (refunded) return void cards.handleRefundedPayment(refunded);
    if (u.purchased_paid_media) return void cards.handlePurchasedMedia(u.purchased_paid_media);
    if (u.pre_checkout_query) return void await cards.handlePreCheckout(u.pre_checkout_query);
    if (u.business_message) return onMessage(u.business_message);
    if (u.edited_business_message) return onEdited(u.edited_business_message);
    if (u.deleted_business_messages) return onDeleted(u.deleted_business_messages);
    if (u.callback_query) return onCallback(u.callback_query);
    // Anything else, including messages in the bot's own chat, gets no answer. In test mode the sender id is noted for setup.
    if (u.message?.from && control.testMode().on) log(`message in the bot's own chat from user ${u.message.from.id}, not answered`);
  }

  // ---- turns ----
  const offersOf = (acc, fan) => db.prepare('SELECT kind, step, status, created_at FROM offers WHERE account_user_id=? AND fan_id=? ORDER BY id').all(acc, fan);

  async function wall(ctx) {
    const { row, fan, config } = ctx;
    const c = config.credits;
    if (fan.wall_at && now() - fan.wall_at < DAY) return;
    setFan(row.account_user_id, fan.fan_id, { wall_at: now() });
    const stars = control.price(c.pack_stars);
    const inv = await cards.createInvoice({
      kind: 'credits', creator: row.creator, accountUserId: row.account_user_id, fanId: fan.fan_id, chatId: fan.chat_id,
      connectionId: row.connection_id, stars, packMessages: c.pack_messages, why: `free messages used up (${fan.free_used})`,
    });
    await say(ctx, c.wall_text || 'Your free messages are used up.', 'bot',
      { inline_keyboard: [[{ text: `${c.pack_messages} messages for ${stars} Stars`, url: inv.link }]] });
  }

  async function replyTurn(acc, fanId) {
    const ctx = context(acc, fanId);
    const { row, fan, config } = ctx;
    if (!fan?.reply_due_at || fan.reply_due_at > now() || control.stopped()) return;
    if (ctx.reason || now() - fan.last_fan_at > STALE_MS) return setFan(acc, fanId, { reply_due_at: null });

    const lines = recentLines(acc, fanId);
    const seen = lines.at(-1)?.id ?? 0;
    const lastOwn = lines.map(l => l.role !== 'fan').lastIndexOf(true);
    const said = lines.slice(lastOwn + 1).map(l => l.text).join('\n');
    const aiQuestion = asksIfAi(said); // always answered, never walled, never followed by an offer

    const creditsOn = config.features.selling && config.features.credits;
    if (creditsOn && !aiQuestion && fan.free_used >= config.credits.free_messages && fan.credit_balance <= 0) {
      setFan(acc, fanId, { reply_due_at: null });
      return wall(ctx);
    }

    let decision = aiQuestion ? { offer: null } : decideOffer({ config, fan, offers: offersOf(acc, fanId), now: now(), text: said });
    if (decision.offer) {
      const ids = decision.offer.media;
      if (!ids.length || !ids.every(id => media.get(id)?.creator === row.creator)) {
        log(`offer skipped for ${row.creator}: its media is missing`);
        decision = { offer: null };
      }
    }

    const chat = { business_connection_id: row.connection_id, chat_id: fan.chat_id };
    const lastFan = db.prepare("SELECT message_id FROM messages WHERE account_user_id=? AND fan_id=? AND role='fan' ORDER BY id DESC LIMIT 1").get(acc, fanId);
    await showSeen(tg, chat, lastFan?.message_id);
    let text;
    let stopTyping = () => {};
    try {
      if (!lines.length) return setFan(acc, fanId, { reply_due_at: null });
      stopTyping = showTyping(tg, chat);
      text = await writeReply(model, config, toMessages(lines), Boolean(decision.offer));
    } catch (e) {
      stopTyping();
      // Safe failure: say nothing, offer nothing, try again a little later.
      state.last_model_error = { at: now(), message: e.message };
      const tries = fan.reply_attempts + 1;
      const wait = MODEL_RETRY_MS[tries - 1];
      setFan(acc, fanId, { reply_attempts: tries, reply_due_at: wait ? now() + wait : null });
      log(`no reply for fan ${fanId} (try ${tries}): ${e.message}`);
      return;
    }

    const after = context(acc, fanId);
    if (after.reason || !after.fan.reply_due_at) { stopTyping(); return setFan(acc, fanId, { reply_due_at: null }); }
    // Claim the turn before sending: a crash can lose a reply but can never send one twice.
    const newer = db.prepare("SELECT 1 FROM messages WHERE account_user_id=? AND fan_id=? AND role='fan' AND id>?").get(acc, fanId, seen);
    setFan(acc, fanId, { reply_due_at: newer ? now() + delayMs(config) : null, reply_attempts: 0, welcome_due: 0 });
    const asked = Boolean(decision.offer) && wantsToBuy(said);
    try {
      if (asked) await sendOffer(after, decision);
      if (after.fan.welcome_due) await say(after, config.welcome_back.text, 'welcome');
      await say(after, text, 'bot');
    } catch (e) {
      log(`reply to fan ${fanId} not confirmed: ${e.message}`);
      return;
    } finally {
      stopTyping();
    }
    if (creditsOn && !aiQuestion) {
      const f = fanRow(acc, fanId);
      setFan(acc, fanId, f.free_used < config.credits.free_messages ? { free_used: f.free_used + 1 } : { credit_balance: Math.max(0, f.credit_balance - 1) });
    }
    if (decision.offer && !asked) await sendOffer(after, decision);
  }

  async function sendOffer(ctx, { offer, why }) {
    const { row, fan, version, config } = ctx;
    const acc = row.account_user_id;
    const stars = control.price(offer.stars);
    // The catalogue link only when there is a catalogue for this creator to open.
    const catalogue = shopLink && existsSync(path.join(dataDir, 'shop', `${row.creator}.json`));
    const r = await cards.sendCard({
      itemIds: offer.media, chatId: fan.chat_id, connectionId: row.connection_id, fanId: fan.fan_id,
      caption: offer.line || undefined, stars, cardStyle: offer.card ?? media.get(offer.media[0]).card_style,
      kind: offer.kind, step: offer.step, configVersion: version, accountUserId: acc,
      why: stars === offer.stars ? why : `${why}, test mode price cap (${offer.stars} to ${stars})`,
      guard: guardFor(acc, fan.fan_id), button: config.card?.button,
      shopLink: config.card?.vip_link || (catalogue ? `${shopLink}?startapp=${acc}&mode=compact` : null),
    });
    if (r.status === 'send_failed') return;
    setFan(acc, fan.fan_id, { msgs_since_offer: 0 });
    if (offer.line) addLine(acc, fan.fan_id, r.messageId, 'bot', offer.line);
  }

  const followupsToday = (acc, fan) => db.prepare(
    "SELECT COUNT(*) AS n FROM messages WHERE account_user_id=? AND fan_id=? AND role='followup' AND created_at>?",
  ).get(acc, fan, now() - DAY).n;

  // The follow-up due for this fan right now, or null.
  function followupFor(acc, fanId) {
    const ctx = context(acc, fanId);
    if (ctx.reason || ctx.fan.reply_due_at) return null;
    const due = followupDue({ config: ctx.config, fan: ctx.fan, sentToday: followupsToday(acc, fanId), now: now() });
    if (!due) return null;
    const last = recentLines(acc, fanId, 1)[0];
    // Only after the bot had the last word: never after her own typing, or an unanswered message.
    return last && ['bot', 'welcome', 'followup'].includes(last.role) ? { ctx, due } : null;
  }
  async function followupTurn(acc, fanId) {
    const f = followupFor(acc, fanId);
    if (!f || control.stopped()) return;
    setFan(acc, fanId, { followups_since_msg: f.ctx.fan.followups_since_msg + 1 });
    await say(f.ctx, f.due.text, 'followup');
  }

  async function tipsTurn(acc, fanId) {
    if (control.stopped()) return;
    // Tips come after the item has arrived.
    const waiting = db.prepare(
      "SELECT 1 FROM outbox b JOIN offers o ON o.id=b.offer_id WHERE o.account_user_id=? AND o.fan_id=? AND b.status='pending' AND b.gave_up_at IS NULL",
    ).get(acc, fanId);
    const ctx = context(acc, fanId);
    const { fan, config } = ctx;
    if (!fan) return;
    if (fan.tip_typed !== null) {
      setFan(acc, fanId, { tip_typed: null });
      if (ctx.reason || !config.features.selling || !config.features.tips) return;
      const view = await tipView(ctx, fan.tip_typed);
      await say(ctx, view.text, 'bot', view.reply_markup);
    }
    if (!fan.tips_due || waiting) return;
    setFan(acc, fanId, { tips_due: 0 });
    if (ctx.reason || !config.features.selling || !config.features.tips) return;
    if (fan.tips_at && now() - fan.tips_at < DAY) return;
    setFan(acc, fanId, { tips_at: now() });
    const menu = tipMenu(config);
    await say(ctx, menu.text, 'bot', menu.reply_markup);
  }

  // ---- scheduling ----
  // One queue per account: its 20 second waits never hold up another account or the update loop.
  function enqueue(acc, key, fn) {
    let lane = lanes.get(acc);
    if (!lane) lanes.set(acc, lane = { tail: Promise.resolve(), keys: new Set() });
    if (lane.keys.has(key)) return;
    lane.keys.add(key);
    lane.tail = lane.tail.then(() => (state.stopping ? null : fn()))
      .catch(e => log(`${key}: ${e.message}`))
      .finally(() => lane.keys.delete(key));
  }

  // Queue everything that is due. The returned promise settles when the queued work is done.
  function tick() {
    if (!control.stopped() && !state.stopping) {
      for (const f of db.prepare('SELECT account_user_id AS a, fan_id AS f FROM fans WHERE reply_due_at<=? ORDER BY reply_due_at').all(now())) {
        enqueue(f.a, `reply:${f.f}`, () => replyTurn(f.a, f.f));
      }
      for (const f of db.prepare('SELECT account_user_id AS a, fan_id AS f FROM fans WHERE tips_due=1 OR tip_typed IS NOT NULL').all()) {
        enqueue(f.a, `tips:${f.f}`, () => tipsTurn(f.a, f.f));
      }
      for (const f of db.prepare('SELECT account_user_id AS a, fan_id AS f FROM fans WHERE reply_due_at IS NULL AND last_fan_at>?').all(now() - DAY)) {
        if (followupFor(f.a, f.f)) enqueue(f.a, `followup:${f.f}`, () => followupTurn(f.a, f.f));
      }
    }
    for (const a of accounts.list()) live(a.creator); // records the applied version
    deliveries = Promise.all([deliveries, cards.processDue().catch(e => log(`delivery: ${e.message}`))]);
    return Promise.all([...[...lanes.values()].map(l => l.tail), deliveries]).then(() => {});
  }

  // ---- polling ----
  const offsetKey = `offset:${tg.botId}`;
  async function pollOnce({ timeout = 25 } = {}) {
    const saved = kvGet(db, offsetKey, { offset: 0, at: 0 });
    // After a quiet week Telegram may restart update numbers lower, so an old offset is dropped.
    const offset = now() - saved.at > 6 * DAY ? 0 : saved.offset;
    const updates = await tg.call('getUpdates', { offset, timeout, allowed_updates: ALLOWED_UPDATES }, [],
      { signal: abort.signal, timeoutMs: (timeout + 15) * 1000 });
    state.last_poll_at = now();
    for (const u of updates) {
      try {
        await handleUpdate(u);
      } catch (e) {
        const money = Boolean(u.message?.successful_payment || u.business_message?.successful_payment || u.purchased_paid_media);
        const n = (failures.get(u.update_id) ?? 0) + 1;
        failures.set(u.update_id, n);
        log(`update ${u.update_id} failed (${n}): ${e.message}`);
        if (money && n < 5) throw e; // not confirmed: Telegram hands it over again
        db.prepare('INSERT INTO dead_updates (update_id,raw,error,created_at) VALUES (?,?,?,?)')
          .run(u.update_id, JSON.stringify(u), String(e.message).slice(0, 300), now());
      }
      failures.delete(u.update_id);
      kvSet(db, offsetKey, { offset: u.update_id + 1, at: now() });
    }
    return updates.length;
  }

  // Once per start: settle what a crash left half done, then finish paid deliveries.
  function recover() {
    db.prepare("UPDATE offers SET status='unknown', error='the bot stopped while sending', updated_at=? WHERE status='created'").run(now());
    cards.ensureOutbox();
    deliveries = cards.resumePending({ maxRounds: 1 }).catch(e => log(`resume: ${e.message}`));
    return deliveries;
  }

  async function run({ tickMs = 1000, pollTimeout = 25 } = {}) {
    state.running = true;
    state.started_at = now();
    recover();
    let wait = 1000;
    const pause = () => new Promise(r => {
      const done = () => { clearTimeout(h); abort.signal.removeEventListener('abort', done); r(); };
      const h = setTimeout(done, wait);
      abort.signal.addEventListener('abort', done);
      wait = Math.min(30000, wait * 2);
    });
    timer = setInterval(() => { try { tick(); } catch (e) { log(`tick: ${e.message}`); } }, tickMs);
    while (!state.stopping) {
      try {
        if (!state.bot_username) state.bot_username = (await tg.call('getMe', {}, [], { signal: abort.signal })).username ?? '';
        const n = await pollOnce({ timeout: pollTimeout });
        state.last_error = null;
        wait = 1000;
        if (n) tick();
        else if (!pollTimeout) await new Promise(r => setTimeout(r, 50));
      } catch (e) {
        if (state.stopping) break;
        state.last_error = { at: now(), message: e.code === 409 ? 'Telegram says another program is reading this bot, or a webhook is set' : e.message };
        log(`polling: ${state.last_error.message}`);
        await pause();
      }
    }
    state.running = false;
  }

  async function stop({ graceMs = 3000 } = {}) {
    state.stopping = true; // from here the send gate refuses everything
    abort.abort();
    clearInterval(timer);
    let h;
    await Promise.race([
      Promise.all([...[...lanes.values()].map(l => l.tail), deliveries]),
      new Promise(r => { h = setTimeout(r, graceMs); }),
    ]);
    clearTimeout(h);
  }

  return {
    cards, handleUpdate, pollOnce, tick, recover, run, stop,
    replyTurn, live, botId: tg.botId,
    status: () => ({ running: state.running, bot_id: tg.botId, bot_username: state.bot_username, started_at: state.started_at, last_poll_at: state.last_poll_at, last_update_at: state.last_update_at, last_error: state.last_error, last_model_error: state.last_model_error }),
  };
}
