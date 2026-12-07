'use strict';
// The editor used by the creator page and the template page (same fields, same checks).
const MODE = document.body.dataset.page; // 'creator' or 'template'
const SLUG = new URLSearchParams(location.search).get(MODE === 'creator' ? 'c' : 'n');
const BASE = '/api/' + (MODE === 'creator' ? 'creators' : 'templates') + '/' + encodeURIComponent(SLUG || '');

const setVersion = () => { $('version').textContent = (MODE === 'creator' ? 'Advanced settings. Version ' : 'Version ') + saved.version; };
let schema, saved, draft, checkRes = null, items = [], history = [], checkSeq = 0, checkTimer = null, skipLeave = () => {};
const clone = v => JSON.parse(JSON.stringify(v));
const getAt = (o, path) => path.split('.').reduce((a, k) => (a === null || a === undefined ? a : a[k]), o);
const setAt = (o, path, v) => { const ks = path.split('.'); const last = ks.pop(); ks.reduce((a, k) => a[k], o)[last] = v; };
const isDirty = () => JSON.stringify(draft) !== JSON.stringify(saved.config);
const canWrite = () => ME.can_write;
const blockOf = key => schema.blocks[key];

// ---------- values shown in the review ----------
function fmt(v, path) {
  if (v === null || v === undefined || v === '') return '(empty)';
  if (typeof v === 'boolean') return v ? 'On' : 'Off';
  if (Array.isArray(v)) return /\.media$/.test(path || '') || path === 'bundle.media' ? v.length + (v.length === 1 ? ' item' : ' items') : (v.join(', ') || '(empty)');
  if (typeof v === 'object') return Object.entries(v).map(([k, x]) => k + ': ' + fmt(x, k)).join('; ');
  return String(v);
}

// ---------- messages next to fields ----------
const msgBox = path => h('div', { class: 'fieldmsg', 'data-path': path });
function showMessages() {
  const boxes = new Map([...document.querySelectorAll('[data-path]')].map(el => [el.dataset.path, el]));
  boxes.forEach(el => el.replaceChildren());
  const loose = [];
  const place = (item, cls) => {
    let p = item.path;
    while (p && !boxes.has(p)) p = p.includes('.') ? p.slice(0, p.lastIndexOf('.')) : '';
    const line = h('div', { class: cls }, item.message);
    if (p && boxes.has(p)) boxes.get(p).append(line); else if (cls === 'err') loose.push(line);
  };
  if (checkRes) { checkRes.errors.forEach(e => place(e, 'err')); checkRes.warnings.forEach(w => place(w, 'warn')); }
  const pr = $('problems');
  pr.replaceChildren(...loose);
  pr.hidden = !loose.length;
}
function scheduleCheck() {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(runCheck, 350);
}
async function runCheck() {
  const seq = ++checkSeq;
  try {
    const r = await api(BASE + '/check', { method: 'POST', body: { config: draft, base_version: saved.version } });
    if (seq !== checkSeq) return;
    checkRes = r;
  } catch (e) { return; }
  showMessages();
  updateBar();
}
function updateBar() {
  const bar = $('savebar');
  const dirty = isDirty();
  bar.hidden = !dirty;
  const n = checkRes ? checkRes.diff.length : 0;
  $('bartext').textContent = dirty ? (n ? n + (n === 1 ? ' unsaved change' : ' unsaved changes') : 'Unsaved changes') : '';
}
function edited() { updateBar(); scheduleCheck(); }

