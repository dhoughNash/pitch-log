-- Pitch Log: 7-day free preview, then a paid subscription. Run once, in the Supabase SQL editor.
-- What it does:
--   1. Adds pitch_log.pl_subscriptions (one row per user: trial dates + Stripe ids).
--   2. Keeps YOU on a free "comp" plan (every account that already has Pitch Log access).
--   3. Adds signup helper functions the app calls (start the trial, report status).
--   4. After the preview ends (and no subscription), the account becomes READ-ONLY: data stays visible, writes are blocked.
--   5. AI lookups become monthly limits (trial 10 total, paid 40 per month, you 1000) instead of 20/day for everyone.
--   6. The weekly top-20 chart is built from YOUR account only and shown to every user.
-- Limits and the chart owner live in pitch_log.pl_settings, so you can change them later without touching code.

begin;

-- 1. Subscriptions -----------------------------------------------------------------------------
create table if not exists pitch_log.pl_subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  status text not null default 'trialing'
    check (status in ('trialing','active','past_due','canceled','comp')),
  trial_ends_at timestamptz not null default (now() + interval '7 days'),
  current_period_end timestamptz,
  stripe_customer_id text,
  stripe_subscription_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists pl_subscriptions_customer_idx on pitch_log.pl_subscriptions (stripe_customer_id);
alter table pitch_log.pl_subscriptions enable row level security;
drop policy if exists "pl_subscriptions: read own" on pitch_log.pl_subscriptions;
create policy "pl_subscriptions: read own" on pitch_log.pl_subscriptions for select to authenticated
  using ((select auth.uid()) = user_id);
-- No insert/update/delete policies on purpose: only the signup function and the Stripe webhook (service role) change rows.
grant select on pitch_log.pl_subscriptions to authenticated;
grant all on pitch_log.pl_subscriptions to service_role;

-- Settings (read only by the functions below; no one can read or write this from the app).
create table if not exists pitch_log.pl_settings (key text primary key, value text not null);
alter table pitch_log.pl_settings enable row level security;
grant select on pitch_log.pl_settings to service_role;
insert into pitch_log.pl_settings (key, value) values
  ('chart_owner', '5d6bb79e-4293-49af-8b8c-31fbf86f09d4'),
  ('trial_ai_limit', '10'),
  ('paid_ai_limit', '40'),
  ('comp_ai_limit', '1000')
on conflict (key) do nothing;

-- 2. You stay free: every account that already has Pitch Log access becomes "comp".
insert into pitch_log.pl_subscriptions (user_id, status)
select user_id, 'comp' from platform.app_access where app = 'pitch_log' and status = 'active'
on conflict (user_id) do nothing;

-- 3. Entitlement + helpers ------------------------------------------------------------------------
create or replace function pitch_log.is_entitled()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from pitch_log.pl_subscriptions s
    where s.user_id = (select auth.uid())
      and (
        s.status in ('active','comp')
        or (s.status = 'trialing' and s.trial_ends_at > now())
        or (s.status in ('past_due','canceled') and coalesce(s.current_period_end, '-infinity'::timestamptz) > now())
      )
  );
$$;
revoke all on function pitch_log.is_entitled() from public, anon;
grant execute on function pitch_log.is_entitled() to authenticated;

create or replace function pitch_log.setting_int(p_key text, p_default int)
returns int language sql stable security definer set search_path = '' as $$
  select coalesce((select value::int from pitch_log.pl_settings where key = p_key), p_default);
$$;
revoke all on function pitch_log.setting_int(text, int) from public, anon, authenticated;

-- Status the app shows (trial days left, AI use, whether this user owns the shared chart).
create or replace function public.pitch_log_status()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  s pitch_log.pl_subscriptions%rowtype;
  lim int; used int; from_day date;
begin
  if uid is null then return null; end if;
  select * into s from pitch_log.pl_subscriptions where user_id = uid;
  if not found then return jsonb_build_object('status', 'none', 'entitled', false); end if;
  lim := case s.status when 'trialing' then pitch_log.setting_int('trial_ai_limit', 10)
                       when 'comp' then pitch_log.setting_int('comp_ai_limit', 1000)
                       else pitch_log.setting_int('paid_ai_limit', 40) end;
  from_day := case when s.status = 'trialing' then s.created_at::date else date_trunc('month', current_date)::date end;
  select coalesce(sum(lookups), 0) into used from pitch_log.pl_ai_usage where user_id = uid and day >= from_day;
  return jsonb_build_object(
    'status', s.status,
    'entitled', pitch_log.is_entitled(),
    'trial_ends_at', s.trial_ends_at,
    'current_period_end', s.current_period_end,
    'has_customer', s.stripe_customer_id is not null,
    'ai_used', used,
    'ai_limit', lim,
    'chart_owner', uid::text = (select value from pitch_log.pl_settings where key = 'chart_owner')
  );
end $$;
revoke all on function public.pitch_log_status() from public, anon;
grant execute on function public.pitch_log_status() to authenticated;

