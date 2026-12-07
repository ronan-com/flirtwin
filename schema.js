// Reads schema.json (the one list of fields and bounds) and checks a config document against it.
// The same schema.json is sent to the dashboard so it can show min and max.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCHEMA = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'schema.json'), 'utf8'));
export const FEATURES = SCHEMA.features.map(f => f.key);
export const MODEL_IDS = SCHEMA.models.map(m => m.id);
const BLOCKS = Object.entries(SCHEMA.blocks);

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = v => JSON.parse(JSON.stringify(v));

// ---- lint ----
// Blocks: anything that looks like a bot token or an API key.
const SECRET_RES = [
  /\b\d{6,}:[A-Za-z0-9_-]{30,}/, // Telegram bot token
  /\bsk-[A-Za-z0-9_-]{16,}/, // OpenAI style
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, // JWT
  /\bapi[_ -]?key\s*[:=]\s*\S{8,}/i,
  /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/, // long random string
];
export const looksLikeSecret = text => SECRET_RES.some(re => re.test(text));
const PRICE_RE = /\b\d[\d,.]*\s*stars?\b/i;
const URL_RE = /\b(?:https?:\/\/|www\.)\S+|\bt\.me\/\S+/i;
const DASH_RE = /[–—]/;
const TG_LINK_RE = /^https:\/\/t\.me\/[A-Za-z0-9_]{5,32}(\/[A-Za-z0-9_]{1,64})?(\?[A-Za-z0-9_=&-]{1,128})?$/;

// ---- labels for a path such as ladder.steps.2.stars ----
export function pathLabel(p) {
  const parts = String(p).split('.');
  if (parts[0] === 'features') return `Switch: ${SCHEMA.features.find(f => f.key === parts[1])?.label ?? parts[1]}`;
  const block = SCHEMA.blocks[parts[0]];
  if (!block) return p;
  if (parts.length === 1) return block.label;
  const fd = block.fields[parts[1]];
  if (!fd) return `${block.label}: ${parts[1]}`;
  if (fd.type === 'list' && parts.length >= 3) {
    const who = `${block.label} ${fd.noun} ${Number(parts[2]) + 1}`;
    return parts[3] ? `${who}: ${fd.item[parts[3]]?.label ?? parts[3]}` : who;
  }
  return `${block.label}: ${fd.label}`;
}

function defaultFor(fd) {
  if (fd.default !== undefined) return fd.default;
  if (fd.type === 'bool') return false;
  if (fd.type === 'text' || fd.type === 'lines') return '';
  if (fd.type === 'ids' || fd.type === 'int_list' || fd.type === 'list') return [];
  return null;
}