// ---------- field builders ----------
function field(path, def, o = {}) {
  const label = o.label || def.label;
  const val = getAt(draft, path);
  const id = 'f-' + path.replace(/\./g, '-');
  let input, hint = def.description || '';
  if (def.type === 'bool') {
    input = h('input', { id, type: 'checkbox', checked: !!val, onchange: ev => { setAt(draft, path, ev.target.checked); edited(); } });
    return h('div', { class: 'field check' }, h('label', { for: id }, input, ' ', label), hint ? h('div', { class: 'hint' }, hint) : null, msgBox(path));
  }
  if (def.type === 'int') {
    input = h('input', { id, type: 'number', inputmode: 'numeric', min: def.min, max: def.max, step: 1, value: val ?? '', oninput: ev => {
      const s = ev.target.value;
      setAt(draft, path, s === '' ? null : Number(s));
      edited();
    } });
    hint = [`${def.min} to ${def.max}${def.unit ? ' ' + def.unit : ''}`, hint].filter(Boolean).join('. ');
  } else if (def.type === 'enum') {
    const values = def.values_from === 'models' ? schema.models.map(m => m.id) : def.values;
    input = h('select', { id, onchange: ev => { setAt(draft, path, ev.target.value || null); edited(); } },
      val ? null : h('option', { value: '' }, 'Pick one'), values.map(v => h('option', { value: v }, def.value_labels?.[v] ?? v)));
    input.value = val || '';
  } else { // text or lines
    const long = def.type === 'lines' || def.max > 300;
    const counter = h('span', { class: 'count' });
    const upd = () => { const n = (getAt(draft, path) || '').length; counter.textContent = n + ' of ' + def.max; counter.className = 'count' + (n > def.max ? ' over' : ''); };
    const common = { id, value: val || '', oninput: ev => { setAt(draft, path, ev.target.value); upd(); if (path.startsWith('prompts.')) updateTotal(); edited(); } };
    input = long ? h('textarea', { ...common, rows: o.rows || 6 }) : h('input', { ...common, type: 'text', autocomplete: 'off' });
    upd();
    return h('div', { class: 'field' }, h('label', { for: id }, label, ' ', counter), input, hint ? h('div', { class: 'hint' }, hint) : null, msgBox(path));
  }
  return h('div', { class: 'field' }, h('label', { for: id }, label), input, hint ? h('div', { class: 'hint' }, hint) : null, msgBox(path));
}
function updateTotal() {
  const el = $('ptotal');
  if (!el) return;
  const p = draft.prompts;
  const n = p.persona.length + p.selling.length + p.style.length + p.rules.length;
  el.textContent = 'Total ' + n + ' of ' + schema.limits.prompt_total;
  el.className = 'count' + (n > schema.limits.prompt_total ? ' over' : '');
}

// ---------- switches ----------
function renderSwitches() {
  const rows = schema.features.filter(f => !(MODE === 'template' && f.key === 'bot')).map(f => {
    const on = !!draft.features[f.key];
    const dim = f.needs_selling && !draft.features.selling;
    const btn = h('button', {
      type: 'button', class: 'switch' + (on ? ' on' : ''), role: 'switch', 'aria-checked': String(on), 'aria-label': f.label,
      'data-feature': f.key, disabled: dim || !canWrite(), onclick: () => tap(f.key),
    }, h('span', { class: 'knob' }));
    return h('div', { class: 'srow' + (dim ? ' dim' : '') }, h('div', {}, h('div', { class: 'sname' }, f.label), h('div', { class: 'hint' }, dim ? 'Needs Selling on.' : f.description)), btn);
  });
  return h('div', { class: 'switches' }, rows);
}
function showProblems(title, errors) {
  sheet({ title, closeLabel: 'Close', content: h('ul', { class: 'errlist' }, errors.map(e => h('li', {}, e.message))) });
}
async function tap(key) {
  const f = schema.features.find(x => x.key === key);
  const next = !draft.features[key];
  if (key === 'bot' && !(await confirmSheet({
    title: next ? 'Turn the bot on?' : 'Turn the bot off?', ok: next ? 'Turn on' : 'Turn off', danger: !next,
    text: next ? 'It will start answering fans.' : 'It will stop answering fans.',
  }))) return;
  try {
    const r = await api(BASE + '/toggle', { method: 'POST', body: { feature: key, value: next, base_version: saved.version } });
    if (!r.unchanged) saved = { version: r.version, config: r.config };
    setVersion();
    draft.features[key] = next;
    refresh('switches'); refresh('history'); loadHistory();
    edited();
    toast(f.label + (next ? ' on' : ' off'), { action: 'Undo', ms: 6000, onAction: () => undoToggle(key, !next) });
  } catch (e) {
    const errs = (e.data && e.data.errors) || [];
    if (errs.length > 1) showProblems('Can not turn ' + f.label + (next ? ' on' : ' off'), errs);
    else toast(e.message + (isDirty() && e.status === 400 ? ' You have unsaved edits. Save them first.' : ''), { kind: 'err', ms: 7000 });
    refresh('switches');
  }
}
async function undoToggle(key, value) {
  try {
    const r = await api(BASE + '/toggle', { method: 'POST', body: { feature: key, value, base_version: saved.version } });
    if (!r.unchanged) saved = { version: r.version, config: r.config };
    setVersion();
    draft.features[key] = value;
    refresh('switches'); refresh('history'); loadHistory();
    edited();
  } catch (e) { toast(e.message, { kind: 'err' }); }
}

