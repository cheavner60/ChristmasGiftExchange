/* Favorite Things Draft — host (admin) screen.
   Plain JS, no frameworks. All server/user text goes through textContent. */
(function () {
  'use strict';

  var POLL_MS = 3000;

  var PHASE_NAMES = {
    checkin: 'Check-in',
    ranking: 'Ranking',
    locked: 'Rankings locked',
    reveal: 'The reveal'
  };

  // ---------- state ----------
  var state = null;
  var lastVersion = null;
  var authed = false;
  var pollTimer = null;
  var pollInFlight = false;
  var pollAgain = false;
  var failCount = 0;
  var busy = 0;

  var editingId = null;   // person id whose Edit panel is open
  var editLi = null;      // that row's <li>, kept across re-renders
  var rank = null;        // open "Enter ranking" panel
  var modal = null;       // open confirm dialog
  var missingShown = false; // not_all_ranked notice is showing
  var linksKey = '';
  var msgTimers = {};

  // ---------- tiny helpers ----------
  function $(id) { return document.getElementById(id); }

  function flatten(list, out) {
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (Array.isArray(c)) flatten(c, out);
      else if (c !== null && c !== undefined && c !== false) out.push(c);
    }
    return out;
  }

  // h('div', {class: 'x', text: 'safe text', onclick: fn}, child, ...)
  function h(tag, props) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = String(v);
        else if (k === 'disabled') node.disabled = !!v;
        else if (k === 'value') node.value = v;
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else if (v === true) node.setAttribute(k, '');
        else node.setAttribute(k, String(v));
      });
    }
    var kids = flatten(Array.prototype.slice.call(arguments, 2), []);
    kids.forEach(function (c) {
      node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    });
    return node;
  }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  function phaseName(p) { return PHASE_NAMES[p] || String(p || 'unknown'); }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }

  function cleanText(s) { return String(s || '').trim().replace(/\s+/g, ' '); }

  // ---------- messages ----------
  function showMsg(el, content, kind, autoHideMs) {
    if (!el) return;
    clear(el);
    if (content instanceof Node) el.appendChild(content);
    else el.textContent = String(content);
    el.className = 'notice' + (kind ? ' ' + kind : '');
    if (msgTimers[el.id]) { clearTimeout(msgTimers[el.id]); delete msgTimers[el.id]; }
    if (autoHideMs) {
      msgTimers[el.id] = setTimeout(function () { hideMsg(el); }, autoHideMs);
    }
  }

  function hideMsg(el) {
    if (!el) return;
    if (msgTimers[el.id]) { clearTimeout(msgTimers[el.id]); delete msgTimers[el.id]; }
    el.className = 'notice hidden';
    clear(el);
    if (el.id === 'action-msg') missingShown = false;
  }

  function friendly(d) {
    var code = d && d.error;
    switch (code) {
      case 'network': return "Couldn't reach the Mac. Check that it's still running, then try again.";
      case 'timeout': return 'The Mac took too long to answer. It may still have worked — check the screen in a moment before trying again.';
      case 'too_many_tries': return 'Too many tries — wait a few seconds and try again.';
      case 'bad_pin': return "That PIN didn't work. Check the PIN shown in the Terminal window on the Mac.";
      case 'not_admin': return 'Please enter the host PIN again.';
      case 'wrong_phase': return "That can't be done right now — the round is " + phaseName(d.phase) + '. The screen has been updated.';
      case 'need_two_gifts':
        return (d._action === 'lock' || d._action === 'run_draft')
          ? 'The draft needs at least 2 people with gifts.'
          : 'At least 2 gifts need to be checked in before ranking can start.';
      case 'not_all_ranked': return 'Not everyone has finished ranking yet.';
      case 'name_taken': return 'Someone named "' + (d.name || 'that') + '" is already here. Try adding a last initial.';
      case 'incomplete_ranking': return 'Every gift needs a place in the order before it can be saved.';
      case 'invalid_ranking': return "That order doesn't match the current gift list. Close this panel and try again.";
      case 'checkin_closed': return "Check-in is closed, so gifts can't be added or changed right now.";
      case 'ranking_closed': return "Rankings are closed, so orders can't be changed right now.";
      case 'no_gift': return "This person hasn't checked in a gift, so they don't rank.";
      case 'not_found': case 'no_such_person': case 'unknown_person': case 'person_not_found':
        return 'That person is no longer on the list. The screen has been updated.';
      case 'invalid_name': case 'bad_name': case 'name_required': case 'name_too_long': case 'empty_name':
        return 'Names need to be 1 to 30 characters.';
      case 'invalid_description': case 'bad_description': case 'description_required':
      case 'description_too_long': case 'empty_description':
        return 'Gift descriptions need to be 1 to 40 characters.';
      case 'no_results': case 'http_404': return "That isn't available yet.";
      case 'bad_request': case 'invalid_request': case 'unknown_action': case 'bad_action': case 'unknown_op': case 'bad_op':
        return "The server didn't understand that. Reload this page and try again.";
      default:
        return 'Something went wrong' + (code ? ' (' + code + ')' : '') + '. Please try again.';
    }
  }

  // ---------- network ----------
  var FETCH_TIMEOUT_MS = 8000;

  // Never throws. A request that hangs (a tunnel can hold one ~100 s) is
  // aborted after FETCH_TIMEOUT_MS and reported as {error: 'timeout'}.
  async function api(method, url, body) {
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var opts = { method: method, credentials: 'same-origin', cache: 'no-store', headers: {} };
    if (ctrl) opts.signal = ctrl.signal;
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    var timedOut = false;
    var timer = setTimeout(function () { timedOut = true; if (ctrl) ctrl.abort(); }, FETCH_TIMEOUT_MS);
    var guard = new Promise(function (_, reject) {
      // backstop for browsers without AbortController
      setTimeout(function () { timedOut = true; reject(new Error('timeout')); }, FETCH_TIMEOUT_MS + 500);
    });
    guard.catch(function () { /* handled via race */ });
    try {
      var res = await Promise.race([fetch(url, opts), guard]);
      var data = {};
      try { data = await Promise.race([res.json(), guard]); } catch (e) {
        if (timedOut) return { ok: false, status: 0, data: { error: 'timeout' } };
        data = {};
      }
      if (!data || typeof data !== 'object') data = {};
      if (!res.ok && !data.error) data.error = 'http_' + res.status;
      if (res.status === 401 && url !== '/api/admin/login') onUnauthorized();
      return { ok: res.ok, status: res.status, data: data };
    } catch (e) {
      return { ok: false, status: 0, data: { error: timedOut ? 'timeout' : 'network' } };
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------- busy (one request at a time) ----------
  function setBusy(on) {
    busy = Math.max(0, busy + (on ? 1 : -1));
    document.body.classList.toggle('is-busy', busy > 0);
    applyBusy();
  }

  // Buttons with class js-act are disabled while a request is in flight.
  // data-off="1" means "disabled by the current state" regardless of busy.
  function applyBusy() {
    var btns = document.querySelectorAll('.js-act');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      b.disabled = busy > 0 || b.getAttribute('data-off') === '1';
    }
  }

  function setOff(btn, off) {
    btn.classList.add('js-act');
    btn.setAttribute('data-off', off ? '1' : '0');
    btn.disabled = busy > 0 || !!off;
  }

  // ---------- polling ----------
  function schedule() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, POLL_MS);
  }

  function refresh() { poll(); }

  async function poll() {
    if (pollInFlight) { pollAgain = true; return; }
    pollInFlight = true;
    clearTimeout(pollTimer);
    var r = { ok: false, status: 0, data: { error: 'network' } };
    try {
      r = await api('GET', '/api/admin/state');
      if (r.ok) {
        setConnected(true);
        if (!authed) { authed = true; showScreen('main'); }
        applyState(r.data);
      } else if (r.status === 401) {
        // onUnauthorized() already switched to the PIN screen.
        pollAgain = false;
      } else {
        setConnected(false, r.data.error === 'timeout');
      }
    } catch (e) {
      // a render bug must never stop polling
    } finally {
      pollInFlight = false;
    }
    if (r.status === 401) return;
    if (pollAgain) { pollAgain = false; poll(); return; }
    if (authed || r.status === 0 || r.status >= 500) schedule();
  }

  function setConnected(ok, timedOut) {
    var line = $('status-line');
    if (ok) {
      failCount = 0;
      line.classList.add('hidden');
      if (!authed && $('loading')) $('loading').textContent = 'Loading…';
      return;
    }
    failCount += 1;
    if (!authed) {
      $('loading').textContent = "Can't reach the Mac yet — retrying…";
      return;
    }
    if (failCount >= 2 || timedOut) {
      line.textContent = 'Reconnecting…';
      line.classList.remove('hidden');
    }
  }

  function applyState(s, force) {
    if (!s || typeof s !== 'object') return;
    state = s;
    if (!force && s.version === lastVersion) return;
    lastVersion = s.version;
    render();
  }

  // ---------- screens ----------
  function showScreen(which) {
    $('loading').classList.toggle('hidden', which !== 'loading');
    $('login').classList.toggle('hidden', which !== 'login');
    $('main').classList.toggle('hidden', which !== 'main');
  }

  function onUnauthorized() {
    var wasAuthed = authed;
    authed = false;
    clearTimeout(pollTimer);
    state = null;
    lastVersion = null;
    closeModal();
    closeRank(true);
    editingId = null;
    editLi = null;
    showScreen('login');
    if (wasAuthed) showMsg($('login-msg'), 'Your host session ended. Enter the PIN again.', 'error');
    setTimeout(function () { try { $('pin').focus(); } catch (e) { /* ignore */ } }, 50);
  }

  // ---------- login ----------
  function initLogin() {
    var form = $('login-form');
    var pin = $('pin');
    var btn = $('login-btn');
    var submitting = false;

    pin.addEventListener('input', function () {
      var digits = pin.value.replace(/\D/g, '').slice(0, 6);
      if (digits !== pin.value) pin.value = digits;
      if (digits.length === 6 && !submitting) submit();
    });

    form.addEventListener('submit', function (e) { e.preventDefault(); submit(); });

    async function submit() {
      if (submitting) return;
      var value = pin.value.replace(/\D/g, '');
      if (!value) { showMsg($('login-msg'), 'Enter the 6-digit PIN.', 'error'); pin.focus(); return; }
      submitting = true;
      btn.disabled = true;
      btn.textContent = 'Checking…';
      hideMsg($('login-msg'));
      var r = await api('POST', '/api/admin/login', { pin: value });
      submitting = false;
      btn.disabled = false;
      btn.textContent = 'Unlock host controls';
      if (r.ok) {
        pin.value = '';
        authed = true;
        lastVersion = null;
        showScreen('main');
        refresh();
      } else {
        var d = r.status === 401 && !r.data.error ? { error: 'bad_pin' } : r.data;
        if (r.status === 429) d = { error: 'too_many_tries' };
        if (d.error === 'not_admin') d = { error: 'bad_pin' };
        showMsg($('login-msg'), friendly(d), 'error');
        pin.value = '';
        pin.focus();
      }
    }
  }

  // ---------- render ----------
  function render() {
    if (!state) return;
    renderPhase();
    renderResults();
    renderStats();
    renderPeople();
    renderAdd();
    renderLinks();
    renderTools();
    syncRank();
    applyBusy();
  }

  function giftsOf(s) { return Array.isArray(s.gifts) ? s.gifts : []; }
  function peopleOf(s) { return Array.isArray(s.people) ? s.people : []; }

  function counts(s) {
    var c = s.counts || {};
    var people = peopleOf(s);
    var participants = typeof c.participants === 'number' ? c.participants
      : people.filter(function (p) { return p.gift_number != null; }).length;
    var submitted = typeof c.submitted === 'number' ? c.submitted
      : people.filter(function (p) { return p.gift_number != null && p.submitted; }).length;
    return { participants: participants, submitted: submitted };
  }

  function missingNames() {
    return peopleOf(state)
      .filter(function (p) { return p.gift_number != null && !p.submitted; })
      .map(function (p) { return p.name; });
  }

  function renderPhase() {
    var s = state;
    var phase = s.phase;
    var gifts = giftsOf(s);
    var people = peopleOf(s);
    var c = counts(s);
    var noGift = people.filter(function (p) { return p.gift_number == null; }).length;
    var results = Array.isArray(s.results) ? s.results : [];
    var total = results.length;
    var step = Math.max(0, Math.min(Number(s.reveal_step) || 0, total));

    document.body.setAttribute('data-phase', phase || '');
    $('phase-name').textContent = phaseName(phase);

    var hint = '';
    var progress = '';
    var progressWarn = '';
    var next = $('next-btn');
    var label = '';
    var off = false;

    if (phase === 'checkin') {
      hint = "Guests are joining and checking in their gifts. When everyone's gift is in, start ranking.";
      label = 'Start ranking';
      off = gifts.length < 2;
      progress = plural(gifts.length, 'gift') + ' checked in';
      if (gifts.length < 2) progressWarn = 'Ranking can start once at least 2 gifts are in.';
      else if (noGift) progressWarn = plural(noGift, 'person has', 'people have') + ' joined without a gift yet.';
    } else if (phase === 'ranking') {
      hint = 'Guests are ranking the gifts on their phones. Lock rankings when everyone is done.';
      label = 'Lock rankings';
      progress = c.submitted + ' of ' + c.participants + ' ranked';
      if (noGift) progressWarn = plural(noGift, 'person has', 'people have') + ' no gift, so they’re not in the draft.';
    } else if (phase === 'locked') {
      hint = 'Rankings are closed. When everyone is watching the TV, run the draft.';
      label = 'Run the draft';
      progress = c.submitted + ' of ' + c.participants + ' ranked';
    } else if (phase === 'reveal') {
      if (step >= total) {
        hint = 'Every pick is on the TV. Merry Christmas!';
        label = 'Reveal complete';
        off = true;
      } else {
        hint = step === 0 ? 'The draft is done. Tap Next pick to show each pick on the TV.'
          : 'Tap Next pick to show the next one on the TV.';
        label = 'Next pick';
      }
      progress = step + ' of ' + total + ' picks revealed';
    } else {
      hint = 'Unknown round.';
      label = 'Refresh';
    }

    $('phase-hint').textContent = hint;
    next.textContent = label;
    setOff(next, off);

    var prog = $('progress');
    clear(prog);
    prog.appendChild(h('strong', { text: progress }));
    if (progressWarn) prog.appendChild(h('span', { class: 'progress-warn', text: progressWarn }));

    // keep a not_all_ranked list current while it is showing
    if (missingShown) {
      if (phase !== 'ranking') hideMsg($('action-msg'));
      else showMissing(missingNames());
    }

    // secondary buttons
    var sec = $('secondary');
    clear(sec);
    var b = null;
    if (phase === 'ranking') {
      b = h('button', { class: 'btn secondary', type: 'button', text: 'Reopen check-in', onclick: function () { doAction('reopen_checkin'); } });
      sec.appendChild(b);
      setOff(b, false);
    } else if (phase === 'locked') {
      b = h('button', { class: 'btn secondary', type: 'button', text: 'Unlock (back to ranking)', onclick: function () { doAction('unlock'); } });
      sec.appendChild(b);
      setOff(b, false);
    } else if (phase === 'reveal') {
      b = h('button', { class: 'btn secondary', type: 'button', text: 'Back one pick', onclick: function () { doAction('reveal_back'); } });
      sec.appendChild(b);
      setOff(b, step <= 0);
    }
  }

  function onNext() {
    if (!state || busy) return;
    var phase = state.phase;
    if (phase === 'checkin') {
      doAction('start_ranking');
    } else if (phase === 'ranking') {
      var missing = missingNames();
      if (missing.length) {
        // The server will refuse; ask it anyway so its list is the one we show.
        doAction('lock');
        return;
      }
      openModal({
        title: 'Lock rankings?',
        body: ["Guests won't be able to change their order anymore.", 'You can unlock again if you need to.'],
        confirmText: 'Lock rankings',
        onConfirm: function () { doAction('lock'); }
      });
    } else if (phase === 'locked') {
      openModal({
        title: 'Run the draft?',
        body: ['This decides who gets which gift, using everyone’s rankings.',
          'It only runs once — the results are final. Make sure everyone can see the TV.'],
        confirmText: 'Run the draft',
        cancelText: 'Not yet',
        onConfirm: function () { doAction('run_draft'); }
      });
    } else if (phase === 'reveal') {
      doAction('reveal_next');
    } else {
      refresh();
    }
  }

  var SUCCESS = {
    start_ranking: 'Ranking is open. Guests can rank on their phones now.',
    reopen_checkin: 'Check-in is open again.',
    lock: 'Rankings are locked.',
    unlock: 'Rankings are open again.',
    run_draft: 'The draft is done! Tap Next pick to reveal on the TV.',
    reset: 'Everything was cleared. Check-in is open.',
    add_test_guests: 'Added 5 test guests.',
    fill_test_rankings: "Filled in the test guests' rankings."
  };

  async function doAction(action, msgEl) {
    if (busy) return;
    var target = msgEl || $('action-msg');
    setBusy(true);
    var r = await api('POST', '/api/admin/action', { action: action });
    setBusy(false);
    if (r.ok) {
      if (target === $('action-msg')) hideMsg(target);
      if (action !== 'reveal_next' && action !== 'reveal_back' && SUCCESS[action]) {
        showMsg(target, SUCCESS[action], 'ok', 6000);
      }
      if (action === 'reset') {
        closeRank(true);
        editingId = null; editLi = null;
        hideMsg($('people-msg'));
        hideMsg($('action-msg'));
      }
    } else if (r.status !== 401) {
      if (r.data.error === 'not_all_ranked') {
        hideMsg(target);
        var names = Array.isArray(r.data.missing) ? r.data.missing : missingNames();
        showMissing(names);
      } else {
        r.data._action = action;
        showMsg(target, friendly(r.data), 'error');
      }
    }
    refresh();
  }

  function showMissing(names) {
    var el = $('action-msg');
    if (!names.length) {
      showMsg(el, 'Everyone has ranked now — you can lock rankings.', 'ok');
      missingShown = false;
      return;
    }
    var box = h('div', null,
      h('strong', { text: 'Not everyone has finished ranking yet.' }),
      h('div', { text: 'Still waiting on ' + plural(names.length, 'person', 'people') + ':' }),
      h('ul', { class: 'missing-list' }, names.map(function (n) { return h('li', { text: n }); })),
      h('div', { class: 'small', text: 'You can enter a ranking for someone from the People list.' })
    );
    showMsg(el, box, 'error');
    missingShown = true;
  }

  // ---------- results ----------
  function renderResults() {
    var card = $('results-card');
    var results = Array.isArray(state.results) ? state.results : [];
    if (!results.length) { card.classList.add('hidden'); return; }
    card.classList.remove('hidden');

    var total = results.length;
    var step = Math.max(0, Math.min(Number(state.reveal_step) || 0, total));
    var note = $('results-note');
    if (state.phase !== 'reveal') note.textContent = '';
    else if (step >= total) note.textContent = 'All ' + total + ' picks are on the TV.';
    else {
      var nxt = results[step];
      note.textContent = 'On the TV: ' + step + ' of ' + total + ' picks. Up next: pick ' + (step + 1) +
        (nxt && nxt.name ? ', ' + nxt.name : '') + '.';
    }

    var body = $('results-body');
    clear(body);
    results.forEach(function (r, i) {
      var revealed = state.phase === 'reveal' && i < step;
      var isNext = state.phase === 'reveal' && i === step;
      body.appendChild(h('tr', { class: (revealed ? 'revealed' : '') + (isNext ? ' next' : '') },
        h('td', { class: 'pick' }, String(r.pick)),
        h('td', { class: 'nm', text: r.name }),
        h('td', { class: 'gets' },
          h('span', { class: 'gno', text: '#' + r.gift_number }), ' ', h('span', { text: r.description || '' }),
          h('span', { class: 'from', text: r.got_own ? 'kept their own gift' : 'from ' + (r.brought_by || '') }))
      ));
    });
  }

  // ---------- gift rankings (hidden until asked for) ----------
  var statsOpen = false;

  function ordinal(n) {
    var t = n % 100;
    if (t >= 11 && t <= 13) return n + 'th';
    return n + ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th');
  }

  function giftCell(number, description) {
    return h('td', {}, h('span', { class: 'gno', text: '#' + number }), ' ', h('span', { text: description || '' }));
  }

  function renderStats() {
    var stats = Array.isArray(state.stats) ? state.stats : [];
    if (!stats.length) statsOpen = false;   // a new draft starts hidden again
    $('stats-card').classList.toggle('hidden', !stats.length);
    $('stats-panel').classList.toggle('hidden', !statsOpen);
    $('stats-toggle').textContent = statsOpen ? 'Hide rankings' : 'Show rankings';
    $('stats-toggle').setAttribute('aria-expanded', String(statsOpen));

    var body = $('stats-body');
    clear(body);
    if (!statsOpen) return;
    stats.forEach(function (r) {
      body.appendChild(h('tr', {},
        h('td', { class: 'pick' }, ordinal(r.place) + (r.tied ? ' (tie)' : '')),
        h('td', { class: 'nm', text: r.name }),
        giftCell(r.own_gift_number, r.own_description),
        h('td', { class: 'num', text: Number(r.own_avg_rank).toFixed(2) }),
        h('td', { class: 'num', text: String(r.own_first_votes) }),
        giftCell(r.received_number, r.received_description),
        h('td', { class: 'choice', text: r.choice == null ? 'Kept their own' : ordinal(r.choice) + ' choice' })
      ));
    });
  }

  $('stats-toggle').addEventListener('click', function () {
    statsOpen = !statsOpen;
    renderStats();
  });

  // ---------- people ----------
  function statusChip(p) {
    var phase = state.phase;
    if (p.gift_number == null) return h('span', { class: 'chip warn', text: 'No gift yet' });
    if (phase === 'checkin') return h('span', { class: 'chip ok', text: 'Checked in' });
    if (p.submitted) return h('span', { class: 'chip ok', text: 'Ranked' });
    return h('span', { class: 'chip bad', text: 'Not ranked' });
  }

  function personRow(p) {
    var phase = state.phase;
    var hasGift = p.gift_number != null;
    var totalToRank = Math.max(0, giftsOf(state).length - 1);
    var rankedSoFar = Array.isArray(p.ranking) ? p.ranking.length : 0;

    var badge = hasGift
      ? h('span', { class: 'badge', 'aria-label': 'Gift ' + p.gift_number, text: String(p.gift_number) })
      : h('span', { class: 'badge outline nogift', 'aria-label': 'No gift', text: '–' });

    var tags = [];
    if (p.is_test) tags.push(h('span', { class: 'tag', text: 'test' }));
    if (p.added_by_admin) tags.push(h('span', { class: 'tag', text: 'added by host' }));

    var sub = [];
    if (hasGift) sub.push(h('div', { class: 'person-desc', text: p.description || '' }));
    if (phase === 'ranking' && hasGift && !p.submitted && rankedSoFar > 0) {
      sub.push(h('div', { class: 'person-sub', text: rankedSoFar + ' of ' + totalToRank + ' ranked so far' }));
    }

    var li = h('li', { class: 'person' + (hasGift ? '' : ' no-gift'), 'data-id': String(p.id) },
      h('div', { class: 'person-main' },
        badge,
        h('div', { class: 'person-text' },
          h('div', { class: 'person-name' }, h('span', { class: 'nm', text: p.name }), tags),
          sub),
        statusChip(p))
    );

    if (phase !== 'reveal') {
      var actions = h('div', { class: 'person-actions' });
      var edit = h('button', { class: 'btn inline secondary', type: 'button', text: 'Edit',
        onclick: function () { openEdit(p); } });
      actions.appendChild(edit);
      setOff(edit, false);
      if (phase === 'ranking' && hasGift) {
        var rk = h('button', { class: 'btn inline secondary', type: 'button', text: 'Enter ranking',
          onclick: function () { openRank(p); } });
        actions.appendChild(rk);
        setOff(rk, false);
      }
      if (phase === 'checkin' || phase === 'ranking' || phase === 'locked') {
        var rm = h('button', { class: 'btn inline ghost remove', type: 'button', text: 'Remove',
          onclick: function () { confirmRemove(p); } });
        actions.appendChild(rm);
        setOff(rm, false);
      }
      li.appendChild(actions);
    }
    return li;
  }

  function renderPeople() {
    var people = peopleOf(state);
    var gifts = giftsOf(state);
    $('people-count').textContent = plural(people.length, 'person', 'people') + ' · ' + plural(gifts.length, 'gift');
    $('people-empty').classList.toggle('hidden', people.length > 0);

    if (editingId !== null) {
      var still = people.some(function (p) { return p.id === editingId; });
      if (!still || state.phase === 'reveal') {
        if (!still) showMsg($('people-msg'), 'The person you were editing is no longer on the list.', 'error', 8000);
        editingId = null;
        editLi = null;
      }
    }

    var ul = $('people');
    var frag = document.createDocumentFragment();
    people.forEach(function (p) {
      if (p.id === editingId) {
        // The row being edited is built once and then reused, so typing is never wiped.
        if (!editLi) { editLi = personRow(p); attachEditForm(p, editLi); }
        frag.appendChild(editLi);
      } else {
        frag.appendChild(personRow(p));
      }
    });
    clear(ul);
    ul.appendChild(frag);
  }

  function openEdit(p) {
    editingId = p.id;
    editLi = null;
    renderPeople();
    applyBusy();
    var inp = editLi && editLi.querySelector('input');
    if (inp) { try { inp.focus(); } catch (e) { /* ignore */ } }
  }

  function attachEditForm(p, li) {
    li.classList.add('editing');
    var hasGift = p.gift_number != null;
    // A giftless person can be given a gift from here during check-in (edit with a description).
    var canAddGift = !hasGift && state.phase === 'checkin';
    var nameId = 'edit-name-' + p.id;
    var descId = 'edit-desc-' + p.id;

    var nameInput = h('input', { id: nameId, type: 'text', maxlength: '30', autocomplete: 'off', autocapitalize: 'words', spellcheck: 'false', value: p.name || '' });
    var descInput = null;
    var counter = null;
    if (hasGift || canAddGift) {
      descInput = h('input', { id: descId, type: 'text', maxlength: '40', autocomplete: 'off', value: p.description || '' });
      counter = h('div', { class: 'counter' });
      var upd = function () { counter.textContent = descInput.value.length + ' / 40'; };
      descInput.addEventListener('input', upd);
      upd();
    }
    var msg = h('div', { id: 'edit-msg-' + p.id, class: 'notice hidden', role: 'status' });
    var save = h('button', { class: 'btn', type: 'submit', text: 'Save' });
    var cancel = h('button', { class: 'btn secondary', type: 'button', text: 'Cancel', onclick: function () { closeEdit(); } });
    setOff(save, false);

    var form = h('form', { class: 'edit-panel', novalidate: true, autocomplete: 'off' },
      h('div', { class: 'field' }, h('label', { for: nameId, text: 'Name' }), nameInput),
      hasGift ? h('div', { class: 'field' }, h('label', { for: descId, text: 'Gift #' + p.gift_number + ' description' }), descInput, counter)
        : canAddGift ? h('div', { class: 'field' }, h('label', { for: descId, text: 'What did they bring? (adds their gift)' }), descInput, counter)
          : h('p', { class: 'muted small', text: 'No gift yet. Check-in is closed, so they aren’t part of the draft. Reopen check-in to add their gift.' }),
      msg,
      h('div', { class: 'btn-row' }, save, cancel)
    );

    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      if (busy) return;
      var name = cleanText(nameInput.value);
      var desc = descInput ? cleanText(descInput.value) : null;
      if (name.length < 1 || name.length > 30) { showMsg(msg, 'Names need to be 1 to 30 characters.', 'error'); nameInput.focus(); return; }
      if (hasGift && (desc.length < 1 || desc.length > 40)) { showMsg(msg, 'Gift descriptions need to be 1 to 40 characters.', 'error'); descInput.focus(); return; }
      if (canAddGift && desc.length > 40) { showMsg(msg, 'Gift descriptions need to be 1 to 40 characters.', 'error'); descInput.focus(); return; }
      var body = { op: 'edit', id: p.id };
      var changed = false;
      if (name !== p.name) { body.name = name; changed = true; }
      if (hasGift && desc !== (p.description || '')) { body.description = desc; changed = true; }
      if (canAddGift && desc) { body.description = desc; changed = true; }
      if (!changed) { closeEdit(); return; }
      setBusy(true);
      var r = await api('POST', '/api/admin/person', body);
      setBusy(false);
      if (r.ok) {
        closeEdit();
        var done = canAddGift && desc && r.data.number != null
          ? 'Saved. ' + name + ' is Gift #' + r.data.number + ' — hand them card ' + r.data.number + '.'
          : 'Saved changes for ' + name + '.';
        showMsg($('people-msg'), done, 'ok', 8000);
        refresh();
      } else if (r.status !== 401) {
        showMsg(msg, friendly(r.data), 'error');
        if (r.data.error === 'not_found' || r.data.error === 'wrong_phase') refresh();
      }
    });

    // hide the action row while editing; the form replaces it
    var actions = li.querySelector('.person-actions');
    if (actions) actions.classList.add('hidden');
    li.appendChild(form);
  }

  function closeEdit() {
    editingId = null;
    editLi = null;
    if (state) { renderPeople(); applyBusy(); }
  }

  function confirmRemove(p) {
    var hasGift = p.gift_number != null;
    var lines = [];
    if (hasGift) {
      lines.push('Their gift (#' + p.gift_number + ' ' + (p.description || '') + ') comes off the list' +
        (state.phase === 'checkin' ? '.' : ' and out of everyone’s rankings.'));
      lines.push('Take card ' + p.gift_number + ' off the table too.');
    } else {
      lines.push('They haven’t checked in a gift.');
    }
    openModal({
      title: 'Remove ' + p.name + '?',
      body: lines,
      confirmText: 'Remove',
      danger: true,
      onConfirm: async function () {
        if (busy) return;
        setBusy(true);
        var r = await api('POST', '/api/admin/person', { op: 'remove', id: p.id });
        setBusy(false);
        if (r.ok) {
          if (editingId === p.id) { editingId = null; editLi = null; }
          showMsg($('people-msg'), 'Removed ' + p.name + '.', 'ok', 5000);
        } else if (r.status !== 401) {
          showMsg($('people-msg'), friendly(r.data), 'error');
        }
        refresh();
      }
    });
  }

  // ---------- add someone without a phone ----------
  function renderAdd() {
    var phase = state.phase;
    $('add-card').classList.toggle('hidden', phase === 'reveal');
    var hint = $('add-hint');
    var descField = $('add-desc-field');
    if (phase === 'checkin') {
      hint.classList.add('hidden');
      descField.classList.remove('hidden');
    } else {
      hint.textContent = 'Check-in is closed, so they’ll be added without a gift and won’t be in the draft. To add their gift, reopen check-in first.';
      hint.classList.remove('hidden');
      descField.classList.add('hidden');
    }
    setOff($('add-btn'), false);
  }

  function initAdd() {
    var form = $('add-form');
    var nameI = $('add-name');
    var descI = $('add-desc');
    var counter = $('add-desc-counter');
    var msg = $('add-msg');
    descI.addEventListener('input', function () { counter.textContent = descI.value.length + ' / 40'; });

    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      if (busy || !state) return;
      var withGift = state.phase === 'checkin';
      var name = cleanText(nameI.value);
      var desc = cleanText(descI.value);
      if (name.length < 1 || name.length > 30) { showMsg(msg, 'Enter their name (up to 30 characters).', 'error'); nameI.focus(); return; }
      if (withGift && (desc.length < 1 || desc.length > 40)) { showMsg(msg, 'Enter what they brought (up to 40 characters).', 'error'); descI.focus(); return; }
      var body = { op: 'add', name: name };
      if (withGift) body.description = desc;
      setBusy(true);
      var r = await api('POST', '/api/admin/person', body);
      setBusy(false);
      if (r.ok) {
        nameI.value = '';
        descI.value = '';
        counter.textContent = '0 / 40';
        var text;
        if (r.data.gift === false) text = 'Added ' + name + ' without a gift (check-in is closed).';
        else if (r.data.number != null) text = 'Added ' + name + ' as Gift #' + r.data.number + '. Hand them card ' + r.data.number + '.';
        else text = 'Added ' + name + '.';
        showMsg(msg, text, 'ok', 8000);
        refresh();
      } else if (r.status !== 401) {
        showMsg(msg, friendly(r.data), 'error');
        if (r.data.error === 'name_taken') nameI.focus();
      }
    });
  }

  // ---------- TV window ----------
  var tvWin = null;

  function openTv() {
    var url = location.origin + '/tv';
    // Some browsers (Chrome) drop a window out of full screen when another page
    // focuses it, so leave a TV that's already full screen alone.
    var full = false;
    try {
      var doc = tvWin && !tvWin.closed && tvWin.document;
      full = !!(doc && (doc.fullscreenElement || doc.webkitFullscreenElement));
    } catch (e) { /* on an old link or an error page */ }
    if (full) {
      showMsg($('tv-msg'), 'The TV screen is already open and full screen.', 'ok', 5000);
      return;
    }
    // An empty URL finds a TV window that's already open without reloading it
    // (a reload would drop it out of full screen). The size makes it a window, not a tab.
    var w = null;
    try { w = window.open('', 'ftd-tv', 'popup,width=1280,height=720'); } catch (e) { /* blocked */ }
    if (!w) {
      showMsg($('tv-msg'), 'The browser blocked the TV window. Allow pop-ups for this page and try again, or open ' + url + ' in a new window.', 'error');
      return;
    }
    hideMsg($('tv-msg'));
    var showing = false;
    try { showing = w.location.href === url; } catch (e) { /* on an old link or an error page */ }
    if (!showing) w.location.href = url;
    tvWin = w;
    w.focus();
  }

  // ---------- links ----------
  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* fall through */ }
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.opacity = '0';
    ta.style.fontSize = '16px';
    document.body.appendChild(ta);
    var ok = false;
    try {
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      ok = document.execCommand('copy');
    } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  function selectNode(node) {
    try {
      var range = document.createRange();
      range.selectNodeContents(node);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) { /* ignore */ }
  }

  function renderLinks() {
    var origin = location.origin;
    var links = [
      { label: 'Guest link', hint: 'Guests open this on their phones (or scan the QR code on the TV).', url: origin },
      { label: 'TV link', hint: 'For the TV. On the Mac, use “Open TV screen” near the top of this page.', url: origin + '/tv' }
    ];
    if (state.local_url) links.push({ label: 'Backup address (home Wi-Fi only)', hint: 'If the main link stops working, guests on the home Wi-Fi can use this.', url: state.local_url });
    if (state.local_ip_url) links.push({ label: 'Backup by IP (home Wi-Fi only)', hint: 'Use this if the address above doesn’t open.', url: state.local_ip_url });

    var key = JSON.stringify(links.map(function (l) { return l.url; }));
    if (key === linksKey) return;
    linksKey = key;

    var box = $('links');
    clear(box);
    links.forEach(function (l) {
      var urlEl = h('div', { class: 'link-url', text: l.url });
      var btn = h('button', { class: 'btn inline secondary copy-btn', type: 'button', text: 'Copy' });
      var resetT = null;
      btn.addEventListener('click', async function () {
        var ok = await copyText(l.url);
        clearTimeout(resetT);
        if (ok) btn.textContent = 'Copied!';
        else { selectNode(urlEl); btn.textContent = 'Press and hold the link to copy'; }
        btn.classList.toggle('copied', ok);
        resetT = setTimeout(function () { btn.textContent = 'Copy'; btn.classList.remove('copied'); }, 2500);
      });
      box.appendChild(h('div', { class: 'link-row' },
        h('div', { class: 'link-top' }, h('div', { class: 'link-label', text: l.label }), btn),
        urlEl,
        h('div', { class: 'muted small', text: l.hint })
      ));
    });
  }

  // ---------- test tools ----------
  function renderTools() {
    var phase = state.phase;
    setOff($('tool-add-test'), phase !== 'checkin');
    setOff($('tool-fill-test'), phase !== 'ranking');
    setOff($('tool-reset'), false);
  }

  function initTools() {
    $('tool-add-test').addEventListener('click', function () { doAction('add_test_guests', $('tools-msg')); });
    $('tool-fill-test').addEventListener('click', function () { doAction('fill_test_rankings', $('tools-msg')); });
    $('tool-reset').addEventListener('click', function () {
      openModal({
        title: 'Start over?',
        body: ['This deletes everyone, every gift, all rankings and the draft results.',
          'The host PIN stays the same. This can’t be undone.'],
        confirmText: 'Yes, delete everything',
        danger: true,
        onConfirm: function () { doAction('reset', $('reset-msg')); }
      });
    });
  }

  // ---------- modal (in-page confirm) ----------
  function lockScroll() {
    var on = !!(modal || rank);
    document.documentElement.classList.toggle('noscroll', on);
    document.body.classList.toggle('noscroll', on);
  }

  function openModal(opts) {
    closeModal();
    var titleId = 'modal-title';
    var cancel = h('button', { class: 'btn secondary', type: 'button', text: opts.cancelText || 'Cancel' });
    var ok = h('button', { class: 'btn' + (opts.danger ? ' danger' : ''), type: 'button', text: opts.confirmText || 'OK' });
    var bodyLines = Array.isArray(opts.body) ? opts.body : (opts.body ? [opts.body] : []);
    var box = h('div', { class: 'modal', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
      h('h2', { id: titleId, text: opts.title }),
      bodyLines.map(function (t) { return h('p', { text: t }); }),
      h('div', { class: 'modal-actions' }, ok, cancel)
    );
    var backdrop = h('div', { class: 'modal-backdrop' }, box);
    backdrop.addEventListener('click', function (e) { if (e.target === backdrop) closeModal(); });
    cancel.addEventListener('click', function () { closeModal(); });
    ok.addEventListener('click', function () {
      var fn = opts.onConfirm;
      closeModal();
      if (fn) fn();
    });
    modal = { el: backdrop, onKey: function (e) { if (e.key === 'Escape') closeModal(); } };
    document.addEventListener('keydown', modal.onKey);
    $('overlay-root').appendChild(backdrop);
    lockScroll();
    try { (opts.danger ? cancel : ok).focus(); } catch (e) { /* ignore */ }
  }

  function closeModal() {
    if (!modal) return;
    document.removeEventListener('keydown', modal.onKey);
    if (modal.el.parentNode) modal.el.parentNode.removeChild(modal.el);
    modal = null;
    lockScroll();
  }

  // ---------- enter ranking (tap-to-rank panel) ----------
  function giftsKey(gifts) {
    return (gifts || []).map(function (g) { return g.number; }).join(',');
  }

  function openRank(p) {
    if (!state || state.phase !== 'ranking' || p.gift_number == null) return;
    closeRank(true);
    var own = p.gift_number;
    var gifts = giftsOf(state).filter(function (g) { return g.number !== own; });
    var valid = {};
    gifts.forEach(function (g) { valid[g.number] = true; });
    var seen = {};
    var order = (Array.isArray(p.ranking) ? p.ranking : []).filter(function (n) {
      if (!valid[n] || seen[n]) return false;
      seen[n] = true;
      return true;
    });

    rank = {
      id: p.id, name: p.name, own: own, gifts: gifts, order: order,
      initial: order.join(','), history: [], key: giftsKey(giftsOf(state)), els: {},
      sortable: null, dragging: false, needsSync: false
    };

    var els = rank.els;
    els.close = h('button', { class: 'btn ghost inline sheet-close', type: 'button', text: 'Close', onclick: function () { closeRank(false); } });
    els.msg = h('div', { id: 'rank-msg', class: 'notice hidden', role: 'status' });
    els.count = h('span', { class: 'count-pill' });
    els.hint = h('p', { class: 'muted small rank-hint', text: 'Drag ≡ or use ▲▼ to change the order.' });
    els.empty = h('p', { class: 'rank-empty muted', text: 'Nothing ranked yet.' });
    els.list = h('ol', { class: 'rank-list', 'aria-label': p.name + '’s order' });
    els.pool = h('div', { class: 'pool' });
    els.poolHead = h('h3', { class: 'pool-head', text: 'Tap the gifts in order — favorite first' });
    els.undo = h('button', { class: 'btn secondary', type: 'button', text: 'Undo', onclick: undoRank });
    els.save = h('button', { class: 'btn', type: 'button', onclick: saveRank });
    els.body = h('div', { class: 'sheet-body' },
      h('p', { class: 'muted', text: 'Ask ' + p.name + ' for their favorites. Tap gifts in order, favorite first.' }),
      els.msg,
      h('h3', { class: 'order-head' }, h('span', { text: p.name + '’s order ' }), els.count),
      els.hint,
      els.empty,
      els.list,
      els.poolHead,
      els.pool
    );
    var sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'rank-title' },
      h('div', { class: 'sheet-head' },
        h('div', { class: 'sheet-title' },
          h('div', { class: 'muted small', text: 'Entering ranking for' }),
          h('h2', { id: 'rank-title' }, h('span', { text: p.name }), h('span', { class: 'muted', text: ' · Gift #' + own }))),
        els.close),
      els.body,
      h('div', { class: 'sheet-foot' }, els.undo, els.save)
    );
    rank.el = sheet;
    $('overlay-root').appendChild(sheet);
    setOff(els.close, false);
    lockScroll();
    initSortable();
    renderRank();
  }

  // Drag to reorder: only the grip starts a drag (SortableJS, vendored).
  function initSortable() {
    if (!rank || !window.Sortable) return;
    rank.sortable = window.Sortable.create(rank.els.list, {
      handle: '.rr-grip',
      draggable: '.rank-row',
      forceFallback: true,
      fallbackOnBody: true,
      fallbackTolerance: 3,
      animation: 150,
      scroll: true,
      bubbleScroll: true,
      scrollSensitivity: 80,
      scrollSpeed: 14,
      ghostClass: 'rank-gap',
      chosenClass: 'rank-chosen',
      fallbackClass: 'rank-lifted',
      onStart: function () {
        if (!rank) return;
        rank.dragging = true;
        rank.el.classList.add('is-dragging');
      },
      onChange: function (evt) { renumberLive(evt && evt.item); },
      onEnd: function () {
        // let Sortable finish its own cleanup before we rebuild the rows
        setTimeout(onDragEnd, 0);
      }
    });
  }

  function renumberLive(item) {
    if (!rank) return;
    var rows = rank.els.list.querySelectorAll('.rank-row');
    var at = -1;
    for (var i = 0; i < rows.length; i++) {
      var b = rows[i].querySelector('.rr-badge');
      if (b) b.textContent = String(i + 1);
      if (rows[i] === item) at = i;
    }
    var lifted = window.Sortable && window.Sortable.ghost;
    var lb = lifted && lifted.querySelector && lifted.querySelector('.rr-badge');
    if (lb && at >= 0) lb.textContent = String(at + 1);
  }

  function onDragEnd() {
    if (!rank) return;
    rank.dragging = false;
    rank.el.classList.remove('is-dragging');
    var newOrder = Array.prototype.map.call(rank.els.list.querySelectorAll('.rank-row'), function (li) {
      return Number(li.getAttribute('data-n'));
    });
    var same = newOrder.length === rank.order.length && newOrder.slice().sort().join(',') === rank.order.slice().sort().join(',');
    if (same && newOrder.join(',') !== rank.order.join(',')) {
      pushHistory();
      rank.order = newOrder;
      hideMsg(rank.els.msg);
    }
    if (rank.needsSync) { rank.needsSync = false; syncRank(); }
    else renderRank();
  }

  var UNDO_MAX = 20;
  function pushHistory() {
    rank.history.push(rank.order.slice());
    if (rank.history.length > UNDO_MAX) rank.history.shift();
  }

  function renderRank() {
    if (!rank) return;
    var els = rank.els;
    var byNum = {};
    rank.gifts.forEach(function (g) { byNum[g.number] = g; });
    var total = rank.gifts.length;
    var done = rank.order.length;

    els.count.textContent = done + ' of ' + total;

    els.hint.classList.toggle('hidden', done < 2);
    els.empty.classList.toggle('hidden', done > 0);
    clear(els.list);
    rank.order.forEach(function (n, i) {
      var g = byNum[n] || { number: n, description: '' };
      var up = h('button', { class: 'rr-btn rr-up', type: 'button', 'aria-label': 'Move up', title: 'Move up', text: '▲' });
      var down = h('button', { class: 'rr-btn rr-down', type: 'button', 'aria-label': 'Move down', title: 'Move down', text: '▼' });
      var x = h('button', { class: 'rr-btn rr-x', type: 'button', 'aria-label': 'Remove', title: 'Remove', text: '✕' });
      var grip = h('button', { class: 'rr-btn rr-grip', type: 'button', 'aria-label': 'Drag to reorder', title: 'Drag to reorder', text: '≡' });
      up.addEventListener('click', function () { moveRank(n, -1, 'up'); });
      down.addEventListener('click', function () { moveRank(n, 1, 'down'); });
      x.addEventListener('click', function () { tapRanked(n); });
      grip.addEventListener('click', function (e) { e.preventDefault(); });
      if (!window.Sortable) grip.classList.add('hidden');
      setOff(up, i === 0);
      setOff(down, i === done - 1);
      setOff(x, false);
      els.list.appendChild(h('li', { class: 'rank-row', 'data-n': String(n) },
        h('span', { class: 'badge rr-badge', 'aria-hidden': 'true' }, String(i + 1)),
        h('span', { class: 'rr-text' }, h('span', { class: 'gno', text: '#' + g.number }), ' ', h('span', { text: g.description || '' })),
        h('span', { class: 'rr-ctrls' }, up, down, x, grip)));
    });

    clear(els.pool);
    var ranked = {};
    rank.order.forEach(function (n) { ranked[n] = true; });
    var left = rank.gifts.filter(function (g) { return !ranked[g.number]; });
    els.poolHead.classList.toggle('hidden', !left.length);
    if (!left.length) {
      els.pool.appendChild(h('p', { class: 'notice ok', text: 'All gifts are ranked. Tap Save when ready.' }));
    }
    left.forEach(function (g) {
      var b = h('button', { class: 'pool-item', type: 'button' },
        h('span', { class: 'badge outline' }, String(g.number)),
        h('span', { class: 'pi-text', text: g.description || '' }));
      b.addEventListener('click', function () { tapPool(g.number); });
      els.pool.appendChild(b);
    });

    var complete = total > 0 && done === total;
    els.save.textContent = complete ? 'Save order' : 'Rank all gifts (' + done + ' of ' + total + ')';
    setOff(els.save, !complete);
    setOff(els.undo, rank.history.length === 0);
  }

  function tapPool(n) {
    if (!rank || rank.dragging || rank.order.indexOf(n) !== -1) return;
    pushHistory();
    rank.order.push(n);
    hideMsg(rank.els.msg);
    renderRank();
  }

  // the ✕ button: back to the unranked list
  function tapRanked(n) {
    if (!rank || rank.dragging) return;
    var i = rank.order.indexOf(n);
    if (i === -1) return;
    pushHistory();
    rank.order.splice(i, 1);
    hideMsg(rank.els.msg);
    renderRank();
  }

  function moveRank(n, delta, which) {
    if (!rank || rank.dragging) return;
    var i = rank.order.indexOf(n);
    var j = i + delta;
    if (i < 0 || j < 0 || j >= rank.order.length) return;
    pushHistory();
    rank.order[i] = rank.order[j];
    rank.order[j] = n;
    hideMsg(rank.els.msg);
    renderRank();
    // keep focus on the same control of the moved row (handy for repeated taps)
    var row = rank.els.list.querySelector('.rank-row[data-n="' + n + '"]');
    var btn = row && row.querySelector(which === 'up' ? '.rr-up' : '.rr-down');
    if (btn && !btn.disabled) { try { btn.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
  }

  function undoRank() {
    if (!rank || rank.dragging || !rank.history.length) return;
    rank.order = rank.history.pop();
    hideMsg(rank.els.msg);
    renderRank();
  }

  async function saveRank() {
    if (!rank || busy) return;
    if (rank.order.length !== rank.gifts.length) return;
    var id = rank.id;
    var name = rank.name;
    setBusy(true);
    var r = await api('POST', '/api/admin/person', { op: 'set_ranking', id: id, order: rank.order.slice() });
    setBusy(false);
    if (r.ok) {
      closeRank(true);
      showMsg($('people-msg'), 'Saved ' + name + '’s order. They’re marked as ranked.', 'ok', 6000);
      refresh();
    } else if (r.status !== 401) {
      if (rank && rank.id === id) showMsg(rank.els.msg, friendly(r.data), 'error');
      else showMsg($('people-msg'), friendly(r.data), 'error');
      refresh();
    }
  }

  // Keep the open panel consistent with fresh server state without wiping the host's taps.
  function syncRank() {
    if (!rank || !state) return;
    // Never touch the list mid-drag; catch up when the drag ends.
    if (rank.dragging) { rank.needsSync = true; return; }
    var name = rank.name;
    if (state.phase !== 'ranking') {
      closeRank(true);
      showMsg($('people-msg'), 'Rankings are no longer open, so ' + name + '’s order wasn’t saved.', 'error', 10000);
      return;
    }
    var p = null;
    peopleOf(state).forEach(function (x) { if (x.id === rank.id) p = x; });
    if (!p || p.gift_number == null) {
      closeRank(true);
      showMsg($('people-msg'), name + ' is no longer on the list (or has no gift), so the panel was closed.', 'error', 10000);
      return;
    }
    var key = giftsKey(giftsOf(state));
    if (key !== rank.key) {
      rank.key = key;
      rank.own = p.gift_number;
      rank.gifts = giftsOf(state).filter(function (g) { return g.number !== rank.own; });
      var valid = {};
      rank.gifts.forEach(function (g) { valid[g.number] = true; });
      var keep = function (arr) { return arr.filter(function (n) { return valid[n]; }); };
      rank.order = keep(rank.order);
      rank.history = rank.history.map(keep);
      showMsg(rank.els.msg, 'The gift list changed, so the order was updated. Check it before saving.', '');
    }
    renderRank();
  }

  function closeRank(force) {
    if (!rank) return;
    if (!force && rank.order.join(',') !== rank.initial && rank.order.length) {
      openModal({
        title: 'Discard this order?',
        body: [rank.name + '’s order hasn’t been saved.'],
        confirmText: 'Discard',
        cancelText: 'Keep ranking',
        danger: true,
        onConfirm: function () { closeRank(true); }
      });
      return;
    }
    if (rank.sortable) { try { rank.sortable.destroy(); } catch (e) { /* ignore */ } }
    var stray = document.querySelectorAll('body > .rank-lifted');
    for (var i = 0; i < stray.length; i++) stray[i].parentNode.removeChild(stray[i]);
    if (rank.el && rank.el.parentNode) rank.el.parentNode.removeChild(rank.el);
    rank = null;
    lockScroll();
  }

  // ---------- boot ----------
  function init() {
    initLogin();
    initAdd();
    initTools();
    $('next-btn').addEventListener('click', onNext);
    $('tv-open').addEventListener('click', openTv);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && authed) refresh();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && rank && !modal && !rank.dragging) closeRank(false);
    });
    showScreen('loading');
    poll();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
