-- Phase 3b: GIF and sticker messages (approved by user). Text messages are unchanged.
-- Only Giphy URLs are accepted. No uploads, no camera, gallery, voice, or calls.

alter table public.messages add column if not exists kind text not null default 'text'
  check (kind in ('text', 'gif', 'sticker'));
alter table public.messages add column if not exists media_url text;

alter table public.messages drop constraint if exists messages_body_check;
alter table public.messages add constraint messages_body_check check (char_length(body) between 0 and 1000);
alter table public.messages add constraint messages_media_check check (
  (kind = 'text' and char_length(body) >= 1 and media_url is null)
  or (kind <> 'text' and body = '' and media_url is not null and media_url ~ '^https://[a-z0-9.-]*giphy\.com/')
);

-- get_messages returns the two new columns (signature change, so drop and recreate).
drop function if exists public.get_messages(uuid, bigint, integer);
create function public.get_messages(p_conversation uuid, p_before bigint default null, p_limit integer default 30)
returns table(id bigint, sender_username text, sender_is_me boolean, body text, created_at timestamptz,
              delivered_at timestamptz, kind text, media_url text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not public.is_participant(p_conversation) then raise exception 'NOT_ALLOWED'; end if;
  return query
    select m.id, p.username, m.sender_id = auth.uid(), m.body, m.created_at, m.delivered_at, m.kind, m.media_url
    from public.messages m join public.profiles p on p.id = m.sender_id
    where m.conversation_id = p_conversation and (p_before is null or m.id < p_before)
    order by m.id desc
    limit least(greatest(coalesce(p_limit, 30), 1), 50);
end $$;
grant execute on function public.get_messages(uuid, bigint, integer) to authenticated;

-- Send a GIF or sticker. Same access, time, rate, and restriction checks as send_message.
create or replace function public.send_media_message(p_conversation uuid, p_client_message_id uuid, p_kind text, p_media_url text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  me uuid := auth.uid(); c public.conversations%rowtype; other uuid; new_row public.messages%rowtype;
  existing public.messages%rowtype; recent integer;
begin
  if me is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if not public.is_participant(p_conversation) then raise exception 'NOT_ALLOWED'; end if;
  if p_kind not in ('gif', 'sticker') then raise exception 'INVALID_MESSAGE'; end if;
  if p_media_url is null or p_media_url !~ '^https://[a-z0-9.-]*giphy\.com/' then raise exception 'INVALID_MESSAGE'; end if;

  select * into existing from public.messages where sender_id = me and client_message_id = p_client_message_id;
  if found then
    return jsonb_build_object('ok', true, 'duplicate', true, 'id', existing.id, 'created_at', existing.created_at);
  end if;

  select * into c from public.conversations where id = p_conversation;
  other := case when c.user_low = me then c.user_high else c.user_low end;
  if not public.can_chat(me, other) then raise exception 'NOT_ALLOWED'; end if;
  if now() > public.access_until(p_conversation) then raise exception 'CHAT_TIME_EXPIRED'; end if;

  select count(*) into recent from public.messages where sender_id = me and created_at > now() - interval '60 seconds';
  if recent >= 30 then raise exception 'RATE_LIMITED'; end if;
  select count(*) into recent from public.moderation_events where sender_id = me and created_at > now() - interval '24 hours';
  if recent >= 10 then raise exception 'CONVERSATION_RESTRICTED'; end if;

  insert into public.messages (conversation_id, sender_id, client_message_id, body, kind, media_url)
    values (p_conversation, me, p_client_message_id, '', p_kind, p_media_url) returning * into new_row;
  update public.conversations
    set last_message_id = new_row.id, last_message_at = new_row.created_at,
        last_preview = case when p_kind = 'gif' then 'GIF' else 'Sticker' end
    where id = p_conversation;

  return jsonb_build_object('ok', true, 'duplicate', false, 'id', new_row.id, 'created_at', new_row.created_at, 'kind', p_kind);
end $$;
revoke all on function public.send_media_message(uuid, uuid, text, text) from public, anon;
grant execute on function public.send_media_message(uuid, uuid, text, text) to authenticated;