// ---------- prompts ----------
function renderPrompts() {
  const wrap = h('div', {});
  Object.entries(blockOf('prompts').fields).forEach(([k, d]) => wrap.append(field('prompts.' + k, d, { rows: k === 'persona' || k === 'selling' ? 8 : 5 })));
  wrap.append(h('div', { class: 'field' }, h('span', { id: 'ptotal' }), msgBox('prompts')));
  setTimeout(updateTotal, 0);
  return wrap;
}

// ---------- media pictures ----------
function pickMedia(current, max, done) {
  let sel = [...current];
  const note = h('div', { class: 'hint' });
  const grid = h('div', { class: 'picker' });
  const draw = () => {
    grid.replaceChildren(...items.map(it => h('button', {
      type: 'button', class: 'tile' + (sel.includes(it.id) ? ' on' : ''), 'aria-pressed': String(sel.includes(it.id)), 'data-item': it.id,
      onclick: () => {
        if (sel.includes(it.id)) sel = sel.filter(x => x !== it.id);
        else if (sel.length >= max) { note.textContent = 'At most ' + max + ' items.'; return; } else sel.push(it.id);
        note.textContent = sel.length + ' picked';
        draw();
      },
    }, thumb(it, 'thumb big'), h('span', { class: 'tlabel' }, it.label || 'Item ' + it.id), h('span', { class: 'hint' }, it.type + ', ' + it.stars + ' Stars, ' + it.preview_status.replace('_', ' ')))));
  };
  draw();
  note.textContent = sel.length + ' picked';
  sheet({
    title: 'Pick media', closeLabel: 'Cancel',
    content: items.length ? h('div', {}, note, grid) : h('p', { class: 'empty' }, 'No media yet. ', h('a', { href: '/upload.html?creator=' + encodeURIComponent(SLUG) }, 'Upload some'), ' first.'),
    actions: [{ label: 'Done', kind: 'primary', onClick: (ev, s) => { done(sel); s.close(); } }],
  });
}
function mediaField(path, def, label) {
  const ids = getAt(draft, path) || [];
  const row = h('div', { class: 'thumbs' }, ids.map(id => thumb(items.find(i => i.id === id), 'thumb')));
  const btn = MODE === 'creator'
    ? h('button', { type: 'button', class: 'small secondary', 'data-pick': path, onclick: () => pickMedia(getAt(draft, path) || [], def.max, sel => { setAt(draft, path, sel); refresh('sales'); edited(); }) }, ids.length ? 'Change media' : 'Pick media')
    : h('span', { class: 'hint' }, 'Picked on each creator.');
  const need = ids.length < def.min;
  return h('div', { class: 'field' }, h('label', {}, label || def.label, ' ', need ? h('span', { class: 'tag warn' }, 'needs media') : null), row, btn,
    h('div', { class: 'hint' }, def.min + ' to ' + def.max + ' items'), msgBox(path));
}

