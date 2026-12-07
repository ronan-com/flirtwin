'use strict';
const $ = id => document.getElementById(id);
const tokenInput = $('token');
tokenInput.value = localStorage.getItem('v4token') || '';
tokenInput.addEventListener('change', () => { localStorage.setItem('v4token', tokenInput.value.trim()); location.reload(); });

function say(text, kind) {
  const m = $('msg');
  m.textContent = text || '';
  m.className = 'msg' + (kind ? ' ' + kind : '');
}
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'x-v4-token': tokenInput.value.trim(), ...(opts.headers || {}) } });
  if (opts.raw && res.ok) return res;
  let body = null;
  try { body = await res.json(); } catch (e) { /* not json */ }
  if (!res.ok) throw new Error((body && body.error) || 'Request failed (' + res.status + ')');
  return body;
}
function badge(status) {
  const s = document.createElement('span');
  s.className = 'badge ' + status;
  s.textContent = status.replace('_', ' ');
  return s;
}

const pages = {
  async upload() {
    const params = new URLSearchParams(location.search);
    const fixed = params.get('creator');
    const ret = params.get('return');
    const safeRet = ret && ret.startsWith('/') && !ret.startsWith('//') ? ret : null;
    const fill = async () => {
      try {
        const { creators } = await api('/api/creators');
        const dl = $('creators');
        dl.textContent = '';
        creators.forEach(g => { const o = document.createElement('option'); o.value = g.creator; dl.appendChild(o); });
      } catch (e) { /* token not set yet */ }
    };
    fill();
    if (fixed) {
      $('creator').value = fixed;
      $('creatorbox').hidden = true;
      document.querySelector('a.back').href = safeRet || '/creator.html?c=' + encodeURIComponent(fixed);
      $('done').href = safeRet || '/creator.html?c=' + encodeURIComponent(fixed);
    }
    let blobUrl = null, itemId = null;
    const show = async () => {
      const { item } = await api('/api/items/' + itemId);
      $('facts').textContent = 'Preview: ' + item.preview_status.replace('_', ' ') + (item.box_count === null ? '' : '. Regions found: ' + item.box_count + ', covered ' + Math.round((item.cover || 0) * 100) + '%') + '.';
      $('note').textContent = item.preview_note || '';
      const img = $('preview');
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      blobUrl = null; img.hidden = true;
      if (item.has_preview) {
        const res = await api('/api/items/' + itemId + '/preview', { raw: true });
        blobUrl = URL.createObjectURL(await res.blob());
        img.src = blobUrl; img.hidden = false;
      }
      $('approve').disabled = !['made', 'needs_check'].includes(item.preview_status);
      $('reject').disabled = item.preview_status === 'none';
      $('result').hidden = false;
    };
    const act = (name, busy, okText) => async () => {
      say(busy || 'Working...');
      try { await api('/api/items/' + itemId + '/' + name, { method: 'POST' }); await show(); say(okText || 'Done', 'good'); } catch (e) { say(e.message, 'err'); }
    };
    $('approve').onclick = act('approve', null, 'Approved');
    $('reject').onclick = act('reject', null, 'Rejected');
    $('redo').onclick = act('redo', 'Making a stronger blur. Please wait.');
    $('form').addEventListener('submit', async ev => {
      ev.preventDefault();
      const f = $('file').files[0];
      if (!f) return say('Pick a file first', 'err');
      // the label is the file name; the price is set on the creator page
      const label = (f.name.replace(/\.[^.]*$/, '').replace(/[\u2013\u2014]/g, '-').trim() || 'Item').slice(0, 32);
      const q = new URLSearchParams({ creator: $('creator').value, label, stars: '199', style: 'custom', name: f.name });
      $('go').disabled = true;
      say('Uploading and making the preview. This can take a little while.');
      try {
        const { item } = await api('/api/upload?' + q, { method: 'POST', body: f });
        itemId = item.id;
        $('form').hidden = true;
        say('');
        await show();
      } catch (e) { say(e.message, 'err'); } finally { $('go').disabled = false; }
    });
  },

  async list() {
    try {
      const only = new URLSearchParams(location.search).get('creator');
      if (only) {
        $('uploadlink').href = '/upload.html?creator=' + encodeURIComponent(only);
        document.querySelector('a.back').href = '/creator.html?c=' + encodeURIComponent(only);
      }
      const { items } = await api('/api/items' + (only ? '?creator=' + encodeURIComponent(only) : ''));
      const root = $('items');
      if (!items.length) return say('Nothing uploaded yet');
      const groups = {};
      items.forEach(i => (groups[i.creator] = groups[i.creator] || []).push(i));
      Object.keys(groups).forEach(creator => {
        const h = document.createElement('h2'); h.textContent = creator; root.appendChild(h);
        const card = document.createElement('div'); card.className = 'card';
        groups[creator].forEach(i => {
          const a = document.createElement('a');
          a.className = 'itemrow'; a.href = '/item.html?id=' + i.id;
          const t = document.createElement('div');
          t.textContent = '#' + i.id + ' ' + (i.label || '(no label)') + ' ';
          t.appendChild(badge(i.preview_status));
          const s = document.createElement('small');
          s.textContent = i.type + ', ' + i.stars + ' Stars, ' + i.card_style + ' card';
          a.append(t, s); card.appendChild(a);
        });
        root.appendChild(card);
      });
    } catch (e) { say(e.message, 'err'); }
  },

  async item() {
    const id = new URLSearchParams(location.search).get('id');
    let blobUrl = null, clipUrl = null;
    const render = async () => {
      const { item } = await api('/api/items/' + id);
      $('title').textContent = '#' + item.id + ' ' + item.creator;
      $('facts').textContent = item.type + ', ' + item.stars + ' Stars, ' + item.card_style + ' card. Preview status: ' + item.preview_status.replace('_', ' ') +
        (item.box_count === null ? '' : '. Regions found: ' + item.box_count + ', covered ' + Math.round((item.cover || 0) * 100) + '%') + '. Redone ' + item.redo_count + ' times.';
      $('note').textContent = item.preview_note || '';
      $('label').value = item.label; $('stars').value = item.stars; $('style').value = item.card_style;
      $('box').hidden = false; $('edit').hidden = false;
      const img = $('preview');
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      blobUrl = null; img.hidden = true;
      if (item.has_preview) {
        const res = await api('/api/items/' + id + '/preview', { raw: true });
        blobUrl = URL.createObjectURL(await res.blob());
        img.src = blobUrl; img.hidden = false;
      }
      // A video goes out as the moving preview, so that is what gets checked before approving.
      const clip = $('clip');
      if (clipUrl) URL.revokeObjectURL(clipUrl);
      clipUrl = null; clip.hidden = true;
      if (item.has_clip) {
        const res = await api('/api/items/' + id + '/clip', { raw: true });
        clipUrl = URL.createObjectURL(await res.blob());
        clip.src = clipUrl; clip.hidden = false; img.hidden = true;
      }
      $('approve').disabled = !['made', 'needs_check'].includes(item.preview_status);
      $('reject').disabled = item.preview_status === 'none';
    };
    const act = (name, busy) => async () => {
      say(busy || 'Working...');
      try { await api('/api/items/' + id + '/' + name, { method: 'POST' }); await render(); say('Done', 'good'); } catch (e) { say(e.message, 'err'); }
    };
    $('approve').onclick = act('approve');
    $('reject').onclick = act('reject');
    $('redo').onclick = act('redo', 'Making a stronger blur. Please wait.');
    $('clean').onclick = async () => {
      try { const res = await api('/api/items/' + id + '/clean', { raw: true }); window.open(URL.createObjectURL(await res.blob()), '_blank'); } catch (e) { say(e.message, 'err'); }
    };
    $('edit').addEventListener('submit', async ev => {
      ev.preventDefault();
      try {
        await api('/api/items/' + id + '/update', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: $('label').value, stars: Number($('stars').value), card_style: $('style').value }) });
        await render(); say('Saved', 'good');
      } catch (e) { say(e.message, 'err'); }
    });
    try { await render(); } catch (e) { say(e.message, 'err'); }
  },
};
pages[document.body.dataset.page]();
