'use strict';
// Shared helpers for the dashboard pages (not used by the media pages, which have app.js).
const $ = id => document.getElementById(id);
const TOKEN_KEY = 'v4token';
let ME = { can_write: true, read_only: false };

// Small DOM builder: h('div', { class: 'x', onclick: fn }, child, 'text')
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e && k !== 'list') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  kids.flat(2).forEach(c => { if (c !== null && c !== undefined && c !== false) e.append(c.nodeType ? c : String(c)); });
  return e;
}

async function api(path, opts = {}) {
  const headers = { 'x-v4-token': localStorage.getItem(TOKEN_KEY) || '' };
  const init = { method: opts.method || 'GET', headers };
  if (opts.body !== undefined) { headers['content-type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
  const res = await fetch(path, init);
  if (opts.raw && res.ok) return res;
  let data = null;
  try { data = await res.json(); } catch (e) { /* not json */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || 'Request failed (' + res.status + ')');
    err.status = res.status;
    err.data = data || {};
    throw err;
  }
  return data;
}

// ---- time ----
function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  if (s < 86400 * 14) return Math.round(s / 86400) + ' d ago';
  return new Date(ms).toLocaleDateString();
}
const when = ms => h('span', { title: new Date(ms).toLocaleString() }, ago(ms));

// ---- tables ----
function table(heads, rows, cls) {
  return h('div', { class: 'tablewrap' }, h('table', { class: cls || '' },
    h('thead', {}, h('tr', {}, heads.map(x => h('th', {}, x)))),
    h('tbody', {}, rows.map(r => h('tr', {}, r.map(c => h('td', {}, c)))))));
}
const dot = on => h('span', { class: 'dot ' + (on ? 'on' : 'off'), 'aria-hidden': 'true' });
const stateText = on => h('span', { class: 'state' }, dot(on), on ? 'On' : 'Off');

// ---- messages ----
function toast(text, opts = {}) {
  let box = $('toasts');
  if (!box) { box = h('div', { id: 'toasts', class: 'toasts', 'aria-live': 'polite' }); document.body.append(box); }
  const t = h('div', { class: 'toast' + (opts.kind ? ' ' + opts.kind : '') }, h('span', {}, text));
  const gone = () => t.remove();
  if (opts.action) t.append(h('button', { type: 'button', class: 'link', onclick: () => { gone(); opts.onAction(); } }, opts.action));
  box.replaceChildren(t); // one message at a time, the newest replaces the last
  setTimeout(gone, opts.ms || 5000);
}

function sheet({ title, content, actions = [], closeLabel = 'Cancel', onClose }) {
  const onKey = ev => { if (ev.key === 'Escape') close(); };
  const footer = h('div', { class: 'sheetfoot' });
  const panel = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'sheethead' }, h('h2', {}, title)),
    h('div', { class: 'sheetbody' }, content), footer);
  const overlay = h('div', { class: 'overlay' }, panel);
  function close() { document.removeEventListener('keydown', onKey); overlay.remove(); if (onClose) onClose(); }
  const ctl = {
    close, panel,
    setActions(list) {
      footer.replaceChildren(...[{ label: closeLabel, kind: 'secondary', onClick: close }, ...list].map(a => h('button', {
        type: 'button', class: a.kind || '', disabled: !!a.disabled, onclick: ev => a.onClick(ev, ctl),
      }, a.label)));
    },
  };
  ctl.setActions(actions);
  overlay.addEventListener('click', ev => { if (ev.target === overlay) close(); });
  document.addEventListener('keydown', onKey);
  document.body.append(overlay);
  return ctl;
}

function confirmSheet({ title, text, ok = 'Confirm', danger = false }) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    sheet({
      title, content: h('p', {}, text), onClose: () => finish(false),
      actions: [{ label: ok, kind: danger ? 'danger' : 'primary', onClick: (ev, s) => { finish(true); s.close(); } }],
    });
  });
}

// ---- sign in ----
function gate(root, message) {
  const input = h('input', { id: 'token', type: 'password', autocomplete: 'off', placeholder: 'Access token' });
  const msg = h('div', { class: 'msg err', role: 'status' }, message || '');
  const go = async () => {
    const t = input.value.trim();
    if (!t) { msg.textContent = 'Paste the token first.'; return; }
    localStorage.setItem(TOKEN_KEY, t);
    try { await api('/api/me'); location.reload(); } catch (e) {
      localStorage.removeItem(TOKEN_KEY);
      msg.textContent = e.status === 401 ? 'That token was not accepted.' : e.message;
    }
  };
  input.addEventListener('keydown', ev => { if (ev.key === 'Enter') go(); });
  root.replaceChildren(h('div', { class: 'card narrow' }, h('h2', {}, 'Sign in'),
    h('label', { for: 'token' }, 'Access token'), input, h('button', { type: 'button', id: 'signin', onclick: go }, 'Continue'), msg));
}

function showError(root, e) { root.replaceChildren(h('div', { class: 'card' }, h('p', { class: 'err' }, e.message))); }

// Every page calls boot(). It checks the token, then runs init(root).
async function boot(init) {
  const root = $('root');
  root.replaceChildren(h('p', { class: 'mute' }, 'Loading...'));
  try { ME = await api('/api/me'); } catch (e) {
    if (e.status === 401) return gate(root, localStorage.getItem(TOKEN_KEY) ? 'That token was not accepted.' : '');
    return showError(root, e);
  }
  root.replaceChildren();
  if (!ME.can_write) root.before(h('div', { class: 'banner' }, ME.read_only ? 'Read only. The server refuses every change.' : 'This key can only read.'));
  try { await init(root); } catch (e) {
    if (e.status === 401) return gate(root, 'That token was not accepted.');
    showError(root, e);
  }
}

// ---- media pictures: only the preview image is ever fetched ----
const previewUrls = new Map();
const previewUrl = id => {
  if (!previewUrls.has(id)) previewUrls.set(id, api('/api/items/' + id + '/preview', { raw: true }).then(r => r.blob()).then(b => URL.createObjectURL(b)));
  return previewUrls.get(id);
};
function thumb(it, cls) {
  const box = h('span', { class: cls || 'thumb' });
  if (!it || !it.has_preview) { box.textContent = 'No preview'; box.classList.add('none'); return box; }
  const img = h('img', { alt: it.label || 'Item ' + it.id });
  box.append(img);
  previewUrl(it.id).then(u => { img.src = u; }, () => { box.replaceChildren('No preview'); box.classList.add('none'); });
  return box;
}

// ---- leaving a page with unsaved edits ----
// Returns a function: call it to leave without the question.
function guardLeave(isDirty, beforeLeave) {
  let leaving = false;
  window.addEventListener('beforeunload', ev => { if (isDirty() && !leaving) { ev.preventDefault(); ev.returnValue = ''; } });
  document.addEventListener('click', async ev => {
    const a = ev.target.closest && ev.target.closest('a[href]');
    if (!a || !isDirty() || leaving || a.target === '_blank' || a.dataset.keep) return;
    ev.preventDefault();
    if (await confirmSheet({ title: 'Leave without saving?', text: 'Your edits on this page will be lost.', ok: 'Leave', danger: true })) { leaving = true; location.href = a.href; }
  }, true);
  return () => { leaving = true; };
}
