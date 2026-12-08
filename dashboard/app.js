(() => {
  'use strict';
  const D = window.RADAR;
  const app = document.querySelector('#app');
  if (!D?.rows) {
    app.textContent = 'Generate the board with main.ts to load data.js.';
    return;
  }

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs ?? {})) {
      if (value === null || value === undefined) continue;
      if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value);
    }
    for (const child of children.flat(Infinity)) {
      if (child !== null && child !== undefined) node.append(child);
    }
    return node;
  }

  const compact = new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 2,
  });
  const exact = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const money = n => n == null ? '—' : compact.format(n);
  const cash = n => n < 0 ? '−$' + Math.abs(n).toFixed(2) : '$' + n.toFixed(2);
  const pct = n => (n * 100).toFixed(1) + '%';
  const nominal = n => (n * 100).toFixed(0) + '%';
  const multiple = n => n.toFixed(2) + '×';
  const category = r => r.category ?? 'Uncategorised';
  const unique = values => [...new Set(values)].sort((a, b) => a.localeCompare(b));
  const movement = r => r.change_7d == null ? '—' : (r.change_7d > 0 ? '+' : '') + r.change_7d.toFixed(2) + '%';
  const age = r => r.age_days == null ? 'Unknown' : r.age_days >= 365 ? (r.age_days / 365.25).toFixed(1) + ' yr' : r.age_days + ' d';
  const band = bounds => bounds.map(money).join(' – ');
  const muted = text => el('small', null, text);
  const badge = r => el('span', { class: 'chip ' + r.lane }, D.lane_labels[r.lane].split(' · ').at(-1));
  const metric = (label, value, caption) => el('div', { class: 'metric' }, muted(label), el('strong', null, value), muted(caption));
  const headline = (id, text, note) => el('div', { class: 'section-head' }, el('h2', { id }, text), note);

  function table(headers, rows) {
    return el('table', { class: 'mini' },
      el('thead', null, el('tr', null, headers.map(text => el('th', { scope: 'col' }, text)))),
      el('tbody', null, rows.map(row => el('tr', null, row.map(cell => el('td', null, cell))))));
  }

  function recomputeCheck() {
    const payload = JSON.stringify(D.rows);
    let hash = 2166136261;
    for (let i = 0; i < payload.length; i++) hash = Math.imul(hash ^ payload.charCodeAt(i), 16777619);
    const watch = new Set(D.rows.filter(r => r.on_watchlist).map(r => r.slug));
    return {
      rows: D.rows.length,
      tvl_usd: D.rows.reduce((sum, row) => sum + row.tvl_usd, 0),
      implied_usd: D.rows.reduce((sum, row) => sum + row.implied_value_usd, 0),
      watchlist_covered: D.watchlist.filter(slug => watch.has(slug)).length,
      checksum: (hash >>> 0).toString(16).padStart(8, '0'),
    };
  }

  const expected = D.board_check;
  const actual = recomputeCheck();
  const checkFields = [
    ['Rows', 'rows', String], ['Board TVL', 'tvl_usd', exact.format], ['Implied total', 'implied_usd', exact.format],
    ['Watchlist', 'watchlist_covered', value => value + '/' + D.watchlist.length], ['Checksum', 'checksum', String],
  ];
  const pass = checkFields.every(([, key]) => expected[key] === actual[key]);
  const integrity = el('div', { class: 'integrity', role: 'status' },
    el('strong', { class: pass ? 'up' : 'down' }, pass ? '✓ board.json agrees' : 'Board mismatch'),
    checkFields.map(([label, key, format]) => el('span', null, label + ' ', el('b', null, format(actual[key])),
      actual[key] === expected[key] ? null : ' · expected ' + format(expected[key]))));

  const hero = el('header', null,
    el('div', { class: 'mast' }, el('div', { class: 'brand' }, el('i'), 'TOKEN RADAR'),
      el('span', null, [D.model_version, D.source, D.as_of].join(' / '))),
    el('div', { class: 'hero' },
      el('div', null, el('h1', null, 'Pre-token radar'),
        el('p', null, 'Ranked by peer token-record odds × estimated market cap if a token trades.')),
      el('div', { class: 'jumplinks' }, el('a', { href: '#evidence' }, 'Model evidence'), el('a', { href: '#board' }, 'Open board ↓'))),
    el('div', { class: 'facts' },
      metric('Watchlist coverage', expected.watchlist_covered + ' / ' + D.watchlist.length, expected.rows + ' ranked protocols'),
      metric('Out-of-sample miss', multiple(D.value.nested_miss), multiple(D.value.miss) + ' LOO selected fit'),
      metric('Band coverage', D.value.ranges.map(r => pct(r.measured)).join(' / '), D.value.ranges.map(r => nominal(r.stated)).join(' / ') + ' stated'),
      metric('Odds Brier / AUC', D.odds.models[1].brier.toFixed(3) + ' / ' + D.odds.models[1].auc.toFixed(3), 'Five held-out folds'),
      metric('Worth farming', String(D.worth_farming), 'At least ' + cash(D.farm_assumptions.farm_min_net_hour) + '/hour vs bills')));

  const accounting = el('section', { class: 'panel accounting', 'aria-labelledby': 'universe-title' },
    headline('universe-title', 'Snapshot accounting', muted(D.snapshot_size + ' protocols · one lane each')),
    el('div', { class: 'stack', 'aria-hidden': 'true' },
      D.accounting.map((r, i) => el('span', { class: 'color-' + i, style: 'flex-grow:' + r.count }))),
    el('ul', { class: 'legend' }, D.accounting.map((r, i) =>
      el('li', null, el('i', { class: 'color-' + i }), r.label, el('b', null, r.count)))),
    el('details', { class: 'set-aside' },
      el('summary', null, 'Never ranked · ' + D.set_aside.slice(0, 3).map(r => r.name).join(', ') + ' and other set-asides'),
      el('ul', null, D.set_aside.map(r => el('li', null, el('b', null, r.name), ' · ' + money(r.tvl_usd), muted(r.reason))))));

  const walk = D.value.walk;
  const evidence = el('section', { class: 'evidence', 'aria-labelledby': 'evidence' },
    headline('evidence', 'Model evidence', el('a', { href: '#method' }, 'Full methodology ↓')),
    el('div', { class: 'evidence-grid' },
      el('article', { class: 'panel' },
        el('h3', null, 'Conditional valuation'), muted(D.value.peers + ' priced comps · size slope ' + D.value.coefficients[1].toFixed(3)),
        table(['Leave-one-out specification', 'Miss', 'Decision'], D.value.ladder.map(r => [
          r.label, multiple(r.miss), el('span', { class: r.status === 'Kept' || r.status === 'Core' ? 'up' : 'sub' }, r.status),
        ])),
        walk ? muted('Listing split · ' + walk.split_date + ' · ' + walk.train + ' older / ' + walk.test + ' newer. Older-only pipeline ' +
          multiple(walk.model) + ' vs ' + multiple(walk.baseline) + ' flat. Global terms refit ' + multiple(walk.final_terms) + '.') : null),
      el('article', { class: 'panel' },
        el('h3', null, 'Token-record odds'), muted(D.odds.n + ' eligible peers · ' + pct(D.odds.base_rate) + ' record rate'),
        table(['Held-out model', 'Brier ↓', 'AUC ↑'], D.odds.models.map(r => [r.label, r.brier.toFixed(4), r.auc.toFixed(4)])),
        muted('Modeled from peer token records. The snapshot has no launch dates or forecast horizon.')),
      el('article', { class: 'panel' },
        el('h3', null, 'Range calibration'), muted('Valuation coverage · five outer test folds'),
        table(['Band', 'Stated', 'Measured'], D.value.ranges.map((r, i) => [
          i === 0 ? 'P25–P75' : 'P10–P90', nominal(r.stated), pct(r.measured) + ' · ' + r.hits + '/' + r.n,
        ])),
        muted('Implied bands hold odds fixed and carry conditional valuation uncertainty.'))));

  const bySlug = new Map(D.rows.map(r => [r.slug, r]));
  const columns = [
    ['rank', 'Rank', r => r.rank, r => String(r.rank).padStart(2, '0'), 1],
    ['name', 'Protocol', r => r.name, r => el('div', { class: 'protocol' },
      el('a', { href: detailHref(r.slug), onclick: event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        showDetail(r, event.currentTarget);
      } }, r.name), badge(r)), 1],
    ['category', 'Category', category, category, 1],
    ['chain', 'Chains', r => r.chains.join(', '), r => el('span', { title: r.chains.join(', ') },
      r.chains.slice(0, 2).join(', ') + (r.chains.length > 2 ? ' +' + (r.chains.length - 2) : '') || '—'), 1],
    ['tvl', 'TVL', r => r.tvl_usd, r => money(r.tvl_usd), -1],
    ['change', '7d', r => r.change_7d, r => el('span', { class: r.change_7d > 0 ? 'up' : r.change_7d < 0 ? 'down' : '' }, movement(r)), -1],
    ['age', 'Tokenless age', r => r.age_days, age, -1],
    ['odds', 'Token odds', r => r.launch_odds, r => el('div', { class: 'odds' },
      el('meter', { min: 0, max: 1, value: r.launch_odds, 'aria-label': 'Token-record odds' }), pct(r.launch_odds)), -1],
    ['launch', 'If it launches', r => r.value_if_launches_usd, r => money(r.value_if_launches_usd), -1],
    ['implied', 'Implied value', r => r.implied_value_usd, r => el('div', { class: 'implied' },
      el('strong', null, money(r.implied_value_usd)), muted(band(r.ranges[0].implied_usd))), -1],
    ['tier', 'Verdict / net fees', r => ({ Farm: 3, Marginal: 2, Skip: 1 })[r.farm.verdict], r =>
      el('div', { class: 'verdict' }, el('span', { class: 'chip ' + r.farm.verdict.toLowerCase() }, r.farm.verdict),
        muted(cash(r.farm.net_fees_usd))), -1],
    ['net', 'Net/hr vs bills', r => r.farm.net_per_hour_usd, r =>
      el('span', { class: r.farm.net_per_hour_usd < 0 ? 'down' : 'up' }, cash(r.farm.net_per_hour_usd)), -1],
  ];
  const categories = unique(D.rows.map(category));
  const chains = unique(D.rows.flatMap(r => r.chains));
  const params = new URLSearchParams(location.search);
  const sort = columns.find(c => c[0] === params.get('sort')) ?? columns[0];
  const state = {
    q: params.get('q') ?? '', category: categories.find(c => c.toLowerCase() === params.get('category')?.toLowerCase()) ?? '',
    chain: chains.includes(params.get('chain')) ? params.get('chain') : '',
    tier: ['Farm', 'Marginal', 'Skip'].includes(params.get('tier')) ? params.get('tier') : '',
    watch: params.get('watchlist') === '1', sort, direction: params.has('dir') ? (params.get('dir') === 'asc' ? 1 : -1) : sort[4],
  };
  function link(slug) {
    const query = new URLSearchParams();
    for (const key of ['q', 'category', 'chain', 'tier']) if (state[key]) query.set(key, state[key]);
    if (state.watch) query.set('watchlist', '1');
    if (state.sort[0] !== 'rank' || state.direction !== 1) {
      query.set('sort', state.sort[0]);
      query.set('dir', state.direction === 1 ? 'asc' : 'desc');
    }
    if (slug) query.set('protocol', slug);
    return (query.size ? '?' + query.toString() : location.pathname) + location.hash;
  }
  function detailHref(slug) { return link(slug); }

  const countLabel = el('span', { class: 'results', role: 'status' });
  const boardTable = el('table', { class: 'rankings', 'aria-label': 'Ranked protocols and 50% implied value bands' });
  const grid = el('div', { class: 'scroller', tabindex: '0', 'aria-label': 'Scroll ranked protocols' }, boardTable);
  function renderRows() {
    const q = state.q.trim().toLowerCase();
    const rows = D.rows.filter(r => (!state.watch || r.on_watchlist) &&
      (!state.category || category(r) === state.category) && (!state.chain || r.chains.includes(state.chain)) &&
      (!state.tier || r.farm.verdict === state.tier) &&
      (!q || [r.name, r.slug, category(r), ...r.chains].join(' ').toLowerCase().includes(q)));
    const get = state.sort[2];
    rows.sort((a, b) => {
      const x = get(a);
      const y = get(b);
      if (x == null || y == null) return x == null && y == null ? a.rank - b.rank : x == null ? 1 : -1;
      const order = typeof x === 'string' ? x.localeCompare(y) : x - y;
      return state.direction * order || a.rank - b.rank;
    });
    const headings = columns.map(col => {
      const active = state.sort === col;
      return el('th', { scope: 'col', 'aria-sort': active ? (state.direction === 1 ? 'ascending' : 'descending') : null },
        el('button', { type: 'button', 'data-sort': col[0], onclick: () => {
          state.direction = active ? -state.direction : col[4];
          state.sort = col;
          updateFilters();
          boardTable.querySelector('[data-sort="' + col[0] + '"]').focus();
        } }, col[1], active ? el('span', { class: 'amber', 'aria-hidden': 'true' }, state.direction === 1 ? ' ↑' : ' ↓') : null));
    });
    boardTable.replaceChildren(el('thead', null, el('tr', null, headings)), el('tbody', null,
      rows.length ? rows.map(r => el('tr', null, columns.map(col => el('td', { class: 'cell-' + col[0] }, col[3](r))))) :
        el('tr', null, el('td', { colspan: columns.length, class: 'empty' }, 'No protocols match these filters.'))));
    countLabel.textContent = rows.length + ' / ' + expected.rows + ' protocols';
  }

  function updateFilters() {
    history.replaceState(null, '', link(dialog.open ? dialog.dataset.slug : null));
    renderRows();
  }

  function selectFilter(key, label, entries) {
    const control = el('select', { 'aria-label': label, onchange: event => {
      state[key] = event.target.value;
      updateFilters();
    } }, el('option', { value: '' }, label), entries.map(entry => el('option', { value: entry }, entry)));
    control.value = state[key];
    return control;
  }

  const search = el('input', { type: 'search', placeholder: 'Search protocol or chain', 'aria-label': 'Search protocols', oninput: event => {
    state.q = event.target.value;
    updateFilters();
  } });
  search.value = state.q;
  const categoryFilter = selectFilter('category', 'All categories', categories);
  const chainFilter = selectFilter('chain', 'All chains', chains);
  const tierFilter = selectFilter('tier', 'All verdicts', ['Farm', 'Marginal', 'Skip']);
  const watchFilter = el('input', { type: 'checkbox', onchange: event => {
    state.watch = event.target.checked;
    updateFilters();
  } });
  watchFilter.checked = state.watch;
  const controls = el('div', { class: 'controls' },
    search, categoryFilter, chainFilter, tierFilter, el('label', { class: 'toggle' }, watchFilter, 'Watchlist only'),
    el('button', { class: 'clear', type: 'button', onclick: () => {
      state.q = state.category = state.chain = state.tier = '';
      state.watch = false;
      search.value = categoryFilter.value = chainFilter.value = tierFilter.value = '';
      watchFilter.checked = false;
      updateFilters();
    } }, 'Clear'), countLabel);

  const dialog = el('dialog', { class: 'drawer', 'aria-labelledby': 'protocol-title' });
  let opener = null;
  function factorTable(f) {
    return table(['Contribution', 'Coefficient × input'], [
      ['Intercept', f.intercept.toFixed(4)], ['Log TVL', f.size.toFixed(4)], ['Category', f.category.toFixed(4)],
      ['7-day growth', f.growth.toFixed(4)], ['Listing age', f.age.toFixed(4)],
    ]);
  }

  function showDetail(r, trigger) {
    const f = r.farm;
    const assumptions = D.farm_assumptions;
    opener = trigger ?? null;
    dialog.dataset.slug = r.slug;
    dialog.replaceChildren(
      el('header', { class: 'drawer-head' },
        el('div', null, el('div', { class: 'drawer-meta' }, el('span', null, 'Rank ' + r.rank), badge(r)),
          el('h2', { id: 'protocol-title' }, r.name), muted([category(r), ...r.chains].join(' · '))),
        el('button', { type: 'button', class: 'close', 'aria-label': 'Close detail', autofocus: '', onclick: () => dialog.close() }, '×')),
      el('div', { class: 'detail-grid' },
        metric('TVL', money(r.tvl_usd), movement(r) + ' over 7 days'),
        metric('Token-record odds', pct(r.launch_odds), 'Listing age ' + age(r)),
        metric('If it launches', money(r.value_if_launches_usd), 'Conditional market cap'),
        metric('Implied value', money(r.implied_value_usd), 'Odds × conditional cap')),
      el('div', { class: 'build' },
        el('section', null, el('h3', null, 'Valuation build · log₁₀ USD'), factorTable(r.model),
          muted(r.model.peer_count + ' category peers · growth input ' + r.model.growth_used_pct.toFixed(2) + '% · age input ' + r.model.age_days_used + ' days.')),
        el('section', null, el('h3', null, 'Odds build · logit ' + r.odds.logit.toFixed(3)), factorTable(r.odds),
          muted('Growth input ' + r.odds.growth_used_pct.toFixed(2) + '% · age input ' + r.odds.age_days_used + ' days.'))),
      el('section', null, el('h3', null, 'Valuation bands'),
        table(['Band', 'Conditional cap', 'Implied · fixed odds'], r.ranges.map((b, i) =>
          [i === 0 ? 'P25–P75' : 'P10–P90', band(b.launch_usd), band(b.implied_usd)]))),
      el('section', { class: 'farm-plan' },
        headline('plan-title', 'Farm schedule', el('span', { class: 'chip ' + f.verdict.toLowerCase() }, f.verdict)),
        muted(f.horizon_days + ' days · ' + exact.format(f.position_usd) + ' TVL-based position (' +
          exact.format(assumptions.position_tiers[0].position_usd) + ' cap) · ' + f.hours.toFixed(2) + ' active hours'),
        table(['When', 'Action', 'Fees', 'Minutes'], f.schedule.map(s => [s.when, s.action, cash(s.fee_usd), String(s.minutes)])),
        el('div', { class: 'detail-grid' },
          metric('Expected drop', cash(f.expected_drop_usd), pct(assumptions.drop_share) + ' allocation · ' +
            (f.wallet_share * 100).toFixed(5) + '% wallet share'),
          metric('Fees / T-bill carry', cash(f.fees_usd) + ' / ' + cash(f.bill_usd), pct(assumptions.bill_annual) + ' annual bill assumption'),
          metric('Net vs bills', cash(f.net_vs_bill_usd), cash(f.net_fees_usd) + ' net of fees'),
          metric('Net per active hour', cash(f.net_per_hour_usd), 'After fees and bill carry'))));
    if (!dialog.open) dialog.showModal();
    history.replaceState(null, '', link(r.slug));
  }

  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => {
    history.replaceState(null, '', link(null));
    if (opener?.isConnected) opener.focus();
  });

  const live = el('details', { class: 'panel token-records' },
    el('summary', null, 'Token records · ' + D.live.length + ' eligible protocols'),
    el('div', { class: 'scroller', tabindex: '0' }, table(['Protocol', 'Category', 'TVL', 'Recorded cap', 'Lane'],
      D.live.map(r => [r.name, category(r), money(r.tvl_usd), r.mcap_usd > 0 ? money(r.mcap_usd) : '—', D.lane_labels[r.lane]]))));
  const method = el('details', { class: 'panel method' }, el('summary', { id: 'method' }, 'Methodology and assumptions'),
    D.methodology_parts.map(text => el('p', null, text)));
  const main = el('main', null, accounting, integrity, evidence,
    el('section', { 'aria-labelledby': 'board' },
      headline('board', 'Ranked board', muted('Implied value · P25–P75 shown below each estimate')),
      controls, grid), live, method);

  app.replaceChildren(el('div', { class: 'wrap' }, hero, main), dialog);
  renderRows();
  app.removeAttribute('aria-busy');
  const syncMethod = () => { if (location.hash === '#method') method.open = true; };
  window.addEventListener('hashchange', syncMethod);
  syncMethod();
  const linked = bySlug.get(params.get('protocol'));
  if (linked) showDetail(linked);
})();
