-- Push notifications: one row per phone that has the crew app installed and allowed notifications.
-- Run in the Supabase SQL editor. Safe to re-run.

create table if not exists public.push_devices (
  token       text primary key,                 -- the phone's push token (APNs on iPhone, FCM on Android)
  platform    text not null check (platform in ('ios', 'android')),
  user_id     text not null,                    -- Clerk user id
  user_name   text,
  created_at  timestamptz not null default now(),
  last_seen   timestamptz not null default now()
);

create index if not exists push_devices_user_idx on public.push_devices (user_id);

-- Only the server (service role) touches this table; nobody gets direct access from the browser.
alter table public.push_devices enable row level security;
