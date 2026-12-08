'use strict';
// Personality form page: her details go in, the filled form comes back, and it can be added to her voice.
// Contact details never go into the voice box.
globalThis.voiceFromReport = (report, limit) => {
  const body = String(report).split('STILL NEED TO ASK HER')[0];
  const out = [];
  let size = 0;
  for (const block of body.split(/\n\s*\n/)) {
    const lines = block.trim().split('\n');
    if (lines.length < 3 || !/^\[.*\]$/.test(lines[lines.length - 1])) continue;
    if (/email address|phone number/i.test(lines[0])) continue;
    const text = lines.slice(0, -1).join('\n');
    if (size + text.length + 2 > limit) continue;
    out.push(text);
    size += text.length + 2;
  }
  return out.join('\n\n');
};

if (typeof document !== 'undefined' && document.body.dataset.page === 'intake') {
  const SLUG = new URLSearchParams(location.search).get('c');
  const URL_ = '/api/creators/' + encodeURIComponent(SLUG || '') + '/intake';
  const BACK = '/creator.html?c=' + encodeURIComponent(SLUG || '');

  const field = (id, label, input) => [h('label', { for: id }, label), input];

  function result(report) {
    const download = () => {
      const a = h('a', { href: URL.createObjectURL(new Blob([report], { type: 'text/plain' })), download: SLUG + '-form.txt' });
      a.click();
      URL.revokeObjectURL(a.href);
    };
    const use = () => {
      sessionStorage.setItem('fw_voice_' + SLUG, report);
      location.href = BACK;
    };
    return h('section', { class: 'card' }, h('h2', {}, 'Result'), h('pre', { class: 'prompt' }, report),
      h('div', { class: 'row' },
        ME.can_write ? h('button', { type: 'button', id: 'usevoice', onclick: use }, 'Add to her voice') : null,
        h('button', { type: 'button', class: 'secondary', onclick: download }, 'Download')));
  }

  boot(async root => {
    document.querySelector('.back').href = SLUG ? BACK : '/';
    if (!SLUG) { root.append(h('p', { class: 'empty' }, 'Nothing selected.')); return; }
    let data = await api(URL_);
    if (!data.enabled) { root.append(h('p', { class: 'empty' }, 'Not set up. Set V4_INTAKE_URL.')); return; }

    const name = h('input', { id: 'name', maxLength: 100, required: true });
    const socials = h('textarea', { id: 'socials', rows: 3 });
    const details = h('textarea', { id: 'details', rows: 6, placeholder: 'Date of birth, article links, notes, sample texts' });
    const extras = h('textarea', { id: 'extras', rows: 6, maxLength: 30000, placeholder: 'Paste anything: chats, bios, captions, notes' });
    const docs = h('input', { id: 'docs', type: 'file', multiple: true, accept: '.pdf,.txt,.md' });
    const photos = h('input', { id: 'photos', type: 'file', multiple: true, accept: '.jpg,.jpeg,.png,.webp' });
    const consent = h('input', { id: 'consent', type: 'checkbox' });
    const go = h('button', { type: 'submit', id: 'go' }, 'Run');
    const msg = h('div', { class: 'msg', role: 'status' });
    const out = h('div', {});

    const show = () => {
      const running = data.status === 'running';
      go.disabled = running || !ME.can_write;
      msg.className = 'msg' + (data.status === 'error' ? ' err' : '');
      msg.textContent = running ? 'Working. Takes a few minutes. You can leave this page.' : data.error || '';
      out.replaceChildren(...(data.report && !running ? [result(data.report)] : []));
    };
    const poll = async () => {
      try { data = await api(URL_); } catch (e) { /* try again */ }
      if (data.status === 'running') setTimeout(poll, 4000);
      else show();
    };

    const submit = async ev => {
      ev.preventDefault();
      if (!name.value.trim()) { toast('Enter her name.', { kind: 'err' }); return; }
      if (!consent.checked) { toast('Confirm she is 18+ and agreed.', { kind: 'err' }); return; }
      if (photos.files.length > 3) { toast('At most 3 photos.', { kind: 'err' }); return; }
      const form = new FormData();
      for (const el of [name, socials, details, extras]) form.append(el.id, el.value);
      for (const el of [docs, photos]) for (const f of el.files) form.append(el.id, f);
      form.append('consent', 'yes');
      go.disabled = true;
      try {
        const res = await fetch(URL_, { method: 'POST', headers: { 'x-v4-token': localStorage.getItem(TOKEN_KEY) || '' }, body: form });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || 'Request failed (' + res.status + ')');
        data = body;
        show();
        poll();
      } catch (e) { go.disabled = false; toast(e.message, { kind: 'err', ms: 8000 }); }
    };

    root.append(h('form', { class: 'card', onsubmit: submit },
      field('name', 'Her name', name), field('socials', 'Her socials (links or handles)', socials),
      field('details', 'Anything she or the agency told you', details), field('extras', 'Extras: paste anything else', extras),
      field('docs', 'Articles or docs (pdf, txt, md)', docs),
      field('photos', '1 to 3 photos', photos),
      h('label', { class: 'radio' }, consent, 'She is 18+ and has agreed to a clone'), go, msg), out);
    show();
    if (data.status === 'running') poll();
  });
}
