-- Merge duplicate accounts (Admin -> Merge accounts).
--
-- When one person has signed in with several emails, the owner picks the main account and folds the others into
-- it. The Clerk side (permissions, linkedTo / linkedAccounts) lives in lib/accountLinks.ts. This file is the
-- database side: every record that points at the folded-in account's Clerk id is moved to the main account's id,
-- and each moved row is written down so the merge can be undone exactly.
--
-- Nothing is deleted except one case: if both accounts are on the same snow route, the folded-in account's
-- route assignee row is removed (the main account is already there). That row is saved in full in
-- account_merge_moves.removed_row and put back on undo.
--
-- Only the server (service role) can run any of this. Additive: two new tables and three functions.

create table if not exists public.account_merges (
  id               bigint generated always as identity primary key,
  primary_id       text        not null,           -- Clerk user id of the main account
  secondary_id     text        not null,           -- Clerk user id of the account folded into it
  merged_at        timestamptz not null default now(),
  merged_by        text,                            -- Clerk user id of whoever ran the merge (the owner)
  secondary_before jsonb,                           -- the folded-in account's switches before the merge (put back on undo)
  counts           jsonb       not null default '{}'::jsonb,  -- what moved, by "table.column"
  undone_at        timestamptz,
  undone_by        text
);
create index if not exists account_merges_secondary_idx on public.account_merges (secondary_id);

create table if not exists public.account_merge_moves (
  id          bigint generated always as identity primary key,
  merge_id    bigint not null references public.account_merges(id) on delete cascade,
  tbl         text   not null,
  col         text   not null,
  row_pk      text   not null,
  removed_row jsonb                                  -- set only when the row was removed instead of moved
);
create index if not exists account_merge_moves_merge_idx on public.account_merge_moves (merge_id);

alter table public.account_merges      enable row level security;
alter table public.account_merge_moves enable row level security;
revoke all on public.account_merges, public.account_merge_moves from anon, authenticated;

-- Every column that holds a Clerk user id: (table, column, primary key column).
create or replace function public.account_merge_targets()
returns table (tbl text, col text, pk text)
language sql immutable
set search_path = public
as $$
  values
    ('graffiti_incidents',            'created_by',   'id'),
    ('graffiti_incidents',            'claimed_by',   'id'),
    ('graffiti_incidents',            'deleted_by',   'id'),
    ('graffiti_photos',               'added_by',     'id'),
    ('graffiti_history',              'created_by',   'id'),
    ('graffiti_invoices',             'invoiced_by',  'id'),
    ('job_invoices',                  'invoiced_by',  'id'),
    ('jobs',                          'created_by',   'id'),
    ('sidewalk_jobs',                 'created_by',   'id'),
    ('snow_dispatch_locations',       'assigned_to',  'id'),
    ('snow_dispatch_route_assignees', 'user_id',      'id'),
    ('snow_dispatch_log',             'by_user',      'id'),
    ('snowday_override',              'set_by',       'id'),
    ('patrol_points',                 'user_id',      'id'),
    ('push_devices',                  'user_id',      'token'),
    ('coverage_cells',                'last_by',      'cell'),
    ('tab_content',                   'updated_by',   'tab'),
    ('project_suggestions',           'submitter_id', 'id'),
    ('project_suggestions',           'reviewed_by',  'id')
$$;

-- How many records point at an account, by "table.column". Read only.
create or replace function public.account_merge_preview(p_user text)
returns jsonb
language plpgsql stable
set search_path = public
as $$
declare
  t record;
  n bigint;
  res jsonb := '{}'::jsonb;
begin
  for t in select * from public.account_merge_targets() loop
    if to_regclass('public.' || t.tbl) is null then continue; end if;
    execute format('select count(*) from public.%I where %I = $1', t.tbl, t.col) into n using p_user;
    if n > 0 then res := res || jsonb_build_object(t.tbl || '.' || t.col, n); end if;
  end loop;
  return res;
end;
$$;

-- Moves every record of a merge's folded-in account to its main account, in one transaction. Returns the counts.
create or replace function public.account_merge_move(p_merge_id bigint)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  m public.account_merges%rowtype;
  t record;
  n bigint;
  res jsonb := '{}'::jsonb;
