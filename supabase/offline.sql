-- Offline logging: jobs saved on a phone with no signal upload later with a one-time key,
-- so a retry after a dropped connection can never create the same job twice (and bill it twice).
-- Run in the Supabase SQL editor. Safe to re-run. Until it's run, online logging works as before;
-- jobs saved offline just wait on the phone and upload once this is in place.

alter table public.graffiti_incidents add column if not exists client_key text;
create unique index if not exists graffiti_incidents_client_key on public.graffiti_incidents (client_key) where client_key is not null;

alter table public.jobs add column if not exists client_key text;
create unique index if not exists jobs_client_key on public.jobs (client_key) where client_key is not null;
