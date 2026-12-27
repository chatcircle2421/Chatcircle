-- ChatCircle Phase 3: real-time one-to-one text messaging, 15-minute free chat,
-- server-side timer and entitlements, server-side moderation, read state.
-- Builds on Phase 2 tables (profiles, account_private, blocks, friend_requests, reports, audit_logs).
-- Clients never write these tables directly; all writes go through SECURITY DEFINER RPCs.

-- ---------------------------------------------------------------------------
-- 1. Friend requests: recipient can accept or decline (needed for chat requests)
-- ---------------------------------------------------------------------------
create or replace function public.respond_friend_request(p_request bigint, p_accept boolean)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare me uuid := auth.uid(); fr public.friend_requests%rowtype;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  select * into fr from public.friend_requests where id = p_request and recipient_id = me;
  if not found or fr.status <> 'pending' then raise exception 'REQUEST_NOT_POSSIBLE'; end if;
  if exists (select 1 from public.blocks b where (b.blocker_id = me and b.blocked_id = fr.sender_id)
             or (b.blocker_id = fr.sender_id and b.blocked_id = me)) then
    raise exception 'REQUEST_NOT_POSSIBLE';
  end if;
  update public.friend_requests set status = case when p_accept then 'accepted' else 'declined' end where id = fr.id;
  perform public.audit_event(case when p_accept then 'friend_request_accepted' else 'friend_request_declined' end, fr.sender_id, '{}'::jsonb);
end $$;

-- ---------------------------------------------------------------------------
-- 2. Chat plans (configurable pricing; never hardcoded in the app)
-- ---------------------------------------------------------------------------
create table if not exists public.chat_plans (
  code text primary key,
  title text not null,
  price_inr integer not null check (price_inr > 0),
  duration_minutes integer not null check (duration_minutes > 0),
  active boolean not null default true,
  sort_order integer not null default 0
);
insert into public.chat_plans (code, title, price_inr, duration_minutes, active, sort_order) values
  ('extend_1h',  '1-hour extension',  9,   60,    true, 1),
  ('extend_20h', '20-hour extension', 90,  1200,  true, 2),
  ('extend_1m',  '1-month extension', 999, 43200, true, 3)
on conflict (code) do nothing;

-- ---------------------------------------------------------------------------
-- 3. Conversations, members, messages
-- ---------------------------------------------------------------------------
create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  user_low uuid not null references auth.users(id) on delete cascade,
  user_high uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  free_ends_at timestamptz not null,           -- server-set: created_at + 15 minutes
  paid_until timestamptz,                      -- server-set only, by verified payment
  last_message_id bigint,
  last_message_at timestamptz,
  last_preview text,
  constraint conversations_order check (user_low < user_high),
  constraint conversations_pair_unique unique (user_low, user_high)
);

create table if not exists public.conversation_members (
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  last_read_message_id bigint not null default 0,
  muted boolean not null default false,
  primary key (conversation_id, user_id)
);

create table if not exists public.messages (
  id bigint generated always as identity primary key,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  sender_id uuid not null references auth.users(id) on delete cascade,
  client_message_id uuid not null,
  body text not null check (char_length(body) between 1 and 1000),   -- stored AFTER moderation masking
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  constraint messages_dedupe unique (sender_id, client_message_id)
);
create index if not exists messages_conv_idx on public.messages (conversation_id, id desc);

-- ---------------------------------------------------------------------------
-- 4. Entitlements, payments (server-only), moderation (server-only), message reports
-- ---------------------------------------------------------------------------
create table if not exists public.payment_events (
  id bigint generated always as identity primary key,
  provider text not null,
  provider_payment_id text not null,
  plan_code text not null references public.chat_plans(code),
  conversation_id uuid references public.conversations(id) on delete set null,
  user_id uuid references auth.users(id) on delete set null,
  status text not null check (status in ('verified')),
  created_at timestamptz not null default now(),
  constraint payment_events_unique unique (provider, provider_payment_id)
);

create table if not exists public.moderation_terms (
  id bigint generated always as identity primary key,
  pattern text not null,                 -- POSIX regex on normalized lowercase text
  category text not null,
  severity text not null check (severity in ('mask', 'high')),
  active boolean not null default true
);

create table if not exists public.moderation_events (
  id bigint generated always as identity primary key,
  conversation_id uuid references public.conversations(id) on delete cascade,
  sender_id uuid references auth.users(id) on delete cascade,
  category text not null,
  severity text not null,
  action text not null check (action in ('masked', 'blocked')),
  original_text text not null,           -- server-only; never readable by clients
  created_at timestamptz not null default now()
);
create index if not exists moderation_events_sender_idx on public.moderation_events (sender_id, created_at desc);

