-- ============================================================================
-- CHATCIRCLE Phase 2 — identity, age gate, usernames, profiles, privacy,
-- blocks, friend requests, reports, audit log, deletion requests.
-- Private data (age category) is separated from public data (profiles).
-- Phone numbers are NOT stored by this schema (phone auth is pending).
-- ============================================================================

-- ---------- PRIVATE: age category only, never date of birth ----------
create table public.account_private (
  user_id uuid primary key references auth.users(id) on delete cascade,
  age_category text not null check (age_category in ('16-17', '18+')),
  age_verified_at timestamptz not null default now()
);

-- ---------- PUBLIC: profile + privacy settings ----------
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null unique check (username ~ '^[a-z0-9_]{3,20}$'),
  display_name text check (display_name is null or char_length(display_name) between 1 and 40),
  bio text check (bio is null or char_length(bio) <= 160),
  interests text[] not null default '{}' check (cardinality(interests) <= 15),
  hobbies text[] not null default '{}' check (cardinality(hobbies) <= 15),
  app_language text not null default 'en' check (char_length(app_language) between 2 and 10),
  who_can_message text not null default 'friends' check (who_can_message in ('everyone', 'friends', 'nobody')),
  discoverable_by_username boolean not null default false,
  accept_friend_requests boolean not null default false,
  show_online_status boolean not null default false,
  show_activity boolean not null default false,
  created_at timestamptz not null default now(),
  username_changed_at timestamptz
);

-- Minor (16-17) protections enforced in the database, not only in the UI.
create or replace function public.enforce_minor_profile_rules()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  cat text;
begin
  select ap.age_category into cat from public.account_private ap where ap.user_id = new.id;
  if cat = '16-17' then
    if new.discoverable_by_username then
      raise exception 'MINOR_DISCOVERY_NOT_ALLOWED';
    end if;
    if new.who_can_message = 'everyone' then
      raise exception 'MINOR_MESSAGING_RESTRICTED';
    end if;
    if new.show_online_status or new.show_activity then
      raise exception 'MINOR_SHARING_RESTRICTED';
    end if;
  end if;
  return new;
end;
$$;

create trigger profiles_minor_rules
  before insert or update on public.profiles
  for each row execute function public.enforce_minor_profile_rules();

-- ---------- Block list ----------
create table public.blocks (
  blocker_id uuid not null references auth.users(id) on delete cascade,
  blocked_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);

-- ---------- Friend / chat requests ----------
create table public.friend_requests (
  id bigint generated always as identity primary key,
  sender_id uuid not null references auth.users(id) on delete cascade,
  recipient_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'cancelled')),
  created_at timestamptz not null default now(),
  check (sender_id <> recipient_id),
  unique (sender_id, recipient_id)
);

-- ---------- Reports (no moderation workflow yet: status is always 'submitted') ----------
create table public.reports (
  id bigint generated always as identity primary key,
  reporter_id uuid not null references auth.users(id) on delete cascade,
  reported_id uuid not null references auth.users(id) on delete cascade,
  category text not null check (category in (
    'harassment', 'bullying', 'sexual_harassment', 'inappropriate_language',
    'spam', 'impersonation', 'threats', 'other_safety')),
  details text check (details is null or char_length(details) <= 500),
  status text not null default 'submitted' check (status = 'submitted'),
  created_at timestamptz not null default now(),
  check (reporter_id <> reported_id)
);

