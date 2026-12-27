/* ============================================================================
   CHATCIRCLE — Phase 3 chat client (text only)
   Uses the database RPCs in supabase/migrations/20261227000000_phase3_messaging.sql.
   Server is the source of truth for: message storage, moderation, access time.
   This file only renders results. It never stores or edits message text
   other than showing what the server returned.
   ========================================================================== */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const sb = () => window.cc2sb;

  const S = {
    convId: null,
    otherUsername: '',
    accessUntilMs: 0,
    serverOffsetMs: 0,
    canChat: false,
    muted: false,
    channel: null,
    tickTimer: null,
    lastMessageId: 0,
    sending: false,
    myUsername: null
  };

  const ERRORS = {
    MESSAGE_BLOCKED: 'This message was blocked by our safety filter and was not sent.',
    CHAT_TIME_EXPIRED: 'Chat time is over. Choose an extension to keep talking.',
    NOT_ALLOWED: 'You cannot message this person.',
    INVALID_MESSAGE: 'Message must be 1 to 1000 characters.',
    RATE_LIMITED: 'You are sending too fast. Wait a moment.',
    DUPLICATE_SPAM: 'Same message sent too many times. Not sent.',
    CONVERSATION_RESTRICTED: 'Messaging is restricted for a while after several blocked messages.',
    NOT_AUTHENTICATED: 'Please sign in again.',
    CANNOT_START: 'Could not start this chat.'
  };

  function errText(err) {
    const msg = (err && (err.message || err.details || err.hint)) || '';
    for (const k of Object.keys(ERRORS)) if (msg.indexOf(k) !== -1) return ERRORS[k];
    return 'Something went wrong. Please try again.';
  }

  function toast(m) { if (window.chatcircle) window.chatcircle.toast(m); }
  function show(id) { if (window.chatcircle) window.chatcircle.showScreen(id); }

  function initials(name) {
    return String(name || '?').replace(/[^a-zA-Z0-9 ]/g, '').trim().split(/\s+/).slice(0, 2)
      .map(p => p[0] || '').join('').toUpperCase() || '?';
  }

  function fmtTime(iso) {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function fmtRemaining(ms) {
    if (ms <= 0) return '00:00';
    const total = Math.floor(ms / 1000);
    const m = String(Math.floor(total / 60)).padStart(2, '0');
    const s = String(total % 60).padStart(2, '0');
    return m + ':' + s;
  }

  function serverNowMs() { return Date.now() + S.serverOffsetMs; }

  /* ------------------------------ Chat list ------------------------------ */
  async function loadList() {
    const list = $('convList');
    if (!list || !sb()) return;
    const { data, error } = await sb().rpc('list_conversations');
    if (error) { list.innerHTML = ''; list.appendChild(note('Could not load chats. ' + errText(error))); return; }
    list.innerHTML = '';
    if (!data || data.length === 0) {
      list.appendChild(note('No chats yet. Start one by typing a friend\u2019s username above.'));
      return;
    }
    data.forEach((c) => {
      const row = document.createElement('div');
      row.className = 'list-item';
      row.setAttribute('data-action', 'open-chat');
      row.dataset.conv = c.id;
      row.dataset.user = c.other_username;
      const ini = initials(c.other_username);
      const expired = Date.parse(c.access_until) <= Date.now();
      row.innerHTML =
        '<div class="avatar-wrap"><div class="avatar" style="background:linear-gradient(135deg,#A78BFA,#5B21B6)"></div></div>' +
        '<div class="li-body"><div class="li-title"></div><div class="li-sub tiny muted"></div></div>' +
        '<div class="li-meta tiny muted"></div>';
      row.querySelector('.avatar').textContent = ini;
      row.querySelector('.li-title').textContent = '@' + c.other_username;
      row.querySelector('.li-sub').textContent = c.last_preview || (expired ? 'Chat time ended' : 'No messages yet');
      const meta = row.querySelector('.li-meta');
      meta.textContent = (c.unread_count > 0 ? c.unread_count + ' new' : '') + (c.muted ? ' · muted' : '');
      list.appendChild(row);
    });
  }

  function note(text) {
    const d = document.createElement('div');
    d.className = 'pad tiny muted';
    d.textContent = text;
    return d;
  }

  async function startFromInput() {
    const input = $('startChatUser');
    const username = String((input && input.value) || '').trim().toLowerCase();
    if (!username) { toast('Type a username first'); return; }
    const { data, error } = await sb().rpc('start_conversation', { p_username: username });
    if (error) { toast(errText(error)); return; }
    input.value = '';
    openChat(data.id, username);
  }

  /* ------------------------------ Chat screen ---------------------------- */
  function openChat(convId, username) {
    closeChat();
    S.convId = convId;
    S.otherUsername = username || '';
    S.lastMessageId = 0;
    const scroll = $('chatScroll');
    if (scroll) scroll.innerHTML = '';
    setTitle(username);
    setComposer(false, 'Loading\u2026');
    show('screen-chat');
    loadState().then(loadMessages).then(() => {
      subscribe();
      markDelivered();
      startTick();
    });
  }

  function openFromAction(el) {
    if (!el.dataset.conv) return;
    openChat(el.dataset.conv, el.dataset.user);
  }

  function closeChat() {
    if (S.channel && sb()) { sb().removeChannel(S.channel); }
    S.channel = null;
    if (S.tickTimer) { clearInterval(S.tickTimer); S.tickTimer = null; }
  }

  function setTitle(username) {
    const t = document.querySelector('#screen-chat .bar-title .title');
    const s = document.querySelector('#screen-chat .bar-title .subtitle');
    const av = document.querySelector('#screen-chat .avatar');
    if (t) t.textContent = username ? '@' + username : 'Chat';
    if (s) { s.textContent = 'text only'; s.style.color = ''; }
    if (av) av.textContent = initials(username);
    const input = $('chatInput');
    if (input) input.placeholder = username ? 'Message @' + username : 'Message';
  }

  function setComposer(enabled, placeholder) {
    const input = $('chatInput');
    const send = $('chatSend');
    if (input) { input.disabled = !enabled; if (placeholder) input.placeholder = placeholder; }
    if (send) send.disabled = !enabled;
  }

  async function loadState() {
    const { data, error } = await sb().rpc('get_conversation_state', { p_conversation: S.convId });
    if (error) { toast(errText(error)); return; }
    S.serverOffsetMs = Date.parse(data.server_now) - Date.now();
    S.accessUntilMs = Date.parse(data.access_until);
    S.canChat = !!data.can_chat;
    S.muted = !!data.muted;
    if (data.other_username) setTitle(data.other_username);
    S.otherUsername = data.other_username || S.otherUsername;
    refreshTimerUi();
  }

  async function loadMessages() {
    const { data, error } = await sb().rpc('get_messages', { p_conversation: S.convId, p_before: null, p_limit: 50 });
    if (error) { toast(errText(error)); return; }
    const scroll = $('chatScroll');
    scroll.innerHTML = '';
    const rows = (data || []).slice().reverse(); // server returns newest first
    rows.forEach(appendBubble);
    if (rows.length) S.lastMessageId = rows[rows.length - 1].id;
    scroll.scrollTop = scroll.scrollHeight;
    if (rows.length) markRead(S.lastMessageId);
  }

  function appendBubble(m) {
    const scroll = $('chatScroll');
    const row = document.createElement('div');
    row.className = 'bubble-row ' + (m.sender_is_me ? 'me' : 'them');
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    if (m.kind === 'gif' || m.kind === 'sticker') {
      const img = document.createElement('img');
      img.src = m.media_url;              // Giphy URL only (checked by the database)
      img.alt = m.kind === 'gif' ? 'GIF' : 'Sticker';
      img.loading = 'lazy';
      img.style.cssText = 'max-width:200px;border-radius:12px;display:block;';
      bubble.appendChild(img);
    } else {
      bubble.textContent = m.body;        // text only, never HTML
    }
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = fmtTime(m.created_at) + (m.sender_is_me && m.delivered_at ? ' · delivered' : '');
    bubble.appendChild(time);
    row.appendChild(bubble);
    scroll.appendChild(row);
    scroll.scrollTop = scroll.scrollHeight;
  }

  async function markDelivered() {
    if (!S.convId) return;
    await sb().rpc('mark_delivered', { p_conversation: S.convId });
  }

  async function markRead(upto) {
    if (!S.convId || !upto) return;
    await sb().rpc('mark_read', { p_conversation: S.convId, p_upto: upto });
  }

  function subscribe() {
    const convId = S.convId;
    S.channel = sb().channel('conv-' + convId)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: 'conversation_id=eq.' + convId },
        async () => {
          if (S.convId !== convId) return;
          await loadMessages();
          markDelivered();
        })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'conversations', filter: 'id=eq.' + convId },
        () => { if (S.convId === convId) loadState(); })
      .subscribe();
  }

  async function send() {
    if (S.sending || !S.convId) return;
    const input = $('chatInput');
    const text = (input.value || '').trim();
    if (!text) return;
    if (!S.canChat) { toast('You cannot message this person.'); return; }
    if (serverNowMs() >= S.accessUntilMs) { toast(ERRORS.CHAT_TIME_EXPIRED); refreshTimerUi(); return; }
    S.sending = true;
    const clientId = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random();
    const { data, error } = await sb().rpc('send_message', { p_conversation: S.convId, p_client_message_id: clientId, p_body: text });
    S.sending = false;
    if (error) {
      // Keep the typed text so the user can edit it. Nothing is silently changed.
      toast(errText(error));
      if ((error.message || '').indexOf('CHAT_TIME_EXPIRED') !== -1) loadState();
      return;
    }
    if (!data || data.ok === false) {
      toast(ERRORS[data && data.error] || 'Message not sent.');
      return;
    }
    input.value = '';
    if (data.masked) toast('Some words were hidden by the safety filter.');
    await loadMessages();
    markDelivered();
  }

  /* ------------------------------ GIFs & stickers ------------------------ */
  const MEDIA = { kind: 'gif', timer: null, offset: 0, query: '', busy: false, end: false };

  function setMediaStatus(t) { const el = $('mediaStatus'); if (el) el.textContent = t || ''; }

  function openMedia(kind) {
    const panel = $('mediaPanel');
    if (!panel) return;
    MEDIA.kind = kind;
    panel.style.display = 'block';
    $('mediaTabGif').classList.toggle('active', kind === 'gif');
    $('mediaTabSticker').classList.toggle('active', kind === 'sticker');
    $('mediaQuery').placeholder = kind === 'gif' ? 'Search GIFs' : 'Search stickers';
    $('mediaQuery').focus();
    if (!MEDIA.query) { $('mediaGrid').innerHTML = ''; setMediaStatus('Type to search'); }
  }

  function closeMedia() {
    const panel = $('mediaPanel');
    if (panel) panel.style.display = 'none';
  }

  function searchMedia(reset) {
    const q = String($('mediaQuery').value || '').trim();
    if (!q) { $('mediaGrid').innerHTML = ''; setMediaStatus('Type to search'); MEDIA.query = ''; return; }
    if (reset) { MEDIA.offset = 0; MEDIA.end = false; $('mediaGrid').innerHTML = ''; }
    if (MEDIA.busy || MEDIA.end) return;
    MEDIA.busy = true;
    MEDIA.query = q;
    setMediaStatus('Searching\u2026');
    sb().functions.invoke('gif-search', { body: { q: q, type: MEDIA.kind === 'gif' ? 'gifs' : 'stickers', offset: MEDIA.offset } })
      .then(({ data, error }) => {
        MEDIA.busy = false;
        if (error || !data) { setMediaStatus('GIF search is not available right now. Try again later.'); return; }
        if (data.error) {
          setMediaStatus(data.error === 'QUERY_BLOCKED' ? 'This search was blocked by our safety filter.' : 'GIF search is not available right now.');
          return;
        }
        const items = data.items || [];
        if (items.length === 0 && MEDIA.offset === 0) { setMediaStatus('No results.'); return; }
        setMediaStatus('');
        items.forEach(renderMediaItem);
        MEDIA.offset = data.next || MEDIA.offset + items.length;
        if (items.length < 24) MEDIA.end = true;
      })
      .catch(() => { MEDIA.busy = false; setMediaStatus('GIF search is not available right now.'); });
  }

  function renderMediaItem(item) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'media-item';
    btn.style.cssText = 'padding:0;border:0;background:none;cursor:pointer;';
    const img = document.createElement('img');
    img.src = item.preview;
    img.alt = item.title || 'GIF';
    img.loading = 'lazy';
    img.style.cssText = 'width:100%;border-radius:10px;display:block;';
    btn.appendChild(img);
    btn.addEventListener('click', () => sendMedia(MEDIA.kind, item.url));
    $('mediaGrid').appendChild(btn);
  }

  async function sendMedia(kind, url) {
    if (!S.convId) return;
    if (!S.canChat || serverNowMs() >= S.accessUntilMs) { toast('Chat time is over or messaging is not allowed'); return; }
    const clientId = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random();
    const { data, error } = await sb().rpc('send_media_message', { p_conversation: S.convId, p_client_message_id: clientId, p_kind: kind, p_media_url: url });
    if (error) { toast(errText(error)); return; }
    if (!data || data.ok === false) { toast('Not sent.'); return; }
    closeMedia();
    await loadMessages();
    markDelivered();
  }

  /* ------------------------------ Timer ---------------------------------- */
  function startTick() {
    if (S.tickTimer) clearInterval(S.tickTimer);
    S.tickTimer = setInterval(refreshTimerUi, 1000);
    refreshTimerUi();
  }

  function refreshTimerUi() {
    const remaining = S.accessUntilMs - serverNowMs();
    const ended = remaining <= 0;
    const pill = $('chatTimerPill');
    if (pill) {
      pill.textContent = ended ? 'Time up' : '\u23F1 ' + fmtRemaining(remaining);
      pill.classList.toggle('warn', !ended && remaining <= 60000);
    }
    const label = $('chatTimerLabel');
    if (label) {
      label.textContent = ended ? 'Session ended' : fmtRemaining(remaining) + ' remaining';
      label.classList.toggle('warn', !ended && remaining <= 60000);
    }
    if (S.convId) {
      if (ended) setComposer(false, 'Chat time is over');
      else if (!S.canChat) setComposer(false, 'You cannot message this person');
      else setComposer(true, 'Message @' + (S.otherUsername || ''));
    }
    const pending = $('chatTimerNote');
    if (pending && ended) pending.textContent = 'Time is over. Extensions need a paid plan, which is not active yet.';
  }

  async function loadTimerScreen() {
    const plans = $('chatPlanList');
    if (!S.convId) {
      const l = $('chatTimerLabel');
      if (l) l.textContent = 'Open a chat to see its timer';
      if (plans) plans.innerHTML = '';
      return;
    }
    await loadState();
    if (!plans || !sb()) return;
    const { data, error } = await sb().rpc('list_chat_plans');
    plans.innerHTML = '';
    if (error) { plans.appendChild(note('Could not load plans. ' + errText(error))); return; }
    (data || []).forEach((p) => {
      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML = '<div class="row between"><div><div class="li-title" style="font-weight:800;"></div>' +
        '<div class="tiny text-2"></div></div><div class="tiny muted">Payments not active</div></div>';
      card.querySelector('.li-title').textContent = p.title;
      card.querySelector('.tiny.text-2').textContent = p.duration_minutes + ' min · ₹' + p.price_inr;
      plans.appendChild(card);
    });
  }

  /* ------------------------------ Menu actions --------------------------- */
  async function block() {
    if (!S.otherUsername) { toast('Open a chat first'); return; }
    const { error } = await sb().rpc('block_user', { p_username: S.otherUsername });
    if (error) { toast(errText(error)); return; }
    toast('@' + S.otherUsername + ' is blocked');
    closeChat();
    S.convId = null;
    setComposer(false, 'Blocked');
    show('screen-chats');
    loadList();
  }

  function report() {
    if (!S.otherUsername) { toast('Open a chat first'); return; }
    if (window.p2OpenReport) window.p2OpenReport(S.otherUsername);
    else toast('Report is not available right now');
  }

  /* ------------------------------ Wiring --------------------------------- */
  function onScreen(id) {
    if (id !== 'screen-chat' && S.convId && id !== 'screen-chat-timer') { closeChat(); S.convId = null; setComposer(false, 'Message'); }
    if (id === 'screen-chats') loadList();
    if (id === 'screen-chat-timer') loadTimerScreen();
  }

  function bind() {
    const send_ = $('chatSend');
    const input = $('chatInput');
    if (send_) send_.addEventListener('click', send);
    if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
    const mediaBtn = $('mediaBtn');
    if (mediaBtn) mediaBtn.addEventListener('click', () => { const p = $('mediaPanel'); if (p && p.style.display === 'block') closeMedia(); else openMedia('gif'); });
    const tabG = $('mediaTabGif'); if (tabG) tabG.addEventListener('click', () => { MEDIA.query = ''; openMedia('gif'); });
    const tabS = $('mediaTabSticker'); if (tabS) tabS.addEventListener('click', () => { MEDIA.query = ''; openMedia('sticker'); });
    const mClose = $('mediaClose'); if (mClose) mClose.addEventListener('click', closeMedia);
    const mq = $('mediaQuery');
    if (mq) {
      mq.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); searchMedia(true); } });
      let t = null;
      mq.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => searchMedia(true), 600); });
    }
    const startBtn = $('startChatBtn');
    if (startBtn) startBtn.addEventListener('click', startFromInput);
    const startInput = $('startChatUser');
    if (startInput) startInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); startFromInput(); } });
  }

  window.ccChat = { onScreen, openFromAction, block, report, loadList };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();
})();