create table if not exists public.message_reports (
  id bigint generated always as identity primary key,
  reporter_id uuid not null references auth.users(id) on delete cascade,
  message_id bigint not null references public.messages(id) on delete cascade,
  reported_id uuid not null references auth.users(id) on delete cascade,
  category text not null check (category in ('harassment','bullying','sexual_harassment','inappropriate_language','spam','impersonation','threats','other_safety')),
  details text,
  status text not null default 'submitted' check (status = 'submitted'),
  created_at timestamptz not null default now()
);

-- Moderation patterns. Matching runs on a normalized copy (lowercase, leetspeak mapped,
-- length-preserving) so simple substitutions like "f@ck" or "b1tch" are caught.
-- Patterns use only non-capturing groups and word boundaries (\m, \M) so normal words are not masked.
insert into public.moderation_terms (pattern, category, severity) values
  ('\mf+[\s._*-]*u+[\s._*-]*c+[\s._*-]*k+\w*', 'inappropriate_language', 'mask'),
  ('\ms+[\s._*-]*h+[\s._*-]*i+[\s._*-]*t+\w*', 'inappropriate_language', 'mask'),
  ('\mb+[\s._*-]*i+[\s._*-]*t+[\s._*-]*c+[\s._*-]*h+\w*', 'inappropriate_language', 'mask'),
  ('\ma+[\s._*-]*s+[\s._*-]*s+\M', 'inappropriate_language', 'mask'),
  ('\mm+[\s._*-]*a+[\s._*-]*d+[\s._*-]*a+[\s._*-]*r+[\s._*-]*c+[\s._*-]*h+[\s._*-]*o+[\s._*-]*d+\w*', 'inappropriate_language', 'mask'),
  ('\mb+e*h+e*n+c+h+o+d+\w*', 'inappropriate_language', 'mask'),
  ('\mb+h+o+s+d+i+\w*', 'inappropriate_language', 'mask'),
  ('\mc+h+[uo]+t+[iy]+a+\w*', 'inappropriate_language', 'mask'),
  ('\mg+a+a*n+d+\w*', 'inappropriate_language', 'mask'),
  ('\mr+a+n+d+[iy]\M', 'sexual_harassment', 'mask'),
  ('\mh+a+r+a+m+[iy]\w*', 'harassment', 'mask'),
  ('\mk+u+t+t+[ie]+\M', 'harassment', 'mask'),
  ('\mu+l+l+u+\M', 'harassment', 'mask'),
  ('\mg+a+d+h+a+\M', 'harassment', 'mask'),
  ('\mbewak+o+o+f+\w*', 'harassment', 'mask'),
  ('\mworthless\M', 'harassment', 'mask'),
  ('\mnobody\s+likes\s+you\M', 'bullying', 'mask'),
  ('\mnud(?:e|es|ing)\M', 'sexual_harassment', 'mask'),
  ('\mf+[\s._*-]*a+[\s._*-]*c+[\s._*-]*k+\w*', 'inappropriate_language', 'mask'),
  ('\mf+[\s._*-]*[ua]+[\s._*-]*k+\M', 'inappropriate_language', 'mask'),
  ('\mkill\s+(?:yourself|urself)\M|\mkys\M', 'other_safety', 'high'),
  ('\m(?:i\s+will|i.ll|ill|will)\s+kill\s+(?:you|u|ya)\M', 'threats', 'high'),
  ('\m(?:kill|maar|mar|marr)\s+(?:dunga|dungi|doonga|doongi|dalunga|dungi)\M', 'threats', 'high'),
  ('\mjaan\s+se\s+(?:maar|mar)\w*', 'threats', 'high'),
  ('\mkill\s+all\s+(?:muslims|hindus|christians|sikhs|dalits|women|girls|boys)\M', 'hate_speech', 'high'),
  ('\msend\s+(?:me\s+)?(?:nudes?|pics?\s+of\s+(?:you|urself))\M', 'sexual_harassment', 'high'),
  ('\msex\s*chat\M|\msexting\M', 'sexual_harassment', 'high'),
  ('\m(?:don.?t|do\s+not)\s+tell\s+(?:your\s+)?(?:parents|mummy|mom|mum|papa|dad)\s+(?:about|that)\M', 'other_safety', 'high'),
  ('भोसड', 'inappropriate_language', 'mask'),
  ('चूतिय', 'inappropriate_language', 'mask'),
  ('मादरचोद', 'inappropriate_language', 'mask'),
  ('गांड', 'inappropriate_language', 'mask');

