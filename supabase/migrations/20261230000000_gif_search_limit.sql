-- Durable per-user limit for GIF/sticker searches (approved by user).
-- Only the server (service role) can use it. No client access.
create table if not exists public.gif_search_hits (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  searched_at timestamptz not null default now()
);
create index if not exists gif_search_hits_user_idx on public.gif_search_hits (user_id, searched_at desc);
alter table public.gif_search_hits enable row level security;
revoke all on public.gif_search_hits from anon, authenticated;

-- Returns true and records the search if the user is under the limit; false otherwise.
create or replace function public.check_gif_search_limit(p_user uuid, p_limit integer default 20)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare recent integer;
begin
  delete from public.gif_search_hits where user_id = p_user and searched_at < now() - interval '1 hour';
  select count(*) into recent from public.gif_search_hits
    where user_id = p_user and searched_at > now() - interval '60 seconds';
  if recent >= p_limit then return false; end if;
  insert into public.gif_search_hits (user_id) values (p_user);
  return true;
end $$;
revoke all on function public.check_gif_search_limit(uuid, integer) from public, anon, authenticated;
grant execute on function public.check_gif_search_limit(uuid, integer) to service_role;
