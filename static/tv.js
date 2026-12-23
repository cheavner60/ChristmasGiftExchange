/* Favorite Things Draft — TV screen.
   Built for a big screen across a room. Polls /api/tv/state every 2 s.
   All server/user text goes through textContent. Nothing scrolls: every
   list is fitted to its box by shrinking type and adding columns. */
(function () {
  'use strict';

  var POLL_MS = 2000;
  var FINAL_HOLD_MS = 8000; // show the last pick big for a moment before the full board

  var view, phaseEl, connEl;
  var state = null;
  var lastVersion = null;
  var fails = 0;
  var pollTimer = null;
  var qrImg = null;
  var fitters = [];

  var prevGiftNums = null;   // gift numbers shown last render (check-in "new" pop)
  var prevDone = null;       // names submitted last render (ranking "new" pop)
  var prevPct = 0;           // ranking progress bar
  var lastHeroPick = null;   // pick number last shown big (animate only on change)
  var lastStep = null;       // reveal step last rendered
  var holdUntil = 0;
  var holdTimer = null;

  // ---------- helpers ----------
  function flatten(list, out) {
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (Array.isArray(c)) flatten(c, out);
      else if (c !== null && c !== undefined && c !== false) out.push(c);
    }
    return out;
  }

  function h(tag, props) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = String(v);
        else node.setAttribute(k, String(v));
      });
    }
    flatten(Array.prototype.slice.call(arguments, 2), []).forEach(function (c) {
      node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    });
    return node;
  }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  function extend(a, b) {
    var out = {};
    Object.keys(a).forEach(function (k) { out[k] = a[k]; });
    Object.keys(b).forEach(function (k) { out[k] = b[k]; });
    return out;
  }

  function remPx() { return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16; }

  function plural(n, one, many) { return n === 1 ? one : (many || one + 's'); }

  function displayUrl() {
    // The QR carries the full origin; the printed text drops "https://" so it is shorter to read.
    return location.protocol === 'https:' ? location.host : location.origin;
  }

  function qr() {
    if (!qrImg) {
      var src = '/qr.svg?u=' + encodeURIComponent(location.origin);
      qrImg = new Image();
      qrImg.className = 'qr';
      qrImg.alt = 'QR code for ' + location.origin;
      qrImg.addEventListener('error', function () {
        setTimeout(function () { qrImg.src = src + '&retry=' + Date.now(); }, 4000);
      });
      qrImg.src = src;
    }
    return qrImg;
  }

  // ---------- fitting ----------
  function overflows(el) {
    return el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1;
  }

  function cellsFit(grid) {
    var items = grid.children;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (overflows(it)) return false;
      var subs = it.querySelectorAll('.fx');
      for (var j = 0; j < subs.length; j++) {
        if (subs[j].scrollWidth > subs[j].clientWidth + 1) return false;
      }
    }
    return true;
  }

  function rowHeight(fs, cellH, o) { return o.rowEm ? Math.min(cellH, fs * o.rowEm) : cellH; }

  function layoutGrid(grid, cols, rows, fs, cellH, o) {
    grid.style.fontSize = fs + 'px';
    grid.style.gridTemplateColumns = 'repeat(' + cols + ', minmax(0, 1fr))';
    grid.style.gridTemplateRows = 'repeat(' + rows + ', ' + Math.floor(rowHeight(fs, cellH, o)) + 'px)';
  }

  /* Choose columns + font size so every cell fits its grid box without
     clipping. o: {minFs, maxFs, gap (rem), maxCols, rowEm (row cap in em),
     minRowEm (smallest row in em), aspect (preferred cell w/h for ties),
     colMajor (fill columns top-to-bottom)} */
  function fitGrid(grid, o) {
    var n = grid.children.length;
    if (!n) return;
    var R = remPx();
    var W = grid.clientWidth;
    var H = grid.clientHeight;
    if (W < 10 || H < 10) return;
    var gap = (o.gap == null ? 1 : o.gap) * R;
    grid.style.gap = gap + 'px';
    var fallbacks = o.fallbacks || ['breakwords'];
    var extra = o.fallbackOpts || {};
    grid.classList.remove('squeeze');
    fallbacks.forEach(function (c) { grid.classList.remove(c); });
    var maxCols = Math.max(1, Math.min(o.maxCols || 6, n));
    grid.style.gridAutoFlow = o.colMajor ? 'column' : 'row';

    // 1) as designed; 2) each fallback class in turn, cumulatively (e.g. allow
    // breaking a very long word, drop descriptions, let names wrap);
    // 3) squeeze: names still wrap (never truncated), descriptions may clamp,
    // and type may go below the usual minimum.
    var oo = o;
    var best = searchGrid(grid, oo, n, W, H, gap, R, maxCols);
    for (var f = 0; !best && f < fallbacks.length; f++) {
      grid.classList.add(fallbacks[f]);
      if (extra[fallbacks[f]]) oo = extend(oo, extra[fallbacks[f]]);
      best = searchGrid(grid, oo, n, W, H, gap, R, maxCols);
    }
    if (!best) {
      grid.classList.add('squeeze');
      oo = extend(oo, { minFs: o.floorFs || 0.7 });
      best = searchGrid(grid, oo, n, W, H, gap, R, maxCols);
    }
    if (!best) {
      // Practically unreachable: smallest type, as many columns as rows allow.
      var fs = (o.floorFs || 0.7) * R;
      var minRow = fs * (oo.minRowEm || 2);
      var maxRows = Math.max(1, Math.floor((H + gap) / (minRow + gap)));
      var c = Math.max(1, Math.ceil(n / maxRows));
      var r = Math.ceil(n / c);
      var ch = (H - gap * (r - 1)) / r;
      layoutGrid(grid, c, r, Math.min(fs, ch / (oo.minRowEm || 2)), ch, oo);
      return;
    }
    // a little headroom so sub-pixel rounding never clips or touches an edge
    layoutGrid(grid, best.cols, best.rows, best.fs * 0.97, best.cellH, oo);
  }

  function searchGrid(grid, o, n, W, H, gap, R, maxCols) {
    var best = null;
    for (var cols = 1; cols <= maxCols; cols++) {
      var rows = Math.ceil(n / cols);
      var cellW = (W - gap * (cols - 1)) / cols;
      var cellH = (H - gap * (rows - 1)) / rows;
      if (cellW < 20 || cellH < 8) continue;
      var lo = o.minFs * R;
      var hi = o.maxFs * R;
      if (o.minRowEm) hi = Math.min(hi, cellH / o.minRowEm);
      if (hi < lo) continue;
      grid.style.gridAutoFlow = o.colMajor ? 'column' : 'row';
      layoutGrid(grid, cols, rows, lo, cellH, o);
      if (!cellsFit(grid)) continue;
      layoutGrid(grid, cols, rows, hi, cellH, o);
      if (cellsFit(grid)) {
        lo = hi;
      } else {
        for (var i = 0; i < 9; i++) {
          var mid = (lo + hi) / 2;
          layoutGrid(grid, cols, rows, mid, cellH, o);
          if (cellsFit(grid)) lo = mid; else hi = mid;
        }
      }
      var ratio = cellW / rowHeight(lo, cellH, o);
      var err = o.aspect ? Math.abs(Math.log(ratio / o.aspect)) : 0;
      if (!best || lo > best.fs * 1.04 || (lo > best.fs * 0.96 && err < best.err)) {
        best = { cols: cols, rows: rows, fs: lo, cellH: cellH, err: err };
      }
    }
    return best;
  }

  // Single line of text: shrink until it fits its width.
  function fitLine(el, maxRem, minRem) {
    var R = remPx();
    var lo = minRem * R;
    var hi = maxRem * R;
    el.style.fontSize = hi + 'px';
    if (el.scrollWidth <= el.clientWidth + 1) return;
    for (var i = 0; i < 10; i++) {
      var mid = (lo + hi) / 2;
      el.style.fontSize = mid + 'px';
      if (el.scrollWidth <= el.clientWidth + 1) lo = mid; else hi = mid;
    }
    el.style.fontSize = (lo * 0.98) + 'px';
    if (el.scrollWidth > el.clientWidth + 1) el.classList.add('wrap-ok');
  }

  // Block of lines sized in em: shrink until it fits the box.
  // The nowrap name line gets its own extra shrink so a long name
  // doesn't shrink everything else.
  // A name line must always show in full. One line if it can stay at >= 60%
  // of its natural size; otherwise wrap to two balanced lines. Either way it
  // then shrinks (no floor) until no word overflows. Never clipped.
  function fitNameLine(ln) {
    ln.classList.remove('wrap2');
    ln.style.fontSize = '';
    var sw = ln.scrollWidth;
    var cw = ln.clientWidth;
    if (sw <= cw + 1) return;
    var base = parseFloat(getComputedStyle(ln).fontSize);
    var ratio = cw / sw;
    if (ratio >= 0.6) {
      ln.style.fontSize = (base * ratio * 0.97) + 'px';
    } else {
      ln.classList.add('wrap2');
    }
    for (var k = 0; k < 30 && ln.scrollWidth > ln.clientWidth + 1; k++) {
      var cur = parseFloat(getComputedStyle(ln).fontSize);
      ln.style.fontSize = (cur * Math.max(0.5, Math.min(0.97, (ln.clientWidth / ln.scrollWidth) * 0.97))) + 'px';
    }
  }

  // Block of lines sized in em: shrink until it fits the box.
  function fitBlock(box, inner, maxRem, minRem) {
    var R = remPx();
    var fs = maxRem * R;
    var min = minRem * R;
    var lines = inner.querySelectorAll('.fx-line');
    for (var i = 0; i < 40; i++) {
      inner.style.fontSize = fs + 'px';
      for (var j = 0; j < lines.length; j++) fitNameLine(lines[j]);
      if (inner.scrollHeight <= box.clientHeight * 0.97 && inner.scrollWidth <= box.clientWidth + 1) return;
      if (fs <= min) break;
      fs = Math.max(min, fs * 0.94);
    }
    // Still too tall at the minimum: keep shrinking the whole block rather than clip anything.
    for (var k = 0; k < 30 && inner.scrollHeight > box.clientHeight; k++) {
      fs *= 0.94;
      inner.style.fontSize = fs + 'px';
      for (var m = 0; m < lines.length; m++) fitNameLine(lines[m]);
    }
  }

  function runFits() {
    for (var i = 0; i < fitters.length; i++) {
      try { fitters[i](); } catch (e) { /* keep showing what we have */ }
    }
  }

  // ---------- views ----------
  // The address: one line if it stays big enough, else two deliberate lines
  // split at the first dot of the host ("long-random-name" / ".trycloudflare.com").
  function fitUrl(el, maxRem) {
    var text = displayUrl();
    var R = remPx();
    el.classList.remove('two-line', 'wrap-ok');
    el.textContent = text;
    fitLine(el, maxRem, 1.2);
    if (parseFloat(el.style.fontSize) >= 1.9 * R) return;
    var from = text.indexOf('//') >= 0 ? text.indexOf('//') + 2 : 0;
    var dot = text.indexOf('.', from);
    if (dot <= 0) return;
    clear(el);
    var a = h('span', { class: 'url-line', text: text.slice(0, dot) });
    var b = h('span', { class: 'url-line', text: text.slice(dot) });
    el.appendChild(a);
    el.appendChild(b);
    el.classList.add('two-line');
    var lo = 1.2 * R;
    var hi = maxRem * R;
    var fits = function () { return a.scrollWidth <= el.clientWidth + 1 && b.scrollWidth <= el.clientWidth + 1; };
    el.style.fontSize = hi + 'px';
    if (!fits()) {
      for (var i = 0; i < 10; i++) {
        var mid = (lo + hi) / 2;
        el.style.fontSize = mid + 'px';
        if (fits()) lo = mid; else hi = mid;
      }
      el.style.fontSize = (lo * 0.98) + 'px';
    }
  }

  function joinPanel(small, instr, sub) {
    var url = h('div', { class: 'join-url', text: displayUrl() });
    fitters.push(function () { fitUrl(url, small ? 2.1 : 2.4); });
    return h('section', { class: 'join' + (small ? ' small' : '') },
      h('div', { class: 'qr-card' }, qr()),
      h('p', { class: 'join-instr', text: instr }),
      sub ? h('p', { class: 'join-sub', text: sub }) : null,
      url);
  }

  function viewCheckin(s) {
    var gifts = Array.isArray(s.gifts) ? s.gifts : [];
    var n = gifts.length;
    var known = prevGiftNums;
    var nowNums = {};
    var grid = h('div', { class: 'fit-grid gift-grid' });
    gifts.forEach(function (g) {
      nowNums[g.number] = true;
      var isNew = known && !known[g.number];
      grid.appendChild(h('div', { class: 'gcell' + (isNew ? ' pop' : '') },
        h('span', { class: 'gnum', text: String(g.number) }),
        h('span', { class: 'gdesc fx', text: g.description || '' })));
    });
    prevGiftNums = nowNums;

    if (n) {
      fitters.push(function () {
        fitGrid(grid, { minFs: 1.25, maxFs: 3.1, gap: 1, maxCols: 5, rowEm: 3.1, minRowEm: 1.75, aspect: 3.6 });
      });
    }
    var body = n ? grid : h('div', { class: 'gifts-empty' },
      h('div', { text: 'No gifts yet.' }),
      h('div', { class: 'gifts-empty-sub', text: 'Scan the code to be the first!' }));

    return h('div', { class: 'v-checkin' + (n > 12 ? ' many' : '') },
      joinPanel(n > 12, 'Scan with your phone camera to check in your gift'),
      h('section', { class: 'gifts' },
        h('div', { class: 'gifts-head' },
          h('h2', { text: 'Gifts on the table' }),
          h('div', { class: 'gift-count' }, h('b', { text: String(n) }), ' ' + plural(n, 'gift') + ' in')),
        body));
  }

  function viewRanking(s) {
    var people = (Array.isArray(s.people) ? s.people : []).filter(function (p) { return p.has_gift; });
    var c = s.counts || {};
    var total = typeof c.participants === 'number' ? c.participants : people.length;
    var done = typeof c.submitted === 'number' ? c.submitted : people.filter(function (p) { return p.submitted; }).length;
    var pct = total ? Math.round(done / total * 100) : 0;

    var known = prevDone;
    var nowDone = {};
    var grid = h('div', { class: 'fit-grid name-grid' });
    people.forEach(function (p) {
      if (p.submitted) nowDone[p.name] = true;
      var isNew = p.submitted && known && !known[p.name];
      grid.appendChild(h('div', { class: 'ncell' + (p.submitted ? ' done' : '') },
        h('span', { class: 'mark' + (isNew ? ' pop' : ''), 'aria-hidden': 'true', text: p.submitted ? '✓' : '' }),
        h('span', { class: 'nm fx', text: p.name })));
    });
    prevDone = nowDone;

    if (people.length) {
      fitters.push(function () {
        fitGrid(grid, { minFs: 1.5, maxFs: 3.2, gap: 0.7, maxCols: 4, rowEm: 1.85, minRowEm: 1.5, aspect: 6, colMajor: true });
      });
    }

    var fill = h('div', { class: 'bar-fill' });
    fill.style.width = prevPct + '%';
    var startPct = prevPct;
    prevPct = pct;
    if (startPct !== pct) {
      requestAnimationFrame(function () { requestAnimationFrame(function () { fill.style.width = pct + '%'; }); });
    } else {
      fill.style.width = pct + '%';
    }

    var allDone = total > 0 && done >= total;
    return h('div', { class: 'v-ranking' },
      joinPanel(true, 'Rank the gifts on your phone', 'Lost the page? Scan again.'),
      h('section', { class: 'prog' },
        h('div', { class: 'prog-top' },
          h('span', { class: 'prog-num', text: String(done) }),
          h('span', { class: 'prog-of', text: 'of ' + total + ' ranked' }),
          allDone ? h('span', { class: 'prog-done', text: 'Everyone’s in!' }) : null),
        h('div', { class: 'bar' }, fill),
        people.length ? grid : h('div', { class: 'gifts-empty', text: 'Waiting for gifts…' })));
  }

  function centerView(kicker, title, sub, note) {
    return h('div', { class: 'tv-center' },
      kicker ? h('div', { class: 'tv-kicker', text: kicker }) : null,
      h('div', { class: 'tv-title', text: title }),
      h('div', { class: 'ornament', 'aria-hidden': 'true' }, h('span', { text: '◆' })),
      sub ? h('div', { class: 'tv-sub', text: sub }) : null,
      note ? h('div', { class: 'tv-note', text: note }) : null);
  }

  var RULES = [
    'Rank every gift except your own, favorite first.',
    'The best-ranked gift earns its owner the first choice, the next best goes second, and so on.',
    'On your turn, you automatically get the highest gift on your list that’s still available.'
  ];

  function rulesView(title, sub) {
    return h('div', { class: 'tv-center with-rules' },
      h('div', { class: 'tv-title', text: title }),
      sub ? h('div', { class: 'tv-sub', text: sub }) : null,
      h('div', { class: 'ornament', 'aria-hidden': 'true' }, h('span', { text: '◆' })),
      h('div', { class: 'tv-kicker', text: 'How it works' }),
      h('ol', { class: 'tv-rules' }, RULES.map(function (r) { return h('li', { text: r }); })));
  }

  function viewLocked(s) {
    var c = s.counts || {};
    var n = typeof c.participants === 'number' ? c.participants : 0;
    return rulesView('Rankings are in!', n ? n + ' people · ' + n + ' gifts' : null);
  }

  function heroFor(p, step, total, animate) {
    var inner = h('div', { class: 'hero-inner' + (animate ? ' animate' : '') },
      h('div', { class: 'h-kicker' }, 'Reveal ' + p.pick, h('span', { class: 'h-of', text: ' of ' + total })),
      h('div', { class: 'h-name fx-line', text: p.name }),
      p.got_own
        ? h('div', { class: 'h-gets' }, 'keeps their own gift — ', h('span', { class: 'gno', text: 'Gift #' + p.gift_number }))
        : h('div', { class: 'h-gets' }, 'gets ', h('span', { class: 'gno', text: 'Gift #' + p.gift_number })),
      h('div', { class: 'h-desc', text: p.description || '' }),
      p.got_own ? null : h('div', { class: 'h-from', text: 'brought by ' + (p.brought_by || '') }));
    var box = h('section', { class: 'hero' }, inner);
    fitters.push(function () { fitBlock(box, inner, 13, 3); });
    return box;
  }

  function viewBoard(picks, latestPick) {
    var grid = h('div', { class: 'fit-grid board-grid' });
    picks.forEach(function (p) {
      grid.appendChild(h('div', { class: 'bcell' + (p.pick === latestPick ? ' latest' : '') },
        h('span', { class: 'bp', text: String(p.pick) }),
        h('div', { class: 'bb' },
          h('div', { class: 'bn fx', text: p.name }),
          h('div', { class: 'bg fx' }, h('span', { class: 'gno', text: '#' + p.gift_number }), ' ', h('span', { text: p.description || '' })),
          h('div', { class: 'bf fx', text: p.got_own ? 'kept their own gift' : 'from ' + (p.brought_by || '') }))));
    });
    fitters.push(function () {
      fitGrid(grid, { minFs: 1.15, maxFs: 2.8, gap: 1, maxCols: 5, rowEm: 5, minRowEm: 3.1, aspect: 3.2, colMajor: true });
    });
    return h('div', { class: 'v-board' },
      h('div', { class: 'board-head' },
        h('h2', { text: 'The final board' }),
        h('div', { class: 'merry', text: 'Merry Christmas!' })),
      grid);
  }

  function viewReveal(s) {
    var rv = s.reveal || {};
    var picks = Array.isArray(rv.picks) ? rv.picks : [];
    var total = Number(rv.total) || picks.length;
    var step = Math.min(Number(rv.step) || 0, picks.length);

    if (step <= 0) {
      lastStep = step;
      holdUntil = 0;
      lastHeroPick = null;
      return { label: 'The draft', node: rulesView('The draft is about to begin',
        'Picks are revealed in random order.') };
    }

    var latest = picks[step - 1];
    var atEnd = step >= total;
    if (atEnd) {
      // Just watched the final pick land live: give it its moment, then the board.
      if (lastStep === total - 1 && holdUntil === 0) {
        holdUntil = Date.now() + FINAL_HOLD_MS;
        clearTimeout(holdTimer);
        holdTimer = setTimeout(function () { render(); }, FINAL_HOLD_MS + 50);
      }
    } else {
      holdUntil = 0;
    }
    lastStep = step;

    if (atEnd && Date.now() >= holdUntil) {
      lastHeroPick = latest.pick;
      return { label: 'Final board', node: viewBoard(picks, latest.pick) };
    }

    var animate = latest.pick !== lastHeroPick;
    lastHeroPick = latest.pick;
    var earlier = picks.slice(0, step - 1);
    var nodes = [heroFor(latest, step, total, animate)];
    if (earlier.length) {
      var list = h('div', { class: 'fit-grid earlier-list' });
      earlier.forEach(function (p) {
        list.appendChild(h('div', { class: 'ecell' },
          h('span', { class: 'ep', text: String(p.pick) }),
          h('span', { class: 'en fx', text: p.name }),
          h('span', { class: 'eg fx' }, h('span', { class: 'gno', text: '#' + p.gift_number }), h('span', { class: 'ed', text: ' ' + (p.description || '') }))));
      });
      fitters.push(function () {
        fitGrid(list, { minFs: 1.45, maxFs: 2.3, gap: 0.35, maxCols: 2, rowEm: 1.9, minRowEm: 1.55, aspect: 10, colMajor: true,
          fallbacks: ['nodesc', 'wrapnames'], fallbackOpts: { wrapnames: { rowEm: 2.8, minRowEm: 2.5 } } });
      });
      nodes.push(h('aside', { class: 'earlier' }, h('h3', { text: 'Revealed so far' }), list));
    }
    var cls = 'v-reveal' + (earlier.length ? ' has-earlier' : '') + (earlier.length > 10 ? ' many' : '');
    return { label: 'The draft · ' + step + ' of ' + total, node: h('div', { class: cls }, nodes) };
  }

  // ---------- render ----------
  function render() {
    if (!state) return;
    var s = state;
    fitters = [];
    var label = '';
    var node;
    if (s.phase !== 'reveal') { lastHeroPick = null; lastStep = null; holdUntil = 0; }
    if (s.phase !== 'checkin') prevGiftNums = null;
    if (s.phase !== 'ranking') { prevDone = null; prevPct = 0; }

    if (s.phase === 'checkin') { label = 'Check-in is open'; node = viewCheckin(s); }
    else if (s.phase === 'ranking') { label = 'Ranking'; node = viewRanking(s); }
    else if (s.phase === 'locked') { label = 'Rankings locked'; node = viewLocked(s); }
    else if (s.phase === 'reveal') { var r = viewReveal(s); label = r.label; node = r.node; }
    else { label = ''; node = centerView(null, 'Favorite Things Draft', 'Getting ready…'); }

    document.body.setAttribute('data-phase', s.phase || '');
    phaseEl.textContent = label;
    clear(view);
    view.appendChild(node);
    runFits();
  }

  // ---------- polling ----------
  var FETCH_TIMEOUT_MS = 8000;
  var polling = false;

  // fetch + JSON with a hard timeout, so one hung request can't stall polling.
  async function getJson(url) {
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, FETCH_TIMEOUT_MS);
    try {
      var res = await Promise.race([
        fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined }),
        new Promise(function (_, reject) {
          setTimeout(function () { reject(new Error('timeout')); }, FETCH_TIMEOUT_MS + 500);
        })
      ]);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function poll() {
    clearTimeout(pollTimer);
    if (polling) return;
    polling = true;
    try {
      var s = await getJson('/api/tv/state');
      if (!s || typeof s !== 'object' || !s.phase) throw new Error('bad state');
      fails = 0;
      connEl.classList.add('hidden');
      if (s.version !== lastVersion || !state) {
        lastVersion = s.version;
        state = s;
        render();
      }
    } catch (e) {
      // Keep showing the last state. Hint quietly after a few quick misses,
      // or straight away when a request hung until the timeout.
      fails += 1;
      var timedOut = e && (e.name === 'AbortError' || e.message === 'timeout');
      if (fails >= 3 || timedOut) connEl.classList.remove('hidden');
    } finally {
      polling = false;
      clearTimeout(pollTimer);
      pollTimer = setTimeout(poll, POLL_MS);
    }
  }

  // ---------- TV niceties ----------
  function initIdleCursor() {
    var t = null;
    function wake() {
      document.body.classList.remove('idle');
      clearTimeout(t);
      t = setTimeout(function () { document.body.classList.add('idle'); }, 2500);
    }
    document.addEventListener('mousemove', wake);
    wake();
  }

  function fullscreenEl() { return document.fullscreenElement || document.webkitFullscreenElement; }

  function fullscreenFailed() {
    document.getElementById('fs-hint').textContent = 'Use View > Enter Full Screen in the menu bar';
  }

  var lastToggle = 0;
  function toggleFullscreen() {
    // A double-click on the button is also two clicks and a dblclick: count it once.
    var now = Date.now();
    if (now - lastToggle < 700) return;
    lastToggle = now;
    var d = document;
    var el = d.documentElement;
    var entering = !fullscreenEl();
    var fn = entering ? (el.requestFullscreen || el.webkitRequestFullscreen)
      : (d.exitFullscreen || d.webkitExitFullscreen);
    var failed = entering ? fullscreenFailed : function () {};
    if (!fn) { failed(); return; }
    try {
      var p = fn.call(entering ? el : d);
      if (p && p.catch) p.catch(failed);
    } catch (e) { failed(); }
  }

  function initFullscreen() {
    // The button, the F key, or a double-click anywhere. Browsers only allow
    // full screen from a click or key press on this page.
    document.getElementById('fs-btn').addEventListener('click', toggleFullscreen);
    document.addEventListener('dblclick', toggleFullscreen);
    document.addEventListener('keydown', function (e) {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'f' || e.key === 'F') { e.preventDefault(); toggleFullscreen(); }
    });
    function onChange() {
      document.body.classList.toggle('is-fs', !!fullscreenEl());
      runFits();
    }
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
  }

  function init() {
    view = document.getElementById('view');
    phaseEl = document.getElementById('tv-phase');
    connEl = document.getElementById('tv-conn');
    var rt = null;
    window.addEventListener('resize', function () {
      clearTimeout(rt);
      rt = setTimeout(runFits, 120);
    });
    initIdleCursor();
    initFullscreen();
    poll();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