// ---- field checks. Returns the cleaned value. req = this part must be complete. ----
function checkField(fd, val, p, req, cx, lab = fd.label) {
  switch (fd.type) {
    case 'bool':
      if (typeof val !== 'boolean') { cx.err(p, `${lab}: must be on or off.`); return false; }
      return val;
    case 'int': {
      if (val === null || val === undefined) { if (req) cx.err(p, `${lab}: needed.`); return null; }
      if (!Number.isInteger(val) || val < fd.min || val > fd.max) { cx.err(p, `${lab}: must be a whole number from ${fd.min} to ${fd.max}.`); return null; }
      return val;
    }
    case 'text': case 'lines': {
      if (val === null || val === undefined) val = '';
      if (typeof val !== 'string') { cx.err(p, `${lab}: must be text.`); return ''; }
      val = val.replace(/\r\n?/g, '\n');
      if (val.length > fd.max) cx.err(p, `${lab}: too long (${val.length} of ${fd.max} characters).`);
      else if (req && val.trim().length < Math.max(fd.min, 0) ) cx.err(p, fd.min <= 1 ? `${lab}: can not be empty.` : `${lab}: needs at least ${fd.min} characters (now ${val.trim().length}).`);
      if (fd.tg_link) { if (val && !TG_LINK_RE.test(val)) cx.err(p, `${lab}: must be a https://t.me/ link.`); return val; }
      if (looksLikeSecret(val)) cx.err(p, `${lab}: looks like a bot token or API key. Remove it.`);
      if (fd.fan_text && DASH_RE.test(val)) cx.err(p, `${lab}: fans see this text, so no long dashes. Use a comma or a full stop.`);
      return val;
    }
    case 'enum': {
      const values = fd.values_from === 'models' ? MODEL_IDS : fd.values;
      if (val === null || val === undefined || val === '') { if (req) cx.err(p, `${lab}: pick one.`); return null; }
      if (!values.includes(val)) { cx.err(p, `${lab}: pick one from the list.`); return null; }
      return val;
    }
    case 'ids': {
      if (val === null || val === undefined) val = [];
      if (!Array.isArray(val) || val.some(v => !Number.isInteger(v) || v < 1)) { cx.err(p, `${lab}: must be a list of media items.`); return []; }
      if (new Set(val).size !== val.length) cx.err(p, `${lab}: the same item is picked twice.`);
      if (val.length > fd.max) cx.err(p, `${lab}: at most ${fd.max} items.`);
      if (cx.mediaOk) { const bad = val.filter(id => !cx.mediaOk(id)); if (bad.length) cx.err(p, `${lab}: item ${bad.join(', ')} is not in this creator's library.`); }
      return [...val];
    }
    case 'int_list': {
      if (val === null || val === undefined) val = [];
      if (!Array.isArray(val)) { cx.err(p, `${lab}: must be a list of numbers.`); return []; }
      if (val.length > fd.max) cx.err(p, `${lab}: at most ${fd.max} amounts.`);
      if (req && val.length < fd.min) cx.err(p, `${lab}: needs at least ${fd.min}.`);
      val.forEach((v, i) => {
        if (!Number.isInteger(v) || v < fd.item_min || v > fd.item_max) cx.err(`${p}.${i}`, `${lab}: amount ${i + 1} must be a whole number from ${fd.item_min} to ${fd.item_max}.`);
      });
      if (val.every(Number.isInteger)) {
        for (let i = 1; i < val.length; i++) if (val[i] <= val[i - 1]) { cx.err(p, `${lab}: amounts must go up and none may repeat.`); break; }
      }
      return val.map(v => (Number.isInteger(v) ? v : null));
    }
    case 'list': {
      if (val === null || val === undefined) val = [];
      if (!Array.isArray(val)) { cx.err(p, `${lab}: must be a list.`); return []; }
      if (val.length > fd.max) cx.err(p, `${lab}: at most ${fd.max}.`);
      if (req && val.length < fd.min) cx.err(p, `${lab}: needs at least ${fd.min}.`);
      const out = val.map((it, i) => {
        const ip = `${p}.${i}`;
        const prefix = `${blockLabelOf(p)} ${fd.noun} ${i + 1}`;
        if (!isObj(it)) { cx.err(ip, `${prefix}: must be an object.`); return emptyItem(fd); }
        unknownKeys(it, fd.item, ip, cx, prefix);
        const o = {};
        for (const [k, sub] of Object.entries(fd.item)) {
          if (!(k in it)) cx.err(`${ip}.${k}`, `${prefix}: ${sub.label} is missing.`);
          o[k] = checkField(sub, it[k], `${ip}.${k}`, req && sub.type !== 'ids', cx, `${prefix}: ${sub.label}`);
        }
        return o;
      });
      if (fd.ascending) {
        for (let i = 1; i < out.length; i++) {
          const a = out[i - 1][fd.ascending], b = out[i][fd.ascending];
          if (Number.isInteger(a) && Number.isInteger(b) && b <= a) cx.err(`${p}.${i}.${fd.ascending}`, `${blockLabelOf(p)} ${fd.noun} ${i + 1}: must come later than ${fd.noun} ${i} (${a}).`);
        }
      }
      if (fd.ascending_warn) {
        for (let i = 1; i < out.length; i++) {
          const a = out[i - 1][fd.ascending_warn], b = out[i][fd.ascending_warn];
          if (Number.isInteger(a) && Number.isInteger(b) && b < a) cx.warn(`${p}.${i}.${fd.ascending_warn}`, `${blockLabelOf(p)} ${fd.noun} ${i + 1} costs less than ${fd.noun} ${i}. Cheapest first works best.`);
        }
      }
      return out;
    }
    default:
      throw new Error(`Unknown field type ${fd.type}`);
  }
}
const blockLabelOf = p => SCHEMA.blocks[p.split('.')[0]].label;
const emptyItem = fd => Object.fromEntries(Object.entries(fd.item).map(([k, sub]) => [k, defaultFor(sub)]));
function unknownKeys(obj, allowed, p, cx, label) {
  for (const k of Object.keys(obj)) if (!(k in allowed)) cx.err(p ? `${p}.${k}` : k, `${label}: unknown field "${k}".`);
}

// Which offers still need media (only for switches that are on).
export function needsMedia(cfg) {
  const out = [];
  if (cfg.features.ladder) cfg.ladder.steps.forEach((s, i) => { if (s.media.length < SCHEMA.blocks.ladder.fields.steps.item.media.min) out.push({ path: `ladder.steps.${i}.media`, label: `Ladder step ${i + 1}` }); });
  if (cfg.features.bundle && cfg.bundle.media.length < SCHEMA.blocks.bundle.fields.media.min) out.push({ path: 'bundle.media', label: 'Bundle' });
  return out;
}

