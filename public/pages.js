'use strict';
// Creators, Templates, Log, Sales, Settings: plain read views plus the New creator form.

function newCreatorSheet(prefill) {
  const name = h('input', { id: 'newname', type: 'text', maxlength: 40, autocomplete: 'off', value: prefill || '', placeholder: 'Demo Creator' });
  const msg = h('div', { class: 'msg err', role: 'status' });
  const create = async () => {
    msg.textContent = '';
    try {
      const c = await api('/api/creators', { method: 'POST', body: { name: name.value } });
      location.href = '/creator.html?c=' + encodeURIComponent(c.creator);
    } catch (e) { msg.textContent = e.message; }
  };
  name.addEventListener('keydown', ev => { if (ev.key === 'Enter') create(); });
  sheet({
    title: 'New creator',
    content: h('div', {}, h('label', { for: 'newname' }, 'Name'), name, msg),
    actions: [{ label: 'Create', kind: 'primary', onClick: create }],
  });
  name.focus();
}

const pages = {
  async more(root) {
    root.append(h('div', { class: 'linklist' }, [['/templates.html', 'Templates', 'Starting settings you can copy to a creator.'], ['/log.html', 'Log', 'The last 100 changes.'], ['/settings.html', 'Settings', 'What this server is set up with.']]
      .map(([href, t, d]) => h('a', { href, class: 'linkrow' }, h('strong', {}, t), h('span', { class: 'hint' }, d)))));
  },

  async creators(root) {
    const { creators } = await api('/api/creators');
    $('actions').replaceChildren(h('button', { type: 'button', id: 'newcreator', onclick: () => newCreatorSheet() }, 'New creator'));
    if (!creators.length) { root.append(h('p', { class: 'empty' }, 'No creators yet. Tap New creator to add one.')); return; }
    root.append(table(['Name', 'Bot', 'Items'], creators.map(c => (c.configured ? [
      h('a', { href: '/creator.html?c=' + encodeURIComponent(c.creator) }, c.name), stateText(c.bot_on), String(c.items),
    ] : [
      c.name, h('button', { type: 'button', class: 'small secondary', onclick: () => newCreatorSheet(c.name) }, 'Set up'), String(c.items),
    ])), 'creators'));
  },

  async templates(root) {
    const { templates } = await api('/api/templates');
    if (!templates.length) { root.append(h('p', { class: 'empty' }, 'No templates.')); return; }
    root.append(table(['Name', 'Version', 'Changed'], templates.map(t => [
      h('a', { href: '/template.html?n=' + encodeURIComponent(t.name) }, t.name), 'v' + t.version, when(t.updated_at),
    ].map((c, i) => (i === 0 && t.built_in ? h('span', {}, c, ' ', h('span', { class: 'tag' }, 'built in')) : c)))));
  },

  async log(root) {
    const { log } = await api('/api/log');
    if (!log.length) { root.append(h('p', { class: 'empty' }, 'No changes yet.')); return; }
    root.append(table(['When', 'Who', 'What', 'Version', 'Changes', 'Note'], log.map(r => {
      const href = (r.scope === 'creator' ? '/creator.html?c=' : '/template.html?n=') + encodeURIComponent(r.target);
      const labels = r.fields.map(f => f.label);
      const changes = labels.length > 3 ? labels.slice(0, 3).join(', ') + ' and ' + (labels.length - 3) + ' more' : labels.join(', ');
      return [when(r.created_at), r.who, h('a', { href }, (r.scope === 'creator' ? 'Creator ' : 'Template ') + r.target), 'v' + r.version, changes || r.kind, r.note || ''];
    })));
  },

  async sales(root) {
    const s = await api('/api/sales');
    const t = s.totals;
    root.append(h('dl', { class: 'stats' }, [['Offers', t.offers], ['Paid', t.paid], ['Delivered', t.delivered], ['Payments', t.payments], ['Stars received', t.stars]]
      .map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, String(v))))));
    if (!t.offers && !t.payments) root.append(h('p', { class: 'empty' }, 'No sales yet. Offers and payments will show here once a bot is running.'));
    const sect = (title, heads, rows, empty) => {
      root.append(h('h2', {}, title));
      root.append(rows.length ? table(heads, rows) : h('p', { class: 'empty' }, empty));
    };
    sect('By creator', ['Creator', 'Offers', 'Paid', 'Stars'], s.by_creator.map(r => [r.creator, String(r.offers), String(r.paid), String(r.stars)]), 'Nothing yet.');
    sect('Offers', ['Creator', 'Item', 'Stars', 'Card', 'State', 'Time'], s.offers.map(o => [o.creator, o.label || '(no label)', String(o.stars), o.style, o.status, when(o.created_at)]), 'No offers yet.');
    sect('Payments', ['Creator', 'Item', 'Stars', 'Card', 'Note', 'Time'], s.payments.map(p => [p.creator || '', p.label || '', String(p.stars ?? ''), p.style || '', p.anomaly || '', when(p.created_at)]), 'No payments yet.');
  },

  async settings(root) {
    const s = await api('/api/settings');
    const yes = v => (v ? 'Yes' : 'No');
    root.append(table(['Setting', 'Value'], [
      ['App name', APP_NAME],
      ['Data folder', s.data_dir],
      ['Read-only mode', yes(s.read_only)],
      ['Access token set', yes(s.upload_token_set)],
      ['API read key set', yes(s.api_read_key_set)],
      ['API write key set', yes(s.api_write_key_set)],
      ['Bot token set', yes(s.bot_token_set)],
      ['Address', s.host ? s.host + ':' + s.port : ''],
    ], 'settings'));
    root.append(h('p', { class: 'hint' }, 'Settings come from environment variables. Keys are never shown here.'));
    root.append(h('button', { type: 'button', class: 'secondary', id: 'forget', onclick: () => { localStorage.removeItem(TOKEN_KEY); location.href = '/'; } }, 'Forget the token in this browser'));
  },
};

boot(root => pages[document.body.dataset.page](root));
