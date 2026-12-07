// The shop page's own small server. It is separate from the dashboard so that only this one is ever made public.
// A fan is known only from Telegram's signed initData. Pictures sent to the page are approved previews, never clean files.
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';

const PAGES = { '/': ['index.html', 'text/html'], '/shop.css': ['shop.css', 'text/css'], '/shop.js': ['shop.js', 'text/javascript'] };
const DAY_S = 86400;

class ShopError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Returns { userId, startParam } when Telegram signed this data for our bot within the last day, else null.
export function checkInitData(initData, botToken, nowMs = Date.now()) {
  if (typeof initData !== 'string' || !initData || initData.length > 4096) return null;
  const p = new URLSearchParams(initData);
  const given = Buffer.from(p.get('hash') ?? '', 'hex');
  p.delete('hash');
  const text = [...p].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const key = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const want = createHmac('sha256', key).update(text).digest();
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  const age = nowMs / 1000 - Number(p.get('auth_date'));
  if (!(age >= -60 && age <= DAY_S)) return null;
  let userId;
  try { userId = JSON.parse(p.get('user')).id; } catch { return null; }
  return Number.isSafeInteger(userId) ? { userId, startParam: p.get('start_param') ?? '' } : null;
}

// Signs a picture path so it can only be fetched by someone the shop was opened for, for one day.
const sign = (botToken, itemId, exp) => createHmac('sha256', botToken).update(`pic:${itemId}:${exp}`).digest('hex').slice(0, 32);

// <data dir>/shop/<creator>.json: { name, line, bundles: [{ title, stars, items: [item ids] }] }
export function readCatalogue({ dataDir, media, creator, log = () => {} }) {
  const file = path.join(dataDir, 'shop', `${creator}.json`);
  if (!existsSync(file)) throw new ShopError(404, 'There is nothing in this shop yet.');
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const bundles = (doc.bundles ?? []).map((b, id) => {
    const items = (b.items ?? []).map(i => media.get(i));
    const ok = items.length >= 1 && items.length <= 10 && Number.isInteger(b.stars) && b.stars >= 1
      && items.every(i => i && i.creator === creator && i.preview_status === 'approved' && i.preview_path);
    if (!ok) log(`shop: bundle ${id} of ${creator} is left out (1 to 10 items of this creator, each with an approved preview)`);
    return ok ? { id, title: String(b.title), stars: b.stars, items } : null;
  }).filter(Boolean);
  return { name: String(doc.name ?? creator), line: String(doc.line ?? ''), bundles };
}

export function createShopServer({ db, media, accounts, control, cards, botToken, openerToken = botToken, dataDir, publicDir = path.join(ROOT, 'shop'), now = () => Date.now(), log = () => {} }) {
  const catalogue = creator => readCatalogue({ dataDir, media, creator, log });

  // Who is asking, and which Business account's chat they came from.
  function visitor(body) {
    const who = checkInitData(body.initData, openerToken, now());
    if (!who) throw new ShopError(401, 'Please open the shop from the chat again.');
    if (control.stopped()) throw new ShopError(503, 'The shop is closed right now.');
    // start parameter: the account id, optionally followed by _ and the bundle to open
    const [, accountId, bundle] = /^(\d{1,15})(?:_(\d{1,3}))?$/.exec(who.startParam) ?? [];
    const account = accountId ? accounts.get(Number(accountId)) : null;
    if (!account || account.active !== 1) throw new ShopError(404, 'This shop is not available.');
    const fan = db.prepare('SELECT * FROM fans WHERE account_user_id=? AND fan_id=?').get(account.account_user_id, who.userId);
    if (!fan || fan.blocked_reason || !control.fanAllowed(who.userId)) throw new ShopError(403, 'This shop is not available to you.');
    return { account, fan, wanted: bundle === undefined ? null : Number(bundle) };
  }

  const owned = (account, fan, items) => db.prepare("SELECT id FROM offers WHERE kind='shop' AND account_user_id=? AND fan_id=? AND status IN ('paid','delivered')")
    .all(account.account_user_id, fan.fan_id)
    .some(o => db.prepare('SELECT item_id FROM offer_items WHERE offer_id=? ORDER BY pos').all(o.id).map(r => r.item_id).join() === items.map(i => i.id).join());

  const routes = {
    '/api/bundles': body => {
      const { account, fan, wanted } = visitor(body);
      const c = catalogue(account.creator);
      const exp = Math.floor(now() / 1000) + DAY_S;
      const pic = i => `pic/${i.id}?e=${exp}&s=${sign(botToken, i.id, exp)}`;
      return {
        open: wanted, name: c.name, line: c.line, avatar: c.bundles[0] ? pic(c.bundles[0].items[0]) : '',
        bundles: c.bundles.map(b => ({
          id: b.id, title: b.title, stars: control.price(b.stars), owned: owned(account, fan, b.items),
          photos: b.items.filter(i => i.type === 'photo').length, videos: b.items.filter(i => i.type === 'video').length,
          cover: pic(b.items[0]), thumbs: b.items.slice(1, 4).map(pic),
          media: b.items.map(i => ({ src: pic(i), video: i.type === 'video' })),
        })),
      };
    },
    '/api/buy': async body => {
      const { account, fan } = visitor(body);
      const b = catalogue(account.creator).bundles.find(x => x.id === body.bundle);
      if (!b) throw new ShopError(404, 'That bundle is gone.');
      const r = await cards.shopOffer({
        itemIds: b.items.map(i => i.id), fanId: fan.fan_id, chatId: fan.chat_id, connectionId: account.connection_id,
        accountUserId: account.account_user_id, stars: control.price(b.stars), title: b.title,
      });
      return r.owned ? { owned: true } : { link: r.link };
    },
  };

  function reply(res, status, type, body) {
    res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    res.end(body);
  }
  const json = (res, status, obj) => reply(res, status, 'application/json', JSON.stringify(obj));

  async function readBody(req) {
    let size = 0;
    const parts = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 8192) throw new ShopError(413, 'Too large.');
      parts.push(chunk);
    }
    try {
      const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (v && typeof v === 'object') return v;
    } catch { /* below */ }
    throw new ShopError(400, 'Bad request.');
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://shop');
      if (req.method === 'GET' && Object.hasOwn(PAGES, url.pathname)) {
        const [file, type] = PAGES[url.pathname];
        return reply(res, 200, type, readFileSync(path.join(publicDir, file)));
      }
      const m = req.method === 'GET' && /^\/pic\/(\d{1,15})$/.exec(url.pathname);
      if (m) {
        const exp = Number(url.searchParams.get('e'));
        const item = url.searchParams.get('s') === sign(botToken, Number(m[1]), exp) && exp > now() / 1000 ? media.get(Number(m[1])) : null;
        if (!item || item.preview_status !== 'approved' || !item.preview_path || !existsSync(media.abs(item.preview_path))) throw new ShopError(404, 'Not found.');
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
        return createReadStream(media.abs(item.preview_path)).on('error', () => res.destroy()).pipe(res);
      }
      if (req.method === 'POST' && Object.hasOwn(routes, url.pathname)) return json(res, 200, await routes[url.pathname](await readBody(req)));
      throw new ShopError(404, 'Not found.');
    } catch (e) {
      if (!(e instanceof ShopError)) log(`shop: ${e.message}`);
      if (res.headersSent) return res.destroy();
      return json(res, e instanceof ShopError ? e.status : 500, { error: e instanceof ShopError ? e.message : 'Something went wrong. Please try again.' });
    }
  });
}