begin
  select * into m from public.account_merges where id = p_merge_id for update;
  if not found then raise exception 'merge % not found', p_merge_id; end if;
  if m.undone_at is not null then raise exception 'merge % was undone', p_merge_id; end if;
  if m.primary_id = m.secondary_id then raise exception 'same account'; end if;

  -- Same snow route for both: drop the folded-in account's row (the main account is already on it), saved for undo.
  with gone as (
    delete from public.snow_dispatch_route_assignees s
     where s.user_id = m.secondary_id
       and exists (select 1 from public.snow_dispatch_route_assignees p where p.route_id = s.route_id and p.user_id = m.primary_id)
    returning s.*
  )
  insert into public.account_merge_moves (merge_id, tbl, col, row_pk, removed_row)
  select p_merge_id, 'snow_dispatch_route_assignees', 'user_id', gone.id::text, to_jsonb(gone) from gone;
  get diagnostics n = row_count;
  if n > 0 then res := res || jsonb_build_object('snow_dispatch_route_assignees.duplicate', n); end if;

  for t in select * from public.account_merge_targets() loop
    if to_regclass('public.' || t.tbl) is null then continue; end if;
    execute format(
      'with moved as (update public.%1$I set %2$I = $1 where %2$I = $2 returning %3$I::text as pk)
       insert into public.account_merge_moves (merge_id, tbl, col, row_pk) select $3, %1$L, %2$L, pk from moved',
      t.tbl, t.col, t.pk
    ) using m.primary_id, m.secondary_id, p_merge_id;
    get diagnostics n = row_count;
    if n > 0 then res := res || jsonb_build_object(t.tbl || '.' || t.col, n); end if;
  end loop;

  update public.account_merges set counts = res where id = p_merge_id;
  return res;
end;
$$;

-- Puts back exactly the rows a merge moved (only rows that still point at the main account), and any removed
-- route assignee rows. Records made after the merge stay with the main account. Returns the counts put back.
create or replace function public.account_merge_undo(p_merge_id bigint, p_by text)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  m public.account_merges%rowtype;
  t record;
  pkcol text;
  n bigint;
  res jsonb := '{}'::jsonb;
begin
  select * into m from public.account_merges where id = p_merge_id for update;
  if not found then raise exception 'merge % not found', p_merge_id; end if;
  if m.undone_at is not null then return m.counts; end if;

  for t in select distinct mv.tbl, mv.col from public.account_merge_moves mv where mv.merge_id = p_merge_id and mv.removed_row is null loop
    select g.pk into pkcol from public.account_merge_targets() g where g.tbl = t.tbl and g.col = t.col;
    if pkcol is null or to_regclass('public.' || t.tbl) is null then continue; end if;
    execute format(
      'update public.%1$I x set %2$I = $1
         from public.account_merge_moves mv
        where mv.merge_id = $3 and mv.tbl = %1$L and mv.col = %2$L and mv.removed_row is null
          and x.%3$I::text = mv.row_pk and x.%2$I = $2',
      t.tbl, t.col, pkcol
    ) using m.secondary_id, m.primary_id, p_merge_id;
    get diagnostics n = row_count;
    if n > 0 then res := res || jsonb_build_object(t.tbl || '.' || t.col, n); end if;
  end loop;

  insert into public.snow_dispatch_route_assignees
  select (jsonb_populate_record(null::public.snow_dispatch_route_assignees, mv.removed_row)).*
    from public.account_merge_moves mv
   where mv.merge_id = p_merge_id and mv.removed_row is not null and mv.tbl = 'snow_dispatch_route_assignees'
  on conflict do nothing;
  get diagnostics n = row_count;
  if n > 0 then res := res || jsonb_build_object('snow_dispatch_route_assignees.duplicate', n); end if;

  update public.account_merges set undone_at = now(), undone_by = p_by where id = p_merge_id;
  return res;
end;
$$;

revoke all on function public.account_merge_targets()                from public, anon, authenticated;
revoke all on function public.account_merge_preview(text)            from public, anon, authenticated;
revoke all on function public.account_merge_move(bigint)             from public, anon, authenticated;
revoke all on function public.account_merge_undo(bigint, text)       from public, anon, authenticated;
grant execute on function public.account_merge_targets()             to service_role;
grant execute on function public.account_merge_preview(text)         to service_role;
grant execute on function public.account_merge_move(bigint)          to service_role;
grant execute on function public.account_merge_undo(bigint, text)    to service_role;
