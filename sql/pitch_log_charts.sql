-- Pitch Log: Charts tab (additive only - new tables + one new function)

create table if not exists pitch_log.pl_chart_cache (
  user_id uuid not null references auth.users(id),
  chart_key text not null default 'hot-country',
  status text not null default 'ready' check (status in ('partial','ready','error')),
  songs jsonb not null default '[]'::jsonb,
  note text default '',
  sources jsonb not null default '[]'::jsonb,
  fetched_at timestamptz not null default now(),
  primary key (user_id, chart_key)
);
alter table pitch_log.pl_chart_cache enable row level security;
create policy "pl_chart_cache: own" on pitch_log.pl_chart_cache for all
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "app_gate" on pitch_log.pl_chart_cache for all
  using (platform.has_app_access('pitch_log')) with check (platform.has_app_access('pitch_log'));
grant select, insert, update, delete on pitch_log.pl_chart_cache to authenticated, service_role;

create table if not exists pitch_log.pl_chart_usage (
  user_id uuid not null references auth.users(id),
  day date not null default current_date,
  refreshes integer not null default 0,
  primary key (user_id, day)
);
alter table pitch_log.pl_chart_usage enable row level security;
grant select, insert, update on pitch_log.pl_chart_usage to service_role;

-- Own daily counter for chart refreshes (separate from the 20/day AI Lookup cap): 15/day
create or replace function public.pitch_log_use_chart_refresh()
returns text language plpgsql security definer set search_path to '' as $$
declare n int;
begin
  if (select auth.uid()) is null or not platform.has_app_access('pitch_log') then
    return 'no_access';
  end if;
  insert into pitch_log.pl_chart_usage (user_id, day, refreshes)
  values ((select auth.uid()), current_date, 1)
  on conflict (user_id, day)
  do update set refreshes = pitch_log.pl_chart_usage.refreshes + 1
  where pitch_log.pl_chart_usage.refreshes < 15
  returning refreshes into n;
  if n is null then return 'cap_reached'; end if;
  return 'ok';
end $$;
revoke all on function public.pitch_log_use_chart_refresh() from public, anon;
grant execute on function public.pitch_log_use_chart_refresh() to authenticated, service_role;
