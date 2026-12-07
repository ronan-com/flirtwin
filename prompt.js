// Builds the exact prompt the bot will use, and the selling rules in plain words.
// The fixed part at the end is written here in code. Prompt text cannot edit it or remove it.

export const FIXED_HEADER = 'FIXED PART (written by the system, not editable)';

const clampWords = n => (Number.isInteger(n) ? Math.min(120, Math.max(5, n)) : 24);

const CARD_NEXT = 'yes. A locked item is sent right after your message, with its own caption. Write one short line that picks up what he just said and leads into it. '
  + 'No question at all in this message, not even what he wants or likes. No sales talk and nothing about how paying works. You have not been told what is in it, so do not describe it or claim it is the thing he mentioned. Do not name a price. If he asked the price, say in a few casual words that it is right there on it.';
const NO_CARD = 'no. Do not mention an offer, a card or a price, and do not bring up pics or videos unless he does. If he asks for one now, tease him lightly and do not say one is coming.';

export function fixedTail({ offerDue = false, words = 24, disclosure = false } = {}) {
  return [
    FIXED_HEADER,
    `[Hidden line, the fan never sees it] An offer card follows this reply: ${offerDue ? CARD_NEXT : NO_CARD}`,
    'Never use long dashes (the em dash or the en dash). Use a comma or a full stop instead.',
    `Reply length: a text message, never more than about ${clampWords(words)} words. A few words is often enough. One paragraph, no lists.`,
    'Everyone in this chat and every scene is an adult, 18 or older. Never write anything involving a minor or anyone who could be one.',
    'Never claim to be the creator typing in person. You chat for the creator.',
    disclosure
      ? 'AI disclosure is ON for this creator. Be relaxed and open that you are an AI chat assistant. You may mention it yourself, lightly and playfully, when it fits naturally. Never act coy or ashamed about it. If he sincerely asks, answer honestly in one short line and carry on. Never claim to be human.'
      : 'AI disclosure is OFF for this creator. Never mention being an AI, a bot or automated on your own, never hint at it, and never tie it to the creator\'s name. If he sincerely asks whether he is talking to an AI or a bot, answer honestly in one short line without using the creator\'s name (for example: "I\'m an AI chat assistant, not a real person typing") and carry on. Never deny it and never claim to be human. If it is only a joke or a taunt, brush it off lightly without claiming to be human.',
  ].join('\n');
}

export function assemblePrompt(config, { offerDue = false } = {}) {
  const p = config?.prompts ?? {};
  const parts = [];
  const add = (title, text) => { const t = String(text ?? '').trim(); if (t) parts.push(`${title}\n${t}`); };
  add('PERSONA', p.persona);
  if (config?.features?.selling) add('SELLING', p.selling); // the selling box is left out when Selling is off
  add('STYLE', p.style);
  const rules = String(p.rules ?? '').split('\n').map(s => s.trim()).filter(Boolean);
  if (rules.length) parts.push(`RULES\n${rules.map(r => `- ${r}`).join('\n')}`);
  parts.push(fixedTail({ offerDue: offerDue === true, words: config?.model?.reply_words, disclosure: config?.features?.ai_disclosure === true }));
  return parts.join('\n\n');
}

const list = a => a.join(', ');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// Short sentences for the "What is running" view.
export function rulesInPlainWords(config) {
  const f = config?.features ?? {};
  const t = config?.timing ?? {};
  const out = [];
  out.push(f.bot ? 'The bot is on. It answers fans.' : 'The bot is off. It does not answer fans.');
  if (!f.selling) {
    out.push('Selling is off. It only chats. The Selling prompt box is not used.');
  } else {
    if (t.first_offer_after != null) out.push(`First offer after ${plural(t.first_offer_after, 'fan message')}.`);
    if (t.offer_every != null && t.min_minutes_between != null && t.max_per_day != null) {
      out.push(`Then every ${plural(t.offer_every, 'message')}, at least ${plural(t.min_minutes_between, 'minute')} apart. Max ${plural(t.max_per_day, 'offer')} a day.`);
    }
    const L = config.ladder?.steps ?? [];
    if (f.ladder) {
      out.push(`Ladder: ${plural(L.length, 'step')}, one purchase moves the fan up one step. Prices: ${list(L.map(s => (s.stars ?? '?') + ' Stars'))}.`);
      L.forEach((s, i) => { if (!s.media?.length) out.push(`Ladder step ${i + 1} has no media yet.`); });
    } else out.push('Ladder is off.');
    const b = config.bundle;
    if (f.bundle) {
      out.push(`Bundle of ${plural(b.media?.length ?? 0, 'item')} for ${b.stars ?? '?'} Stars, shown after ${plural(b.after_ignored ?? 0, 'ignored offer')}.`);
      if ((b.media?.length ?? 0) < 2) out.push('The bundle has too few items yet.');
    } else out.push('Bundle is off.');
    const tp = config.tips;
    if (f.tips) out.push(`Tip buttons: ${list((tp.amounts ?? []).map(a => a + ' Stars'))}${tp.allow_custom ? ', and he can type his own amount' : ''}.`);
    else out.push('Tips are off.');
    const c = config.credits;
    if (f.credits) out.push(`Credits: ${plural(c.free_messages ?? 0, 'free message')}, then ${plural(c.pack_messages ?? 0, 'message')} for ${c.pack_stars ?? '?'} Stars.`);
    else out.push('Credits are off. Chat is free.');
    if (f.free_media) out.push('Free media is on.');
    if (f.intent_boost) out.push('Offers come sooner when he asks to buy.');
    out.push('No offer on a message where he clearly says no.');
  }
  if (f.followups) {
    const s = config.followups?.steps ?? [];
    out.push(`Follow-ups after ${list(s.map(x => `${x.after_minutes} min`))} of silence, at most ${config.followups?.max_per_fan ?? 0} per fan. Only inside Telegram's 24 hour window.`);
  } else out.push('Follow-ups are off.');
  if (f.welcome_back) {
    const h = config.welcome_back?.quiet_hours ?? 0;
    out.push(h > 0 ? `A fan who was quiet for ${plural(h, 'hour')} gets a welcome back line.` : 'Welcome back is on but the quiet time is 0, so it never shows.');
  } else out.push('Welcome back is off.');
  if (f.takeover_pause) out.push('The bot pauses while the creator types.');
  out.push(f.ai_disclosure ? 'AI disclosure is on. She may say she is an AI herself.' : 'AI disclosure is off. She never brings up being an AI, never uses the creator\'s name for it, and still answers honestly if a fan sincerely asks.');
  if (t.send_gap_seconds != null) out.push(`Sends are at least ${plural(t.send_gap_seconds, 'second')} apart.`);
  if (t.reply_delay_min != null && t.reply_delay_max != null) out.push(`Each reply waits ${t.reply_delay_min} to ${t.reply_delay_max} seconds.`);
  if (config?.model) out.push(`Model: ${config.model.id ?? 'none picked'}. Replies up to about ${config.model.reply_words ?? '?'} words.`);
  return out;
}