// ---------- sales flow ----------
const subhead = (title, key) => h('h3', {}, title, ' ', draft.features[key] ? null : h('span', { class: 'tag' }, 'off'));
function listButtons(path, i, arr, max) {
  const move = d => { const a = getAt(draft, path); [a[i], a[i + d]] = [a[i + d], a[i]]; refresh('sales'); refresh('timing'); edited(); };
  return h('span', { class: 'btns' },
    h('button', { type: 'button', class: 'small secondary', disabled: i === 0, 'aria-label': 'Move up', onclick: () => move(-1) }, 'Up'),
    h('button', { type: 'button', class: 'small secondary', disabled: i === arr.length - 1, 'aria-label': 'Move down', onclick: () => move(1) }, 'Down'),
    h('button', { type: 'button', class: 'small danger', onclick: () => { getAt(draft, path).splice(i, 1); refresh('sales'); refresh('timing'); edited(); } }, 'Remove'));
}
function renderSales() {
  const L = blockOf('ladder').fields.steps;
  const steps = draft.ladder.steps;
  const wrap = h('div', {});
  wrap.append(subhead('Ladder', 'ladder'), h('div', { class: 'hint' }, L.description), msgBox('ladder.steps'));
  steps.forEach((s, i) => {
    const p = 'ladder.steps.' + i;
    wrap.append(h('div', { class: 'item', 'data-step': i }, h('div', { class: 'itemhead' }, h('strong', {}, 'Step ' + (i + 1)), listButtons('ladder.steps', i, steps)),
      h('div', { class: 'grid' }, field(p + '.stars', L.item.stars), field(p + '.card', L.item.card)),
      field(p + '.line', L.item.line), mediaField(p + '.media', L.item.media)));
  });
  wrap.append(h('button', { type: 'button', class: 'secondary', id: 'addstep', disabled: steps.length >= L.max, onclick: () => { steps.push({ media: [], stars: null, line: '', card: 'custom' }); refresh('sales'); edited(); } }, 'Add step'));

  const K = blockOf('card').fields;
  draft.card ??= {};
  draft.card.button ??= K.button.default;
  draft.card.vip_link ??= K.vip_link.default;
  wrap.append(h('h3', {}, 'Card'), field('card.button', K.button), field('card.vip_link', K.vip_link));

  const B = blockOf('bundle').fields;
  wrap.append(subhead('Bundle', 'bundle'), mediaField('bundle.media', B.media), h('div', { class: 'grid' }, field('bundle.stars', B.stars), field('bundle.after_ignored', B.after_ignored)), field('bundle.caption', B.caption));

  const T = blockOf('tips').fields;
  wrap.append(subhead('Tips', 'tips'));
  const amounts = h('div', { class: 'amounts' }, draft.tips.amounts.map((a, i) => h('span', { class: 'amount' },
    h('input', { type: 'number', inputmode: 'numeric', min: T.amounts.item_min, max: T.amounts.item_max, step: 1, value: a ?? '', 'aria-label': 'Tip amount ' + (i + 1), 'data-path': null, oninput: ev => { draft.tips.amounts[i] = ev.target.value === '' ? null : Number(ev.target.value); edited(); } }),
    h('button', { type: 'button', class: 'small danger', 'aria-label': 'Remove amount ' + (i + 1), onclick: () => { draft.tips.amounts.splice(i, 1); refresh('sales'); edited(); } }, 'x'))));
  wrap.append(h('div', { class: 'field' }, h('label', {}, T.amounts.label + ' (Stars)'), amounts,
    h('button', { type: 'button', class: 'small secondary', id: 'addtip', disabled: draft.tips.amounts.length >= T.amounts.max, onclick: () => { draft.tips.amounts.push(null); refresh('sales'); edited(); } }, 'Add amount'),
    h('div', { class: 'hint' }, T.amounts.item_min + ' to ' + T.amounts.item_max + ' Stars each, smallest first, at most ' + T.amounts.max + '.'), msgBox('tips.amounts')),
  field('tips.allow_custom', T.allow_custom), field('tips.line', T.line));

  const C = blockOf('credits').fields;
  wrap.append(subhead('Credits', 'credits'), h('div', { class: 'grid' }, field('credits.free_messages', C.free_messages), field('credits.pack_messages', C.pack_messages), field('credits.pack_stars', C.pack_stars)), field('credits.wall_text', C.wall_text));
  return wrap;
}

