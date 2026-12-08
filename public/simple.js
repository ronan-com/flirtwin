'use strict';
// The simple creator page: bot switch, one voice box, a list of items with prices, an optional bundle, one Save.
// Everything else lives on the Advanced settings page and is never touched from here.
const SLUG = new URLSearchParams(location.search).get('c');
const BASE = '/api/creators/' + encodeURIComponent(SLUG || '');
const STASH = 'fw_simple_' + SLUG;
const SM = SimpleModel;
let saved, state, items = [], checkRes = null, checkTimer = null, checkSeq = 0, keySeq = 0, skipLeave = () => {};
const clone = v => JSON.parse(JSON.stringify(v));
// what counts as a change: sorted rows, without their keys
const snap = s => JSON.stringify({ p: s.persona, r: SM.sortRows(s.rows).map(r => [r.id, r.extra, r.stars, r.line, r.card]), b: s.bundle.ids, s: s.bundle.ids.length ? s.bundle.stars : null });
const dirty = () => snap(state) !== snap(SM.fromConfig(saved.config));
const itemOf = id => items.find(i => i.id === id);
const msgBox = key => h('div', { class: 'fieldmsg', 'data-path': key });
const tail = m => m.slice(m.lastIndexOf(': ') + 2);

// ---------- messages ----------
function showMessages() {
  if (!$('problems')) return;
  const boxes = new Map([...document.querySelectorAll('[data-path]')].map(el => [el.dataset.path, el]));
  boxes.forEach(el => el.replaceChildren());
  const sorted = SM.sortRows(state.rows);
  const loose = [];
  const put = (key, text, cls) => { if (boxes.has(key)) boxes.get(key).append(h('div', { class: cls }, text)); else if (cls === 'err') loose.push(h('div', { class: 'err' }, text)); };
  const list = [...SM.localProblems(state), ...(checkRes ? checkRes.errors : [])];
  const seen = new Set();
  for (const e of list) {
    const m = /^ladder\.steps\.(\d+)\.(stars|media)$/.exec(e.path);
    const tag = e.path + e.message;
    if (seen.has(tag)) continue;
    seen.add(tag);
    if (m && sorted[Number(m[1])]) put('row:' + sorted[Number(m[1])].key, m[2] === 'stars' ? 'Price ' + tail(e.message) : tail(e.message), 'err');
    else if (e.path === 'prompts.persona') put('persona', 'Her voice ' + tail(e.message), 'err');
    else if (e.path === 'bundle.stars') put('bundle', 'Bundle price ' + tail(e.message), 'err');
    else if (e.path === 'bundle.media') put('bundle', tail(e.message), 'err');
    else if (e.path === 'ladder.steps') put('items', tail(e.message), 'err');
    else if (!/^(ladder|bundle)\.steps?\.\d+\.|^ladder\.steps\.\d+/.test(e.path) && e.path !== 'features.ladder') loose.push(h('div', { class: 'err' }, e.message));
  }
  if (checkRes) checkRes.warnings.filter(w => w.path === 'prompts.persona').forEach(w => put('persona', tail(w.message), 'warn'));
  const pr = $('problems');
  pr.replaceChildren(...loose, ...(loose.length ? [h('div', {}, h('a', { href: '/advanced.html?c=' + encodeURIComponent(SLUG) }, 'Open Advanced settings'))] : []));
  pr.hidden = !loose.length;
}
function scheduleCheck() { clearTimeout(checkTimer); checkTimer = setTimeout(runCheck, 350); }
async function runCheck() {
  const seq = ++checkSeq;
  try {
    const r = await api(BASE + '/check', { method: 'POST', body: { config: SM.buildDoc(saved.config, state), base_version: saved.version } });
    if (seq !== checkSeq) return;
    checkRes = r;
  } catch (e) { return; }
  showMessages();
}
function edited() { $('unsaved').hidden = !dirty(); scheduleCheck(); showMessages(); }

