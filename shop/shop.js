// Half height bundle shop. The server decides who may see it and what each bundle costs.
// Telegram opens it half height through a link with mode=compact, so expand() is never called.
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const img = src => Object.assign(new Image(), { src, alt: '' });
const bg = (node, src) => { node.style.backgroundImage = `url("${encodeURI(src)}")`; };
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function tile(b) {
  const t = el('button', 'tile');
  t.type = 'button';
  const cover = el('span', 'cover');
  bg(cover, b.cover);
  const info = el('span', 'info');
  const pills = el('span', 'pills');
  if (b.photos) pills.append(el('span', 'pill', `📸 ${b.photos}`));
  if (b.videos) pills.append(el('span', 'pill', `🎥 ${b.videos}`));
  const thumbs = el('span', 'thumbs');
  thumbs.append(...b.thumbs.map(img));
  const more = b.photos + b.videos - b.thumbs.length;
  if (more > 0 && b.thumbs.length) thumbs.append(el('span', '', `+${more}`));
  info.append(el('b', '', b.title), pills, thumbs);
  t.append(cover, el('span', 'lock', '🔒'), el('span', 'price', `⭐ ${b.stars}`), info);
  t.addEventListener('click', () => open(b));
  return t;
}

function show(detail) {
  $('detail').hidden = !detail;
  $('grid').hidden = detail;
  window.scrollTo(0, 0);
}

let current = null;

function label() {
  $('buy').textContent = current.owned ? 'Already yours, check the chat' : `Unlock🔓•☆${current.stars}`;
  $('buy').disabled = Boolean(current.owned);
}

function open(b) {
  current = b;
  const slides = b.media.map(m => {
    const s = el('div', m.video ? 'slide video' : 'slide');
    s.append(img(m.src));
    return s;
  });
  $('gallery').replaceChildren(...slides);
  $('gallery').scrollLeft = 0;
  position();
  $('title').textContent = b.title;
  $('counts').textContent = [b.photos && plural(b.photos, 'photo'), b.videos && plural(b.videos, 'video')].filter(Boolean).join(' · ');
  $('note').textContent = '';
  label();
  show(true);
}

function position() {
  const g = $('gallery');
  const n = g.children.length;
  const step = n > 1 ? g.children[1].offsetLeft - g.children[0].offsetLeft : 1;
  const at = g.scrollLeft + g.clientWidth >= g.scrollWidth - 4 ? n : Math.min(n, Math.round(g.scrollLeft / step) + 1);
  $('position').textContent = n > 1 ? `swipe · ${at} of ${n}` : '';
}
$('gallery').addEventListener('scroll', position, { passive: true });

const app = window.Telegram?.WebApp;
async function api(path, extra) {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ initData: app?.initData ?? '', ...extra }) });
  const out = await res.json();
  if (!res.ok) throw new Error(out.error);
  return out;
}

async function buy() {
  const b = current;
  $('buy').disabled = true;
  $('note').textContent = '';
  try {
    const r = await api('api/buy', { bundle: b.id });
    if (r.owned) { b.owned = true; return label(); }
    app.openInvoice(r.link, status => {
      if (status === 'paid') {
        b.owned = true;
        $('note').textContent = 'Paid. Your photos are on the way to the chat.';
        setTimeout(() => app.close(), 1500);
      }
      label();
    });
  } catch (e) {
    $('note').textContent = e.message;
    label();
  }
}

$('back').addEventListener('click', () => show(false));
$('buy').addEventListener('click', buy);

app?.ready();
try {
  const data = await api('api/bundles');
  $('name').textContent = data.name;
  $('line').textContent = data.line;
  $('avatar').src = data.avatar;
  const single = b => b.photos + b.videos === 1;
  const section = (title, list) => (list.length ? [el('h3', '', title), ...list.map(tile)] : []);
  $('grid').append(...section('Bundles 🔞', data.bundles.filter(b => !single(b))), ...section('Single pics & vids', data.bundles.filter(single)));
  const wanted = data.bundles.find(b => b.id === data.open);
  if (wanted) open(wanted);
  if (!data.bundles.length) $('empty').textContent = 'Nothing here yet.';
} catch (e) {
  $('empty').textContent = e.message;
}