// ---------- timing and follow-ups ----------
function renderTiming() {
  const wrap = h('div', {});
  const T = blockOf('timing').fields;
  wrap.append(h('h3', {}, 'Timing'), h('div', { class: 'grid' }, Object.entries(T).map(([k, d]) => field('timing.' + k, d))));
  const F = blockOf('followups').fields;
  wrap.append(subhead('Follow-ups', 'followups'), h('div', { class: 'hint' }, F.steps.description), msgBox('followups.steps'));
  draft.followups.steps.forEach((s, i) => {
    const p = 'followups.steps.' + i;
    wrap.append(h('div', { class: 'item', 'data-followup': i }, h('div', { class: 'itemhead' }, h('strong', {}, 'Follow-up ' + (i + 1)), listButtons('followups.steps', i, draft.followups.steps)),
      field(p + '.after_minutes', F.steps.item.after_minutes), field(p + '.text', F.steps.item.text)));
  });
  wrap.append(h('button', { type: 'button', class: 'secondary', id: 'addfollowup', disabled: draft.followups.steps.length >= F.steps.max, onclick: () => { draft.followups.steps.push({ after_minutes: null, text: '' }); refresh('timing'); edited(); } }, 'Add follow-up'), field('followups.max_per_fan', F.max_per_fan));
  const W = blockOf('welcome_back').fields;
  wrap.append(subhead('Welcome back', 'welcome_back'), h('div', { class: 'grid' }, field('welcome_back.quiet_hours', W.quiet_hours)), field('welcome_back.text', W.text));
  const M = blockOf('model').fields;
  wrap.append(h('h3', {}, 'Model'), h('div', { class: 'grid' }, field('model.id', M.id), field('model.reply_words', M.reply_words)));
  return wrap;
}

// ---------- media links ----------
function renderMedia() {
  const q = encodeURIComponent(SLUG);
  return h('div', {}, h('p', {}, items.length + (items.length === 1 ? ' item' : ' items') + ' in the library.'),
    h('div', { class: 'row' }, h('a', { class: 'btnlink', href: '/upload.html?creator=' + q }, 'Upload'), h('a', { class: 'btnlink secondary', href: '/list.html?creator=' + q }, 'All items')));
}

// ---------- history ----------
async function loadHistory() {
  try { history = (await api(BASE + '/history')).history; } catch (e) { history = []; }
  refresh('history');
}
function summary(r) {
  const labels = r.fields.map(f => f.label);
  const what = labels.length > 2 ? labels.slice(0, 2).join(', ') + ' and ' + (labels.length - 2) + ' more' : labels.join(', ');
  return r.note || what || r.kind;
}
function renderHistory() {
  if (!history.length) return h('p', { class: 'empty' }, 'No versions yet.');
  return table(['Version', 'When', 'Who', 'What', ''], history.map(r => [
    'v' + r.version + (r.version === saved.version ? ' (running)' : ''), when(r.created_at), r.who, summary(r),
    h('button', { type: 'button', class: 'small secondary', 'data-version': r.version, onclick: () => viewVersion(r) }, 'View'),
  ]), 'history');
}
async function viewVersion(r) {
  const [cfg, plain] = await Promise.all([api(BASE + '/config?version=' + r.version), api(BASE + '/assemble?version=' + r.version)]);
  const content = h('div', {},
    h('p', { class: 'hint' }, 'Version ' + r.version + ', ' + new Date(r.created_at).toLocaleString() + ', by ' + r.who + (r.note ? '. ' + r.note : '')),
    r.fields.length ? h('div', {}, h('h3', {}, 'Changed'), h('ul', {}, r.fields.map(f => h('li', {}, f.label)))) : null,
    h('h3', {}, 'Rules'), h('ul', {}, plain.rules.map(x => h('li', {}, x))),
    h('h3', {}, 'Prompts'), Object.entries(cfg.config.prompts).map(([k, v]) => h('details', {}, h('summary', {}, blockOf('prompts').fields[k].label), h('pre', { class: 'prompt' }, v || '(empty)'))));
  const actions = r.version === saved.version ? [] : [{
    label: 'Roll back to this', kind: 'danger', onClick: async (ev, s) => {
      const ok = await confirmSheet({
        title: 'Roll back to version ' + r.version + '?', ok: 'Roll back', danger: true,
        text: 'This makes a new version equal to version ' + r.version + '.' + (isDirty() ? ' Your unsaved edits will be lost.' : ''),
      });
      if (!ok) return;
      try {
        await api(BASE + '/rollback', { method: 'POST', body: { to_version: r.version, base_version: saved.version } });
        skipLeave(); location.reload();
      } catch (e) { s.close(); if (e.data && e.data.errors && e.data.errors.length > 1) showProblems('Can not roll back', e.data.errors); else toast(e.message, { kind: 'err', ms: 7000 }); }
    },
  }];
  sheet({ title: 'Version ' + r.version, closeLabel: 'Close', content, actions });
}

