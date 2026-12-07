-- Pitch Log: export my data + delete my data. Run once in the Supabase SQL editor.

-- Export: runs as the signed-in user, so row-level security limits it to their own rows.
create or replace function public.pitch_log_export_my_data()
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'exported_at', now(),
    'app', 'pitch_log',
    'pitches',        coalesce((select jsonb_agg(to_jsonb(t)) from pitch_log.pl_pitches t), '[]'::jsonb),
    'pitch_songs',    coalesce((select jsonb_agg(to_jsonb(t)) from pitch_log.pl_pitch_songs t), '[]'::jsonb),
    'contacts',       coalesce((select jsonb_agg(to_jsonb(t)) from pitch_log.pl_contacts t), '[]'::jsonb),
    'artist_sheets',  coalesce((select jsonb_agg(to_jsonb(t)) from pitch_log.pl_artist_sheets t), '[]'::jsonb),
    'artist_writing_stats', coalesce((select jsonb_agg(to_jsonb(t)) from pitch_log.pl_artist_writing_stats t), '[]'::jsonb)
  );
$$;
revoke all on function public.pitch_log_export_my_data() from public, anon;
grant execute on function public.pitch_log_export_my_data() to authenticated;

-- Delete: removes the caller's Pitch Log data and app access. Their shared MASTER BUS login is not touched
-- (other apps use it). The Netlify function cancels Stripe first; this refuses if a paid plan is still active.
create or replace function public.pitch_log_delete_my_data()
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  owner_id uuid;
begin
  if uid is null then raise exception 'Not signed in'; end if;
  select nullif(value,'')::uuid into owner_id from pitch_log.pl_settings where key = 'chart_owner';
  if owner_id is not null and uid = owner_id then
    raise exception 'The shared chart account cannot be deleted from the app.';
  end if;
  if exists (select 1 from pitch_log.pl_subscriptions s where s.user_id = uid and s.status in ('active','past_due')) then
    raise exception 'Cancel your subscription first.';
  end if;
  delete from pitch_log.pl_pitch_songs          where user_id = uid;
  delete from pitch_log.pl_pitches              where user_id = uid;
  delete from pitch_log.pl_contacts             where user_id = uid;
  delete from pitch_log.pl_artist_writing_stats where user_id = uid;
  delete from pitch_log.pl_artist_sheets        where user_id = uid;
  delete from pitch_log.pl_ai_usage             where user_id = uid;
  delete from pitch_log.pl_chart_usage          where user_id = uid;
  delete from pitch_log.pl_chart_cache          where user_id = uid;
  delete from pitch_log.pl_subscriptions        where user_id = uid;
  delete from platform.app_access               where user_id = uid and app = 'pitch_log';
  return 'deleted';
end $$;
revoke all on function public.pitch_log_delete_my_data() from public, anon;
grant execute on function public.pitch_log_delete_my_data() to authenticated;