// ---------- header and bot switch ----------
function renderHeader() {
  $('version').textContent = 'Version ' + saved.version;
  const on = !!saved.config.features.bot;
  const btn = $('botswitch');
  btn.className = 'switch big' + (on ? ' on' : '');
  btn.setAttribute('aria-checked', String(on));
  $('botstate').textContent = on ? 'Bot on' : 'Bot off';
}
function botRefusal(e) {
  const errs = (e.data && e.data.errors) || [];
  if (!errs.length) return e.message;
  const media = errs.some(x => /^(ladder\.steps\.\d+\.media|bundle\.media|ladder\.steps)$/.test(x.path));
  if (!state.rows.length && !saved.config.ladder.steps.some(s => s.media.length)) return 'Add at least one item first.';
  if (dirty()) return 'Save your changes first.';
  if (errs.some(x => x.path === 'prompts.persona')) return 'Write her voice first (at least 50 characters), then Save.';
  if (errs.some(x => x.path === 'bundle.media')) return 'The bundle needs at least 2 items. Pick them or clear the bundle, then Save.';
  if (media) return 'Some steps in Advanced settings still need items.';
  return errs[0].message;
}
async function setBot(value, askFirst) {
  if (askFirst && !(await confirmSheet({
    title: value ? 'Turn the bot on?' : 'Turn the bot off?', ok: value ? 'Turn on' : 'Turn off', danger: !value,
    text: value ? 'It will start answering fans.' : 'It will stop answering fans.',
  }))) return;
  try {
    const r = await api(BASE + '/toggle', { method: 'POST', body: { feature: 'bot', value, base_version: saved.version } });
    if (!r.unchanged) saved = { version: r.version, config: r.config };
    renderHeader();
    toast(value ? 'Bot on' : 'Bot off', { action: 'Undo', ms: 6000, onAction: () => setBot(!value, false) });
  } catch (e) { toast(botRefusal(e), { kind: 'err', ms: 7000 }); renderHeader(); }
}

// ---------- picking items ----------
// keeps unsaved edits while visiting another page
function stash() { sessionStorage.setItem(STASH, JSON.stringify({ version: saved.version, state })); skipLeave(); }
const keepLink = () => h('a', {
  href: '/upload.html?creator=' + encodeURIComponent(SLUG) + '&return=' + encodeURIComponent('/creator.html?c=' + SLUG), 'data-keep': '1', id: 'uploadnew',
  onclick: stash,
}, 'Upload new');
function pickItems({ title, max, selected, exclude, done }) {
  let sel = [...selected];
  const pool = items.filter(i => i.preview_status === 'approved' && !exclude.includes(i.id));
  const note = h('div', { class: 'hint' });
  const grid = h('div', { class: 'picker' });
  const draw = () => {
    note.textContent = sel.length + ' picked. At most ' + max + '.';
    grid.replaceChildren(...pool.map(it => h('button', {
      type: 'button', class: 'tile' + (sel.includes(it.id) ? ' on' : ''), 'aria-pressed': String(sel.includes(it.id)), 'data-item': it.id,
      onclick: () => {
        if (sel.includes(it.id)) sel = sel.filter(x => x !== it.id);
        else if (sel.length < max) sel.push(it.id);
        draw();
      },
    }, thumb(it, 'thumb big'), h('span', { class: 'tlabel' }, it.label || 'Item ' + it.id))));
  };
  draw();
  sheet({
    title, closeLabel: 'Cancel',
    content: h('div', {}, pool.length ? h('div', {}, note, grid) : h('p', { class: 'empty' }, 'No approved items to pick. Upload one and approve its preview.'), h('p', {}, keepLink())),
    actions: [{ label: 'Done', kind: 'primary', onClick: (ev, s) => { done(sel); s.close(); } }],
  });
}