-- Moderation: returns a masked copy (same length, stars) plus the strongest severity.
-- Original text is never modified in place; the caller decides what to store.
create or replace function public.moderate_text(p_text text)
returns table(masked text, max_severity text, categories text[])
language plpgsql stable set search_path = public, pg_temp as $$
declare
  r record; s text; norm text; m text; pos integer;
  cats text[] := '{}'; sev text := 'none';
begin
  s := coalesce(p_text, '');
  for r in select * from public.moderation_terms where active order by id loop
    loop
      norm := translate(lower(s), '01345@$!', 'oieasasi');    -- length-preserving normalization (1:1 mapping)
      m := substring(norm from r.pattern);
      exit when m is null or m = '';
      pos := strpos(norm, m);
      s := overlay(s placing repeat('*', char_length(m)) from pos for char_length(m));
      if not (r.category = any (cats)) then cats := array_append(cats, r.category); end if;
      if r.severity = 'high' then sev := 'high';
      elsif sev = 'none' then sev := 'mask'; end if;
    end loop;
  end loop;
  return query select s, sev, cats;
end $$;

-- ---------------------------------------------------------------------------
-- 5. Helper functions (security definer, search_path pinned)
-- ---------------------------------------------------------------------------
create or replace function public.is_participant(p_conv uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.conversation_members m
                 where m.conversation_id = p_conv and m.user_id = auth.uid());
$$;

create or replace function public.is_blocked_pair(a uuid, b uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.blocks x
                 where (x.blocker_id = a and x.blocked_id = b) or (x.blocker_id = b and x.blocked_id = a));
$$;

-- Eligibility for a one-to-one chat. Minors (16-17) can only chat with an accepted friend.
-- Adults can chat if the other person is open to everyone, or if they are accepted friends.
create or replace function public.can_chat(a uuid, b uuid)
returns boolean language plpgsql stable security definer set search_path = public, pg_temp as $$
declare friends boolean; any_minor boolean; target_open boolean;
begin
  if a = b or public.is_blocked_pair(a, b) then return false; end if;
  friends := exists (select 1 from public.friend_requests f
                     where f.status = 'accepted'
                       and ((f.sender_id = a and f.recipient_id = b) or (f.sender_id = b and f.recipient_id = a)));
  any_minor := exists (select 1 from public.account_private p
                       where p.user_id in (a, b) and p.age_category = '16-17');
  target_open := exists (select 1 from public.profiles p where p.id = b and p.who_can_message = 'everyone');
  return friends or (not any_minor and target_open);
end $$;

create or replace function public.access_until(p_conv uuid)
returns timestamptz language sql stable security definer set search_path = public, pg_temp as $$
  select greatest(c.free_ends_at, coalesce(c.paid_until, c.free_ends_at)) from public.conversations c where c.id = p_conv;
$$;

