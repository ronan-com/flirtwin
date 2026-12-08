// Chat completions client for an OpenRouter compatible service, and the checks every reply must pass
// before a fan can see it. On any doubt there is no reply: silence is the safe failure.
import { looksLikeSecret } from './schema.js';
import { FIXED_HEADER } from './prompt.js';

export class ModelError extends Error {
  constructor(message) { super(message); this.name = 'ModelError'; }
}

// Set here so every provider behind the service samples the same way.
const TEMPERATURE = 0.9;

export function createModel({ baseUrl, apiKey, timeoutMs = 30000, fetchImpl = globalThis.fetch }) {
  const base = String(baseUrl).replace(/\/+$/, '');
  // Chat replies need no thinking step. Left on, it can use the whole token limit and send no text.
  const extra = /\/\/openrouter\.ai\//.test(`${base}/`) ? { reasoning: { enabled: false } } : {};
  return {
    ready: Boolean(apiKey),
    async complete({ model, system, messages, maxTokens = 600 }) {
      if (!apiKey) throw new ModelError('V4_MODEL_API_KEY is not set');
      let res, json;
      try {
        res = await fetchImpl(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, ...messages], max_tokens: maxTokens, temperature: TEMPERATURE, ...extra }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        json = await res.json();
      } catch (e) {
        throw new ModelError(e?.name === 'TimeoutError' ? 'the model timed out' : 'the model could not be reached');
      }
      if (!res.ok) throw new ModelError(`the model service answered ${res.status}`);
      if (json?.choices?.[0]?.finish_reason === 'length') throw new ModelError('the reply was cut off');
      const text = json?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) throw new ModelError('the model sent no text');
      return text;
    },
  };
}

const PERSON = ['person', 'human', 'woman', 'man', 'guy', 'lady', 'gi' + 'rl', 'boy'].join('|');
// Backstop for the fixed prompt part: a reply that denies being an AI never leaves.
const DENIES_AI = new RegExp([
  `\\bi(?:'|\\u2019)?m (?:not|no) (?:a |an )?(?:bot|ai|a\\.i\\.|robot|chat ?bot|program|machine)\\b`,
  `\\bi am (?:not|no) (?:a |an )?(?:bot|ai|a\\.i\\.|robot|chat ?bot|program|machine)\\b`,
  `\\bi(?:(?:'|\\u2019)?m| am) (?:a |an )?(?:real |actual )(?:live )?(?:${PERSON})\\b`,
  `\\bi(?:(?:'|\\u2019)?m| am) (?:a )?human\\b`,
  // short texting forms: "nah not a bot", "i'm real"
  `(?:^|[.!?]\\s+|\\b(?:no|nah|nope|lol|haha)[,.!]? )(?:def(?:initely)? |totally |100% )?not (?:a |an )?(?:bot|ai|robot)\\b`,
  `\\bi(?:(?:'|\\u2019)?m| am) (?:very |totally |100% )?real\\b(?! +(?!haha|lol|babe)[a-z])`,
  `\\b(?:it(?:'|\\u2019)?s|this is) (?:really |actually )?me typing\\b`,
  `\\bi(?:(?:'|\\u2019)?m| am) (?:really |actually )?(?:the one )?typing (?:this|these|myself)\\b`,
].join('|'), 'i');
const LINK = /\b(?:https?:\/\/|www\.)\S+|\bt\.me\/\S+/i;
const PRICE = /\b\d[\d,.]*\s*(?:stars?\b|⭐)|[$£€]\s?\d/i;

// Model special tokens and markup. "<3" is fine.
const JUNK = /<[\uFF5C|]|\u2581|<\/?[a-z!?][^>]*>|<\?xml|```/i;

// Returns { text } or { problem }.
export function cleanReply(raw, { words = 24 } = {}) {
  let text = String(raw ?? '').replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').trim();
  text = text.replace(/^"([\s\S]*)"$/, '$1').trim();
  text = text.replace(/\s*[–—]\s*/g, ', ').replace(/^, |, $/g, '').replace(/\n\s*\n+/g, '\n').trim();
  if (!text) return { problem: 'empty' };
  if (JUNK.test(text)) return { problem: 'has code or model tokens' };
  if (text.includes(FIXED_HEADER) || text.includes('[Hidden line')) return { problem: 'repeats the instructions' };
  if (LINK.test(text)) return { problem: 'has a link' };
  if (PRICE.test(text)) return { problem: 'states a price' };
  if (looksLikeSecret(text)) return { problem: 'looks like a key' };
  if (DENIES_AI.test(text)) return { problem: 'claims to be human or typing in person' };
  const max = Math.max(40, words * 2);
  const parts = text.split(/\s+/);
  if (parts.length > max) {
    const cut = parts.slice(0, max).join(' ');
    const end = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('!'), cut.lastIndexOf('?'));
    text = end > 20 ? cut.slice(0, end + 1) : cut;
  }
  return { text: text.slice(0, 1500) };
}

// Chat lines to model messages. Lines in a row from the same side are joined, and an album
// (the same "[sent a ...]" line many times) becomes one counted line.
export function toMessages(lines) {
  const grouped = [];
  for (const l of lines) {
    const role = l.role === 'fan' ? 'user' : 'assistant';
    const last = grouped.at(-1);
    if (last && last.role === role && last.text === l.text && /^\[sent [^\]]*\]$/.test(l.text)) last.times++;
    else grouped.push({ role, text: l.text, times: 1 });
  }
  const out = [];
  for (const g of grouped) {
    const content = g.times > 1 ? `${g.text} (${g.times} times)` : g.text;
    if (out.at(-1)?.role === g.role) out.at(-1).content += `\n${content}`;
    else out.push({ role: g.role, content });
  }
  return out;
}