// ---------- the page ----------
function itemsCard() {
  const body = h('div', { 'data-body': 'items' });
  const draw = () => {
    const rows = state.rows;
    const out = [msgBox('items')];
    if (!rows.length) out.push(h('p', { class: 'empty' }, 'No items yet.'));
    rows.forEach(r => out.push(h('div', { class: 'itemrow2', 'data-row': r.key },
      thumb(itemOf(r.id), 'thumb'),
      h('div', { class: 'rowfields' }, h('label', { for: 'price-' + r.key }, 'Price (Stars)'),
        h('input', { id: 'price-' + r.key, type: 'number', inputmode: 'numeric', min: 1, max: 25000, step: 1, value: r.stars ?? '', oninput: ev => { r.stars = ev.target.value === '' ? null : Number(ev.target.value); edited(); } }),
        h('div', { class: 'hint' }, '1 to 25000'), msgBox('row:' + r.key)),
      h('button', { type: 'button', class: 'small danger', 'data-remove': r.key, onclick: () => { state.rows = state.rows.filter(x => x !== r); draw(); edited(); } }, 'Remove'))));
    out.push(h('button', { type: 'button', class: 'secondary', id: 'additem', disabled: rows.length >= SM.MAX_STEPS, onclick: () => pickItems({
      title: 'Add item', max: SM.MAX_STEPS - state.rows.length, selected: [], exclude: state.rows.map(r => r.id),
      done: ids => { ids.forEach(id => state.rows.push(SM.newRow(id, state.rows, 'n' + (++keySeq)))); draw(); edited(); },
    }) }, 'Add item'));
    if (SM.fromConfig(saved.config).hasExtra) out.push(h('p', { class: 'hint', id: 'extranote' }, 'Some steps have extra settings in Advanced'));
    body.replaceChildren(...out);
    showMessages();
  };
  draw();
  body.redraw = draw;
  return h('section', { class: 'card' }, h('h2', {}, 'What she sells'), body);
}
function bundleCard() {
  const body = h('div', { 'data-body': 'bundle' });
  const draw = () => {
    const b = state.bundle;
    body.replaceChildren(
      h('div', { class: 'thumbs' }, b.ids.map(id => thumb(itemOf(id), 'thumb'))),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'small secondary', id: 'pickbundle', onclick: () => pickItems({
          title: 'Bundle items', max: 10, selected: b.ids, exclude: [],
          done: ids => { b.ids = ids; draw(); edited(); },
        }) }, b.ids.length ? 'Change items' : 'Pick items'),
        b.ids.length ? h('button', { type: 'button', class: 'small secondary', id: 'clearbundle', onclick: () => { b.ids = []; draw(); edited(); } }, 'Clear') : null),
      h('label', { for: 'bundleprice' }, 'Bundle price (Stars)'),
      h('input', { id: 'bundleprice', type: 'number', inputmode: 'numeric', min: 1, max: 25000, step: 1, value: b.stars ?? '', oninput: ev => { b.stars = ev.target.value === '' ? null : Number(ev.target.value); edited(); } }),
      h('div', { class: 'hint' }, 'Pick 2 or more items to turn the bundle on. Empty means off.'), msgBox('bundle'));
    showMessages();
  };
  draw();
  return h('section', { class: 'card' }, h('h2', {}, 'Bundle (optional)'), body);
}
function voiceCard() {
  const count = h('span', { class: 'count' });
  const upd = () => { count.textContent = state.persona.length + ' of 6000'; count.className = 'count' + (state.persona.length > 6000 ? ' over' : ''); };
  upd();
  return h('section', { class: 'card' }, h('h2', {}, 'Her voice'),
    h('label', { for: 'persona' }, 'Who she is and how she talks ', count),
    h('textarea', { id: 'persona', rows: 8, value: state.persona, oninput: ev => { state.persona = ev.target.value; upd(); edited(); } }), msgBox('persona'),
    h('p', {}, h('a', { href: '/intake.html?c=' + encodeURIComponent(SLUG), 'data-keep': '1', id: 'intakelink', onclick: stash }, 'Fill from her details')));
}