-- ---------------------------------------------------------------------------
-- 6. Chat RPCs (authenticated only)
-- ---------------------------------------------------------------------------
create or replace function public.start_conversation(p_username text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare me uuid := auth.uid(); t public.profiles%rowtype; lo uuid; hi uuid; cid uuid; created boolean := false;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  select * into t from public.profiles where username = lower(coalesce(p_username, ''));
  -- Generic error for all failure cases so the response never reveals whether a user exists.
  if not found or t.id = me or not public.can_chat(me, t.id) then raise exception 'CANNOT_START'; end if;
  lo := least(me, t.id); hi := greatest(me, t.id);
  select id into cid from public.conversations where user_low = lo and user_high = hi;
  if cid is null then
    insert into public.conversations (user_low, user_high, free_ends_at)
      values (lo, hi, now() + interval '15 minutes') returning id into cid;
    insert into public.conversation_members (conversation_id, user_id) values (cid, lo), (cid, hi);
    perform public.audit_event('conversation_started', t.id, jsonb_build_object('conversation', cid));
    created := true;
  end if;
  return jsonb_build_object('id', cid, 'created', created);
end $$;

create or replace function public.send_message(p_conversation uuid, p_client_message_id uuid, p_body text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  me uuid := auth.uid(); c public.conversations%rowtype; other uuid; body text; mod record;
  existing public.messages%rowtype; new_row public.messages%rowtype; recent integer;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if not public.is_participant(p_conversation) then raise exception 'NOT_ALLOWED'; end if;
  select * into c from public.conversations where id = p_conversation;
  other := case when c.user_low = me then c.user_high else c.user_low end;

  -- Idempotency: a retry of an already-saved message returns the saved copy.
  select * into existing from public.messages where sender_id = me and client_message_id = p_client_message_id;
  if found then
    return jsonb_build_object('ok', true, 'duplicate', true, 'id', existing.id, 'body', existing.body, 'created_at', existing.created_at);
  end if;

  body := btrim(coalesce(p_body, ''));
  if char_length(body) < 1 or char_length(body) > 1000 then raise exception 'INVALID_MESSAGE'; end if;

  if not public.can_chat(me, other) then raise exception 'NOT_ALLOWED'; end if;
  if now() > public.access_until(p_conversation) then raise exception 'CHAT_TIME_EXPIRED'; end if;

  select count(*) into recent from public.messages where sender_id = me and created_at > now() - interval '60 seconds';
  if recent >= 30 then raise exception 'RATE_LIMITED'; end if;

  select count(*) into recent from public.moderation_events where sender_id = me and created_at > now() - interval '24 hours';
  if recent >= 10 then raise exception 'CONVERSATION_RESTRICTED'; end if;

  select * into mod from public.moderate_text(body);

  if mod.max_severity = 'high' then
    -- Masking alone is not enough for these: block delivery and keep a review record.
    insert into public.moderation_events (conversation_id, sender_id, category, severity, action, original_text)
      values (p_conversation, me, coalesce(mod.categories[1], 'other_safety'), 'high', 'blocked', body);
    return jsonb_build_object('ok', false, 'error', 'MESSAGE_BLOCKED');
  end if;

  if mod.max_severity = 'mask' then
    insert into public.moderation_events (conversation_id, sender_id, category, severity, action, original_text)
      values (p_conversation, me, coalesce(mod.categories[1], 'inappropriate_language'), 'mask', 'masked', body);
  end if;

  select count(*) into recent from public.messages
    where sender_id = me and conversation_id = p_conversation and body = mod.masked and created_at > now() - interval '60 seconds';
  if recent >= 3 then raise exception 'DUPLICATE_SPAM'; end if;

  insert into public.messages (conversation_id, sender_id, client_message_id, body)
    values (p_conversation, me, p_client_message_id, mod.masked) returning * into new_row;
  update public.conversations
    set last_message_id = new_row.id, last_message_at = new_row.created_at, last_preview = left(new_row.body, 120)
    where id = p_conversation;

  return jsonb_build_object('ok', true, 'duplicate', false, 'id', new_row.id,
                            'body', new_row.body, 'created_at', new_row.created_at,
                            'masked', mod.max_severity = 'mask');
end $$;

create or replace function public.get_messages(p_conversation uuid, p_before bigint default null, p_limit integer default 30)
returns table(id bigint, sender_username text, sender_is_me boolean, body text, created_at timestamptz, delivered_at timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not public.is_participant(p_conversation) then raise exception 'NOT_ALLOWED'; end if;
  return query
    select m.id, p.username, m.sender_id = auth.uid(), m.body, m.created_at, m.delivered_at
    from public.messages m join public.profiles p on p.id = m.sender_id
    where m.conversation_id = p_conversation and (p_before is null or m.id < p_before)
    order by m.id desc
    limit least(greatest(coalesce(p_limit, 30), 1), 50);
end $$;

create or replace function public.get_conversation_state(p_conversation uuid)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare me uuid := auth.uid(); c public.conversations%rowtype; other uuid; other_name text; mine public.conversation_members%rowtype; other_read bigint;
begin
  if not public.is_participant(p_conversation) then raise exception 'NOT_ALLOWED'; end if;
  select * into c from public.conversations where id = p_conversation;
  other := case when c.user_low = me then c.user_high else c.user_low end;
  select username into other_name from public.profiles where id = other;
  select * into mine from public.conversation_members where conversation_id = p_conversation and user_id = me;
  select last_read_message_id into other_read from public.conversation_members where conversation_id = p_conversation and user_id = other;
  return jsonb_build_object(
    'server_now', now(), 'free_ends_at', c.free_ends_at,
    'access_until', greatest(c.free_ends_at, coalesce(c.paid_until, c.free_ends_at)),
    'other_username', other_name, 'other_last_read', coalesce(other_read, 0),
    'muted', mine.muted, 'can_chat', public.can_chat(me, other) and not public.is_blocked_pair(me, other));
end $$;

create or replace function public.list_conversations()
returns table(id uuid, other_username text, last_preview text, last_message_at timestamptz, unread_count bigint, access_until timestamptz, muted boolean)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare me uuid := auth.uid();
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  return query
    select c.id,
           (select p.username from public.profiles p where p.id = case when c.user_low = me then c.user_high else c.user_low end),
           c.last_preview, c.last_message_at,
           (select count(*) from public.messages m
              where m.conversation_id = c.id and m.id > mine.last_read_message_id and m.sender_id <> me),
           greatest(c.free_ends_at, coalesce(c.paid_until, c.free_ends_at)),
           mine.muted
    from public.conversations c
    join public.conversation_members mine on mine.conversation_id = c.id and mine.user_id = me
    where not public.is_blocked_pair(c.user_low, c.user_high)
    order by coalesce(c.last_message_at, c.created_at) desc;
end $$;

create or replace function public.mark_read(p_conversation uuid, p_upto bigint)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare me uuid := auth.uid(); top_id bigint;
begin
  if not public.is_participant(p_conversation) then raise exception 'NOT_ALLOWED'; end if;
  select coalesce(max(id), 0) into top_id from public.messages where conversation_id = p_conversation;
  update public.conversation_members
    set last_read_message_id = greatest(last_read_message_id, least(coalesce(p_upto, 0), top_id))
    where conversation_id = p_conversation and user_id = me;
end $$;

create or replace function public.mark_delivered(p_conversation uuid)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare me uuid := auth.uid(); n integer;
begin
  if not public.is_participant(p_conversation) then raise exception 'NOT_ALLOWED'; end if;
  update public.messages set delivered_at = now()
    where conversation_id = p_conversation and sender_id <> me and delivered_at is null;
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.set_conversation_mute(p_conversation uuid, p_muted boolean)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.is_participant(p_conversation) then raise exception 'NOT_ALLOWED'; end if;
  update public.conversation_members set muted = coalesce(p_muted, false)
    where conversation_id = p_conversation and user_id = auth.uid();
end $$;

create or replace function public.report_message(p_message bigint, p_category text, p_details text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare me uuid := auth.uid(); m public.messages%rowtype;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if p_category not in ('harassment','bullying','sexual_harassment','inappropriate_language','spam','impersonation','threats','other_safety') then
    raise exception 'INVALID_CATEGORY';
  end if;
  select * into m from public.messages where id = p_message;
  if not found or not public.is_participant(m.conversation_id) then raise exception 'NOT_ALLOWED'; end if;
  if m.sender_id = me then raise exception 'CANNOT_REPORT_SELF'; end if;
  insert into public.message_reports (reporter_id, message_id, reported_id, category, details)
    values (me, m.id, m.sender_id, p_category, left(nullif(btrim(p_details), ''), 500));
  perform public.audit_event('message_reported', m.sender_id, jsonb_build_object('message', m.id, 'category', p_category));
end $$;

create or replace function public.list_chat_plans()
returns table(code text, title text, price_inr integer, duration_minutes integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select p.code, p.title, p.price_inr, p.duration_minutes from public.chat_plans p
  where p.active and auth.uid() is not null order by p.sort_order;
$$;

-- Payment activation: called only by the server after verified provider confirmation
-- (Phase 9). Not callable by anon or authenticated users.
create or replace function public.grant_chat_extension(p_conversation uuid, p_plan text, p_provider text, p_payment_ref text, p_user uuid)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare pl public.chat_plans%rowtype; c public.conversations%rowtype; base timestamptz;
begin
  select * into pl from public.chat_plans where code = p_plan and active;
  if not found then raise exception 'INVALID_PLAN'; end if;
  if exists (select 1 from public.payment_events where provider = p_provider and provider_payment_id = p_payment_ref) then
    return jsonb_build_object('applied', false, 'reason', 'ALREADY_APPLIED');
  end if;
  select * into c from public.conversations where id = p_conversation for update;
  if not found then raise exception 'NOT_ALLOWED'; end if;
  base := greatest(now(), c.free_ends_at, coalesce(c.paid_until, now()));
  update public.conversations set paid_until = base + make_interval(mins => pl.duration_minutes) where id = c.id;
  insert into public.payment_events (provider, provider_payment_id, plan_code, conversation_id, user_id, status)
    values (p_provider, p_payment_ref, pl.code, c.id, p_user, 'verified');
  return jsonb_build_object('applied', true, 'access_until', greatest(c.free_ends_at, base + make_interval(mins => pl.duration_minutes)));
end $$;

-- ---------------------------------------------------------------------------
-- 7. Row Level Security and grants
-- ---------------------------------------------------------------------------
alter table public.conversations enable row level security;
alter table public.conversation_members enable row level security;
alter table public.messages enable row level security;
alter table public.chat_plans enable row level security;
alter table public.payment_events enable row level security;
alter table public.moderation_terms enable row level security;
alter table public.moderation_events enable row level security;
alter table public.message_reports enable row level security;

revoke all on public.conversations, public.conversation_members, public.messages, public.chat_plans,
  public.payment_events, public.moderation_terms, public.moderation_events, public.message_reports
  from anon, authenticated;

grant select on public.conversations, public.conversation_members, public.messages, public.chat_plans to authenticated;

create policy conversations_participant_read on public.conversations for select to authenticated
  using (public.is_participant(id));
create policy members_own_read on public.conversation_members for select to authenticated
  using (user_id = auth.uid());
create policy messages_participant_read on public.messages for select to authenticated
  using (public.is_participant(conversation_id));
create policy chat_plans_read on public.chat_plans for select to authenticated
  using (active);
-- No insert/update/delete policies exist for clients on any table. Payment, moderation
-- and report tables have no client policies at all.

-- RPC execution rights
-- Revoke from PUBLIC and anon first, then restore exactly what authenticated users need.
revoke execute on all functions in schema public from public, anon;
-- Phase 2 RPCs (restored explicitly; they were callable by authenticated users before)
grant execute on function public.verify_age(date) to authenticated;
grant execute on function public.username_available(text) to authenticated;
grant execute on function public.create_profile(text, text, text, text[], text[], text) to authenticated;
grant execute on function public.change_username(text) to authenticated;
grant execute on function public.update_profile(text, text, text[], text[], text) to authenticated;
grant execute on function public.update_privacy(text, boolean, boolean, boolean, boolean) to authenticated;
grant execute on function public.get_my_profile() to authenticated;
grant execute on function public.get_public_profile(text) to authenticated;
grant execute on function public.block_user(text) to authenticated;
grant execute on function public.unblock_user(text) to authenticated;
grant execute on function public.list_blocked_users() to authenticated;
grant execute on function public.send_friend_request(text) to authenticated;
grant execute on function public.submit_report(text, text, text) to authenticated;
grant execute on function public.request_account_deletion() to authenticated;
-- Used by RLS policies, which run as the calling user
grant execute on function public.is_participant(uuid) to authenticated;
grant execute on function public.respond_friend_request(bigint, boolean) to authenticated;
grant execute on function public.start_conversation(text) to authenticated;
grant execute on function public.send_message(uuid, uuid, text) to authenticated;
grant execute on function public.get_messages(uuid, bigint, integer) to authenticated;
grant execute on function public.get_conversation_state(uuid) to authenticated;
grant execute on function public.list_conversations() to authenticated;
grant execute on function public.mark_read(uuid, bigint) to authenticated;
grant execute on function public.mark_delivered(uuid) to authenticated;
grant execute on function public.set_conversation_mute(uuid, boolean) to authenticated;
grant execute on function public.report_message(bigint, text, text) to authenticated;
grant execute on function public.list_chat_plans() to authenticated;
-- Internal helpers are callable by the RPCs only (security definer), not by clients directly.
revoke execute on function public.moderate_text(text) from authenticated;
revoke execute on function public.grant_chat_extension(uuid, text, text, text, uuid) from authenticated;
grant execute on function public.grant_chat_extension(uuid, text, text, text, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 8. Realtime: row changes respect RLS; private broadcast topics for typing indicators
-- ---------------------------------------------------------------------------
alter publication supabase_realtime add table public.messages;
alter publication supabase_realtime add table public.conversation_members;
alter publication supabase_realtime add table public.conversations;

create policy conv_topic_read on realtime.messages for select to authenticated
  using (case when realtime.topic() ~ '^conv:[0-9a-f-]{36}$'
              then public.is_participant(substring(realtime.topic() from 6)::uuid) else false end);
create policy conv_topic_write on realtime.messages for insert to authenticated
  with check (case when realtime.topic() ~ '^conv:[0-9a-f-]{36}$'
              then public.is_participant(substring(realtime.topic() from 6)::uuid) else false end);
