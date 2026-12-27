/* ============================================================================
   CHATCIRCLE — Phase 2 client
   Talks to Supabase (Auth + Postgres RPCs protected by Row Level Security).
   Security rules live in the database (supabase/migrations/...phase2_identity.sql).
   This file only improves the experience; it is never the security boundary.
   ========================================================================== */
(function () {
  'use strict';

  const cfg = window.CHATCIRCLE_CONFIG || {};
  const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabasePublishableKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });

  const INTERESTS = ['Music', 'Art', 'Books', 'Gaming', 'Movies', 'Sports', 'Cooking', 'Travel',
    'Study', 'Coding', 'Dance', 'Fitness', 'Nature', 'Photography', 'Languages', 'Chess'];
  const HOBBIES = ['Reading', 'Drawing', 'Cricket', 'Football', 'Yoga', 'Writing', 'Puzzles',
    'Cycling', 'Badminton', 'Singing', 'Gardening', 'Board games'];
  const LANGS = [['en', 'English'], ['hi', 'हिन्दी (Hindi)'], ['pa', 'ਪੰਜਾਬੀ (Punjabi)'], ['bn', 'বাংলা (Bengali)'],
    ['mr', 'मराठी (Marathi)'], ['ta', 'தமிழ் (Tamil)'], ['te', 'తెలుగు (Telugu)'], ['gu', 'ગુજરાતી (Gujarati)'],
    ['kn', 'ಕನ್ನಡ (Kannada)'], ['ml', 'മലയാളം (Malayalam)'], ['ur', 'اردو (Urdu)'], ['or', 'ଓଡ଼ିଆ (Odia)'],
    ['as', 'অসমীয়া (Assamese)'], ['es', 'Español'], ['ar', 'العربية'], ['fr', 'Français']];
  const CATEGORIES = [
    ['harassment', 'Harassment'], ['bullying', 'Bullying'], ['sexual_harassment', 'Sexual harassment'],
    ['inappropriate_language', 'Inappropriate language'], ['spam', 'Spam'], ['impersonation', 'Impersonation'],
    ['threats', 'Threats'], ['other_safety', 'Other safety concern']
  ];
  const USERNAME_RE = /^[a-z0-9_]{3,20}$/;

  const S = {
    email: '',
    age: null,            // '16-17' | '18+' (from private table, owner only)
    mode: 'create',       // 'create' (onboarding) | 'change' (settings)
    username: '',
    draft: null,          // profile collected during setup, saved on finish
    interests: new Set(),
    hobbies: new Set(),
    editInterests: new Set(),
    editHobbies: new Set(),
    profile: null,        // own profile from get_my_profile
    previewData: null,
    checkSeq: 0,
    resendUntil: 0,
    reportTarget: ''
  };

  /* ------------------------------ helpers ------------------------------- */
  const $ = (id) => document.getElementById(id);
  const show = (id, opts) => window.chatcircle.showScreen(id, opts || {});
  const toast = (m) => window.chatcircle.toast(m);

  function setMsg(id, text, bad) {
    const el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.style.color = bad ? 'var(--accent)' : 'var(--text-2)';
  }

  // Plain-language messages for known database / auth errors. Unknown errors
  // get a generic message so internals are never shown to users.
  function errMsg(e) {
    const m = (e && (e.message || e.msg || e.error_description)) || '';
    const map = [
      ['UNDER_16', 'chatcircle is for people aged 16 and over, so we can\u2019t create an account for you.'],
      ['AGE_ALREADY_VERIFIED', 'Your age has already been recorded and can\u2019t be changed here.'],
      ['INVALID_DATE', 'Please enter a real date of birth.'],
      ['USERNAME_INVALID', 'Use 3\u201320 letters, numbers or underscores. Don\u2019t start or end with an underscore.'],
      ['USERNAME_RESERVED', 'That username isn\u2019t available. Please choose another.'],
      ['USERNAME_TAKEN', 'That username is already taken.'],
      ['USERNAME_CHANGE_LIMIT', 'You can change your username once every 30 days.'],
      ['PROFILE_EXISTS', 'Your profile already exists.'],
      ['AGE_REQUIRED', 'Please confirm your age first.'],
      ['USER_NOT_FOUND', 'No user found with that username.'],
      ['CANNOT_BLOCK_SELF', 'You can\u2019t block yourself.'],
      ['CANNOT_REPORT_SELF', 'You can\u2019t report yourself.'],
      ['INVALID_CATEGORY', 'Please choose a report reason.'],
      ['REQUEST_NOT_POSSIBLE', 'This request can\u2019t be sent.'],
      ['MINOR_DISCOVERY_NOT_ALLOWED', 'Accounts aged 16\u201317 can\u2019t be discovered by username.'],
      ['MINOR_MESSAGING_RESTRICTED', 'Accounts aged 16\u201317 can only receive messages from friends.'],
      ['MINOR_SHARING_RESTRICTED', 'Online status and activity can\u2019t be shown for accounts aged 16\u201317.'],
      ['NOT_AUTHENTICATED', 'Please sign in again.']
    ];
    for (const [code, text] of map) if (m.indexOf(code) !== -1) return text;
    if (e && (e.status === 429 || /rate|too many|over_email|over_request/i.test(m + ' ' + (e.code || '')))) {
      return 'Too many attempts. Please wait a few minutes and try again.';
    }
    return 'Something went wrong. Please try again.';
  }

  function sanitizeUsername(v) {
    return String(v || '').trim().replace(/^@/, '').toLowerCase();
  }

  function initialsFor(name) {
    const clean = String(name || '').replace(/[^a-zA-Z0-9]/g, '');
    return (clean.slice(0, 2) || '@').toUpperCase();
  }

  // Built-in avatar: gradient + initials. No photo upload exists anywhere in ChatCircle.
  function paintAvatar(el, username) {
    if (!el) return;
    el.textContent = initialsFor(username);
    el.style.background = 'linear-gradient(135deg, #A78BFA, #5B21B6)';
  }

  function chipEl(label, selected, onClick, disabled) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip' + (selected ? ' active' : '');
    b.textContent = label;
    b.setAttribute('aria-pressed', selected ? 'true' : 'false');
    if (disabled) b.disabled = true;
    b.addEventListener('click', onClick);
    return b;
  }

  function renderChips(containerId, list, set, max, countId) {
    const box = $(containerId);
    box.textContent = '';
    list.forEach((label) => {
      box.appendChild(chipEl(label, set.has(label), () => {
        if (set.has(label)) set.delete(label);
        else if (set.size < max) set.add(label);
        else { toast('You can choose up to ' + max + '.'); return; }
        renderChips(containerId, list, set, max, countId);
      }));
    });
    if (countId) $(countId).textContent = set.size + '/' + max;
  }

  function fillLangSelect(id, current) {
    const sel = $(id);
    sel.textContent = '';
    LANGS.forEach(([code, label]) => {
      const o = document.createElement('option');
      o.value = code; o.textContent = label;
      if (code === current) o.selected = true;
      sel.appendChild(o);
    });
  }

  /* ------------------------------ routing ------------------------------- */
  async function currentSession() {
    const { data } = await sb.auth.getSession();
    return data && data.session ? data.session : null;
  }

  // Decide the next screen from real server state after sign-in or on app start.
  async function route() {
    const session = await currentSession();
    if (!session) { show('p2-login', { noPush: true }); return; }

    const { data: profile, error: pErr } = await sb.rpc('get_my_profile');
    if (pErr) { toast(errMsg(pErr)); show('p2-login', { noPush: true }); return; }
    if (profile) {
      S.profile = profile;
      show('screen-home', { noPush: true });
      return;
    }

    // No profile yet: check whether the private age record exists (owner-only RLS).
    const { data: ap, error: aErr } = await sb.from('account_private').select('age_category').maybeSingle();
    if (aErr) { toast(errMsg(aErr)); return; }
    if (!ap) { S.age = null; show('p2-age', { noPush: true }); return; }
    S.age = ap.age_category;
    S.mode = 'create';
    openUsernameScreen();
  }

  function startAuth() { route(); }

  function onScreen(id) {
    if (id === 'screen-profile') refreshProfile();
  }

  /* ------------------------------ sign in ------------------------------- */
  async function sendCode() {
    const email = String($('p2Email').value || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) {
      setMsg('p2LoginMsg', 'Please enter a valid email address.', true);
      return;
    }
    if (Date.now() < S.resendUntil) {
      setMsg('p2LoginMsg', 'Please wait a moment before requesting another code.', true);
      return;
    }
    setMsg('p2LoginMsg', 'Sending…');
    // shouldCreateUser: true makes the reply identical for new and existing emails,
    // so the app never reveals whether an email already has an account.
    const { error } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: true } });
    if (error) { setMsg('p2LoginMsg', errMsg(error), true); return; }
    S.email = email;
    S.resendUntil = Date.now() + 60000;
    setMsg('p2LoginMsg', '');
    $('p2OtpSub').textContent = 'If this email can receive chatcircle codes, an 8-digit code is on its way.';
    setMsg('p2OtpMsg', '');
    $('p2Code').value = '';
    show('p2-otp');
  }

  async function verifyCode() {
    const token = String($('p2Code').value || '').replace(/\s/g, '');
    if (!/^[0-9]{6,8}$/.test(token)) { setMsg('p2OtpMsg', 'Enter the code from your email.', true); return; }
    if (!S.email) { show('p2-login'); return; }
    setMsg('p2OtpMsg', 'Checking…');
    const { error } = await sb.auth.verifyOtp({ email: S.email, token, type: 'email' });
    if (error) {
      setMsg('p2OtpMsg', 'That code isn\u2019t valid or has expired. Check it or request a new one.', true);
      return;
    }
    setMsg('p2OtpMsg', '');
    S.email = '';
    await route();
  }

  async function resendCode() {
    if (!S.email) { show('p2-login'); return; }
    if (Date.now() < S.resendUntil) {
      setMsg('p2OtpMsg', 'Please wait a minute before requesting another code.', true);
      return;
    }
    const { error } = await sb.auth.signInWithOtp({ email: S.email, options: { shouldCreateUser: true } });
    if (error) { setMsg('p2OtpMsg', errMsg(error), true); return; }
    S.resendUntil = Date.now() + 60000;
    setMsg('p2OtpMsg', 'A new code has been requested.');
  }

  /* -------------------------------- age ---------------------------------- */
  async function submitAge() {
    const d = parseInt($('p2Day').value, 10);
    const m = parseInt($('p2Month').value, 10);
    const y = parseInt($('p2Year').value, 10);
    if (!d || !m || !y || d < 1 || d > 31 || m < 1 || m > 12 || y < 1900) {
      setMsg('p2AgeMsg', 'Please enter a valid date of birth.', true);
      return;
    }
    const iso = y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    setMsg('p2AgeMsg', 'Checking…');
    const { data, error } = await sb.rpc('verify_age', { p_dob: iso });
    if (error) {
      if (String(error.message).indexOf('UNDER_16') !== -1) {
        // Under 16: end the session and show the dedicated screen. No profile is created.
        await sb.auth.signOut();
        S.profile = null;
        show('p2-under16', { noPush: true });
        return;
      }
      setMsg('p2AgeMsg', errMsg(error), true);
      return;
    }
    S.age = data;
    setMsg('p2AgeMsg', '');
    S.mode = 'create';
    openUsernameScreen();
  }

  /* ------------------------------ username ------------------------------- */
  function openUsernameScreen() {
    const change = S.mode === 'change';
    $('p2UserTitle').textContent = change ? 'Change username' : 'Choose your username';
    $('p2UserSub').textContent = change ? 'Once every 30 days' : 'Step 2 of 5';
    $('p2UserBtn').textContent = change ? 'Save new username' : 'Check and continue';
    $('p2Username').value = change ? '' : (S.username || '');
    setMsg('p2UserStatus', '');
    show('p2-username');
    if ($('p2Username').value) checkUsername();
  }

  async function checkUsername() {
    const seq = ++S.checkSeq;
    const v = sanitizeUsername($('p2Username').value);
    if (!v) { setMsg('p2UserStatus', ''); return false; }
    if (!USERNAME_RE.test(v)) {
      setMsg('p2UserStatus', 'Use 3\u201320 letters, numbers or underscores.', true);
      return false;
    }
    setMsg('p2UserStatus', 'Checking availability…');
    const { data, error } = await sb.rpc('username_available', { p_username: v });
    if (seq !== S.checkSeq) return false; // a newer check replaced this one
    if (error) { setMsg('p2UserStatus', errMsg(error), true); return false; }
    if (data) { setMsg('p2UserStatus', '@' + v + ' is available \u2713'); return true; }
    setMsg('p2UserStatus', '@' + v + ' is already taken. Try another.', true);
    return false;
  }

  async function usernameContinue() {
    const v = sanitizeUsername($('p2Username').value);
    if (!USERNAME_RE.test(v)) { setMsg('p2UserStatus', 'Use 3\u201320 letters, numbers or underscores.', true); return; }

    if (S.mode === 'change') {
      const { error } = await sb.rpc('change_username', { p_username: v });
      if (error) { setMsg('p2UserStatus', errMsg(error), true); return; }
      toast('Username changed to @' + v);
      await refreshProfile();
      show('p2-account');
      return;
    }

    // Create mode: availability is re-checked on the server when the profile is saved.
    if (!(await checkUsername())) return;
    S.username = v;
    S.draft = S.draft || { display: '', bio: '', lang: 'en', interests: [], hobbies: [] };
    S.draft.username = v;
    paintAvatar($('p2-details').querySelector('[data-p2="avatar"]'), v);
    $('p2Display').value = S.draft.display || '';
    $('p2Bio').value = S.draft.bio || '';
    $('p2BioCount').textContent = ($('p2Bio').value || '').length;
    fillLangSelect('p2Lang', S.draft.lang || 'en');
    show('p2-details');
  }

  /* ------------------------------ details -------------------------------- */
  function detailsContinue() {
    const display = String($('p2Display').value || '').trim();
    const bio = String($('p2Bio').value || '').trim();
    if (display.length > 40 || bio.length > 160) { toast('Please shorten your name or bio.'); return; }
    S.draft.display = display;
    S.draft.bio = bio;
    S.draft.lang = $('p2Lang').value || 'en';
    S.interests = new Set(S.draft.interests);
    S.hobbies = new Set(S.draft.hobbies);
    renderChips('p2InterestChips', INTERESTS, S.interests, 15, 'p2IntCount');
    renderChips('p2HobbyChips', HOBBIES, S.hobbies, 15, 'p2HobCount');
    show('p2-interests');
  }

  function interestsContinue() {
    S.draft.interests = Array.from(S.interests);
    S.draft.hobbies = Array.from(S.hobbies);
    openPrivacy('setup');
  }

  /* ------------------------------ privacy -------------------------------- */
  // Defaults are protective. Ages 16–17 get locked controls that match the database rules.
  function openPrivacy(mode) {
    const minor = S.age === '16-17';
    const p = mode === 'setup'
      ? { who: 'friends', discover: false, requests: false, online: false, activity: false }
      : {
          who: S.profile.who_can_message, discover: !!S.profile.discoverable_by_username,
          requests: !!S.profile.accept_friend_requests, online: !!S.profile.show_online_status,
          activity: !!S.profile.show_activity
        };
    $('p2PrivSub').textContent = mode === 'setup' ? 'Step 5 of 5' : 'Your settings';
    $('p2PrivBtn').textContent = mode === 'setup' ? 'Finish setup' : 'Save privacy settings';
    $('p2PrivBtn').dataset.p2Action = mode === 'setup' ? 'finish-setup' : 'save-privacy';
    $('p2PrivMinorNote').style.display = minor ? 'flex' : 'none';

    const who = $('p2WhoMsg');
    who.value = p.who;
    who.querySelector('option[value="everyone"]').disabled = minor;
    if (minor && p.who === 'everyone') who.value = 'friends';

    $('p2Discover').checked = minor ? false : p.discover;
    $('p2Discover').disabled = minor;
    $('p2Requests').checked = p.requests;
    $('p2Online').checked = minor ? false : p.online;
    $('p2Online').disabled = minor;
    $('p2Activity').checked = minor ? false : p.activity;
    $('p2Activity').disabled = minor;
    show('p2-privacy');
  }

  function readPrivacy() {
    return {
      who: $('p2WhoMsg').value,
      discover: $('p2Discover').checked,
      requests: $('p2Requests').checked,
      online: $('p2Online').checked,
      activity: $('p2Activity').checked
    };
  }

  async function finishSetup() {
    const d = S.draft;
    if (!d || !d.username) { show('p2-username'); return; }
    const { error: e1 } = await sb.rpc('create_profile', {
      p_username: d.username, p_display_name: d.display || null, p_bio: d.bio || null,
      p_interests: d.interests || [], p_hobbies: d.hobbies || [], p_app_language: d.lang || 'en'
    });
    if (e1) { toast(errMsg(e1)); if (String(e1.message).indexOf('USERNAME') !== -1) show('p2-username'); return; }
    const p = readPrivacy();
    const { error: e2 } = await sb.rpc('update_privacy', {
      p_who_can_message: p.who, p_discoverable: p.discover, p_accept_friend_requests: p.requests,
      p_show_online_status: p.online, p_show_activity: p.activity
    });
    if (e2) { toast(errMsg(e2)); return; }
    S.draft = null;
    S.username = '';
    await refreshProfile();
    toast('Welcome to chatcircle!');
    show('screen-home');
  }

  async function savePrivacy() {
    const p = readPrivacy();
    const { error } = await sb.rpc('update_privacy', {
      p_who_can_message: p.who, p_discoverable: p.discover, p_accept_friend_requests: p.requests,
      p_show_online_status: p.online, p_show_activity: p.activity
    });
    if (error) { toast(errMsg(error)); return; }
    await refreshProfile();
    toast('Privacy settings saved');
    window.chatcircle.back();
  }

  /* ------------------------------ profile -------------------------------- */
  async function loadOwnProfile() {
    const { data, error } = await sb.rpc('get_my_profile');
    if (error) { toast(errMsg(error)); return null; }
    S.profile = data;
    if (data) S.age = data.age_category;
    return data;
  }

  // Rendering uses textContent only, so user-provided text can never run as HTML.
  async function refreshProfile() {
    const p = await loadOwnProfile();
    if (!p) return;
    document.querySelectorAll('[data-p2="username"]').forEach((el) => { el.textContent = '@' + p.username; });
    document.querySelectorAll('[data-p2="display"]').forEach((el) => { el.textContent = p.display_name || 'Add a display name'; });
    document.querySelectorAll('[data-p2="avatar2"]').forEach((el) => paintAvatar(el, p.username));
    const tags = document.querySelector('[data-p2="tags"]');
    if (tags) {
      tags.textContent = '';
      (p.interests || []).slice(0, 4).forEach((t) => {
        const s = document.createElement('span'); s.className = 'tag'; s.textContent = t; tags.appendChild(s);
      });
    }
  }

  function renderPublic(v, preview) {
    paintAvatar($('p2PubAvatar'), v.username);
    $('p2PubUser').textContent = '@' + v.username;
    $('p2PubName').textContent = v.display_name || '';
    $('p2PubJoined').textContent = v.joined ? 'Joined ' + v.joined : '';
    $('p2PubBio').textContent = v.bio || 'No bio yet.';
    const fill = (id, arr) => {
      const box = $(id); box.textContent = '';
      (arr || []).forEach((t) => {
        const s = document.createElement('span'); s.className = 'chip'; s.textContent = t; box.appendChild(s);
      });
      if (!(arr || []).length) { const s = document.createElement('span'); s.className = 'tiny muted'; s.textContent = 'None added'; box.appendChild(s); }
    };
    fill('p2PubInterests', v.interests);
    fill('p2PubHobbies', v.hobbies);
    $('p2PubBanner').style.display = preview ? 'flex' : 'none';
    $('p2PubSub').textContent = preview ? 'Preview' : 'As others see it';
    const actions = $('p2PubActions');
    actions.textContent = '';
    if (preview) {
      const back = document.createElement('button');
      back.className = 'btn btn-ghost'; back.textContent = 'Back to editing';
      back.dataset.p2Action = 'pub-back-edit';
      const save = document.createElement('button');
      save.className = 'btn btn-primary'; save.style.marginTop = '10px'; save.textContent = 'Save these changes';
      save.dataset.p2Action = 'save-profile';
      actions.appendChild(back); actions.appendChild(save);
    }
  }

  async function openPublic() {
    const p = await loadOwnProfile();
    if (!p) return;
    const { data, error } = await sb.rpc('get_public_profile', { p_username: p.username });
    if (error) { toast(errMsg(error)); return; }
    const row = (data && data[0]) || { username: p.username, display_name: p.display_name, bio: p.bio, interests: p.interests, hobbies: p.hobbies, joined: p.joined };
    renderPublic(row, false);
    show('p2-public');
  }

  function openEdit() {
    const p = S.profile;
    if (!p) { toast('Profile not loaded yet'); return; }
    $('p2EditUser').textContent = '@' + p.username;
    $('p2EditDisplay').value = p.display_name || '';
    $('p2EditBio').value = p.bio || '';
    fillLangSelect('p2EditLang', p.app_language || 'en');
    S.editInterests = new Set(p.interests || []);
    S.editHobbies = new Set(p.hobbies || []);
    renderChips('p2EditInterests', INTERESTS, S.editInterests, 15);
    renderChips('p2EditHobbies', HOBBIES, S.editHobbies, 15);
    show('p2-edit');
  }

  function editDraft() {
    return {
      username: S.profile.username,
      display_name: String($('p2EditDisplay').value || '').trim(),
      bio: String($('p2EditBio').value || '').trim(),
      app_language: $('p2EditLang').value || 'en',
      interests: Array.from(S.editInterests),
      hobbies: Array.from(S.editHobbies),
      joined: S.profile.joined
    };
  }

  function editPreview() {
    const d = editDraft();
    if (d.display_name.length > 40 || d.bio.length > 160) { toast('Please shorten your name or bio.'); return; }
    S.previewData = d;
    renderPublic({ username: d.username, display_name: d.display_name, bio: d.bio, interests: d.interests, hobbies: d.hobbies, joined: d.joined }, true);
    show('p2-public');
  }

  async function saveProfile() {
    const d = S.previewData && $('p2-public').classList.contains('active') ? S.previewData : editDraft();
    if (d.display_name.length > 40 || d.bio.length > 160) { toast('Please shorten your name or bio.'); return; }
    const { error } = await sb.rpc('update_profile', {
      p_display_name: d.display_name || null, p_bio: d.bio || null, p_interests: d.interests,
      p_hobbies: d.hobbies, p_app_language: d.app_language
    });
    if (error) { toast(errMsg(error)); return; }
    S.previewData = null;
    await refreshProfile();
    toast('Profile saved');
    show('p2-account');
  }

  /* ------------------------------ blocking ------------------------------- */
  async function loadBlocked() {
    const list = $('p2BlockedList');
    list.textContent = '';
    const { data, error } = await sb.rpc('list_blocked_users');
    if (error) { setMsg('p2BlockMsg', errMsg(error), true); return; }
    if (!data || !data.length) {
      const e = document.createElement('div'); e.className = 'empty';
      e.textContent = 'You haven\u2019t blocked anyone.';
      list.appendChild(e);
      return;
    }
    data.forEach((row) => {
      const item = document.createElement('div');
      item.className = 'list-item';
      const avatar = document.createElement('div'); avatar.className = 'avatar sm';
      avatar.textContent = initialsFor(row.username);
      const body = document.createElement('div'); body.className = 'li-body';
      const t = document.createElement('div'); t.className = 'li-title'; t.textContent = '@' + row.username;
      const s = document.createElement('div'); s.className = 'li-sub';
      s.textContent = 'Blocked ' + new Date(row.blocked_since).toLocaleDateString();
      body.appendChild(t); body.appendChild(s);
      const btn = document.createElement('button');
      btn.className = 'btn tiny btn-outline'; btn.textContent = 'Unblock';
      btn.addEventListener('click', async () => {
        const { error: uErr } = await sb.rpc('unblock_user', { p_username: row.username });
        if (uErr) { toast(errMsg(uErr)); return; }
        toast('@' + row.username + ' unblocked');
        loadBlocked();
      });
      item.appendChild(avatar); item.appendChild(body); item.appendChild(btn);
      list.appendChild(item);
    });
  }

  async function blockFromInput() {
    const v = sanitizeUsername($('p2BlockInput').value);
    if (!USERNAME_RE.test(v)) { setMsg('p2BlockMsg', 'Enter a valid username.', true); return; }
    const { error } = await sb.rpc('block_user', { p_username: v });
    if (error) { setMsg('p2BlockMsg', errMsg(error), true); return; }
    $('p2BlockInput').value = '';
    setMsg('p2BlockMsg', '@' + v + ' is blocked.');
    loadBlocked();
  }

  /* ------------------------------ reporting ------------------------------ */
  let selectedCat = '';
  function openReport(target) {
    selectedCat = '';
    $('p2ReportUser').value = target || '';
    $('p2ReportDetails').value = '';
    $('p2ReportBlock').checked = true;
    $('p2ReportForm').style.display = 'block';
    $('p2ReportDone').style.display = 'none';
    setMsg('p2ReportMsg', '');
    const list = $('p2ReportCats');
    list.textContent = '';
    CATEGORIES.forEach(([key, label]) => {
      const item = document.createElement('div');
      item.className = 'list-item';
      item.setAttribute('role', 'radio');
      item.setAttribute('aria-checked', 'false');
      const body = document.createElement('div'); body.className = 'li-body';
      const t = document.createElement('div'); t.className = 'li-title'; t.textContent = label;
      body.appendChild(t);
      const mark = document.createElement('span'); mark.className = 'li-trail'; mark.textContent = '\u25CB';
      item.appendChild(body); item.appendChild(mark);
      item.addEventListener('click', () => {
        selectedCat = key;
        list.querySelectorAll('.list-item').forEach((el) => {
          el.setAttribute('aria-checked', 'false');
          el.querySelector('.li-trail').textContent = '\u25CB';
        });
        item.setAttribute('aria-checked', 'true');
        mark.textContent = '\u25CF';
      });
      list.appendChild(item);
    });
    show('p2-report');
  }

  async function submitReport() {
    const target = sanitizeUsername($('p2ReportUser').value);
    if (!USERNAME_RE.test(target)) { setMsg('p2ReportMsg', 'Enter the username you want to report.', true); return; }
    if (!selectedCat) { setMsg('p2ReportMsg', 'Choose a reason.', true); return; }
    const details = String($('p2ReportDetails').value || '').trim().slice(0, 500);
    const { error } = await sb.rpc('submit_report', { p_username: target, p_category: selectedCat, p_details: details || null });
    if (error) { setMsg('p2ReportMsg', errMsg(error), true); return; }
    if ($('p2ReportBlock').checked) {
      const { error: bErr } = await sb.rpc('block_user', { p_username: target });
      if (bErr) toast(errMsg(bErr));
    }
    $('p2ReportForm').style.display = 'none';
    $('p2ReportDone').style.display = 'block';
  }

  /* ------------------------------ account -------------------------------- */
  async function logout() {
    await sb.auth.signOut();
    S.profile = null; S.draft = null; S.previewData = null; S.age = null;
    show('p2-login', { noPush: true });
    toast('You are signed out');
  }

  async function signOutOthers() {
    const { error } = await sb.auth.signOut({ scope: 'others' });
    if (error) { toast(errMsg(error)); return; }
    toast('Other devices have been signed out');
  }

  async function requestDeletion() {
    if ($('p2DeleteConfirm').value !== 'DELETE') { setMsg('p2DeleteMsg', 'Type DELETE to confirm.', true); return; }
    const { data, error } = await sb.rpc('request_account_deletion');
    if (error) { setMsg('p2DeleteMsg', errMsg(error), true); return; }
    const when = data ? new Date(data).toLocaleDateString() : 'in 30 days';
    setMsg('p2DeleteMsg', 'Deletion requested. It is scheduled for ' + when + '. Automatic deletion is not built yet, so your data is not removed yet.');
    $('p2DeleteBtn').disabled = true;
  }

  /* ------------------------------ google --------------------------------- */
  // Google sign-in only (email code and email link sign-in are not used).
  // The Supabase session is read from the redirect back to this site.
  async function googleSignIn() {
    setMsg('p2LoginMsg', 'Opening Google…');
    const { error } = await sb.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: window.location.origin + window.location.pathname }
    });
    if (error) setMsg('p2LoginMsg', errMsg(error), true);
  }

  /* ------------------------------ actions -------------------------------- */
  const ACTIONS = {
    'google-sign-in': googleSignIn,
    'send-code': sendCode,
    'verify-code': verifyCode,
    'resend-code': resendCode,
    'submit-age': submitAge,
    'username-continue': usernameContinue,
    'suggest-username': (el) => { $('p2Username').value = el.textContent.replace('@', ''); checkUsername(); },
    'details-continue': detailsContinue,
    'interests-continue': interestsContinue,
    'finish-setup': finishSetup,
    'save-privacy': savePrivacy,
    'open-public': openPublic,
    'pub-back-edit': () => show('p2-edit'),
    'edit-preview': editPreview,
    'save-profile': saveProfile,
    'go-change-username': () => { S.mode = 'change'; openUsernameScreen(); },
    'block-user': blockFromInput,
    'report-submit': submitReport,
    'signout-others': signOutOthers,
    'open-logout': () => window.chatcircle.openSheet('p2LogoutSheet'),
    'logout-confirm': () => { window.chatcircle.closeSheet(); logout(); },
    'delete-request': requestDeletion,
    'sign-out-now': () => show('p2-login', { noPush: true }),
    'test-sign-in': testSignIn
  };

  // Dev-only test sign-in. Active only when config.devTestSignIn is true (never in shipped builds).
  async function testSignIn() {
    if (!cfg.devTestSignIn) return;
    const email = String($('p2TestEmail').value || '').trim();
    const password = String($('p2TestPass').value || '');
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) { setMsg('p2LoginMsg', 'Test sign-in failed.', true); return; }
    await route();
  }

  // Field-level listeners that don't need a button.
  function wireInputs() {
    $('p2Username').addEventListener('input', () => {
      clearTimeout(S._t);
      S._t = setTimeout(checkUsername, 400);
    });
    $('p2Bio').addEventListener('input', () => { $('p2BioCount').textContent = $('p2Bio').value.length; });
    $('p2DeleteConfirm').addEventListener('input', () => {
      $('p2DeleteBtn').disabled = $('p2DeleteConfirm').value !== 'DELETE';
    });
    $('p2Code').addEventListener('input', () => { $('p2Code').value = $('p2Code').value.replace(/\D/g, ''); });
    ['p2Day', 'p2Month', 'p2Year'].forEach((id) => {
      $(id).addEventListener('input', () => { $(id).value = $(id).value.replace(/\D/g, ''); });
    });
    $('p2Code').addEventListener('keydown', (e) => { if (e.key === 'Enter') verifyCode(); });
    $('p2Username').addEventListener('keydown', (e) => { if (e.key === 'Enter') usernameContinue(); });
    $('p2BlockInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') blockFromInput(); });
  }

  // Open the report screen with a target when reached from a profile or chat.
  window.p2OpenReport = openReport;

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-p2-action]');
    if (!el || el.disabled) return;
    const fn = ACTIONS[el.dataset.p2Action];
    if (fn) {
      Promise.resolve(fn(el)).catch(() => toast('Something went wrong. Please try again.'));
    }
  });

  document.addEventListener('DOMContentLoaded', () => {
    if (cfg.devTestSignIn) { const f = $('p2TestBox'); if (f) f.style.display = 'block'; }
    renderChips('p2EditInterests', INTERESTS, new Set(), 15);
    wireInputs();
    // Keep the auth state in sync if the session is refreshed or removed elsewhere.
    sb.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') { S.profile = null; }
    });
  });

  // Expose the small surface app.js needs.
  window.cc2 = { startAuth, onScreen, refreshProfile, openReport };
  window.cc2sb = sb; // shared Supabase client for chat.js (same session)
})();
