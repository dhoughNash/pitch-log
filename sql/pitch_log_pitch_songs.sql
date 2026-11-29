-- Pitch Log: one row per SONG inside a pitch, each with its own status, linked to the Back.Cat catalog.
-- Additive only. Safe to run once. Existing pitches are copied across automatically.

create table if not exists pitch_log.pl_pitch_songs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id),
  pitch_id uuid not null references pitch_log.pl_pitches(id) on delete cascade,
  song_id uuid references song_like_this.songs(id) on delete set null,  -- null = a song not in Back.Cat
  title text not null default '',
  status text not null default 'sent' check (status in ('sent','hold','passed','cut')),
  position integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists pl_pitch_songs_pitch_idx on pitch_log.pl_pitch_songs (pitch_id);
create index if not exists pl_pitch_songs_song_idx on pitch_log.pl_pitch_songs (song_id);

alter table pitch_log.pl_pitch_songs enable row level security;
create policy "pl_pitch_songs: own" on pitch_log.pl_pitch_songs for all
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "app_gate" on pitch_log.pl_pitch_songs for all
  using (platform.has_app_access('pitch_log')) with check (platform.has_app_access('pitch_log'));
grant select, insert, update, delete on pitch_log.pl_pitch_songs to authenticated, service_role;

-- 1) Copy songs out of existing pitches (one per line of song_title), carrying over the pitch's status.
insert into pitch_log.pl_pitch_songs (user_id, pitch_id, title, status, position)
select p.user_id, p.id, trim(t.title), coalesce(p.status, 'sent'), (t.ord - 1)::int
from pitch_log.pl_pitches p
cross join lateral unnest(regexp_split_to_array(coalesce(p.song_title, ''), E'\n')) with ordinality as t(title, ord)
where trim(t.title) <> ''
  and not exists (select 1 from pitch_log.pl_pitch_songs x where x.pitch_id = p.id);

-- 2) Link those songs to the Back.Cat catalog where the title matches exactly one catalog song.
update pitch_log.pl_pitch_songs ps
set song_id = m.song_id
from (
  select ps2.id as ps_id, (array_agg(s.id))[1] as song_id
  from pitch_log.pl_pitch_songs ps2
  join song_like_this.songs s on s.user_id = ps2.user_id and lower(trim(s.title)) = lower(trim(ps2.title))
  where ps2.song_id is null
  group by ps2.id
  having count(*) = 1
) m
where ps.id = m.ps_id;
