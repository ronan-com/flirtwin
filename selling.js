// Code decides when to offer, what to offer and the price. The model only writes chat text.
// Pure functions: everything comes in as arguments, nothing is read or written here.

const BUY_RE = /\b(buy|buying|purchase|unlock|how much|price|pay you|i(?:'| wi)?ll pay|send (?:me )?(?:a |the |some |more )?(?:pic|pics|photo|photos|picture|pictures|video|videos|vid|vids|more)|send (?:me )?(?:a |the |some |more |your )?(?:nude|nudes|tits|boobs|ass|pussy)|nudes?\b|show me|(?:wanna|want to) see|can i see|let me see)\b/i;
export const wantsToBuy = text => BUY_RE.test(String(text ?? ''));

// A clear no. No card goes out on that turn, even when one is due or he used a buying word.
const NO_RE = /\b(?:not|never|won['’]?t|can['’]?t|cannot|don['’]?t|do not|ain['’]?t)\s+(?:(?:going to|gonna|want to|wanna|be)\s+)?(?:buy|buying|pay|paying|purchase|purchasing|unlock|unlocking|spend|spending|afford)\b(?!\s+attention)|\btoo (?:expensive|pricey|much money)\b|\bno money\b|\bi(?:['’]?m| am) (?:so )?broke\b|(?<!(?:don['’]?t|do not|never) )\bstop (?:sending|selling|asking)\b|\bnot interested\b|\bleave me alone\b/i;
export const saysNo = text => NO_RE.test(String(text ?? ''));

// Captions for showing the same step again, so he does not read the same line twice.
const AGAIN_LINES = ['this one is still here', 'saved it for you', 'in case you were curious'];

const DAY = 86400000;
const LIVE = new Set(['created', 'sent', 'unknown', 'paid', 'delivered']); // may have reached him
const PAID = new Set(['paid', 'delivered']);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// offers: this fan's offers, oldest first: { kind, step, status, created_at }.
// fan: { msg_count, msgs_since_offer }. Returns { offer, why }. offer is null when nothing is due.
export function decideOffer({ config, fan, offers, now, text = '' }) {
  const f = config.features;
  const t = config.timing;
  const none = why => ({ offer: null, why });
  if (!f.selling) return none('selling is off');
  if (!f.ladder && !f.bundle) return none('ladder and bundle are off');
  if (saysNo(text)) return none('he said no, no offer on that turn');

  const mine = offers.filter(o => o.kind === 'ladder' || o.kind === 'bundle');
  const live = mine.filter(o => LIVE.has(o.status));
  const today = live.filter(o => now - o.created_at < DAY).length;
  if (today >= t.max_per_day) return none(`daily cap reached (${today} of ${t.max_per_day} in 24 hours)`);
  // A failed try counts for the cooldown too, so a broken card is not retried on every message.
  const last = mine.filter(o => o.status !== 'replaced').at(-1);
  const boost = f.intent_boost && wantsToBuy(text);
  if (!boost && last && now - last.created_at < t.min_minutes_between * 60000) return none(`cooldown: under ${plural(t.min_minutes_between, 'minute')} since the last offer`);

  let reason;
  if (boost) reason = 'he asked to buy';
  else if (!live.length) {
    if (fan.msg_count < t.first_offer_after) return none(`first offer after ${plural(t.first_offer_after, 'fan message')}, now ${fan.msg_count}`);
    reason = `${plural(fan.msg_count, 'fan message')}, first offer`;
  } else {
    if (fan.msgs_since_offer < t.offer_every) return none(`${plural(fan.msgs_since_offer, 'message')} since the last offer, needs ${t.offer_every}`);
    reason = `${plural(fan.msgs_since_offer, 'message')} since the last offer`;
  }
  if (last) reason += ', cooldown passed';

  const paid = mine.filter(o => PAID.has(o.status));
  const step = paid.filter(o => o.kind === 'ladder').reduce((n, o) => Math.max(n, (o.step ?? 0) + 1), 0);
  const steps = config.ladder.steps;
  const ladderLeft = f.ladder && step < steps.length;

  const lastPaid = offers.map((o, i) => (PAID.has(o.status) ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
  const ignored = offers.slice(lastPaid + 1).filter(o => (o.kind === 'ladder' || o.kind === 'bundle') && (o.status === 'sent' || o.status === 'unknown')).length;
  const bundleShown = live.some(o => o.kind === 'bundle');

  if (f.bundle && !bundleShown && (ignored >= config.bundle.after_ignored || (f.ladder && !ladderLeft))) {
    const b = config.bundle;
    const why = ignored >= b.after_ignored ? `${plural(ignored, 'offer')} ignored` : 'the ladder is finished';
    return {
      offer: { kind: 'bundle', step: null, media: b.media, stars: b.stars, line: b.caption, card: null },
      why: `sent the bundle: ${why}, ${reason}`,
    };
  }
  if (ladderLeft) {
    const s = steps[step];
    const shown = live.filter(o => o.kind === 'ladder' && o.step === step).length;
    const line = s.line && shown ? AGAIN_LINES[(shown - 1) % AGAIN_LINES.length] : s.line;
    return {
      offer: { kind: 'ladder', step, media: s.media, stars: s.stars, line, card: s.card },
      why: `sent step ${step + 1}: ${reason}`,
    };
  }
  return none(f.ladder ? 'the ladder is finished' : 'the bundle is not due');
}

// The next follow-up to send, or null. Only inside Telegram's 24 hour window after his last message.
export function followupDue({ config, fan, sentToday, now, windowMs = DAY - 5 * 60000 }) {
  if (!config.features.followups || !fan.last_fan_at) return null;
  const c = config.followups;
  const step = c.steps[fan.followups_since_msg];
  if (!step || sentToday >= c.max_per_fan) return null;
  const quiet = now - fan.last_fan_at;
  if (quiet >= windowMs || quiet < step.after_minutes * 60000) return null;
  return { text: step.text, number: fan.followups_since_msg + 1 };
}
