-- OPTIONAL. Makes Back.Cat's "Pitched" tag (in its best-artists-for-a-song list) light up from Pitch Log pitches.
-- Run AFTER pitch_log_pitch_songs.sql. Only change vs. the current view: "already_pitched" now also checks
-- pl_pitch_songs (song in a pitch whose target artist includes this artist). All columns/order are unchanged.

create or replace view song_like_this.song_artist_matches with (security_invoker = true) as
 SELECT s.user_id,
    s.id AS song_id,
    s.title,
    a.id AS artist_sheet_id,
    a.artist_name,
    a.cut_date,
    a.looking_for,
    ws.outside_pct_norm AS outside_pct,
    pts.gender_pts,
    pts.genre_pts,
    pts.theme_pts,
    pts.mood_pts,
    pts.tempo_pts,
    pts.outside_pts,
    pts.timing_pts,
    pts.gender_pts + pts.genre_pts + pts.theme_pts + pts.mood_pts + pts.tempo_pts + pts.outside_pts + pts.timing_pts AS score,
    (EXISTS ( SELECT 1
           FROM pitch_log.pl_pitches p
          WHERE p.song_id = s.id AND p.artist_sheet_id = a.id))
    OR (EXISTS ( SELECT 1
           FROM pitch_log.pl_pitch_songs ps
             JOIN pitch_log.pl_pitches p2 ON p2.id = ps.pitch_id
          WHERE ps.song_id = s.id
            AND (p2.artist_sheet_id = a.id
                 OR (length(trim(a.artist_name)) > 2
                     AND lower(p2.artist_target) LIKE '%' || lower(trim(a.artist_name)) || '%')))) AS already_pitched
   FROM song_like_this.songs s
     JOIN pitch_log.pl_artist_sheets a ON a.user_id = s.user_id
     LEFT JOIN LATERAL ( SELECT
                CASE
                    WHEN w.outside_pct <= 1::numeric THEN w.outside_pct * 100::numeric
                    ELSE w.outside_pct
                END AS outside_pct_norm
           FROM pitch_log.pl_artist_writing_stats w
          WHERE w.user_id = a.user_id AND lower(TRIM(BOTH FROM w.artist_name)) = lower(TRIM(BOTH FROM a.artist_name))
          ORDER BY w.researched_at DESC NULLS LAST
         LIMIT 1) ws ON true
     CROSS JOIN LATERAL ( SELECT
                CASE
                    WHEN s.vocal_gender IS NULL OR a.vocal_gender IS NULL THEN 0
                    WHEN s.vocal_gender = a.vocal_gender OR ('Either'::text = ANY (ARRAY[s.vocal_gender, a.vocal_gender])) THEN 3
                    ELSE '-5'::integer
                END AS gender_pts,
            2 * song_like_this.overlap_count(s.sub_genres, a.sub_genres) AS genre_pts,
            2 * song_like_this.overlap_count(s.topics, a.themes) AS theme_pts,
            song_like_this.overlap_count(s.moods, a.moods) AS mood_pts,
                CASE
                    WHEN s.tempo_feel IS NOT NULL AND (lower(s.tempo_feel) IN ( SELECT lower(t.t) AS lower
                       FROM unnest(a.tempo_lean) t(t))) THEN 1
                    ELSE 0
                END AS tempo_pts,
                CASE
                    WHEN ws.outside_pct_norm IS NULL THEN 0
                    WHEN ws.outside_pct_norm >= 50::numeric THEN 2
                    WHEN ws.outside_pct_norm >= 20::numeric THEN 1
                    WHEN ws.outside_pct_norm < 10::numeric THEN '-2'::integer
                    ELSE 0
                END AS outside_pts,
                CASE
                    WHEN a.cut_date >= CURRENT_DATE AND a.cut_date <= (CURRENT_DATE + 90) THEN 2
                    ELSE 0
                END AS timing_pts) pts
  WHERE s.vocal_gender IS NOT NULL OR cardinality(s.sub_genres) > 0 OR cardinality(s.topics) > 0;
