'use strict';
// The one place that names the app. Change the casing here and it changes everywhere.
const APP_NAME = 'Flirtwin';

(function shell() {
  const sections = [
    ['creators', 'Creators', '/'],
    ['media', 'Media', '/list.html'],
    ['sales', 'Sales', '/sales.html'],
    ['more', 'More', '/more.html'],
  ];
  document.title = document.title + ' | ' + APP_NAME;
  const nav = document.getElementById('nav');
  if (!nav) return;
  const current = document.body.dataset.section;
  const top = document.createElement('div');
  top.className = 'navtop';
  const brand = document.createElement('a');
  brand.className = 'brand';
  brand.href = '/';
  brand.textContent = APP_NAME;
  const btn = document.createElement('button');
  btn.className = 'menubtn';
  btn.type = 'button';
  btn.textContent = 'Menu';
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-controls', 'navlist');
  top.append(brand, btn);
  const ul = document.createElement('ul');
  ul.id = 'navlist';
  ul.className = 'navlist';
  for (const [key, label, href] of sections) {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = href;
    a.textContent = label;
    if (key === current) { a.className = 'current'; a.setAttribute('aria-current', 'page'); }
    li.append(a);
    ul.append(li);
  }
  nav.append(top, ul);
  btn.addEventListener('click', () => {
    const open = nav.classList.toggle('open');
    btn.setAttribute('aria-expanded', String(open));
  });
}());
