-- Snow Day Board: statuses set by hand by tapping a block (busy / on snow / out).
--
-- The morning refresh task replaces every row of snowday_sched from Google Calendar (snowday_replace),
-- so a hand-set status can't live there or it would be wiped the next morning. It lives here instead,
-- one row per person per day, and /api/snow/board lays it over the calendar row for that day. Deleting
-- the row ("Back to calendar") shows the calendar again. Removing someone from snowday_crew removes
-- their hand-set statuses too.
--
-- Not applied live yet: run this once in the Supabase SQL editor (or as a migration) before the
-- tap-to-edit sheet can save. Until then the board still loads and says editing isn't set up.

create table if not exists public.snowday_override (
  id          text primary key,                    -- crewId__YYYY-MM-DD (same key as snowday_sched)
  crew_id     text not null references public.snowday_crew(id) on delete cascade,
  date        date not null,
  kind        text not null check (kind in ('busy', 'snow', 'out')),
  note        text not null default '' check (char_length(note) <= 60),
  set_by      text,                                -- Clerk user id of whoever set it
  set_by_name text not null default '',
  set_at      timestamptz not null default now()
);
create index if not exists snowday_override_date_idx on public.snowday_override (date);

-- Same as the other snowday tables: only the service-role key (the app's API routes) reads or writes.
alter table public.snowday_override enable row level security;
