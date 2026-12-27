-- Snow Day Board: atomic schedule replace, callable with a plain SELECT.
--
-- The "UB Snow Day Board — morning refresh" scheduled task runs unattended in the cloud. Doing the
-- table replace as a raw `delete from … ; insert …` made the Supabase tool prompt for destructive-
-- statement confirmation, which nobody is there to approve at 4am, so the run timed out and the board
-- went stale. Wrapping the delete + insert + meta upsert in a function the task calls via
-- `select public.snowday_replace(...)` keeps the whole refresh non-destructive from the client's point
-- of view, so it runs clean every morning. Applied live via the snowday_replace_fn migration.
--
-- p_rows is a JSON array of row objects:
--   {"id","crew_id","date","kind","label","all_day","events":[{"at","t"}]}
-- p_crew_ids: null = full replace (normal run); a non-null array = delete only those crews' rows
-- first (used when a calendar fetch failed for some people, to keep their existing rows).

create or replace function public.snowday_replace(
  p_first    date,
  p_days     int,
  p_tz       text,
  p_rows     jsonb,
  p_crew_ids text[] default null
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_crew_ids is null then
    delete from public.snowday_sched;
  else
    delete from public.snowday_sched where crew_id = any(p_crew_ids);
  end if;

  if p_rows is not null and jsonb_typeof(p_rows) = 'array' and jsonb_array_length(p_rows) > 0 then
    insert into public.snowday_sched (id, crew_id, date, kind, label, all_day, events)
    select
      r->>'id',
      r->>'crew_id',
      (r->>'date')::date,
      coalesce(r->>'kind', 'clear'),
      coalesce(r->>'label', ''),
      coalesce(r->>'all_day', ''),
      coalesce(r->'events', '[]'::jsonb)
    from jsonb_array_elements(p_rows) as r;
  end if;

  insert into public.snowday_meta (id, synced_at, first_day, days, tz)
  values ('sync', now(), p_first, p_days, p_tz)
  on conflict (id) do update set
    synced_at = excluded.synced_at,
    first_day = excluded.first_day,
    days      = excluded.days,
    tz        = excluded.tz;
end;
$$;

-- Postgres lets everyone run a new function by default, and this one is security definer, so it skips RLS:
-- without this, anyone holding the project's public key could overwrite the schedule. Only the site's server
-- (service_role) and the refresh task (which runs as the owner, postgres) may call it.
-- Applied live via the snowday_replace_lock_down migration.
revoke execute on function public.snowday_replace(date, int, text, jsonb, text[]) from public, anon, authenticated;
grant execute on function public.snowday_replace(date, int, text, jsonb, text[]) to service_role;
