-- GMBmirror: Citation Audit.
-- check: select coalesce((select pg_get_constraintdef(oid) like '%citations%' from pg_constraint where conname = 'location_records_key_check' and conrelid = to_regclass('public.location_records')), false)
-- Needs 20261121000000_gmbmirror_core.sql only. Safe to run again. No row is changed, copied or deleted.
-- The audit of a location is one more record in location_records (key 'citations'): listing links, our own comparison
-- results, the owner's answers and times. The table's existing rules apply to it: Row Level Security on, a signed-in user
-- reads only their own rows, nobody writes with the public keys, and it is deleted with its location or account.
alter table public.location_records drop constraint if exists location_records_key_check;
alter table public.location_records add constraint location_records_key_check check (key in (
  'business', 'checks', 'replies', 'posts', 'guide', 'places', 'growth', 'automation_log', 'reports',
  'share_events', 'review_stats', 'insights_notes', 'gbp_scores', 'citations'));