-- Called by the app right after a user signs in. First time: grants Pitch Log access and starts the 7-day preview.
create or replace function public.pitch_log_start_trial()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare uid uuid := (select auth.uid());
begin
  if uid is null then raise exception 'not authenticated'; end if;
  insert into platform.app_access (user_id, app) values (uid, 'pitch_log') on conflict do nothing;
  insert into pitch_log.pl_subscriptions (user_id) values (uid) on conflict (user_id) do nothing;
  return public.pitch_log_status();
end $$;
revoke all on function public.pitch_log_start_trial() from public, anon;
grant execute on function public.pitch_log_start_trial() to authenticated;

-- 4. Read-only after the preview ends: reading needs app access; writing also needs an active preview/subscription.
do $$
declare t text;
begin
  foreach t in array array['pl_artist_sheets','pl_artist_writing_stats','pl_chart_cache','pl_contacts','pl_pitch_songs','pl_pitches'] loop
    execute format('drop policy if exists app_gate on pitch_log.%I', t);
    execute format('drop policy if exists app_gate_read on pitch_log.%I', t);
    execute format('drop policy if exists app_gate_ins on pitch_log.%I', t);
    execute format('drop policy if exists app_gate_upd on pitch_log.%I', t);
    execute format('drop policy if exists app_gate_del on pitch_log.%I', t);
    execute format('create policy app_gate_read on pitch_log.%I as restrictive for select to authenticated using (platform.has_app_access(''pitch_log''))', t);
    execute format('create policy app_gate_ins on pitch_log.%I as restrictive for insert to authenticated with check (platform.has_app_access(''pitch_log'') and pitch_log.is_entitled())', t);
    execute format('create policy app_gate_upd on pitch_log.%I as restrictive for update to authenticated using (platform.has_app_access(''pitch_log'') and pitch_log.is_entitled()) with check (platform.has_app_access(''pitch_log'') and pitch_log.is_entitled())', t);
    execute format('create policy app_gate_del on pitch_log.%I as restrictive for delete to authenticated using (platform.has_app_access(''pitch_log'') and pitch_log.is_entitled())', t);
  end loop;
end $$;

-- 5. Monthly AI limits (same function name, so the Netlify functions need no change) -----------------
create or replace function public.pitch_log_use_lookup()
returns text language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  s pitch_log.pl_subscriptions%rowtype;
  lim int; used int; today int; from_day date;
begin
  if uid is null or not platform.has_app_access('pitch_log') or not pitch_log.is_entitled() then
    return 'no_access';
  end if;
  perform pg_advisory_xact_lock(hashtext('pl_ai:' || uid::text));
  select * into s from pitch_log.pl_subscriptions where user_id = uid;
  lim := case s.status when 'trialing' then pitch_log.setting_int('trial_ai_limit', 10)
                       when 'comp' then pitch_log.setting_int('comp_ai_limit', 1000)
                       else pitch_log.setting_int('paid_ai_limit', 40) end;
  from_day := case when s.status = 'trialing' then s.created_at::date else date_trunc('month', current_date)::date end;
  select coalesce(sum(lookups), 0) into used from pitch_log.pl_ai_usage where user_id = uid and day >= from_day;
  select coalesce(sum(lookups), 0) into today from pitch_log.pl_ai_usage where user_id = uid and day = current_date;
  if used >= lim or today >= 20 then return 'cap_reached'; end if;
  insert into pitch_log.pl_ai_usage (user_id, day, lookups) values (uid, current_date, 1)
  on conflict (user_id, day) do update set lookups = pitch_log.pl_ai_usage.lookups + 1;
  return 'ok';
end $$;

-- 6. One shared chart, built from the chart owner's account --------------------------------------------
create or replace function public.pitch_log_use_chart_refresh()
returns text language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if (select auth.uid()) is null or not platform.has_app_access('pitch_log') then return 'no_access'; end if;
  if (select auth.uid())::text <> (select value from pitch_log.pl_settings where key = 'chart_owner') then return 'no_access'; end if;
  insert into pitch_log.pl_chart_usage (user_id, day, refreshes) values ((select auth.uid()), current_date, 1)
  on conflict (user_id, day) do update set refreshes = pitch_log.pl_chart_usage.refreshes + 1
  where pitch_log.pl_chart_usage.refreshes < 15
  returning refreshes into n;
  if n is null then return 'cap_reached'; end if;
  return 'ok';
end $$;

create or replace function public.pitch_log_get_chart(p_key text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select to_jsonb(c) from pitch_log.pl_chart_cache c
  where c.chart_key = p_key
    and c.user_id::text = (select value from pitch_log.pl_settings where key = 'chart_owner')
    and platform.has_app_access('pitch_log')
  limit 1;
$$;
revoke all on function public.pitch_log_get_chart(text) from public, anon;
grant execute on function public.pitch_log_get_chart(text) to authenticated;

commit;