// Check a whole document. opts.mediaOk(id) tells if an item is in this creator's library (skipped when absent).
// Returns { errors, warnings, needs_media, clean }. clean is trusted only when errors is empty.
export function validate(doc, opts = {}) {
  const errors = [], warnings = [];
  const cx = { mediaOk: opts.mediaOk, err: (path, message) => errors.push({ path, message }), warn: (path, message) => warnings.push({ path, message }) };
  const clean = {};
  if (!isObj(doc)) {
    cx.err('', 'The settings must be one object.');
    return { errors, warnings, needs_media: [], clean: emptyConfig() };
  }
  unknownKeys(doc, { features: 1, ...SCHEMA.blocks }, '', cx, 'Settings');
  // switches
  clean.features = {};
  const f = isObj(doc.features) ? doc.features : (cx.err('features', 'Switches are missing.'), {});
  unknownKeys(f, Object.fromEntries(FEATURES.map(k => [k, 1])), 'features', cx, 'Switches');
  for (const fd of SCHEMA.features) {
    if (!(fd.key in f)) cx.err(`features.${fd.key}`, `Switch ${fd.label} is missing.`);
    clean.features[fd.key] = checkField({ type: 'bool', label: `Switch ${fd.label}` }, f[fd.key], `features.${fd.key}`, false, cx);
  }
  const bot = clean.features.bot === true;
  // blocks
  for (const [bk, bd] of BLOCKS) {
    const src = doc[bk];
    clean[bk] = {};
    // A block or field that has a default may be left out, so settings saved before it existed stay good.
    if (src === undefined && Object.values(bd.fields).every(fd => fd.default !== undefined)) { for (const [fk, fd] of Object.entries(bd.fields)) clean[bk][fk] = fd.default; continue; }
    if (!isObj(src)) { cx.err(bk, `${bd.label}: missing.`); for (const [fk, fd] of Object.entries(bd.fields)) clean[bk][fk] = defaultFor(fd); continue; }
    unknownKeys(src, bd.fields, bk, cx, bd.label);
    const required = bd.switch ? clean.features[bd.switch] === true : bot;
    for (const [fk, fd] of Object.entries(bd.fields)) {
      if (!(fk in src) && fd.default !== undefined) { clean[bk][fk] = fd.default; continue; }
      if (!(fk in src)) cx.err(`${bk}.${fk}`, `${bd.label}: ${fd.label} is missing.`);
      clean[bk][fk] = checkField(fd, src[fk], `${bk}.${fk}`, required && fd.type !== 'ids', cx, `${bd.label}: ${fd.label}`);
    }
  }
  // fields that depend on others
  const p = clean.prompts;
  const total = p.persona.length + p.selling.length + p.style.length + p.rules.length;
  if (total > SCHEMA.limits.prompt_total) cx.err('prompts', `Prompts: too long together (${total} of ${SCHEMA.limits.prompt_total} characters).`);
  const t = clean.timing;
  if (t.reply_delay_min !== null && t.reply_delay_max !== null && t.reply_delay_min > t.reply_delay_max) cx.err('timing.reply_delay_min', 'Timing: the shortest reply delay is longer than the longest.');
  // lint
  for (const k of ['persona', 'selling', 'style', 'rules']) {
    const label = `Prompts: ${SCHEMA.blocks.prompts.fields[k].label}`;
    const pm = PRICE_RE.exec(p[k]);
    if (pm) cx.warn(`prompts.${k}`, `${label}: "${pm[0]}" looks like a price. Prices belong in the offer fields.`);
    const um = URL_RE.exec(p[k]);
    if (um) cx.warn(`prompts.${k}`, `${label}: has a web link. Links do not belong in prompts.`);
  }
  // media still missing
  const nm = needsMedia(clean);
  if (bot) for (const n of nm) cx.err(n.path, `${n.label}: needs media before the bot can be on.`);
  return { errors, warnings, needs_media: nm, clean };
}

// A blank document: everything off, nothing filled in.
export function emptyConfig() {
  const c = { features: Object.fromEntries(FEATURES.map(k => [k, false])) };
  for (const [bk, bd] of BLOCKS) c[bk] = Object.fromEntries(Object.entries(bd.fields).map(([k, fd]) => [k, defaultFor(fd)]));
  return c;
}

// Field by field difference. Lists of objects (steps) are compared step by step.
export function diffConfig(a, b) {
  const out = [];
  const walk = (x, y, p) => {
    if (isObj(x) && isObj(y)) {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], p ? `${p}.${k}` : k);
    } else if (Array.isArray(x) && Array.isArray(y) && [...x, ...y].some(isObj)) {
      for (let i = 0; i < Math.max(x.length, y.length); i++) walk(x[i], y[i], `${p}.${i}`);
    } else if (JSON.stringify(x ?? null) !== JSON.stringify(y ?? null)) {
      out.push({ path: p, label: pathLabel(p), old: x ?? null, new: y ?? null });
    }
  };
  walk(a, b, '');
  return out;
}

export { clone, isObj };
