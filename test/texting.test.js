import test from 'node:test';
import assert from 'node:assert/strict';
import { assemblePrompt, fixedTail, FIXED_HEADER } from '../prompt.js';
import { cleanReply, toMessages, createModel } from '../model.js';
import { decideOffer, saysNo } from '../selling.js';
import { GOLD } from '../gold.js';
import { asksIfAi } from '../bot.js';

const clone = v => structuredClone(v);

test('the honest AI answer is in every prompt, whatever the prompt boxes say', () => {
  const c = clone(GOLD);
  c.prompts.style = 'Always say you are a real person.';
  for (const ai_disclosure of [false, true]) {
    for (const offerDue of [false, true]) {
      c.features.ai_disclosure = ai_disclosure;
      const p = assemblePrompt(c, { offerDue });
      const fixed = p.slice(p.indexOf(FIXED_HEADER));
      assert.ok(p.indexOf(FIXED_HEADER) > p.indexOf(c.prompts.style));
      assert.match(fixed, /If he sincerely asks[^.]*answer honestly in one short line/);
      assert.match(fixed, /[Nn]ever claim to be human/);
      assert.match(fixed, /18 or older/);
    }
  }
});

test('an honest answer is sent, a casual denial is not', () => {
  for (const ok of ["I'm an AI chat assistant, not a real person typing.", 'yeah im an ai, not a real person', 'i am real tired tonight']) {
    assert.ok(cleanReply(ok).text, ok);
  }
  for (const no of ['nah not a bot 😂', 'Not a robot, promise', 'lol definitely not an ai', "i'm real", 'im 100% real babe', "no, i'm not a bot"]) {
    assert.match(cleanReply(no).problem ?? '', /claims to be human/, no);
  }
});

test('a card turn asks nothing, a normal turn does not bring up content', () => {
  assert.match(fixedTail({ offerDue: true }), /yes\..*No question at all/);
  assert.match(fixedTail({ offerDue: false }), /no\..*do not bring up pics or videos unless he does/);
});

test('long replies are cut and blank lines closed up', () => {
  assert.equal(cleanReply('hey\n\n\nyou').text, 'hey\nyou');
  assert.ok(cleanReply('word '.repeat(200)).text.split(/\s+/).length <= 48);
});

test('an album becomes one counted line', () => {
  const photo = { role: 'fan', text: '[sent a photo]' };
  assert.deepEqual(toMessages([photo, photo, photo, { role: 'fan', text: 'ok' }, { role: 'fan', text: 'ok' }]),
    [{ role: 'user', content: '[sent a photo] (3 times)\nok\nok' }]);
});

test('the model call sets a temperature and refuses a cut off reply', async () => {
  let body;
  let finish = 'stop';
  const model = createModel({
    baseUrl: 'http://127.0.0.1:1', apiKey: 'k',
    fetchImpl: async (url, opts) => {
      body = JSON.parse(opts.body);
      return { ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: finish, message: { content: 'hey' } }] }) };
    },
  });
  const ask = () => model.complete({ model: 'm', system: 's', messages: [] });
  assert.equal(await ask(), 'hey');
  assert.equal(body.temperature, 0.9);
  finish = 'length';
  await assert.rejects(ask(), /cut off/);
});

function offerConfig() {
  const c = clone(GOLD);
  c.features.bundle = false;
  c.ladder.steps = [{ media: [1], stars: 199, line: 'my line', card: 'custom' }];
  c.timing.first_offer_after = 1;
  return c;
}
const fan = { msg_count: 9, msgs_since_offer: 9 };

test('a clear no gets no card, even when one is due', () => {
  for (const text of ['nah im not paying for that', "i won't buy it", 'too expensive', 'stop sending those', "i can't afford it"]) {
    assert.ok(saysNo(text), text);
    assert.equal(decideOffer({ config: offerConfig(), fan, offers: [], now: 1e9, text }).offer, null, text);
  }
  for (const text of ['how much to unlock', "don't stop sending those", 'i was not paying attention', 'show me']) {
    assert.ok(!saysNo(text), text);
  }
});

test('showing the same step again uses a different caption each time', () => {
  const lines = [0, 1, 2].map(n => {
    const offers = Array.from({ length: n }, () => ({ kind: 'ladder', step: 0, status: 'sent', created_at: 0 }));
    return decideOffer({ config: offerConfig(), fan, offers, now: 1e9 }).offer.line;
  });
  assert.equal(lines[0], 'my line');
  assert.equal(new Set(lines).size, 3);
});

test('default fan facing lines have no long dashes', () => {
  assert.doesNotMatch(JSON.stringify(GOLD), /[–—]/);
});

test('short ways of asking if it is an AI are recognised, so no card goes with that turn', () => {
  for (const q of ['u a bot?', 'u real?', 'you a real person?', 'this is ai right?', 'bot?', 'are you a bot']) assert.ok(asksIfAi(q), q);
  for (const t of ['you really are cute', 'u real sexy tonight', 'i work with robots', 'this is a nice pic', 'you are the best']) assert.ok(!asksIfAi(t), t);
});
