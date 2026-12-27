/* ============================================================================
   chatcircle — Phase 1 Prototype Logic
   Interactive wireframe only. No real backend, payments, or multiplayer.
   ========================================================================== */
(function () {
  'use strict';

  const TABS = ['home', 'chats', 'discover', 'groups', 'profile'];
  const ROOT_SCREENS = {
    home: 'screen-home',
    chats: 'screen-chats',
    discover: 'screen-discover',
    groups: 'screen-groups',
    profile: 'screen-profile'
  };
  const FULL_BLEED = ['screen-chat', 'screen-game-chat', 'screen-chat-timer'];

  const state = {
    theme: 'light',
    history: [],
    current: null,
    activeTab: 'home',
    ageGroup: null,
    selectedPlan: 'plus'
  };

  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));

  /* ------------------------------ Theme ---------------------------------- */
  const sysMQ = window.matchMedia('(prefers-color-scheme: dark)');
  function resolveTheme() {
    if (state.theme === 'system') return sysMQ.matches ? 'dark' : 'light';
    return state.theme;
  }
  function applyTheme() {
    document.documentElement.setAttribute('data-theme', resolveTheme());
    syncThemeUI();
  }
  function syncThemeUI() {
    $$('.theme-opt').forEach(b => {
      const on = b.dataset.themeValue === state.theme;
      b.classList.toggle('active', on);
      const chk = b.querySelector('.theme-check');
      if (chk) chk.innerHTML = on
        ? '<svg viewBox="0 0 24 24" width="20" height="20" style="color:var(--primary)"><use href="#icon-check"/></svg>'
        : '';
    });
    const quick = $('#quickThemeIcon');
    if (quick) {
      const dark = resolveTheme() === 'dark';
      quick.innerHTML = dark
        ? '<svg viewBox="0 0 24 24" width="22" height="22"><use href="#icon-sun"/></svg>'
        : '<svg viewBox="0 0 24 24" width="22" height="22"><use href="#icon-moon"/></svg>';
      quick.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
    }
    const label = $('#themeStatusLabel');
    if (label) label.textContent = state.theme === 'system' ? 'System (' + resolveTheme() + ')' : state.theme[0].toUpperCase() + state.theme.slice(1);
  }
  sysMQ.addEventListener('change', () => { if (state.theme === 'system') applyTheme(); });

  /* ----------------------------- Navigation ------------------------------ */
  function setNavForScreen(id) {
    const tabKey = Object.keys(ROOT_SCREENS).find(k => ROOT_SCREENS[k] === id);
    const nav = $('#bottomNav');
    if (tabKey) {
      state.activeTab = tabKey;
      nav.classList.remove('hidden');
      $$('.nav-item').forEach(n => {
        const on = n.dataset.tab === tabKey;
        n.classList.toggle('active', on);
        if (on) n.setAttribute('aria-current', 'page'); else n.removeAttribute('aria-current');
      });
    } else {
      nav.classList.add('hidden');
    }
    $$('.screen').forEach(s => s.classList.toggle('active', s.id === id));
    const scr = document.getElementById(id);
    if (scr) scr.scrollTop = 0;
    state.current = id;
    if (window.cc2) window.cc2.onScreen(id);
    if (window.ccChat) window.ccChat.onScreen(id);
  }

  function showScreen(id, opts = {}) {
    if (!document.getElementById(id)) { console.warn('No screen', id); return; }
    if (state.current && state.current !== id && !opts.noPush) {
      state.history.push(state.current);
      if (state.history.length > 40) state.history.shift();
    }
    setNavForScreen(id);
  }

  function go(tab) {
    // Tab switch resets the history to that tab root
    state.history = [];
    showScreen(ROOT_SCREENS[tab], { noPush: true });
  }

  function back() {
    if ($('#chatSheet').classList.contains('show') || $('#inviteSheet').classList.contains('show')) { closeSheet(); return; }
    if ($('#emojiPicker').classList.contains('show')) { $('#emojiPicker').classList.remove('show'); return; }
    const prev = state.history.pop();
    if (prev) { showScreen(prev, { noPush: true }); }
    else go(state.activeTab);
  }

  // Leaving a game returns to the chat without leaving the game in history
  function returnToChat() {
    state.history = state.history.filter(x => x !== 'screen-game-chat');
    if (state.history[state.history.length - 1] === 'screen-chat') state.history.pop();
    setNavForScreen('screen-chat');
  }

  /* ------------------------------ Sheets --------------------------------- */
  function openSheet(id) {
    $('#sheetScrim').classList.add('show');
    $('#' + id).classList.add('show');
  }
  function closeSheet() {
    $('#sheetScrim').classList.remove('show');
    $$('.sheet').forEach(s => s.classList.remove('show'));
  }

  /* -------------------------------- Toast -------------------------------- */
  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 1900);
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* ------------------------------ Chat ----------------------------------- */
  function sendMessage() {
    const input = $('#chatInput');
    const val = input.value.trim();
    if (!val) return;
    const scroll = $('#chatScroll');
    const row = document.createElement('div');
    row.className = 'bubble-row me';
    row.innerHTML = `<div class="bubble">${escapeHtml(val)}<span class="time">now</span></div>`;
    scroll.appendChild(row);
    input.value = '';
    scroll.scrollTop = scroll.scrollHeight;
    setTimeout(() => {
      const r = document.createElement('div');
      r.className = 'bubble-row them';
      r.innerHTML = `<div class="avatar xs" style="background:linear-gradient(135deg,#A78BFA,#5B21B6)">AR</div><div class="bubble">That's a great vibe! 😊<span class="time">now</span></div>`;
      scroll.appendChild(r);
      scroll.scrollTop = scroll.scrollHeight;
    }, 700);
  }

  /* ------------------------------ Game ----------------------------------- */
  const WIN_LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
  const score = { me: 0, friend: 0, draw: 0 };
  let tttTurn = 'X';
  let tttOver = false;

  function boardValues() {
    return $$('#tttBoard .cell').map(c => c.textContent.trim());
  }
  function renderScore() {
    $('#scoreMe').textContent = score.me;
    $('#scoreFriend').textContent = score.friend;
    $('#scoreDraw').textContent = score.draw;
  }
  function tttClick(cell) {
    if (tttOver || cell.textContent.trim()) return;
    cell.textContent = tttTurn;
    const vals = boardValues();
    const winLine = WIN_LINES.find(([a,b,c]) => vals[a] && vals[a] === vals[b] && vals[a] === vals[c]);
    const status = $('#tttStatus');
    if (winLine) {
      tttOver = true;
      const youWon = tttTurn === 'X';
      if (youWon) score.me++; else score.friend++;
      renderScore();
      status.textContent = youWon ? 'You win! 🎉' : 'Ananya wins!';
      winLine.forEach(i => $$('#tttBoard .cell')[i].style.background = 'var(--lavender-soft)');
      return;
    }
    if (vals.every(v => v)) {
      tttOver = true; score.draw++; renderScore();
      status.textContent = "It's a draw";
      return;
    }
    tttTurn = tttTurn === 'X' ? 'O' : 'X';
    status.textContent = tttTurn === 'X' ? 'Your move' : "Ananya's move";
  }
  function tttReset() {
    $$('#tttBoard .cell').forEach(c => { c.textContent = ''; c.style.background = ''; });
    tttTurn = 'X';
    tttOver = false;
    $('#tttStatus').textContent = 'Your move';
  }
  function resetScore() { score.me = 0; score.friend = 0; score.draw = 0; renderScore(); }

  function openGame(type, name, premium) {
    $('#gameTitle').textContent = name;
    $('#gamePremiumBadge').style.display = premium ? 'inline-flex' : 'none';
    const isTTT = type === 'ttt';
    $('#tttWrap').style.display = isTTT ? 'block' : 'none';
    $('#scoreboard').style.display = isTTT ? 'flex' : 'none';
    $('#quizWrap').style.display = isTTT ? 'none' : 'block';
    if (isTTT) tttReset();
    else $('#quizQ').textContent = 'Sample question for ' + name + ' (placeholder)';
    showScreen('screen-game-chat');
    toast(premium ? 'Premium game preview (mock)' : 'Free game preview (mock)');
  }

  /* ------------------------- Chat timer (local) -------------------------- */
  let timerInt = null, timerLeft = 90;
  function ensureTimer() {
    if (timerInt) return;
    timerInt = setInterval(() => {
      if (timerLeft > 0) timerLeft--;
      renderTimer();
      if (timerLeft === 0) { clearInterval(timerInt); timerInt = null; toast('Chat session ended (mock)'); }
    }, 1000);
    renderTimer();
  }
  function extendTimer() { timerLeft += 120; renderTimer(); toast('Timer extended +2:00 (mock)'); }
  function renderTimer() {
    const m = String(Math.floor(timerLeft / 60)).padStart(2, '0');
    const s = String(timerLeft % 60).padStart(2, '0');
    const pill = $('#chatTimerPill');
    if (pill) { pill.textContent = '⏱ ' + m + ':' + s; pill.classList.toggle('warn', timerLeft <= 30); }
    const label = $('#chatTimerLabel');
    if (label) {
      label.textContent = timerLeft === 0 ? 'Session ended' : m + ':' + s + ' remaining';
      label.classList.toggle('warn', timerLeft <= 30);
    }
  }

  /* ----------------------------- Onboarding ------------------------------ */
  let obStep = 0;
  const OB_STEPS = 3;
  function onboardNext() {
    obStep++;
    if (obStep >= OB_STEPS) { obStep = 0; updateOnboard(); afterOnboarding(); return; }
    updateOnboard();
  }
  function updateOnboard() {
    $$('.ob-page').forEach((p, i) => p.style.display = i === obStep ? 'block' : 'none');
    $$('#obDots .d').forEach((d, i) => d.classList.toggle('active', i === obStep));
    const nb = $('#obNext');
    if (nb) nb.textContent = obStep === OB_STEPS - 1 ? 'Get started' : 'Next';
  }

  // Phase 2: onboarding hands over to real sign-in (phase2.js)
  function afterOnboarding() {
    if (window.cc2) window.cc2.startAuth(); else showScreen('screen-age');
  }

  function selectAge(el) {
    $$('.age-card').forEach(c => c.classList.remove('sel'));
    el.classList.add('sel');
    state.ageGroup = el.dataset.group;
    const note = $('#ageNote');
    if (note) note.textContent = state.ageGroup === '16-17'
      ? 'Teen experience selected: supervised, age-matched features only.'
      : 'Adult experience selected. Age assurance is a placeholder in Phase 1.';
  }
  function confirmAge() {
    if (!state.ageGroup) { toast('Please select your age group'); return; }
    showScreen('screen-auth');
  }

  /* ------------------------------ Splash --------------------------------- */
  function dismissSplash() {
    const sp = $('#splash');
    if (sp.classList.contains('hide')) return;
    sp.classList.add('hide');
    setTimeout(() => { sp.style.display = 'none'; }, 500);
    state.history = [];
    showScreen('screen-onboarding', { noPush: true });
  }

  /* ----------------------------- Plans / lang ---------------------------- */
  function selectPlan(el, plan) {
    $$('.plan').forEach(p => p.classList.remove('sel'));
    el.classList.add('sel');
    state.selectedPlan = plan;
  }

  /* --------------------------- Segmented / chips ------------------------- */
  function activateSibling(el) {
    el.parentElement.querySelectorAll(':scope > button').forEach(b => b.classList.remove('active'));
    el.classList.add('active');
  }
  function activateChip(el) {
    el.parentElement.querySelectorAll(':scope > .chip').forEach(b => b.classList.remove('active'));
    el.classList.add('active');
  }

  /* ----------------------------- Action map ------------------------------ */
  function handleAction(action, el) {
    switch (action) {
      case 'splash-go': dismissSplash(); break;
      case 'onboard-next': onboardNext(); break;
      case 'onboard-skip': afterOnboarding(); break;
      case 'age-confirm': confirmAge(); break;
      case 'open-chat': if (window.ccChat) window.ccChat.openFromAction(el); break;
      case 'chat-menu': openSheet('chatSheet'); break;
      case 'menu-item': toast((el.dataset.label || 'Option') + ' — preview only'); break;
      case 'menu-nav': showScreen(el.dataset.target); break;
      case 'send-mock': toast('Preview only — messages are not sent in Phase 1'); break;
      case 'close-sheet': closeSheet(); break;
      case 'open-emoji': $('#emojiPicker').classList.toggle('show'); break;
      case 'invite-game': openSheet('inviteSheet'); break;
      case 'send-invite': closeSheet(); toast('Game invite sent to ' + (el.dataset.name || 'friend') + ' (mock)'); break;
      case 'accept-invite': openGame('ttt', 'Tic-Tac-Toe', false); break;
      case 'decline-invite': el.closest('.invite-card').innerHTML = '<span class="tiny muted">Invite declined</span>'; toast('Invite declined'); break;
      case 'game-join': openGame(el.dataset.type, el.dataset.name, el.dataset.premium === '1'); break;
      case 'game-back': returnToChat(); break;
      case 'rematch': tttReset(); toast('Rematch started — score kept'); break;
      case 'exit-game': returnToChat(); toast('Left the game'); break;
      case 'quiz-answer': el.classList.add('active'); toast('Answer recorded (mock)'); break;
      case 'select-plan': selectPlan(el.closest('.plan'), el.dataset.plan); break;
      case 'subscribe': toast('Checkout is disabled in Phase 1 (mock)'); break;
      case 'select-age': selectAge(el); break;
      case 'report': closeSheet(); if (window.ccChat) window.ccChat.report(); break;
      case 'submit-report': toast('Report submitted (mock). Thank you for keeping chatcircle safe.'); break;
      case 'block': closeSheet(); if (window.ccChat) window.ccChat.block(); break;
      case 'lang-select':
        $$('.lang-list .list-item').forEach(li => li.classList.remove('sel'));
        el.classList.add('sel');
        toast('App language set to ' + (el.dataset.name || 'selected') + ' (mock)');
        break;
      case 'chat-timer-open': showScreen('screen-chat-timer'); break;
      case 'theme-pick': state.theme = el.dataset.themeValue; applyTheme(); toast('Theme: ' + (state.theme === 'system' ? 'System' : state.theme)); break;
      case 'quick-theme':
        state.theme = resolveTheme() === 'dark' ? 'light' : 'dark';
        applyTheme();
        break;
      case 'toggle-switch': break;
      case 'profile-admin': showScreen('screen-admin'); break;
      case 'scoreboard-reset': resetScore(); toast('Scoreboard reset'); break;
      case 'ttt-cell': tttClick(el); break;
      default: toast('Preview only — not wired in Phase 1');
    }
  }

  /* ============================ Wire up DOM ============================== */
  document.addEventListener('DOMContentLoaded', function () {
    applyTheme();
    updateOnboard();
    renderScore();

    document.body.addEventListener('click', function (e) {
      // Bottom nav
      const nav = e.target.closest('.nav-item');
      if (nav) { go(nav.dataset.tab); return; }

      // Back
      if (e.target.closest('[data-back]')) { back(); return; }

      // Direct navigation
      const goEl = e.target.closest('[data-go]');
      if (goEl) { showScreen(goEl.dataset.go); return; }

      // Explicit actions
      const actEl = e.target.closest('[data-action]');
      if (actEl) {
        // Sheet backdrop closes sheet
        if (actEl.id === 'sheetScrim') { closeSheet(); return; }
        if (actEl.classList.contains('switch')) return;
        // Actions fired from inside a bottom sheet close the sheet first
        if (actEl.closest('.sheet')) closeSheet();
        handleAction(actEl.dataset.action, actEl);
        return;
      }

      // Segmented controls
      const seg = e.target.closest('.segmented > button');
      if (seg) { activateSibling(seg); if (seg.closest('#discoverSeg')) toast('Showing ' + seg.textContent.trim() + ' (sample)'); return; }

      // Filter chips
      const chip = e.target.closest('.chip-row > .chip, .chip-row .chip');
      if (chip && chip.parentElement.classList.contains('chip-row')) { activateChip(chip); return; }

      // Mood chips
      const mood = e.target.closest('.mood-chip');
      if (mood) { $$('.mood-chip').forEach(m => m.classList.remove('active')); mood.classList.add('active'); return; }

      // Emoji
      const emo = e.target.closest('#emojiPicker button');
      if (emo) { const i = $('#chatInput'); i.value += emo.textContent; i.focus(); return; }

      // Interactive list elements without explicit actions
      const generic = e.target.closest('.btn, .list-item, .card.tap, .sheet-item, .plan, .age-card, .game-card, .search, .stat, .switch');
      if (generic && !generic.classList.contains('switch') && !generic.classList.contains('search')) {
        toast('Preview only — not wired in Phase 1');
      }
    });

    // Send & input

    // Splash auto-dismiss
    setTimeout(dismissSplash, 1800);
    $('#splash').addEventListener('click', dismissSplash);

    // Show initial state
    state.current = null;
  });

  // Keep the timer label/pill in sync when the theme-free screens change
  window.chatcircle = { showScreen, go, back, openSheet, closeSheet, toast };
})();
