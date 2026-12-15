-- Snow Day Board: crew-availability + weather view inside the Snow removal tab.
-- Populated by the "UB Snow Day Board — morning refresh" scheduled task, which pulls each crew
-- member's Google Calendar and upserts here via the service-role key. The app reads it through
-- /api/snow/board (service role, server-only). Already applied live via the snowday_board_tables
-- migration; this file is the source-of-truth copy.

create table if not exists public.snowday_crew (
  id   text primary key,
  name text not null,
  sort int  not null default 0
);

create table if not exists public.snowday_sched (
  id      text primary key,            -- crewId__YYYY-MM-DD
  crew_id text not null references public.snowday_crew(id) on delete cascade,
  date    date not null,
  kind    text not null,               -- out | snow | booked
  label   text not null default '',
  all_day text not null default '',
  events  jsonb not null default '[]'::jsonb
);
create index if not exists snowday_sched_date_idx on public.snowday_sched (date);

create table if not exists public.snowday_meta (
  id        text primary key,          -- single row id = 'sync'
  synced_at timestamptz,
  first_day date,
  days      int,
  tz        text
);

-- All access is via the service-role key (API routes + the refresh task), which bypasses RLS.
-- RLS on with no policies means anon/auth keys get nothing.
alter table public.snowday_crew  enable row level security;
alter table public.snowday_sched enable row level security;
alter table public.snowday_meta  enable row level security;
