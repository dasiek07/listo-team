-- ================================================================
--  Listo Team – synchronizacja z Kalendarzem Google w obie strony (konto usługowe „robot”),
--  wydarzenia prywatne widoczne tylko dla właściciela, blokady powiadomień ustawiane przez administratora,
--  przypomnienia o konkretnej godzinie. Plik można uruchamiać wielokrotnie.
-- ================================================================

-- ---------- tabele ----------
alter table public.ws_members add column if not exists notif_lock jsonb not null default '[]'::jsonb;
create table if not exists public.ws_gsync (
  workspace_id uuid primary key references public.workspaces (id) on delete cascade,
  work_cal     text,                 -- identyfikator kalendarza pracy (udostępnionego robotowi)
  work_name    text,
  last_sync    timestamptz,
  status       text
);
create table if not exists public.ws_gcal_links (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  user_id      uuid not null references auth.users (id) on delete cascade,
  cal_id       text not null,        -- zwykle adres Gmail (kalendarz główny)
  cal_name     text,
  last_sync    timestamptz,
  status       text,
  primary key (workspace_id, user_id)
);
alter table public.ws_gsync enable row level security;
alter table public.ws_gcal_links enable row level security;
revoke all on public.ws_gsync, public.ws_gcal_links from anon;
do $$ declare r record; begin
  for r in select policyname, tablename from pg_policies where schemaname = 'public' and policyname like 'lt:%' and tablename in ('ws_gsync', 'ws_gcal_links', 'ws_items') loop
    execute format('drop policy %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;
create policy "lt: google – odczyt"        on public.ws_gsync for select using (public.is_member(workspace_id));
create policy "lt: google – usunięcie"     on public.ws_gsync for delete using (public.is_admin(workspace_id));
create policy "lt: moje google – odczyt"   on public.ws_gcal_links for select using (user_id = auth.uid() or public.is_admin(workspace_id));
create policy "lt: moje google – usunięcie" on public.ws_gcal_links for delete using (user_id = auth.uid());
-- wydarzenia prywatne (data.cal = 'personal') widzi i zmienia tylko właściciel
create or replace function public.lt_visible(d jsonb) returns boolean language sql stable as $$
  select coalesce(d->>'cal', '') <> 'personal' or d->>'owner' = auth.uid()::text
$$;
create policy "lt: elementy – odczyt"     on public.ws_items for select using (public.is_member(workspace_id) and public.lt_visible(data));
create policy "lt: elementy – dodanie"    on public.ws_items for insert with check (public.is_member(workspace_id) and public.lt_visible(data));
create policy "lt: elementy – zmiana"     on public.ws_items for update using (public.is_member(workspace_id) and public.lt_visible(data)) with check (public.is_member(workspace_id) and public.lt_visible(data));
create policy "lt: elementy – usunięcie"  on public.ws_items for delete using (public.is_member(workspace_id) and public.lt_visible(data));

-- ---------- klucz robota (wkleja właściciel zespołu w aplikacji) ----------
create or replace function public.set_google_sa(sa text) returns text
language plpgsql security definer set search_path = public as $$
declare j jsonb;
begin
  if not exists (select 1 from ws_members where user_id = auth.uid() and role = 'owner') then raise exception 'Tylko właściciel zespołu może to zrobić'; end if;
  begin j := sa::jsonb; exception when others then raise exception 'To nie jest plik klucza JSON'; end;
  if j->>'client_email' is null or j->>'private_key' is null then raise exception 'W pliku brakuje client_email lub private_key'; end if;
  insert into private.secrets (key, value) values ('google_sa', sa) on conflict (key) do update set value = excluded.value;
  return j->>'client_email';
end $$;
revoke execute on function public.set_google_sa(text) from public, anon;
grant execute on function public.set_google_sa(text) to authenticated;
create or replace function public.google_robot() returns text
language sql stable security definer set search_path = public as $$
  select (value::jsonb)->>'client_email' from private.secrets where key = 'google_sa' and auth.uid() is not null
$$;
grant execute on function public.google_robot() to authenticated;
create or replace function public.gsync_config() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_object_agg(key, value) from private.secrets where key in ('google_sa', 'push_secret')
$$;
revoke execute on function public.gsync_config() from public, anon, authenticated;
grant execute on function public.gsync_config() to service_role;

-- ---------- podpis treści wydarzenia (żeby nie wysyłać tego samego tam i z powrotem) ----------
create or replace function public.gsync_sig(d jsonb) returns text language sql immutable as $$
  select md5(concat_ws('|', d->>'title', d->>'due', d->>'time', d->>'endTime', d->>'endDue', d->>'location', d->>'description', coalesce(d->>'cal', 'work'), d->>'owner'))
$$;
-- zapis wyniku wysyłki do Google (wywołuje funkcja gsync kluczem serwisowym)
create or replace function public.gsync_mark(ws uuid, item text, gid text, gcal text) returns void
language plpgsql security definer set search_path = public as $$
begin
  update ws_items set data = data || jsonb_build_object('gid', gid, 'gcal', gcal) || jsonb_build_object('gsrc', public.gsync_sig(data))
  where workspace_id = ws and id = item;
end $$;
-- wydarzenie pobrane z Google → Listo
create or replace function public.gsync_put(ws uuid, item text, d jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  d := d || jsonb_build_object('gsrc', public.gsync_sig(d));
  insert into ws_items (workspace_id, id, kind, data) values (ws, item, 'task', d)
  on conflict (workspace_id, id) do update set data = excluded.data;
end $$;
revoke execute on function public.gsync_mark(uuid, text, text, text), public.gsync_put(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.gsync_mark(uuid, text, text, text), public.gsync_put(uuid, text, jsonb) to service_role;

-- aplikacja nie może przypadkiem skasować powiązania z Google (np. stara kopia wydarzenia na telefonie)
create or replace function public.ws_items_keep_gsync() returns trigger language plpgsql as $$
begin
  if old.data ? 'gid' and not (new.data ? 'gid') and coalesce(new.data->>'kind', 'task') = 'event' then
    new.data := new.data || jsonb_build_object('gid', old.data->'gid', 'gcal', old.data->'gcal', 'gsrc', old.data->'gsrc');
  end if;
  return new;
end $$;
drop trigger if exists ws_items_keep_gsync on public.ws_items;
create trigger ws_items_keep_gsync before update on public.ws_items for each row execute function public.ws_items_keep_gsync();

-- każda zmiana wydarzenia w Listo → funkcja gsync (zapis w Kalendarzu Google)
create or replace function public.ws_items_gsync() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare url text; secret text; d jsonb; body jsonb;
begin
  if not exists (select 1 from private.secrets where key = 'google_sa') then return null; end if;
  select replace(value, '/functions/v1/push', '/functions/v1/gsync') into url from private.secrets where key = 'push_url';
  select value into secret from private.secrets where key = 'push_secret';
  if url is null or secret is null then return null; end if;
  if tg_op = 'DELETE' then
    if old.data->>'gid' is not null then body := jsonb_build_object('op', 'delete', 'gid', old.data->>'gid', 'gcal', old.data->>'gcal'); end if;
  else
    d := new.data;
    if new.kind <> 'task' then return null; end if;
    if coalesce(d->>'kind', 'task') <> 'event' then
      if tg_op = 'UPDATE' and old.data->>'gid' is not null then body := jsonb_build_object('op', 'delete', 'gid', old.data->>'gid', 'gcal', old.data->>'gcal'); end if;
    elsif coalesce(d->>'gsrc', '') <> public.gsync_sig(d) then
      body := jsonb_build_object('op', 'push', 'ws', new.workspace_id, 'id', new.id);
    end if;
  end if;
  if body is not null then
    perform net.http_post(url := url, body := body, headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', secret), timeout_milliseconds := 15000);
  end if;
  return null;
end $$;
drop trigger if exists ws_items_gsync on public.ws_items;
create trigger ws_items_gsync after insert or update or delete on public.ws_items for each row execute function public.ws_items_gsync();

-- pobieranie zmian z Google co 2 minuty (i pełne sprawdzenie raz na dobę)
create or replace function public.gsync_tick(full_sync boolean default false) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare url text; secret text;
begin
  if not exists (select 1 from private.secrets where key = 'google_sa') then return; end if;
  if not exists (select 1 from ws_gsync where work_cal is not null) and not exists (select 1 from ws_gcal_links) then return; end if;
  select replace(value, '/functions/v1/push', '/functions/v1/gsync') into url from private.secrets where key = 'push_url';
  select value into secret from private.secrets where key = 'push_secret';
  perform net.http_post(url := url, body := jsonb_build_object('op', 'pull', 'full', full_sync), headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', secret), timeout_milliseconds := 60000);
end $$;
revoke execute on function public.gsync_tick(boolean) from public, anon, authenticated;
do $$ begin
  perform cron.unschedule('listo-team-gsync') where exists (select 1 from cron.job where jobname = 'listo-team-gsync');
  perform cron.unschedule('listo-team-gsync-full') where exists (select 1 from cron.job where jobname = 'listo-team-gsync-full');
  perform cron.schedule('listo-team-gsync', '*/2 * * * *', 'select public.gsync_tick(false)');
  perform cron.schedule('listo-team-gsync-full', '15 2 * * *', 'select public.gsync_tick(true)');
end $$;
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'ws_gcal_links') then alter publication supabase_realtime add table public.ws_gcal_links; end if;
end $$;

-- ---------- administrator: blokady powiadomień i podgląd ustawień osób ----------
create or replace function public.set_notif_lock(ws uuid, target uuid, kinds jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin(ws) then raise exception 'Tylko administrator'; end if;
  update ws_members set notif_lock = coalesce(kinds, '[]'::jsonb) where workspace_id = ws and user_id = target;
end $$;
grant execute on function public.set_notif_lock(uuid, uuid, jsonb) to authenticated;
create or replace function public.ws_member_status(ws uuid) returns table (user_id uuid, notif_off jsonb, devices int, gcal text)
language sql stable security definer set search_path = public as $$
  select m.user_id,
    coalesce((select p.state->'settings'->'notifOff' from team_prefs p where p.user_id = m.user_id), '[]'::jsonb),
    (select count(*)::int from push_subs s where s.user_id = m.user_id),
    (select l.cal_id from ws_gcal_links l where l.workspace_id = ws and l.user_id = m.user_id)
  from ws_members m where m.workspace_id = ws and public.is_admin(ws)
$$;
grant execute on function public.ws_member_status(uuid) to authenticated;
-- nie można samemu zmienić swoich blokad
create or replace function public.ws_members_guard() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return new; end if;
  if new.user_id <> old.user_id or new.workspace_id <> old.workspace_id or new.email is distinct from old.email then raise exception 'forbidden'; end if;
  if new.role is distinct from old.role and (not public.is_admin(old.workspace_id) or old.role = 'owner' or new.role = 'owner') then raise exception 'forbidden'; end if;
  if new.notif_lock is distinct from old.notif_lock and not public.is_admin(old.workspace_id) then raise exception 'forbidden'; end if;
  return new;
end $$;

-- push: blokada administratora wygrywa z ustawieniem osoby
create or replace function public.ws_notify_push() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare url text; secret text; prefs jsonb; locked boolean;
begin
  select value into url from private.secrets where key = 'push_url';
  select value into secret from private.secrets where key = 'push_secret';
  if url is null or secret is null then return new; end if;
  if not exists (select 1 from push_subs where user_id = new.user_id) then return new; end if;
  select coalesce(m.notif_lock, '[]'::jsonb) ? new.kind into locked from ws_members m where m.workspace_id = new.workspace_id and m.user_id = new.user_id;
  if not coalesce(locked, false) then
    select p.state->'settings' into prefs from team_prefs p where p.user_id = new.user_id;
    if prefs is not null then
      if coalesce(prefs->'notifOff', '[]'::jsonb) ? new.kind then return new; end if;
      if new.task_id is not null and exists (select 1 from ws_items i where i.workspace_id = new.workspace_id and i.id = new.task_id
          and coalesce(prefs->'notifMuteProj', '[]'::jsonb) ? coalesce(i.data->>'projectId', 'inbox')) then return new; end if;
    end if;
  end if;
  perform net.http_post(url := url, body := jsonb_build_object('id', new.id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', secret), timeout_milliseconds := 8000);
  return new;
end $$;

-- ---------- przypomnienia: także o konkretnej godzinie (data.remindAt = 'RRRR-MM-DDTGG:MM') ----------
create or replace function public.ws_send_reminders() returns void
language plpgsql security definer set search_path = public as $$
declare r record; rcpt uuid; u text; at_ts timestamptz; stamp text; body text;
begin
  for r in
    select i.workspace_id, i.id, i.data, w.timezone
    from ws_items i join workspaces w on w.id = i.workspace_id
    where i.kind = 'task' and coalesce((i.data->>'completed')::boolean, false) = false
      and (coalesce(i.data->>'remindAt', '') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}'
        or (coalesce(i.data->>'due', '') ~ '^\d{4}-\d{2}-\d{2}$' and coalesce(i.data->>'time', '') ~ '^\d{2}:\d{2}$' and (i.data->>'due')::date between current_date - 1 and current_date + 2))
  loop
    if coalesce(r.data->>'remindAt', '') <> '' then
      at_ts := (replace(left(r.data->>'remindAt', 16), 'T', ' '))::timestamp at time zone r.timezone;
      stamp := 'at ' || left(r.data->>'remindAt', 16);
      body := 'Przypomnienie' || coalesce(' · termin: ' || nullif(r.data->>'due', ''), '') || coalesce(' ' || nullif(r.data->>'time', ''), '');
    else
      if coalesce(nullif(r.data->>'remind', '')::int, 10) < 0 then continue; end if;
      at_ts := ((r.data->>'due') || ' ' || (r.data->>'time'))::timestamp at time zone r.timezone - make_interval(mins => coalesce(nullif(r.data->>'remind', '')::int, 10));
      stamp := (r.data->>'due') || ' ' || (r.data->>'time') || ' ' || coalesce(nullif(r.data->>'remind', '')::int, 10);
      body := case when coalesce(nullif(r.data->>'remind', '')::int, 10) = 0 then 'Zaczyna się teraz' else 'Za ' || coalesce(nullif(r.data->>'remind', '')::int, 10) || ' min' end
        || ' · ' || (r.data->>'time') || coalesce('–' || nullif(r.data->>'endTime', ''), '') || coalesce(' · ' || nullif(r.data->>'location', ''), '');
    end if;
    if at_ts > now() or at_ts < now() - interval '3 minutes' then continue; end if;
    begin
      insert into ws_reminders_sent (workspace_id, task_id, stamp) values (r.workspace_id, r.id, stamp);
    exception when unique_violation then continue;
    end;
    for u in select jsonb_array_elements_text(case when jsonb_array_length(coalesce(r.data->'assignees', '[]'::jsonb)) > 0 then r.data->'assignees' else jsonb_build_array(coalesce(r.data->>'owner', r.data->>'createdBy')) end) loop
      begin rcpt := u::uuid; exception when others then continue; end;
      if exists (select 1 from ws_members where workspace_id = r.workspace_id and user_id = rcpt) then
        insert into ws_notifications (workspace_id, user_id, kind, task_id, title, body) values (r.workspace_id, rcpt, 'reminder', r.id, coalesce(r.data->>'title', 'Zadanie'), body);
      end if;
    end loop;
  end loop;
  delete from ws_reminders_sent where sent_at < now() - interval '7 days';
  delete from ws_notifications where created_at < now() - interval '60 days';
end $$;
revoke execute on function public.ws_send_reminders() from public, anon, authenticated;

-- ---------- funkcje zespołu włączane przez właściciela (np. projekty, raporty dla administratorów) ----------
alter table public.workspaces add column if not exists settings jsonb not null default '{}'::jsonb;
create or replace function public.workspaces_guard() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and new.settings is distinct from old.settings
     and not exists (select 1 from ws_members where workspace_id = old.id and user_id = auth.uid() and role = 'owner') then
    raise exception 'Funkcje zespołu zmienia tylko właściciel';
  end if;
  return new;
end $$;
drop trigger if exists workspaces_guard on public.workspaces;
create trigger workspaces_guard before update on public.workspaces for each row execute function public.workspaces_guard();