// ---------- what is running ----------
async function showRunning() {
  let due = false;
  const box = h('div', {});
  const draw = async () => {
    const r = await api(BASE + '/assemble?offer_due=' + (due ? 1 : 0));
    box.replaceChildren(
      h('p', { class: 'hint' }, 'Saved version ' + r.version + '.'),
      h('h3', {}, 'Rules in plain words'), h('ul', { class: 'rules' }, r.rules.map(x => h('li', {}, x))),
      h('h3', {}, 'The exact prompt'),
      h('div', { class: 'row' }, h('button', { type: 'button', class: 'small ' + (due ? 'secondary' : ''), onclick: () => { due = false; draw(); } }, 'No offer follows'),
        h('button', { type: 'button', class: 'small ' + (due ? '' : 'secondary'), onclick: () => { due = true; draw(); } }, 'An offer follows')),
      h('pre', { class: 'prompt', id: 'promptview' }, r.prompt));
  };
  await draw();
  sheet({ title: MODE === 'creator' ? 'What is running' : 'Prompt preview', closeLabel: 'Close', content: box });
}

// ---------- review and save ----------
function diffTable(diff) {
  if (!diff.length) return h('p', { class: 'empty' }, 'No changes.');
  return table(['Field', 'Old', 'New'], diff.map(d => [d.label, h('div', { class: 'old' }, fmt(d.old, d.path)), h('div', { class: 'new' }, fmt(d.new, d.path))]), 'diff');
}
async function review() {
  let r;
  try { r = await api(BASE + '/check', { method: 'POST', body: { config: draft, base_version: saved.version } }); } catch (e) { toast(e.message, { kind: 'err' }); return; }
  const note = h('input', { id: 'note', type: 'text', maxlength: 300, placeholder: 'Optional note', autocomplete: 'off' });
  const msg = h('div', { class: 'msg err', role: 'status' });
  const content = h('div', {}, diffTable(r.diff),
    r.errors.length ? h('ul', { class: 'errlist' }, r.errors.map(e => h('li', {}, e.message))) : null,
    r.warnings.length ? h('ul', { class: 'warnlist' }, r.warnings.map(e => h('li', {}, e.message))) : null,
    h('label', { for: 'note' }, 'Note'), note, msg);
  const stale = r.stale;
  sheet({
    title: 'Review changes', content,
    actions: stale ? [{ label: 'Reload', kind: 'primary', onClick: () => { skipLeave(); location.reload(); } }] : [{
      label: 'Confirm', kind: 'primary', disabled: !r.ok || !r.diff.length || !canWrite(), onClick: async (ev, s) => {
        msg.textContent = '';
        try {
          const out = await api(BASE + '/save', { method: 'POST', body: { config: draft, base_version: saved.version, note: note.value } });
          saved = { version: out.version, config: out.config };
          setVersion();
          draft = clone(saved.config);
          s.close();
          refreshAll(); loadHistory(); runCheck();
          toast('Saved as version ' + out.version);
        } catch (e) {
          msg.textContent = e.message;
          if (e.status === 409) s.setActions([{ label: 'Reload', kind: 'primary', onClick: () => { skipLeave(); location.reload(); } }]);
        }
      },
    }],
  });
}

