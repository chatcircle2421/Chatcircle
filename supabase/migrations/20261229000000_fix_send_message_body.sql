-- Applied after user approval (2026-12-27). Fixes send_message: 'column reference body is ambiguous'.

create or replace function public.send_message(p_conversation uuid, p_client_message_id uuid, p_body text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  me uuid := auth.uid(); c public.conversations%rowtype; other uuid; v_body text; mod record;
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

  v_body := btrim(coalesce(p_body, ''));
  if char_length(v_body) < 1 or char_length(v_body) > 1000 then raise exception 'INVALID_MESSAGE'; end if;

  if not public.can_chat(me, other) then raise exception 'NOT_ALLOWED'; end if;
  if now() > public.access_until(p_conversation) then raise exception 'CHAT_TIME_EXPIRED'; end if;

  select count(*) into recent from public.messages where sender_id = me and created_at > now() - interval '60 seconds';
  if recent >= 30 then raise exception 'RATE_LIMITED'; end if;

  select count(*) into recent from public.moderation_events where sender_id = me and created_at > now() - interval '24 hours';
  if recent >= 10 then raise exception 'CONVERSATION_RESTRICTED'; end if;

  select * into mod from public.moderate_text(v_body);

  if mod.max_severity = 'high' then
    -- Masking alone is not enough for these: block delivery and keep a review record.
    insert into public.moderation_events (conversation_id, sender_id, category, severity, action, original_text)
      values (p_conversation, me, coalesce(mod.categories[1], 'other_safety'), 'high', 'blocked', v_body);
    return jsonb_build_object('ok', false, 'error', 'MESSAGE_BLOCKED');
  end if;

  if mod.max_severity = 'mask' then
    insert into public.moderation_events (conversation_id, sender_id, category, severity, action, original_text)
      values (p_conversation, me, coalesce(mod.categories[1], 'inappropriate_language'), 'mask', 'masked', v_body);
  end if;

  select count(*) into recent from public.messages
    where sender_id = me and conversation_id = p_conversation and messages.body = mod.masked and created_at > now() - interval '60 seconds';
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
