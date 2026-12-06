'use strict';
// The rules of the simple creator view, kept free of the page so they can be tested.
// The simple view changes only: bot (separate switch), persona, ladder items and prices, and the bundle.
// Everything else in the settings document is copied through untouched.
globalThis.SimpleModel = (() => {
  const DEFAULT_PRICES = [199, 299, 399, 999, 2400];
  const MAX_STEPS = 8;
  const clone = v => JSON.parse(JSON.stringify(v));
  const priceKey = r => (Number.isInteger(r.stars) ? r.stars : Infinity);

  // Cheapest first. Rows without a price go last. Equal prices keep their order.
  function sortRows(rows) {
    return rows.map((r, i) => [r, i]).sort((a, b) => priceKey(a[0]) - priceKey(b[0]) || a[1] - b[1]).map(x => x[0]);
  }

  // One row per step that has media: its first item and its price. Steps with no media are empty
  // placeholders from a template and are not shown.
  function fromConfig(cfg) {
    const steps = (cfg.ladder && cfg.ladder.steps) || [];
    const withMedia = steps.filter(s => s.media && s.media.length);
    const rows = withMedia.map((s, i) => ({ key: 'r' + i, id: s.media[0], extra: s.media.slice(1), stars: s.stars, line: s.line || '', card: s.card || 'custom' }));
    const b = cfg.bundle || {};
    return {
      persona: cfg.prompts.persona,
      rows,
      bundle: { ids: [...(b.media || [])], stars: Number.isInteger(b.stars) ? b.stars : 250 },
      hadMediaSteps: withMedia.length > 0,
      // true when a step holds more than the simple list can show
      hasExtra: rows.some(r => r.extra.length > 0 || r.line !== ''),
    };
  }

  // A price for a new row: the first default price not used yet, else the top one.
  function suggestPrice(rows) {
    const used = new Set(rows.map(r => r.stars));
    return DEFAULT_PRICES.find(p => !used.has(p)) ?? DEFAULT_PRICES[DEFAULT_PRICES.length - 1];
  }

  function newRow(id, rows, key) {
    return { key, id, extra: [], stars: suggestPrice(rows), line: '', card: 'custom' };
  }

  // The full document to save: a copy of the saved one with only the simple fields changed.
  function buildDoc(base, state) {
    const doc = clone(base);
    doc.prompts.persona = state.persona;
    const sorted = sortRows(state.rows);
    doc.ladder.steps = sorted.map(r => ({ media: [r.id, ...r.extra], stars: r.stars, line: r.line, card: r.card }));
    const hadMedia = (base.ladder.steps || []).some(s => s.media && s.media.length);
    if (!sorted.length) doc.features.ladder = false; // a ladder switched on needs at least one step
    else if (!doc.features.ladder && !hadMedia) doc.features.ladder = true;
    if (state.bundle.ids.length) {
      doc.bundle.media = [...state.bundle.ids];
      doc.bundle.stars = state.bundle.stars;
      doc.features.bundle = true;
    } else {
      doc.bundle.media = [];
      doc.features.bundle = false;
    }
    return doc;
  }

  // Problems the page can see without asking the server.
  function localProblems(state) {
    const out = [];
    if (state.bundle.ids.length === 1) out.push({ path: 'bundle.media', message: 'A bundle needs at least 2 items.' });
    if (state.rows.length > MAX_STEPS) out.push({ path: 'ladder.steps', message: 'At most ' + MAX_STEPS + ' items.' });
    return out;
  }

  return { DEFAULT_PRICES, MAX_STEPS, sortRows, fromConfig, suggestPrice, newRow, buildDoc, localProblems };
})();
