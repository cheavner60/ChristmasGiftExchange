/* Favorite Things Draft — guest (phone) page.
 * Plain ES2017, no frameworks. All server/user text goes through textContent.
 */
(function () {
  'use strict';

  var POLL_MS = 3000;
  var AUTOSAVE_MS = 600;
  var FETCH_TIMEOUT_MS = 8000;
  var DESC_MAX = 40;

  // ---------------------------------------------------------------- helpers
  function $(id) { return document.getElementById(id); }
  function show(node, on) { node.classList.toggle('hidden', !on); }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function plural(n, one, many) { return n === 1 ? one : many; }

  var MESSAGES = {
    name_taken: 'That name is already taken.',
    checkin_closed: 'Check-in is closed now. Find the host to add your gift.',
    ranking_closed: 'Rankings are closed now, so your order can’t be changed.',
    no_gift: 'You need to check in a gift before you can rank.',
    incomplete_ranking: 'Please rank every gift before you submit.',
    invalid_ranking: 'The gift list just changed. Please check your order and try again.',
    invalid_name: 'Please type a name that’s 1 to 30 letters long.',
    invalid_description: 'Please describe your gift in 1 to 40 letters.',
    not_joined: 'You were signed out on this phone. If someone else used your name, tell the host.',
    network: 'Couldn’t reach the party. Check your Wi‑Fi or signal and try again.'
  };

  function friendly(err, fallback) {
    if (!err) return fallback || 'Something went wrong. Please try again.';
    if (err.network) return MESSAGES.network;
    var code = err.code || '';
    if (MESSAGES[code]) return MESSAGES[code];
    if (/name/i.test(code)) return 'Please check your name (1 to 30 letters) and try again.';
    if (/desc/i.test(code)) return 'Please describe your gift in 1 to 40 letters.';
    return fallback || 'Something went wrong. Please try again.';
  }

  function showMsg(node, text) { node.textContent = text; show(node, true); }
  function hideMsg(node) { node.textContent = ''; show(node, false); }

  // ---------------------------------------------------------------- API
  // Resolves with parsed JSON. Rejects with {network:true} or {status, code, data}.
  // Every request gives up after FETCH_TIMEOUT_MS (a tunnel can hold a request ~100 s),
  // so polling and the busy flags never get stuck behind one hung request.
  async function api(method, url, body) {
    var opts = { method: method, credentials: 'same-origin', cache: 'no-store', headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
    if (ctrl) opts.signal = ctrl.signal;
    var timer = null;
    var timeout = new Promise(function (resolve, reject) {
      timer = setTimeout(function () {
        if (ctrl) { try { ctrl.abort(); } catch (e) { /* ignore */ } }
        reject({ network: true, timeout: true });
      }, FETCH_TIMEOUT_MS);
    });
    async function go() {
      var r = await fetch(url, opts);
      var d = null;
      try { d = await r.json(); } catch (e) { d = null; }
      return { res: r, data: d };
    }
    var out;
    try {
      out = await Promise.race([go(), timeout]);
    } catch (e) {
      throw (e && e.network) ? e : { network: true };
    } finally {
      clearTimeout(timer);
    }
    var res = out.res;
    var data = out.data;
    if (res.status >= 500 || (res.ok && data === null)) {
      // Tunnel/gateway errors come back as HTML pages; treat as connection trouble.
      throw { network: true, status: res.status };
    }
    if (!res.ok) {
      throw { status: res.status, code: data && data.error, data: data || {} };
    }
    return data;
  }

  // ---------------------------------------------------------------- state
  var S = null;               // last server state
  var lastVersion = null;
  var current = null;         // name of the screen being shown
  var ui = {
    switching: false,         // "Not you?" tapped: show Join while keeping old identity
    editingDesc: false,       // "Edit description" on the waiting screen
    editingOrder: false,      // "Edit my order" on the done screen
    takenName: '',            // display name returned with name_taken
    typedName: '',            // what this person typed when name_taken came back
    lostNote: false           // we knew who they were, now the server doesn't (removed/reset/moved)
  };
  var rank = {
    order: [],                // local in-progress order (gift numbers)
    history: [],              // snapshots for Undo
    giftKey: '',              // gift numbers when the local order was last merged
    descKey: '',
    dirtySinceEnter: false,
    busy: false,              // submit in flight
    dragging: false,          // a grip drag is in progress: never re-render My order
    pendingRender: false,
    epoch: 0,
    dragEpoch: 0,
    flashNum: null,           // row to briefly highlight after a change
    note: null,               // short "Gift #7 is your #3" confirmation
    noteTimer: null
  };

  function myGiftNumber(s) {
    return s && s.me && s.me.gift ? s.me.gift.number : null;
  }
  function giftsOf(s) { return (s && Array.isArray(s.gifts)) ? s.gifts : []; }
  function giftMap(s) {
    var m = {};
    giftsOf(s).forEach(function (g) { m[g.number] = g; });
    return m;
  }
  function numbersKey(s) {
    return giftsOf(s).map(function (g) { return g.number; }).join(',');
  }
  function descKey(s) {
    return giftsOf(s).map(function (g) { return g.number + ':' + g.description; }).join('\u0001');
  }
  // Gifts this person must rank: all gifts except their own, ascending number.
  function rankable(s) {
    var own = myGiftNumber(s);
    return giftsOf(s)
      .filter(function (g) { return g.number !== own; })
      .sort(function (a, b) { return a.number - b.number; });
  }
  function cleanOrder(order, s) {
    var valid = {};
    rankable(s).forEach(function (g) { valid[g.number] = true; });
    var seen = {};
    var out = [];
    (order || []).forEach(function (n) {
      if (valid[n] && !seen[n]) { seen[n] = true; out.push(n); }
    });
    return out;
  }
  function sameArray(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  // ---------------------------------------------------------------- connection status
  var statusLine = $('status-line');
  function setOnline(ok) { show(statusLine, !ok); }

  // ---------------------------------------------------------------- screen choice
  function chooseScreen(s) {
    if (!s) return 'loading';
    if (!s.me || ui.switching) return 'join';
    var gift = s.me.gift;
    switch (s.phase) {
      case 'checkin':
        return (!gift || ui.editingDesc) ? 'checkin' : 'waiting';
      case 'ranking':
        if (!gift) return 'closed';
        return (s.me.submitted && !ui.editingOrder) ? 'done' : 'rank';
      case 'locked':
        return gift ? 'locked' : 'closed';
      case 'reveal':
        return 'reveal';
      default:
        return 'locked';
    }
  }

  var SCREENS = ['loading', 'join', 'checkin', 'waiting', 'rank', 'done', 'closed', 'locked', 'reveal'];

  function render(forceEnter) {
    updateTopbar();
    var next = chooseScreen(S);
    if (forceEnter || next !== current) {
      var changed = next !== current;
      SCREENS.forEach(function (name) { show($('screen-' + name), name === next); });
      current = next;
      document.body.classList.toggle('has-actionbar', next === 'rank');
      ENTER[next](S);
      if (changed) window.scrollTo(0, 0);
    } else {
      UPDATE[next](S);
    }
  }

  // Called with every new server state (version changed, or forced after an action).
  function apply(s) {
    var prev = S;
    S = s;
    lastVersion = s.version;
    var identityChanged = !!prev && (
      (!prev.me) !== (!s.me) || (prev.me && s.me && prev.me.id !== s.me.id));
    if (prev && (prev.phase !== s.phase || identityChanged)) {
      ui.editingDesc = false;
      ui.editingOrder = false;
    }
    if (prev && prev.me && !s.me) {
      // Host removed them, the night was reset, or they moved to another phone.
      ui.lostNote = true;
      ui.switching = false;
    }
    render(identityChanged);
  }

  // A guest action came back 401 not_joined: our cookie no longer matches anyone.
  function lostIdentity() {
    clearTimeout(saveTimer);
    saveTimer = null;
    ui.lostNote = true;
    ui.switching = false;
    ui.editingDesc = false;
    ui.editingOrder = false;
    if (S) S.me = null;
    current = null;
    render(true);
    refresh();
  }

  function updateTopbar() {
    var on = !!(S && S.me) && chooseScreen(S) !== 'join';
    show($('topbar-me'), on);
    if (on) {
      $('topbar-name').textContent = S.me.name;
      $('not-me-btn').setAttribute('aria-label', 'Not ' + S.me.name + '? Switch to a different name');
    }
  }

  // ---------------------------------------------------------------- polling
  var pollTimer = null;
  var pollSeq = 0;
  var appliedSeq = 0;

  async function poll(force) {
    var seq = ++pollSeq;
    try {
      var s = await api('GET', '/api/state');
      if (seq < appliedSeq) return;          // an newer response already landed
      appliedSeq = seq;
      if (!s || typeof s.version === 'undefined' || !s.phase) throw { network: true };
      setOnline(true);
      if (!force && S && s.version === lastVersion) return;   // nothing changed
      apply(s);
    } catch (err) {
      if (err && (err.network || err.status)) setOnline(false);
      else throw err;
    }
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(loop, POLL_MS);
  }

  async function loop() {
    clearTimeout(pollTimer);
    try { await poll(false); } finally { schedulePoll(); }
  }

  // Poll right away (after an action), always re-applying the state.
  async function refresh() {
    clearTimeout(pollTimer);
    try { await poll(true); } finally { schedulePoll(); }
  }

  // ---------------------------------------------------------------- busy guard
  var inFlight = {};
  async function guarded(key, buttons, busyLabel, fn) {
    if (inFlight[key]) return;
    inFlight[key] = true;
    var main = buttons[0];
    var orig = main ? main.textContent : '';
    buttons.forEach(function (b) { b.disabled = true; });
    if (main && busyLabel) main.textContent = busyLabel;
    try {
      await fn();
    } finally {
      inFlight[key] = false;
      buttons.forEach(function (b) { b.disabled = false; });
      if (main && busyLabel) main.textContent = orig;
    }
  }

  // ================================================================ 1. JOIN
  var joinName = $('join-name');

  function joinShowForm() {
    show($('join-form-part'), true);
    show($('join-taken-part'), false);
    hideMsg($('taken-error'));
  }

  function enterJoin() {
    joinShowForm();
    hideMsg($('join-error'));
    if (ui.lostNote) {
      var n = $('join-note');
      n.textContent = MESSAGES.not_joined;
      show(n, true);
    } else {
      show($('join-note'), false);
    }
    show($('join-initial-hint'), false);
    joinName.value = '';
    show($('join-cancel-btn'), !!(ui.switching && S && S.me));
  }
  function updateJoin() {
    show($('join-cancel-btn'), !!(ui.switching && S && S.me));
  }

  function normName(v) { return v.replace(/\s+/g, ' ').trim(); }

  async function doJoin(name, reclaim, buttons, errNode) {
    await guarded('join', buttons, reclaim ? 'One moment…' : 'Joining…', async function () {
      hideMsg(errNode);
      try {
        await api('POST', '/api/join', { name: name, reclaim: !!reclaim });
      } catch (err) {
        if (err.code === 'name_taken') {
          ui.typedName = name;
          ui.takenName = (err.data && err.data.name) || name;
          $('taken-title').textContent = 'Is this you, ' + ui.takenName + '?';
          show($('join-form-part'), false);
          show($('join-taken-part'), true);
          hideMsg($('taken-error'));
          window.scrollTo(0, 0);
          return;
        }
        if (err.network) setOnline(false);
        showMsg(errNode, friendly(err));
        return;
      }
      ui.switching = false;
      ui.editingDesc = false;
      ui.editingOrder = false;
      ui.lostNote = false;
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      current = null;                 // force the next screen to be entered fresh
      await refresh();
    });
  }

  $('join-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var name = normName(joinName.value);
    if (!name) {
      showMsg($('join-error'), 'Please type your name.');
      return;
    }
    doJoin(name, false, [$('join-btn'), $('join-cancel-btn')], $('join-error'));
  });

  $('reclaim-btn').addEventListener('click', function () {
    doJoin(ui.typedName, true, [$('reclaim-btn'), $('not-taken-btn')], $('taken-error'));
  });

  $('not-taken-btn').addEventListener('click', function () {
    joinShowForm();
    hideMsg($('join-error'));
    var base = ui.takenName || ui.typedName || '';
    var hint = $('join-initial-hint');
    hint.textContent = 'Add your last initial so we can tell you apart, like “' +
      (base || 'Ann') + ' B.”';
    show(hint, true);
    joinName.value = base ? base + ' ' : '';
    joinName.focus();
    try { joinName.setSelectionRange(joinName.value.length, joinName.value.length); } catch (e) { /* ignore */ }
  });

  $('join-cancel-btn').addEventListener('click', function () {
    ui.switching = false;
    render();
  });

  $('not-me-btn').addEventListener('click', function () {
    ui.switching = true;
    render();
  });

  // ================================================================ 2. CHECK IN
  var descInput = $('gift-desc');
  var counter = $('gift-counter');

  function updateCounter() {
    var len = descInput.value.length;
    counter.textContent = len + ' / ' + DESC_MAX;
    counter.classList.toggle('near', len >= DESC_MAX - 8 && len < DESC_MAX);
    counter.classList.toggle('full', len >= DESC_MAX);
  }
  descInput.addEventListener('input', updateCounter);

  function enterCheckin(s) {
    hideMsg($('checkin-error'));
    var gift = s.me.gift;
    if (ui.editingDesc && gift) {
      $('checkin-eyebrow').textContent = 'Gift #' + gift.number;
      $('checkin-title').textContent = 'Edit your description';
      descInput.value = gift.description || '';
      show($('checkin-cancel-btn'), true);
    } else {
      $('checkin-eyebrow').textContent = 'Hi, ' + s.me.name + (/[.!?]$/.test(s.me.name) ? '' : '!');
      $('checkin-title').textContent = 'What did you bring?';
      descInput.value = '';
      show($('checkin-cancel-btn'), false);
    }
    $('checkin-sub').textContent = 'A few words is fine.';
    updateCounter();
  }
  function updateCheckin() { /* never touch the text box while someone may be typing */ }

  $('checkin-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var desc = descInput.value.replace(/\s+/g, ' ').trim();
    var errNode = $('checkin-error');
    if (!desc) {
      showMsg(errNode, 'Please type a few words about your gift.');
      return;
    }
    if (desc.length > DESC_MAX) desc = desc.slice(0, DESC_MAX);
    guarded('gift', [$('checkin-btn'), $('checkin-cancel-btn')], 'Saving…', async function () {
      hideMsg(errNode);
      var res;
      try {
        res = await api('POST', '/api/gift', { description: desc });
      } catch (err) {
        if (err.code === 'not_joined') { lostIdentity(); return; }
        if (err.network) setOnline(false);
        showMsg(errNode, friendly(err));
        if (err.code === 'checkin_closed') setTimeout(refresh, 2500);
        return;
      }
      ui.editingDesc = false;
      if (descInput.blur) descInput.blur();
      // Show the result immediately, then confirm with the server.
      if (S && S.me && res && res.number) {
        S.me.gift = { number: res.number, description: desc };
        if (!giftsOf(S).some(function (g) { return g.number === res.number; })) {
          S.gifts = giftsOf(S).concat([{ number: res.number, description: desc }]);
        } else {
          S.gifts.forEach(function (g) { if (g.number === res.number) g.description = desc; });
        }
        render();
      }
      await refresh();
    });
  });

  $('checkin-cancel-btn').addEventListener('click', function () {
    ui.editingDesc = false;
    render();
  });

  // ================================================================ 3. WAITING
  function renderWaiting(s) {
    var gift = s.me.gift;
    $('wait-number').textContent = 'Gift #' + gift.number;
    $('wait-desc').textContent = gift.description ? '“' + gift.description + '”' : '';
    $('wait-instruction').textContent = 'Grab card ' + gift.number +
      ' from the stack and set it next to your gift.';
    var n = giftsOf(s).length;
    $('wait-count').textContent = 'Ranking opens soon. ' + n + ' ' +
      plural(n, 'gift is', 'gifts are') + ' in so far.';
    var list = $('wait-gift-list');
    clear(list);
    giftsOf(s).forEach(function (g) {
      var li = el('li', g.number === gift.number ? 'mine' : '');
      li.appendChild(el('span', 'num', '#' + g.number));
      li.appendChild(el('span', 'desc', g.description));
      if (g.number === gift.number) li.appendChild(el('span', 'chip ok', 'Yours'));
      list.appendChild(li);
    });
  }

  $('edit-desc-btn').addEventListener('click', function () {
    ui.editingDesc = true;
    render();
  });

  // ================================================================ 4. RANK
  var rankedList = $('ranked-list');
  var unrankedList = $('unranked-list');
  var undoBtn = $('undo-btn');
  var submitBtn = $('submit-btn');
  var HISTORY_MAX = 20;
  var canDrag = typeof window.Sortable === 'function';
  var sortable = null;

  function enterRank(s) {
    rank.epoch = (rank.epoch || 0) + 1;     // a drag that began before this is ignored
    rank.order = cleanOrder(s.me.ranking, s);
    rank.history = [];
    rank.giftKey = numbersKey(s);
    rank.descKey = descKey(s);
    rank.dirtySinceEnter = false;
    rank.busy = false;
    rank.flashNum = null;
    rank.note = null;
    hideMsg($('rank-error'));
    renderRank();
  }

  // Polling while on the Rank screen: never overwrite the local order. Only when the
  // gift list itself changed do we merge (keep order, drop gone gifts, new ones unranked).
  // While a drag is in progress nothing is re-rendered; it is caught up when the drag ends.
  function updateRank(s) {
    var nk = numbersKey(s);
    var dk = descKey(s);
    if (nk !== rank.giftKey) {
      rank.order = cleanOrder(rank.order, s);
      rank.history = rank.history.map(function (h) { return cleanOrder(h, s); });
      rank.giftKey = nk;
      rank.descKey = dk;
      renderRank();
      if (!rank.busy && !sameArray(rank.order, cleanOrder(s.me.ranking, s))) scheduleAutosave();
    } else if (dk !== rank.descKey) {
      rank.descKey = dk;
      renderRank();
    } else {
      renderRankChrome();
    }
  }

  function isComplete() {
    return rank.order.length === rankable(S).length;
  }

  function rankLabel(n) { return el('span', 'label', 'Gift #' + n); }

  function ctlButton(cls, label, child) {
    var b = el('button', cls);
    b.type = 'button';
    b.setAttribute('aria-label', label);
    if (typeof child === 'string') b.textContent = child;
    else if (child) b.appendChild(child);
    return b;
  }

  function makeRankedRow(n, i, count, map) {
    var g = map[n] || { number: n, description: '' };
    var li = el('li', 'rank-row');
    li.setAttribute('data-num', n);
    if (rank.flashNum === n) li.classList.add('just-added');

    li.appendChild(el('span', 'badge', i + 1));
    var t = el('span', 'text');
    t.appendChild(rankLabel(n));
    t.appendChild(el('span', 'desc', g.description));
    li.appendChild(t);

    var ctl = el('span', 'row-ctl');
    var arrows = el('span', 'arrows');
    var up = ctlButton('ctl up', 'Move up', el('span', 'tri up'));
    var down = ctlButton('ctl down', 'Move down', el('span', 'tri down'));
    up.disabled = rank.busy || i === 0;
    down.disabled = rank.busy || i === count - 1;
    up.addEventListener('click', function () { moveGift(n, -1, up); });
    down.addEventListener('click', function () { moveGift(n, 1, down); });
    arrows.appendChild(up);
    arrows.appendChild(down);
    ctl.appendChild(arrows);
    var rm = ctlButton('ctl remove', 'Remove', '×');
    rm.disabled = rank.busy;
    rm.addEventListener('click', function () { removeGift(n); });
    ctl.appendChild(rm);
    li.appendChild(ctl);

    if (canDrag) {
      var grip = ctlButton('grip', 'Drag to reorder', el('span', 'grip-lines'));
      grip.disabled = rank.busy;
      // A plain tap on the grip does nothing but remind how it works.
      grip.addEventListener('click', pulseHint);
      li.appendChild(grip);
    }
    return li;
  }

  function pulseHint() {
    var h = $('rank-hint');
    h.classList.remove('pulse');
    void h.offsetWidth;                      // restart the animation
    h.classList.add('pulse');
  }

  function renderRank() {
    if (rank.dragging) { rank.pendingRender = true; return; }
    rank.pendingRender = false;
    var map = giftMap(S);
    var all = rankable(S);
    var inOrder = {};
    rank.order.forEach(function (n) { inOrder[n] = true; });

    clear(rankedList);
    rank.order.forEach(function (n, i) {
      rankedList.appendChild(makeRankedRow(n, i, rank.order.length, map));
    });
    rank.flashNum = null;
    show($('ranked-empty'), rank.order.length === 0);
    show($('rank-hint'), rank.order.length >= 2);

    clear(unrankedList);
    var left = 0;
    all.forEach(function (g) {
      if (inOrder[g.number]) return;
      left++;
      var li = el('li');
      li.setAttribute('data-num', g.number);
      var b = el('button', 'rank-item');
      b.type = 'button';
      b.disabled = rank.busy;
      b.setAttribute('aria-label', 'Gift #' + g.number + ', ' + g.description +
        '. Tap to add it to my order.');
      var t = el('span', 'text');
      t.appendChild(rankLabel(g.number));
      t.appendChild(el('span', 'desc', g.description));
      b.appendChild(t);
      var plus = el('span', 'add-mark', '+');
      plus.setAttribute('aria-hidden', 'true');
      b.appendChild(plus);
      b.addEventListener('click', function () { addGift(g.number, li); });
      li.appendChild(b);
      unrankedList.appendChild(li);
    });
    show($('unranked-part'), left > 0);
    show($('rank-complete-note'), left === 0 && all.length > 0);

    renderRankChrome();
  }

  // Banner, progress, buttons — safe to refresh on every poll (but not mid-drag).
  function renderRankChrome() {
    if (rank.dragging) { rank.pendingRender = true; return; }
    var total = rankable(S).length;
    var done = rank.order.length;
    var complete = done === total;
    show($('rank-changed-banner'), !!(S.me && S.me.ranking_changed));
    $('rank-progress').textContent = total ? done + ' of ' + total : '';
    undoBtn.disabled = rank.busy || rank.history.length === 0;
    submitBtn.disabled = rank.busy || !complete;
    var note = rank.note && rank.note.until > Date.now() ? rank.note.text : '';
    if (rank.busy) submitBtn.textContent = 'Sending…';
    else if (complete) submitBtn.textContent = 'Submit my order';
    else if (note) submitBtn.textContent = note;
    else submitBtn.textContent = done + ' of ' + total + ' ranked';
    show($('keep-order-btn'), ui.editingOrder && !rank.dirtySinceEnter && !rank.busy);
    if (sortable) sortable.option('disabled', rank.busy);
  }

  function pushHistory() {
    rank.history.push(rank.order.slice());
    if (rank.history.length > HISTORY_MAX) rank.history.shift();
  }

  function orderChanged() {
    rank.dirtySinceEnter = true;
    hideMsg($('rank-error'));
    renderRank();
    scheduleAutosave();
  }

  function addGift(n, li) {
    if (rank.busy || rank.dragging || rank.order.indexOf(n) !== -1) return;
    // Keep the unranked list visually still: whatever sits just above the tapped
    // card stays put, the gap closes from below.
    var anchor = li.previousElementSibling;
    var anchorNum = anchor ? anchor.getAttribute('data-num') : null;
    var anchorNode = anchor || $('unranked-part').querySelector('.unranked-title');
    var before = anchorNode ? anchorNode.getBoundingClientRect().top : null;

    pushHistory();
    rank.order.push(n);
    rank.flashNum = n;
    // Brief confirmation in the bottom bar, since "My order" may be scrolled out of view.
    rank.note = { text: 'Gift #' + n + ' is your #' + rank.order.length, until: Date.now() + 1500 };
    clearTimeout(rank.noteTimer);
    rank.noteTimer = setTimeout(function () { if (current === 'rank') renderRankChrome(); }, 1600);
    orderChanged();

    if (before !== null) {
      var after = null;
      if (anchorNum !== null) {
        var a = unrankedList.querySelector('li[data-num="' + anchorNum + '"]');
        if (a) after = a.getBoundingClientRect().top;
      } else if (!$('unranked-part').classList.contains('hidden')) {
        after = $('unranked-part').querySelector('.unranked-title').getBoundingClientRect().top;
      }
      if (after !== null && Math.abs(after - before) > 1) window.scrollBy(0, after - before);
    }
  }

  // ▲ / ▼: move one place. The page scrolls with it so the gift stays under the finger,
  // and tapping again keeps moving the same gift.
  function moveGift(n, dir, btn) {
    if (rank.busy || rank.dragging) return;
    var i = rank.order.indexOf(n);
    var j = i + dir;
    if (i === -1 || j < 0 || j >= rank.order.length) return;
    var before = btn.getBoundingClientRect().top;
    pushHistory();
    rank.order.splice(i, 1);
    rank.order.splice(j, 0, n);
    rank.flashNum = n;
    rank.note = null;
    orderChanged();
    var row = rankedList.querySelector('li[data-num="' + n + '"]');
    if (!row) return;
    var same = row.querySelector(dir < 0 ? '.ctl.up' : '.ctl.down');
    var delta = same.getBoundingClientRect().top - before;
    if (Math.abs(delta) > 1) window.scrollBy(0, delta);
    if (!same.disabled) {
      try { same.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
  }

  // ✕: back to the unranked list.
  function removeGift(n) {
    var i = rank.order.indexOf(n);
    if (rank.busy || rank.dragging || i === -1) return;
    pushHistory();
    rank.order.splice(i, 1);
    rank.note = null;
    orderChanged();
  }

  undoBtn.addEventListener('click', function () {
    if (rank.busy || rank.dragging || !rank.history.length) return;
    rank.order = cleanOrder(rank.history.pop(), S);
    rank.note = null;
    orderChanged();
  });

  // ---- drag to reorder (grip only), SortableJS in fallback mode for touch
  function domOrder() {
    var out = [];
    for (var k = 0; k < rankedList.children.length; k++) {
      var num = parseInt(rankedList.children[k].getAttribute('data-num'), 10);
      if (!isNaN(num)) out.push(num);
    }
    return out;
  }

  // Badges renumber live while dragging; the lifted copy shows where it will land.
  function renumberLive(evt) {
    var rows = rankedList.children;
    for (var k = 0; k < rows.length; k++) {
      var b = rows[k].querySelector('.badge');
      if (b) b.textContent = String(k + 1);
    }
    var floating = document.querySelector('.sortable-fallback .badge');
    if (floating && evt && evt.item) {
      floating.textContent = String(Array.prototype.indexOf.call(rows, evt.item) + 1);
    }
  }

  function initSortable() {
    if (!canDrag) {
      document.getElementById('screen-rank').classList.add('no-drag');
      $('rank-hint').textContent = 'Use ▲▼ to change the order.';
      return;
    }
    sortable = window.Sortable.create(rankedList, {
      handle: '.grip',
      draggable: '.rank-row',
      forceFallback: true,
      fallbackOnBody: true,
      fallbackTolerance: 4,
      animation: 150,
      scroll: true,
      bubbleScroll: true,
      scrollSensitivity: 120,    // reaches above the fixed Undo/Submit bar
      scrollSpeed: 16,
      ghostClass: 'sortable-ghost',
      chosenClass: 'sortable-chosen',
      dragClass: 'sortable-drag',
      onStart: function () {
        rank.dragging = true;
        rank.dragEpoch = rank.epoch;
        document.body.classList.add('dragging');
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      },
      onChange: renumberLive,
      onEnd: function (evt) {
        rank.dragging = false;
        document.body.classList.remove('dragging');
        var moved = evt && evt.item ? parseInt(evt.item.getAttribute('data-num'), 10) : null;
        if (current !== 'rank' || rank.dragEpoch !== rank.epoch || rank.busy) {
          if (current === 'rank') renderRank();
          return;
        }
        var next = cleanOrder(domOrder(), S);
        // Anything ranked but missing from the DOM (shouldn't happen) stays at the end.
        rank.order.forEach(function (x) { if (next.indexOf(x) === -1 && cleanOrder([x], S).length) next.push(x); });
        if (!sameArray(next, rank.order)) {
          pushHistory();
          rank.order = next;
          rank.flashNum = moved;
          rank.note = null;
          orderChanged();
        } else {
          renderRank();                      // restore numbering / apply anything deferred
        }
      }
    });
  }
  initSortable();

  // ---- autosave (submit:false), debounced; PUTs are serialized so they land in order
  var saveTimer = null;
  var saveChain = Promise.resolve();

  function queueRankingPut(order, submit) {
    var p = saveChain.then(function () {
      return api('PUT', '/api/ranking', { order: order, submit: submit });
    });
    saveChain = p.catch(function () { /* keep the chain going */ });
    return p;
  }

  function scheduleAutosave(delay) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () { flushAutosave(false); },
                           delay === undefined ? AUTOSAVE_MS : delay);
  }

  async function flushAutosave(retried) {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (current !== 'rank' || rank.busy) return;
    var order = rank.order.slice();
    try {
      await queueRankingPut(order, false);
      setOnline(true);
      if (S && S.me) { S.me.ranking = order; S.me.submitted = false; }
    } catch (err) {
      if (err.network) {
        setOnline(false);
        scheduleAutosave(POLL_MS);          // try again shortly
      } else if (err.code === 'not_joined') {
        lostIdentity();
      } else if (err.code === 'ranking_closed' || err.code === 'no_gift') {
        refresh();                          // the screen will move on
      } else if (err.code === 'invalid_ranking') {
        // The host changed the gift list under us. Quietly pick up the new list
        // (the merge drops gone gifts) and save the merged order once more.
        await refresh();
        if (!retried && current === 'rank' && !rank.busy) await flushAutosave(true);
      } else {
        showMsg($('rank-error'), friendly(err));
      }
    }
  }

  // Save any pending change right away if the page is being hidden/closed.
  function flushOnHide() {
    if (!saveTimer || current !== 'rank') return;
    clearTimeout(saveTimer);
    saveTimer = null;
    try {
      fetch('/api/ranking', {
        method: 'PUT', keepalive: true, credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: rank.order.slice(), submit: false })
      }).catch(function () { /* ignore */ });
    } catch (e) { /* ignore */ }
  }

  submitBtn.addEventListener('click', async function () {
    if (rank.busy || !isComplete()) return;
    rank.busy = true;
    clearTimeout(saveTimer);
    saveTimer = null;
    hideMsg($('rank-error'));
    renderRank();
    var order = rank.order.slice();
    var tries = 0;
    for (;;) {
      try {
        await queueRankingPut(order, true);
        break;
      } catch (err) {
        if (err.code === 'invalid_ranking' && tries === 0) {
          // Gift list changed (e.g. host removed a gift). Merge quietly; if the merged
          // order is still complete, send it once more.
          tries++;
          await refresh();                 // stays busy: no taps or autosaves meanwhile
          if (current === 'rank' && isComplete()) {
            order = rank.order.slice();
            continue;
          }
          err = { code: 'invalid_ranking' };
        }
        rank.busy = false;
        if (err.code === 'not_joined') { lostIdentity(); return; }
        if (err.network) setOnline(false);
        if (current === 'rank') {
          showMsg($('rank-error'), friendly(err));
          renderRank();
        }
        if (!err.network) refresh();
        return;
      }
    }
    setOnline(true);
    ui.editingOrder = false;
    if (S && S.me) {
      S.me.submitted = true;
      S.me.ranking = order;
      S.me.ranking_changed = false;
    }
    render();            // -> Done
    await refresh();
  });

  $('keep-order-btn').addEventListener('click', function () {
    if (rank.dirtySinceEnter || rank.busy) return;
    ui.editingOrder = false;
    render();
  });

  // ================================================================ 5. DONE
  function renderDone(s) {
    var c = s.counts || {};
    var dc = $('done-count');
    if (c.participants) {
      dc.textContent = c.submitted + ' of ' + c.participants + ' ' +
        plural(c.participants, 'person has', 'people have') + ' finished ranking.';
      show(dc, true);
    } else {
      show(dc, false);
    }
    var map = giftMap(s);
    var list = $('done-list');
    clear(list);
    (s.me.ranking || []).forEach(function (n, i) {
      var g = map[n];
      if (!g) return;
      var li = el('li');
      li.appendChild(el('span', 'pos', i + 1));
      li.appendChild(el('span', 'num', '#' + n));
      li.appendChild(el('span', 'desc', g.description));
      list.appendChild(li);
    });
  }

  $('edit-order-btn').addEventListener('click', function () {
    ui.editingOrder = true;
    render();
  });

  // ================================================================ 8. REVEAL
  function renderReveal(s) {
    var r = s.reveal || { step: 0, total: 0, picks: [] };
    var mine = s.my_result;
    var resultBox = $('reveal-result');
    if (mine) {
      show($('reveal-wait'), false);
      show(resultBox, true);
      if (mine.got_own) {
        $('result-pre').textContent = 'You’re keeping your own gift';
        $('result-num').textContent = 'Gift #' + mine.gift_number;
        $('result-desc').textContent = mine.description || '';
        show($('result-from'), false);
      } else {
        $('result-pre').textContent = 'You’re getting';
        $('result-num').textContent = 'Gift #' + mine.gift_number;
        $('result-desc').textContent = mine.description || '';
        $('result-from').textContent = 'Brought by ' + (mine.brought_by || '');
        show($('result-from'), !!mine.brought_by);
      }
    } else {
      show(resultBox, false);
      show($('reveal-wait'), true);
      var sub;
      if (!r.step) sub = 'The draft is about to begin.';
      else if (r.total && r.step >= r.total) sub = 'That’s every pick. Merry Christmas!';
      else if (s.me && s.me.gift) sub = 'Your gift will show up here when it’s your turn.';
      else sub = 'The draft is happening now.';
      $('reveal-wait-sub').textContent = sub;
    }
    $('reveal-picks-title').textContent =
      (r.total && r.step >= r.total) ? 'All the picks' : 'Picks so far';

    var picks = Array.isArray(r.picks) ? r.picks.slice() : [];
    picks.sort(function (a, b) { return b.pick - a.pick; });   // newest first
    var list = $('reveal-picks');
    clear(list);
    picks.forEach(function (p) {
      var isMine = !!(mine && mine.pick === p.pick);
      var li = el('li', isMine ? 'mine' : '');
      li.appendChild(el('span', isMine ? 'badge gold' : 'badge', p.pick));
      var t = el('span', 'text');
      var who = isMine ? 'You' : p.name;
      var verb;
      if (p.got_own) verb = isMine ? ' keep ' : ' keeps ';
      else verb = isMine ? ' get ' : ' gets ';
      t.appendChild(el('span', 'who', who + verb + 'Gift #' + p.gift_number));
      var what = p.description || '';
      var tail = p.got_own ? (isMine ? 'your own gift' : 'their own gift')
                           : 'brought by ' + (p.brought_by || '');
      t.appendChild(el('span', 'what', what ? what + ' · ' + tail : tail));
      li.appendChild(t);
      list.appendChild(li);
    });
    show($('reveal-picks-part'), picks.length > 0);
  }

  // ================================================================ dispatch tables
  function noop() {}
  var ENTER = {
    loading: noop,
    join: enterJoin,
    checkin: enterCheckin,
    waiting: renderWaiting,
    rank: enterRank,
    done: renderDone,
    closed: noop,
    locked: noop,
    reveal: renderReveal
  };
  var UPDATE = {
    loading: noop,
    join: updateJoin,
    checkin: updateCheckin,
    waiting: renderWaiting,
    rank: updateRank,
    done: renderDone,
    closed: noop,
    locked: noop,
    reveal: renderReveal
  };

  // ================================================================ start
  window.addEventListener('pagehide', flushOnHide);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') flushOnHide();
    else loop();
  });
  window.addEventListener('online', function () { loop(); });

  // Small hook for automated tests; harmless in production.
  window.__ftd = {
    state: function () { return S; },
    screen: function () { return current; },
    order: function () { return rank.order.slice(); }
  };

  render();
  loop();
})();