// ---------- template only ----------
function saveAsSheet() {
  const name = h('input', { id: 'tname', type: 'text', maxlength: 40, autocomplete: 'off', placeholder: 'New template name' });
  const msg = h('div', { class: 'msg err', role: 'status' });
  sheet({
    title: 'Save as', content: h('div', {}, h('label', { for: 'tname' }, 'Name'), name, h('p', { class: 'hint' }, 'Makes a new template from what is on screen.'), msg),
    actions: [{
      label: 'Save', kind: 'primary', onClick: async () => {
        try {
          const r = await api('/api/templates', { method: 'POST', body: { name: name.value, config: draft } });
          skipLeave(); location.href = '/template.html?n=' + encodeURIComponent(r.name);
        } catch (e) { msg.textContent = e.message; }
      },
    }],
  });
}
async function applySheet() {
  if (isDirty()) { toast('Save the template first.', { kind: 'err' }); return; }
  const { creators } = await api('/api/creators');
  const list = creators.filter(c => c.configured);
  if (!list.length) { toast('There are no creators yet.', { kind: 'err' }); return; }
  const pick = h('select', { id: 'applyto' }, list.map(c => h('option', { value: c.creator }, c.name)));
  const choices = [['all', 'Everything'], ['prompts', 'Prompts only'], ['switches', 'Switches only'], ['offers', 'Offers only']];
  const radios = h('div', { class: 'radios' }, choices.map(([v, t], i) => h('label', { class: 'radio' }, h('input', { type: 'radio', name: 'section', value: v, checked: i === 0, onchange: () => { result.replaceChildren(); ctl.setActions(base); } }), ' ', t)));
  const note = h('input', { type: 'text', maxlength: 300, placeholder: 'Optional note', id: 'applynote', autocomplete: 'off' });
  const result = h('div', {});
  const body = () => ({ template: SLUG, section: radios.querySelector('input:checked').value });
  const target = () => '/api/creators/' + encodeURIComponent(pick.value) + '/apply-template';
  pick.addEventListener('change', () => { result.replaceChildren(); ctl.setActions(base); });
  const show = async () => {
    try {
      const r = await api(target(), { method: 'POST', body: { ...body(), dry_run: true } });
      result.replaceChildren(diffTable(r.diff),
        r.errors.length ? h('ul', { class: 'errlist' }, r.errors.map(e => h('li', {}, e.message))) : null,
        r.warnings.length ? h('ul', { class: 'warnlist' }, r.warnings.map(e => h('li', {}, e.message))) : null);
      ctl.setActions([{ label: 'Show changes', kind: 'secondary', onClick: show }, { label: 'Confirm', kind: 'primary', disabled: !r.ok || !r.diff.length || !canWrite(), onClick: confirm }]);
    } catch (e) { result.replaceChildren(h('p', { class: 'err' }, e.message)); }
  };
  const confirm = async (ev, s) => {
    try {
      const r = await api(target(), { method: 'POST', body: { ...body(), note: note.value } });
      s.close(); toast('Applied. The creator is now at version ' + r.version + '.');
    } catch (e) { result.replaceChildren(h('p', { class: 'err' }, e.message)); }
  };
  const base = [{ label: 'Show changes', kind: 'primary', onClick: show }];
  const ctl = sheet({
    title: 'Apply to a creator', closeLabel: 'Cancel', actions: base,
    content: h('div', {}, h('label', { for: 'applyto' }, 'Creator'), pick, h('label', {}, 'What to copy'), radios, h('label', { for: 'applynote' }, 'Note'), note, result),
  });
}

