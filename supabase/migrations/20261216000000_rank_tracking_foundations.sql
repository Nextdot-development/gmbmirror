-- GMBmirror: foundations for local rank tracking (Phase 1).
-- check: select to_regclass('public.tracked_keywords') is not null and to_regclass('public.visibility_scans') is not null and to_regclass('public.visibility_scans_one_active') is not null and coalesce((select pg_get_constraintdef(oid) like '%visibility_scan%' from pg_constraint where conname = 'jobs_kind_check' and conrelid = to_regclass('public.jobs')), false)
-- Needs PostgreSQL 15 or later and 20261121000000_gmbmirror_core.sql. Safe to run again. It only adds: no row is changed,
-- copied or deleted, and no table or column is dropped. Saved search phrases and scans stay where they are
-- (location_records, keys 'business' and 'places'). The job kind rule is replaced by a wider one, and claim_next_job by
-- the same function with the two new kinds placed last.

-- 1. Search phrases a location tracks. Nothing writes here yet (keyword management is Phase 2).
create table if not exists public.tracked_keywords (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null,
  location_id  text not null,
  phrase       text not null check (char_length(btrim(phrase)) between 1 and 80),
  -- The phrase without differences in capitals and spacing: what "the same phrase" means.
  phrase_key   text not null generated always as (lower(regexp_replace(btrim(phrase), '\s+', ' ', 'g'))) stored,
  enabled      boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  foreign key (user_id, location_id) references public.locations (user_id, id) on delete cascade,
  constraint tracked_keywords_one_per_phrase unique (user_id, location_id, phrase_key),
  -- Lets visibility_scans refer to a keyword of the same user and location only.
  constraint tracked_keywords_owner unique (user_id, location_id, id)
);

-- 2. Runs of the visibility scan: what was asked for, whether it is running, and how it ended. This is the record of the
-- run, not of its results: no positions, no competitors, no names and no coordinates.
create table if not exists public.visibility_scans (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null,
  location_id      text not null,
  keyword_id       uuid,
  phrase           text not null check (char_length(btrim(phrase)) between 1 and 80),
  phrase_key       text not null generated always as (lower(regexp_replace(btrim(phrase), '\s+', ' ', 'g'))) stored,
  place_id         text not null,
  trigger          text not null check (trigger in ('manual', 'weekly')),
  status           text not null default 'running' check (status in ('running', 'succeeded', 'incomplete', 'failed')),
  failure_reason   text check (failure_reason in ('app_limit', 'busy', 'google_quota', 'refused', 'centre', 'timeout', 'unavailable', 'interrupted')),
  points_total     smallint not null default 25 check (points_total > 0),
  points_measured  smallint check (points_measured between 0 and points_total),
  -- A run that stopped without an answer (a crash) counts as ended after this time.
  lease_until      timestamptz,
  lease_token      uuid,
  started_at       timestamptz not null default now(),
  finished_at      timestamptz,
  foreign key (user_id, location_id) references public.locations (user_id, id) on delete cascade,
  foreign key (user_id, location_id, keyword_id) references public.tracked_keywords (user_id, location_id, id) on delete set null (keyword_id),
  constraint visibility_scans_running_lease check ((status = 'running') = (lease_token is not null and lease_until is not null)),
  constraint visibility_scans_finished check ((status = 'running') = (finished_at is null)),
  constraint visibility_scans_reason check ((status = 'failed') = (failure_reason is not null))
);

-- One active scan per location and keyword, whoever starts it.
create unique index if not exists visibility_scans_one_active on public.visibility_scans (user_id, location_id, phrase_key) where status = 'running';
create index if not exists visibility_scans_by_location on public.visibility_scans (user_id, location_id, started_at desc);
create index if not exists visibility_scans_by_keyword on public.visibility_scans (user_id, location_id, keyword_id) where keyword_id is not null;

-- 3. Access: a signed-in user may read their own rows and write nothing. The app writes from the server only.
alter table public.tracked_keywords enable row level security;
alter table public.visibility_scans enable row level security;
revoke all on public.tracked_keywords, public.visibility_scans from anon, authenticated;
grant select on public.tracked_keywords, public.visibility_scans to authenticated;
drop policy if exists "own keywords read" on public.tracked_keywords;
create policy "own keywords read" on public.tracked_keywords for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists "own scans read" on public.visibility_scans;
create policy "own scans read" on public.visibility_scans for select to authenticated using ((select auth.uid()) = user_id);

-- 4. Job kinds for later phases. Nothing queues them yet.
alter table public.jobs drop constraint if exists jobs_kind_check;
alter table public.jobs add constraint jobs_kind_check check (kind in ('publish_post', 'review_sweep', 'refresh_profile', 'monthly_report', 'visibility_scan', 'weekly_visibility_report'));

create or replace function public.claim_next_job(p_now timestamptz, p_lease_seconds integer)
returns setof public.jobs
language sql
as $$
  with next as (
    select id from public.jobs
    where (status in ('queued', 'waiting') and run_at <= p_now)
       or (status = 'running' and lease_until <= p_now)
    order by case kind when 'publish_post' then 0 when 'review_sweep' then 1 when 'refresh_profile' then 2 when 'monthly_report' then 3
                       when 'visibility_scan' then 4 else 5 end,
             run_at
    for update skip locked
    limit 1
  )
  update public.jobs j
     set status = 'running',
         attempts = j.attempts + 1,
         lease_until = p_now + make_interval(secs => p_lease_seconds),
         lease_token = gen_random_uuid(),
         updated_at = now(),
         log = (select coalesce(jsonb_agg(t.e order by t.n), '[]'::jsonb)
                  from jsonb_array_elements(
                         jsonb_build_array(jsonb_build_object('at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                           'status', 'running', 'message', 'Attempt ' || (j.attempts + 1) || ' started.')) || j.log
                       ) with ordinality as t (e, n)
                 where t.n <= 30)
    from next
   where j.id = next.id
  returning j.*;
$$;
revoke all on function public.claim_next_job(timestamptz, integer) from public, anon, authenticated;