async function reload() {
  const doc = await api(BASE + '/config');
  saved = { version: doc.version, config: doc.config };
  state = SM.fromConfig(saved.config);
}
function renderAll(root) {
  root.replaceChildren(h('div', { id: 'problems', class: 'problems', hidden: true, role: 'alert' }),
    voiceCard(), itemsCard(), bundleCard(),
    h('div', { class: 'saverow' }, h('button', { type: 'button', class: 'big', id: 'save', onclick: save }, 'Save'), h('span', { id: 'unsaved', class: 'hint', hidden: true }, 'Unsaved changes')),
    h('div', { class: 'textlinks' },
      h('a', { href: '/advanced.html?c=' + encodeURIComponent(SLUG), id: 'advlink' }, 'Advanced settings'),
      h('a', { href: '/advanced.html?c=' + encodeURIComponent(SLUG) + '#history', id: 'histlink' }, 'History'),
      h('a', { href: '/advanced.html?c=' + encodeURIComponent(SLUG) + '#running', id: 'runlink' }, 'What is running')));
  renderHeader();
  edited();
}

async function save() {
  if (SM.localProblems(state).length) { showMessages(); toast('Fix the marked fields first.', { kind: 'err' }); return; }
  const prev = saved.version;
  let out;
  try {
    out = await api(BASE + '/save', { method: 'POST', body: { config: SM.buildDoc(saved.config, state), base_version: prev } });
  } catch (e) {
    if (e.status === 400 && e.data.errors) { checkRes = { errors: e.data.errors, warnings: [] }; showMessages(); toast('Fix the marked fields first.', { kind: 'err' }); } else toast(e.message, { kind: 'err', ms: 8000 });
    return;
  }
  if (out.unchanged) { toast('Nothing to save.'); return; }
  saved = { version: out.version, config: out.config };
  state = SM.fromConfig(saved.config);
  renderAll($('root'));
  toast('Saved.', { action: 'Undo', ms: 8000, onAction: () => undo(prev, out.version) });
}
async function undo(to, base) {
  try {
    await api(BASE + '/rollback', { method: 'POST', body: { to_version: to, base_version: base } });
    await reload();
    renderAll($('root'));
    toast('Undone.');
  } catch (e) { toast(e.message, { kind: 'err', ms: 7000 }); }
}

boot(async root => {
  if (!SLUG) { root.append(h('p', { class: 'empty' }, 'Nothing selected.')); return; }
  const [doc, list, its] = await Promise.all([api(BASE + '/config'), api('/api/creators'), api('/api/items?creator=' + encodeURIComponent(SLUG))]);
  saved = { version: doc.version, config: doc.config };
  items = its.items;
  state = SM.fromConfig(saved.config);
  const me = list.creators.find(c => c.creator === SLUG);
  $('title').textContent = (me && me.name) || SLUG;
  $('botswitch').disabled = !ME.can_write;
  $('botswitch').addEventListener('click', () => setBot(!saved.config.features.bot, true));
  try { // back from the upload page: bring the unsaved edits back
    const st = JSON.parse(sessionStorage.getItem(STASH) || 'null');
    sessionStorage.removeItem(STASH);
    if (st && st.version === saved.version) state = st.state;
  } catch (e) { /* ignore a bad stash */ }
  const report = sessionStorage.getItem('fw_voice_' + SLUG); // back from the details page
  sessionStorage.removeItem('fw_voice_' + SLUG);
  const added = report ? voiceFromReport(report, 6000 - state.persona.length - 2) : '';
  if (added) state.persona = [state.persona.trim(), added].filter(Boolean).join('\n\n');
  renderAll(root);
  if (report) toast(added ? 'Added to her voice. Check it, then Save.' : 'No room left in her voice.', { kind: added ? '' : 'err', ms: 8000 });
  skipLeave = guardLeave(dirty);
  runCheck();
});