// ---------- page ----------
const SECTIONS = [
  ['switches', 'Switches', renderSwitches, true],
  ['prompts', 'Prompts', renderPrompts, true],
  ['sales', 'Sales flow', renderSales, true],
  ['timing', 'Timing and follow-ups', renderTiming, true],
  ...(MODE === 'creator' ? [['media', 'Media', renderMedia, false]] : []),
  ['history', 'History', renderHistory, false],
];
function refresh(name) {
  const s = SECTIONS.find(x => x[0] === name);
  const body = document.querySelector('[data-body="' + name + '"]');
  if (s && body) body.replaceChildren(s[2]());
  if (name !== 'history' && name !== 'media') showMessages();
}
function refreshAll() { SECTIONS.forEach(s => refresh(s[0])); showMessages(); updateBar(); }

boot(async root => {
  if (!SLUG) { root.append(h('p', { class: 'empty' }, 'Nothing selected.')); return; }
  const [sc, doc, listing, its] = await Promise.all([
    api('/api/schema'), api(BASE + '/config'),
    MODE === 'creator' ? api('/api/creators') : Promise.resolve(null),
    MODE === 'creator' ? api('/api/items?creator=' + encodeURIComponent(SLUG)) : Promise.resolve({ items: [] }),
  ]);
  schema = sc; saved = { version: doc.version, config: doc.config }; draft = clone(saved.config); items = its.items;
  const me = listing && listing.creators.find(c => c.creator === SLUG);
  $('title').textContent = (me && me.name) || SLUG;
  setVersion();
  if (MODE === 'creator') document.querySelector('a.back').href = '/creator.html?c=' + encodeURIComponent(SLUG);
  const acts = [h('button', { type: 'button', class: 'secondary', id: 'running', onclick: () => showRunning().catch(e => toast(e.message, { kind: 'err' })) }, MODE === 'creator' ? 'What is running' : 'Prompt preview')];
  if (MODE === 'template') acts.push(h('button', { type: 'button', class: 'secondary', id: 'saveas', onclick: saveAsSheet }, 'Save as'), h('button', { type: 'button', class: 'secondary', id: 'applybtn', onclick: () => applySheet().catch(e => toast(e.message, { kind: 'err' })) }, 'Apply to a creator'));
  $('actions').replaceChildren(...acts);
  root.append(h('div', { id: 'problems', class: 'problems', hidden: true, role: 'alert' }));
  SECTIONS.forEach(([name, title, , open]) => {
    const key = 'fw_open_' + MODE + '_' + name;
    const stored = localStorage.getItem(key);
    const d = h('details', { class: 'section', id: 'sec-' + name, open: stored === null ? open : stored === '1' }, h('summary', {}, title), h('div', { class: 'sbody', 'data-body': name }));
    d.addEventListener('toggle', () => localStorage.setItem(key, d.open ? '1' : '0'));
    root.append(d);
  });
  root.append(h('div', { id: 'savebar', class: 'savebar', hidden: true }, h('span', { id: 'bartext' }),
    h('span', { class: 'btns' },
      h('button', { type: 'button', class: 'secondary', id: 'discard', onclick: async () => {
        if (await confirmSheet({ title: 'Discard changes?', text: 'Your unsaved edits will be lost.', ok: 'Discard', danger: true })) { draft = clone(saved.config); refreshAll(); runCheck(); }
      } }, 'Discard'),
      h('button', { type: 'button', id: 'review', onclick: review }, 'Review changes'))));
  refreshAll();
  const skip = guardLeave(isDirty);
  skipLeave = skip;
  loadHistory();
  runCheck();
  if (location.hash === '#history') { const d = $('sec-history'); d.open = true; d.scrollIntoView(); }
  if (location.hash === '#running') showRunning().catch(e => toast(e.message, { kind: 'err' }));
});
