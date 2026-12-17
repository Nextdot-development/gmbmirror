-- GMBmirror: Review Requests (tracked review links).
-- check: select to_regclass('public.review_requests') is not null
-- Needs 20261121000000_gmbmirror_core.sql only. Safe to run again. It only adds: no row is changed, copied or deleted.
-- One row per tracked link: a random code, the business it belongs to and three times. There is deliberately no column for
-- a customer's name, phone number (or a hash of it), message, IP address or browser. Rows are deleted after 90 days by the
-- daily clean-up, and with their location or account.
create table if not exists public.review_requests (
  code         text primary key check (code ~ '^[A-Za-z0-9]{12}$'),
  user_id      uuid not null,
  location_id  text not null,
  created_at   timestamptz not null default now(),
  opened_at    timestamptz,
  clicked_at   timestamptz,
  foreign key (user_id, location_id) references public.locations (user_id, id) on delete cascade
);
create index if not exists review_requests_by_location on public.review_requests (user_id, location_id, created_at desc);
create index if not exists review_requests_by_age on public.review_requests (created_at);

-- Read and written by the server only, like jobs: Row Level Security on, no policy, nothing granted to the public keys.
alter table public.review_requests enable row level security;
revoke all on public.review_requests from anon, authenticated;