-- ---------- Audit log (no personal content; written only by functions) ----------
create table public.audit_logs (
  id bigint generated always as identity primary key,
  actor_id uuid,
  action text not null,
  target_id uuid,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- ---------- Account deletion requests (scheduled, not immediate) ----------
create table public.deletion_requests (
  user_id uuid primary key references auth.users(id) on delete cascade,
  requested_at timestamptz not null default now(),
  scheduled_for timestamptz not null default (now() + interval '30 days'),
  status text not null default 'pending' check (status = 'pending')
);

-- ============================================================================
-- Row Level Security: deny by default, then grant only what is needed.
-- ============================================================================
alter table public.account_private enable row level security;
alter table public.profiles enable row level security;
alter table public.blocks enable row level security;
alter table public.friend_requests enable row level security;
alter table public.reports enable row level security;
alter table public.audit_logs enable row level security;
alter table public.deletion_requests enable row level security;

create policy "account_private: owner reads own row"
  on public.account_private for select to authenticated
  using (user_id = (select auth.uid()));

create policy "profiles: owner reads own row"
  on public.profiles for select to authenticated
  using (id = (select auth.uid()));

create policy "blocks: blocker reads own list"
  on public.blocks for select to authenticated
  using (blocker_id = (select auth.uid()));

create policy "friend_requests: sender or recipient reads"
  on public.friend_requests for select to authenticated
  using (sender_id = (select auth.uid()) or recipient_id = (select auth.uid()));

create policy "deletion_requests: owner reads own"
  on public.deletion_requests for select to authenticated
  using (user_id = (select auth.uid()));

-- No insert/update/delete policies on any table: all writes go through the
-- security-definer functions below. Reports and audit logs have no read policy.
revoke all on public.account_private, public.profiles, public.blocks,
  public.friend_requests, public.reports, public.audit_logs, public.deletion_requests
  from anon, authenticated;
grant select on public.account_private, public.profiles, public.blocks,
  public.friend_requests, public.deletion_requests to authenticated;

-- ============================================================================
-- Helpers
-- ============================================================================
create or replace function public.audit_event(p_action text, p_target uuid, p_meta jsonb default '{}'::jsonb)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  insert into public.audit_logs (actor_id, action, target_id, meta)
  values (auth.uid(), p_action, p_target, coalesce(p_meta, '{}'::jsonb));
$$;

create or replace function public.validate_username(p text)
returns void
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  reserved text[] := array['admin','administrator','support','chatcircle','official','moderator',
    'mod','staff','help','system','root','null','undefined','api','security','team','owner'];
  lowered text := lower(coalesce(p, ''));
begin
  if p is null or p !~ '^[a-z0-9_]{3,20}$' then
    raise exception 'USERNAME_INVALID' using hint = '3-20 characters: a-z, 0-9, underscore';
  end if;
  if p ~ '__' or p ~ '^_' or p ~ '_$' then
    raise exception 'USERNAME_INVALID';
  end if;
  if lowered = any (reserved) or lowered like '%chatcircle%' or lowered like 'official%' then
    raise exception 'USERNAME_RESERVED';
  end if;
end;
$$;

-- ============================================================================
-- RPC: age gate (stores category only; date of birth is used once and discarded)
-- ============================================================================
create or replace function public.verify_age(p_dob date)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
  years int;
  cat text;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if p_dob is null or p_dob > current_date or p_dob < current_date - interval '120 years' then
    raise exception 'INVALID_DATE';
  end if;
  if exists (select 1 from public.account_private where user_id = me) then
    raise exception 'AGE_ALREADY_VERIFIED';
  end if;
  years := date_part('year', age(current_date, p_dob))::int;
  if years < 16 then
    perform public.audit_event('age_gate_rejected', null, '{}'::jsonb);
    raise exception 'UNDER_16';
  end if;
  cat := case when years < 18 then '16-17' else '18+' end;
  insert into public.account_private (user_id, age_category) values (me, cat);
  perform public.audit_event('age_verified', null, jsonb_build_object('category', cat));
  return cat;
end;
$$;

-- ============================================================================
-- RPC: username availability (validates format; does not reveal private data)
-- ============================================================================
create or replace function public.username_available(p_username text)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.validate_username(lower(p_username));
  return not exists (select 1 from public.profiles where username = lower(p_username));
end;
$$;

-- ============================================================================
-- RPC: create profile (requires age gate; one profile per account)
-- ============================================================================
create or replace function public.create_profile(
  p_username text,
  p_display_name text,
  p_bio text,
  p_interests text[],
  p_hobbies text[],
  p_app_language text
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
  uname text := lower(coalesce(p_username, ''));
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if not exists (select 1 from public.account_private where user_id = me) then
    raise exception 'AGE_REQUIRED';
  end if;
  if exists (select 1 from public.profiles where id = me) then
    raise exception 'PROFILE_EXISTS';
  end if;
  perform public.validate_username(uname);
  insert into public.profiles (
    id, username, display_name, bio, interests, hobbies, app_language, username_changed_at
  ) values (
    me, uname, nullif(trim(p_display_name), ''), nullif(trim(p_bio), ''),
    coalesce(p_interests, '{}'), coalesce(p_hobbies, '{}'), coalesce(p_app_language, 'en'), now()
  );
  perform public.audit_event('profile_created', null, '{}'::jsonb);
exception when unique_violation then
  raise exception 'USERNAME_TAKEN';
end;
$$;

-- ============================================================================
-- RPC: change username (limit: once per 30 days)
-- ============================================================================
create or replace function public.change_username(p_username text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
  uname text := lower(coalesce(p_username, ''));
  last_change timestamptz;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  select username_changed_at into last_change from public.profiles where id = me;
  if not found then raise exception 'PROFILE_REQUIRED'; end if;
  if last_change is not null and last_change > now() - interval '30 days' then
    raise exception 'USERNAME_CHANGE_LIMIT';
  end if;
  perform public.validate_username(uname);
  update public.profiles set username = uname, username_changed_at = now() where id = me;
  perform public.audit_event('username_changed', null, '{}'::jsonb);
exception when unique_violation then
  raise exception 'USERNAME_TAKEN';
end;
$$;

-- ============================================================================
-- RPC: edit profile
-- ============================================================================
create or replace function public.update_profile(
  p_display_name text,
  p_bio text,
  p_interests text[],
  p_hobbies text[],
  p_app_language text
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if not exists (select 1 from public.profiles where id = me) then raise exception 'PROFILE_REQUIRED'; end if;
  update public.profiles set
    display_name = nullif(trim(p_display_name), ''),
    bio = nullif(trim(p_bio), ''),
    interests = coalesce(p_interests, '{}'),
    hobbies = coalesce(p_hobbies, '{}'),
    app_language = coalesce(p_app_language, app_language)
  where id = me;
  perform public.audit_event('profile_updated', null, '{}'::jsonb);
end;
$$;

-- ============================================================================
-- RPC: privacy settings (minor rules enforced by trigger above)
-- ============================================================================
create or replace function public.update_privacy(
  p_who_can_message text,
  p_discoverable boolean,
  p_accept_friend_requests boolean,
  p_show_online_status boolean,
  p_show_activity boolean
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if not exists (select 1 from public.profiles where id = me) then raise exception 'PROFILE_REQUIRED'; end if;
  update public.profiles set
    who_can_message = p_who_can_message,
    discoverable_by_username = p_discoverable,
    accept_friend_requests = p_accept_friend_requests,
    show_online_status = p_show_online_status,
    show_activity = p_show_activity
  where id = me;
  perform public.audit_event('privacy_updated', null, '{}'::jsonb);
end;
$$;

-- ============================================================================
-- RPC: own profile (includes private age category: visible to owner only)
-- ============================================================================
create or replace function public.get_my_profile()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'username', p.username,
    'display_name', p.display_name,
    'bio', p.bio,
    'interests', p.interests,
    'hobbies', p.hobbies,
    'app_language', p.app_language,
    'who_can_message', p.who_can_message,
    'discoverable_by_username', p.discoverable_by_username,
    'accept_friend_requests', p.accept_friend_requests,
    'show_online_status', p.show_online_status,
    'show_activity', p.show_activity,
    'joined', to_char(p.created_at, 'Mon YYYY'),
    'username_changed_at', p.username_changed_at,
    'age_category', ap.age_category
  )
  from public.profiles p
  left join public.account_private ap on ap.user_id = p.id
  where p.id = auth.uid();
$$;

-- ============================================================================
-- RPC: public profile by username. Returns nothing (not an error) when the
-- user does not exist, is not discoverable, or a block exists in either
-- direction, so callers cannot tell these cases apart.
-- ============================================================================
create or replace function public.get_public_profile(p_username text)
returns table (
  username text,
  display_name text,
  bio text,
  interests text[],
  hobbies text[],
  joined text,
  is_self boolean
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
  t public.profiles%rowtype;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  select * into t from public.profiles where profiles.username = lower(p_username);
  if not found then return; end if;
  if t.id <> me then
    if not t.discoverable_by_username then return; end if;
    if exists (select 1 from public.blocks b
               where (b.blocker_id = me and b.blocked_id = t.id)
                  or (b.blocker_id = t.id and b.blocked_id = me)) then
      return;
    end if;
  end if;
  return query select t.username, t.display_name, t.bio, t.interests, t.hobbies,
    to_char(t.created_at, 'Mon YYYY'), (t.id = me);
end;
$$;

-- ============================================================================
-- RPC: block / unblock / list blocked (by username; never reveals phone/email)
-- ============================================================================
create or replace function public.block_user(p_username text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
  target uuid;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  select id into target from public.profiles where profiles.username = lower(p_username);
  if target is null then raise exception 'USER_NOT_FOUND'; end if;
  if target = me then raise exception 'CANNOT_BLOCK_SELF'; end if;
  insert into public.blocks (blocker_id, blocked_id) values (me, target)
    on conflict do nothing;
  -- A block cancels any pending requests in either direction.
  update public.friend_requests set status = 'cancelled'
    where status = 'pending'
      and ((sender_id = me and recipient_id = target) or (sender_id = target and recipient_id = me));
  perform public.audit_event('user_blocked', target, '{}'::jsonb);
end;
$$;

create or replace function public.unblock_user(p_username text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
  target uuid;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  select id into target from public.profiles where profiles.username = lower(p_username);
  if target is null then raise exception 'USER_NOT_FOUND'; end if;
  delete from public.blocks where blocker_id = me and blocked_id = target;
  perform public.audit_event('user_unblocked', target, '{}'::jsonb);
end;
$$;

create or replace function public.list_blocked_users()
returns table (username text, blocked_since timestamptz)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p.username, b.created_at
  from public.blocks b
  join public.profiles p on p.id = b.blocked_id
  where b.blocker_id = auth.uid()
  order by b.created_at desc;
$$;

-- ============================================================================
-- RPC: friend / chat request. Every refusal returns the same generic error so
-- a sender cannot learn whether they are blocked, the user is missing, or the
-- recipient has restricted requests.
-- ============================================================================
create or replace function public.send_friend_request(p_username text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
  t public.profiles%rowtype;
  my_cat text;
  their_cat text;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  select age_category into my_cat from public.account_private where user_id = me;
  if my_cat is null then raise exception 'AGE_REQUIRED'; end if;
  select * into t from public.profiles where profiles.username = lower(p_username);
  if not found or t.id = me then raise exception 'REQUEST_NOT_POSSIBLE'; end if;
  select age_category into their_cat from public.account_private where user_id = t.id;
  if not t.discoverable_by_username
     or not t.accept_friend_requests
     or t.who_can_message = 'nobody'
     or their_cat is distinct from my_cat
     or exists (select 1 from public.blocks b
                where (b.blocker_id = me and b.blocked_id = t.id)
                   or (b.blocker_id = t.id and b.blocked_id = me)) then
    raise exception 'REQUEST_NOT_POSSIBLE';
  end if;
  insert into public.friend_requests (sender_id, recipient_id) values (me, t.id);
  perform public.audit_event('friend_request_sent', t.id, '{}'::jsonb);
exception when unique_violation then
  raise exception 'REQUEST_NOT_POSSIBLE';
end;
$$;

-- ============================================================================
-- RPC: report user. Stored for later review; no moderation outcome is implied.
-- ============================================================================
create or replace function public.submit_report(p_username text, p_category text, p_details text)
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
  target uuid;
  rid bigint;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  select id into target from public.profiles where profiles.username = lower(p_username);
  if target is null then raise exception 'USER_NOT_FOUND'; end if;
  if target = me then raise exception 'CANNOT_REPORT_SELF'; end if;
  if p_category not in ('harassment','bullying','sexual_harassment','inappropriate_language',
                        'spam','impersonation','threats','other_safety') then
    raise exception 'INVALID_CATEGORY';
  end if;
  insert into public.reports (reporter_id, reported_id, category, details)
  values (me, target, p_category, nullif(trim(p_details), ''))
  returning id into rid;
  perform public.audit_event('report_submitted', target, jsonb_build_object('category', p_category));
  return rid;
end;
$$;

-- ============================================================================
-- RPC: account deletion request (scheduled 30 days; not immediate)
-- ============================================================================
create or replace function public.request_account_deletion()
returns timestamptz
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  me uuid := auth.uid();
  when_ts timestamptz;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  insert into public.deletion_requests (user_id) values (me)
    on conflict (user_id) do nothing;
  select scheduled_for into when_ts from public.deletion_requests where user_id = me;
  perform public.audit_event('deletion_requested', null, '{}'::jsonb);
  return when_ts;
end;
$$;

-- ============================================================================
-- Execute permissions: functions are callable only by signed-in users.
-- ============================================================================
revoke execute on all functions in schema public from public, anon;
revoke execute on function public.audit_event(text, uuid, jsonb) from authenticated;
revoke execute on function public.enforce_minor_profile_rules() from authenticated;
revoke execute on function public.validate_username(text) from authenticated;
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
