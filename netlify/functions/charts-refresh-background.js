// Background function: name MUST end in "-background" so Netlify runs it async (up to 15 min).
// Pitch Log "Charts" tab: builds the top 20 of a Spotify country-chart playlist and enriches each song
// (album cycle, single number, BPM, key, tempo, themes). Results are written to
// pitch_log.pl_chart_cache; the app polls that row.
//
// Needs the same Netlify env vars the writing-history function already uses:
//   FIRECRAWL_API_KEY, ANTHROPIC_API_KEY
//
// Flow: gate (guest list + own 15/day refresh cap) -> scrape chart -> save top 20 ("partial")
//       -> enrich in batches -> save final ("ready").

const GATE_RPC = 'pitch_log_use_chart_refresh';
const CHART_KEY = 'hot-country';
const MODEL = 'claude-sonnet-4-6';
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ydxriywpkkdptwcuqaaj.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InlkeHJpeXdwa2tkcHR3Y3VxYWFqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzg1Njc5NjYsImV4cCI6MjA5NDE0Mzk2Nn0.SYACMatBKKEZV0Wo3rJ6iPSzt0E14qXjT2DieUsG9Zk';

// Spotify playlist "Billboard Hot Country Top 40" (kept by a Spotify user, so it is only as current as they keep it).
// To switch charts, change PLAYLIST_ID. The /embed/ page lists the tracks in order
// without needing a login, which the normal playlist page does not.
const PLAYLIST_ID = '5KPlGLYDItowwGD9JZOXOm';
const CHART_URLS = [
  'https://open.spotify.com/embed/playlist/' + PLAYLIST_ID,
  'https://open.spotify.com/playlist/' + PLAYLIST_ID
];
const CHART_NAME = 'Country chart playlist';

// Scheduled runs (charts-cron.js) have no user login. They prove themselves with CRON_SECRET and write with the server key.
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SERVICE_MODE = '__service__';
function authHeaders(accessToken) {
  if (accessToken === SERVICE_MODE) {
    const h = { 'apikey': SERVICE_KEY };
    if (!/^sb_secret_/.test(SERVICE_KEY || '')) h['Authorization'] = 'Bearer ' + SERVICE_KEY;
    return h;
  }
  return { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + accessToken };
}

async function saveCache(userId, accessToken, fields) {
  // Error saves leave the previous songs/sources untouched (only status + note change).
  const row = Object.assign({
    user_id: userId,
    chart_key: CHART_KEY,
    status: 'ready',
    note: '',
    fetched_at: new Date().toISOString()
  }, fields);
  if (row.status !== 'error') {
    if (!row.songs) row.songs = [];
    if (!row.sources) row.sources = [];
  }
  const r = await fetch(SUPABASE_URL + '/rest/v1/pl_chart_cache?on_conflict=user_id,chart_key', {
    method: 'POST',
    headers: Object.assign({
      'Content-Type': 'application/json',
      'Content-Profile': 'pitch_log',
      'Prefer': 'resolution=merge-duplicates,return=minimal'
    }, authHeaders(accessToken)),
    body: JSON.stringify(row)
  });
  if (!r.ok) console.log('Cache save failed:', r.status, await r.text());
}

async function checkGate(accessToken) {
  if (accessToken === SERVICE_MODE) return 'ok';
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/rpc/' + GATE_RPC, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': 'Bearer ' + accessToken
      },
      body: '{}'
    });
    if (r.status === 401) return 'no_access';
    if (!r.ok) { console.log('Gate RPC failed:', r.status); return 'unavailable'; }
    let g = (await r.text()).trim();
    try { g = JSON.parse(g); } catch (e) {}
    if (typeof g === 'string') g = g.replace(/^"|"$/g, '').trim();
    if (g === 'ok' || g === 'no_access' || g === 'cap_reached') return g;
    return 'unavailable';
  } catch (err) {
    console.log('Gate RPC error:', err.message);
    return 'unavailable';
  }
}

function withTimeout(ms) {
  const c = new AbortController();
  const t = setTimeout(function () { c.abort(); }, ms);
  return { signal: c.signal, done: function () { clearTimeout(t); } };
}

async function fcScrape(url, firecrawlKey) {
  const to = withTimeout(90000);
  try {
    const r = await fetch('https://api.firecrawl.dev/v2/scrape', {
      method: 'POST',
      signal: to.signal,
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + firecrawlKey },
      // proxy:'auto' retries with a stealth proxy only if the normal one is blocked (some sites block normal scrapers)
      body: JSON.stringify({ url: url, formats: ['markdown'], onlyMainContent: true, proxy: 'auto', waitFor: 2000 })
    });
    const raw = await r.text();
    let data = {};
    try { data = JSON.parse(raw); } catch (e) {}
    if (!r.ok || !data.success) {
      const why = 'Firecrawl scrape HTTP ' + r.status + ': ' + ((data.error || raw || '').toString().slice(0, 160));
      console.log(why);
      return { text: '', why: why };
    }
    return { text: ((data.data && data.data.markdown) || '').slice(0, 30000), why: '' };
  } catch (e) {
    console.log('Scrape error:', url, e.message);
    return { text: '', why: 'Firecrawl scrape error: ' + e.message };
  } finally { to.done(); }
}

// Firecrawl limits how many requests can run at once (plan-dependent), so searches go through a small queue
// and retry when rate-limited. Without this, 20+ parallel searches mostly fail and the details come back empty.
const FC_CONCURRENCY = 3;
let fcActive = 0;
const fcWaiters = [];
const fcStats = { ok: 0, fail: 0, lastErr: '' };
async function fcSlot() {
  if (fcActive >= FC_CONCURRENCY) await new Promise(function (res) { fcWaiters.push(res); });
  fcActive++;
}
function fcRelease() {
  fcActive--;
  const next = fcWaiters.shift();
  if (next) next();
}
function sleep(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }

async function fcSearch(query, limit, perPage, firecrawlKey) {
  await fcSlot();
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const to = withTimeout(60000);
      try {
        const r = await fetch('https://api.firecrawl.dev/v2/search', {
          method: 'POST',
          signal: to.signal,
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + firecrawlKey },
          body: JSON.stringify({ query: query, limit: limit || 2, scrapeOptions: { formats: [{ type: 'markdown' }] } })
        });
        const raw = await r.text();
        let data = {};
        try { data = JSON.parse(raw); } catch (e) {}
        if (r.status === 429 || r.status >= 500) {
          fcStats.lastErr = 'HTTP ' + r.status + ' ' + raw.slice(0, 120);
          console.log('Search retry', attempt + 1, query.slice(0, 40), fcStats.lastErr);
          await sleep(2000 * (attempt + 1));
          continue;
        }
        if (!r.ok || !data.success) {
          fcStats.fail++;
          fcStats.lastErr = 'HTTP ' + r.status + ' ' + raw.slice(0, 160);
          console.log('Search failed:', query.slice(0, 40), fcStats.lastErr);
          return { text: '', urls: [] };
        }
        fcStats.ok++;
        const items = (data.data && data.data.web) || [];
        return {
          text: items.map(function (it) {
            return '### ' + (it.title || it.url) + '\n' + (it.url || '') + '\n' + (it.markdown || it.description || '').slice(0, perPage || 2500);
          }).join('\n\n'),
          urls: items.map(function (it) { return it.url; }).filter(Boolean)
        };
      } catch (e) {
        fcStats.lastErr = e.message;
        console.log('Search error:', query.slice(0, 40), e.message);
        await sleep(1500);
      } finally { to.done(); }
    }
    fcStats.fail++;
    return { text: '', urls: [] };
  } finally { fcRelease(); }
}

async function claudeJson(prompt, maxTokens, anthropicKey) {
  const to = withTimeout(120000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: to.signal,
      headers: { 'Content-Type': 'application/json', 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] })
    });
    const data = await r.json();
    if (data.error) { console.log('Anthropic error:', JSON.stringify(data.error)); return null; }
    const text = (data.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
    const m = text.match(/[\[{][\s\S]*[\]}]/);
    if (!m) return null;
    try { return JSON.parse(m[0]); } catch (e) { console.log('JSON parse failed:', e.message); return null; }
  } catch (e) {
    console.log('Claude call error:', e.message);
    return null;
  } finally { to.done(); }
}

function num(v) { const n = Number(v); return isFinite(n) && v !== null && v !== '' ? n : null; }
function str(v) { return typeof v === 'string' ? v.trim() : ''; }

exports.handler = async function (event) {
  let payload;
  try { payload = JSON.parse(event.body); } catch (e) { return { statusCode: 200, body: '' }; }
  const userId = payload.userId;
  let accessToken = payload.accessToken;
  if (payload.cronSecret && process.env.CRON_SECRET && payload.cronSecret === process.env.CRON_SECRET && SERVICE_KEY) accessToken = SERVICE_MODE;
  if (!userId || !accessToken) { console.log('Missing userId/accessToken'); return { statusCode: 200, body: '' }; }

  const firecrawlKey = process.env.FIRECRAWL_API_KEY;
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (!firecrawlKey || !anthropicKey) {
    await saveCache(userId, accessToken, { status: 'error', note: 'Charts are not configured on the server (missing API key).' }).catch(function () {});
    return { statusCode: 200, body: '' };
  }

  const gate = await checkGate(accessToken);
  if (gate === 'no_access') return { statusCode: 200, body: '' };
  if (gate === 'cap_reached') {
    await saveCache(userId, accessToken, { status: 'error', note: 'Daily chart refresh limit reached (15 per day). Try again tomorrow.' }).catch(function () {});
    return { statusCode: 200, body: '' };
  }
  if (gate !== 'ok') {
    await saveCache(userId, accessToken, { status: 'error', note: 'Charts are temporarily unavailable. Try again in a moment.' }).catch(function () {});
    return { statusCode: 200, body: '' };
  }

  try {
    // ── 1. Chart ────────────────────────────────────────────────────────────
    const sources = [];
    const diag = [];
    let chartText = '';
    for (const u of CHART_URLS) {
      const sc = await fcScrape(u, firecrawlKey);
      diag.push('scrape ' + sc.text.length + ' chars' + (sc.why ? ' (' + sc.why + ')' : ''));
      if (sc.text.length > chartText.length) chartText = sc.text;
      if (sc.text) sources.push(u);
      if (chartText.length >= 1500) break;
    }
    if (chartText.length < 1500) {
      const sr = await fcSearch('Billboard Hot Country Top 40 Spotify playlist this week', 3, 6000, firecrawlKey);
      diag.push('search ' + sr.text.length + ' chars');
      chartText += '\n\n' + sr.text;
      sr.urls.forEach(function (u) { sources.push(u); });
    }
    console.log('Chart text diagnostics:', diag.join(' | '));
    if (chartText.trim().length < 500) {
      await saveCache(userId, accessToken, { status: 'error', note: 'Could not get chart text. ' + diag.join('; ') });
      return { statusCode: 200, body: '' };
    }

    const chart = await claudeJson(
      'The text below is the track list of the Spotify playlist "'+CHART_NAME+'" (a weekly country chart), in chart order. Track titles may carry suffixes like "(from ...)" - drop those from "title". Ignore non-artist credits such as game or film names. Extract positions 1 through 20 exactly as listed. For songs with several artists, put all artists in "artist" separated by " & ". '
      + 'Do not use memory and do not invent entries. If a field is not shown, use null.\n'
      + 'Return ONLY a JSON array: [{"rank":1,"title":"","artist":"","lastWeek":null,"peak":null,"weeksOnChart":null,"label":null}]\n'
      + 'Use null for lastWeek, peak, weeksOnChart and label (the playlist does not show them). If a chart date is shown, put it in the FIRST element as "chartDate":"YYYY-MM-DD". Also put the playlist title exactly as shown in the FIRST element as "playlistTitle".\n\n'
      + '--- PAGE TEXT ---\n' + chartText,
      3000, anthropicKey);

    if (!Array.isArray(chart) || chart.length < 5) {
      console.log('Chart parse failed. Text start:', chartText.slice(0, 300));
      await saveCache(userId, accessToken, { status: 'error', note: 'Got ' + chartText.length + ' chars of chart text but could not read a top 20 from it (' + diag.join('; ') + ').' });
      return { statusCode: 200, body: '' };
    }
    const chartDate = str(chart[0] && chart[0].chartDate) || null;
    const chartName = str(chart[0] && chart[0].playlistTitle) || CHART_NAME;
    let songs = chart.slice(0, 20).map(function (c, i) {
      return {
        rank: num(c.rank) || (i + 1), title: str(c.title), artist: str(c.artist),
        lastWeek: num(c.lastWeek), peak: num(c.peak), weeksOnChart: num(c.weeksOnChart), label: str(c.label) || null,
        album: null, albumReleased: null, albumUpcoming: false, singleNumber: null, singlesFromAlbum: null,
        bpm: null, key: null, tempo: null, themes: [], mood: null, confidence: 'low', notes: ''
      };
    }).filter(function (s) { return s.title && s.artist; });

    await saveCache(userId, accessToken, {
      status: 'partial', songs: songs, sources: sources.slice(0, 6),
      note: 'Chart loaded' + (chartDate ? ' (week of ' + chartDate + ')' : '') + '. Adding album cycle, BPM and key...'
    });

    // ── 2. Enrichment (batches of 4 songs, run 3 batches at a time) ─────────
    const artistCtx = {};
    async function enrichBatch(batch) {
      const ctxs = await Promise.all(batch.map(async function (s) {
        const lead = s.artist.split(/\s*(?:&|,| feat\.? | with | x )\s*/i)[0] || s.artist;
        // one album/singles search per lead artist (shared by all of their songs on the chart)
        if (!artistCtx[lead]) artistCtx[lead] = fcSearch(lead + ' new album singles release dates ' + (new Date().getFullYear()), 3, 2500, firecrawlKey);
        const a = await artistCtx[lead];
        const b = await fcSearch('"' + s.title + '" ' + lead + ' BPM key tempo songbpm', 2, 1200, firecrawlKey);
        return { s: s, a: a, b: b };
      }));
      const notes = ctxs.map(function (c, i) {
        return '=== SONG ' + i + ': "' + c.s.title + '" by ' + c.s.artist + ' ===\n'
          + '[ALBUM / SINGLES NOTES]\n' + (c.a.text || 'none') + '\n[BPM / KEY NOTES]\n' + (c.b.text || 'none');
      }).join('\n\n');
      const out = await claudeJson(
        'Today is ' + new Date().toISOString().slice(0, 10) + '. Using ONLY the research notes below, fill in details for each charting country song. '
        + 'RULES: never guess. If the notes do not support a value, use null. Only cite BPM/key if a notes page states it for THIS song. '
        + 'For "album": the album (or EP/project) this song is a single from. "albumReleased": its release date as YYYY-MM-DD or YYYY-MM (null if unknown). '
        + '"albumUpcoming": true if the album is announced but not yet released. "singleNumber": which official single from that album this song is (1 = lead single). '
        + '"singlesFromAlbum": how many singles from that album have been released so far INCLUDING this one. '
        + '"tempo": "up" (fast/energetic), "mid", or "down" (ballad/slow) - base on BPM if known, else notes, else null. '
        + '"themes": 1-3 short subject tags (e.g. "heartbreak","small town","drinking","love","faith","party","nostalgia") only if clear from notes or the title. '
        + '"mood": one or two words or null. "confidence": high|medium|low for the album/single info. "notes": one short sentence on anything uncertain.\n'
        + 'Return ONLY a JSON array, one object per song in order: '
        + '[{"i":0,"album":null,"albumReleased":null,"albumUpcoming":false,"singleNumber":null,"singlesFromAlbum":null,"bpm":null,"key":null,"tempo":null,"themes":[],"mood":null,"confidence":"low","notes":""}]\n\n'
        + notes,
        2500, anthropicKey);
      const urls = [];
      ctxs.forEach(function (c) { c.a.urls.concat(c.b.urls).forEach(function (u) { urls.push(u); }); });
      return { out: out, batch: batch, urls: urls };
    }

    const batches = [];
    for (let i = 0; i < songs.length; i += 4) batches.push(songs.slice(i, i + 4));
    const allUrls = sources.slice();
    function applyResult(res) {
      res.urls.forEach(function (u) { if (allUrls.length < 40 && allUrls.indexOf(u) < 0) allUrls.push(u); });
      if (!Array.isArray(res.out)) return;
      res.out.forEach(function (e) {
        const s = res.batch[num(e.i)];
        if (!s) return;
        s.album = str(e.album) || null;
        s.albumReleased = /^\d{4}(-\d{2}){0,2}$/.test(str(e.albumReleased)) ? str(e.albumReleased) : null;
        s.albumUpcoming = e.albumUpcoming === true;
        s.singleNumber = num(e.singleNumber);
        s.singlesFromAlbum = num(e.singlesFromAlbum);
        const bpm = num(e.bpm);
        s.bpm = bpm && bpm >= 40 && bpm <= 220 ? Math.round(bpm) : null;
        s.key = str(e.key) || null;
        s.tempo = ['up', 'mid', 'down'].indexOf(e.tempo) >= 0 ? e.tempo : null;
        s.themes = Array.isArray(e.themes) ? e.themes.map(str).filter(Boolean).slice(0, 3) : [];
        s.mood = str(e.mood) || null;
        s.confidence = ['high', 'medium', 'low'].indexOf(e.confidence) >= 0 ? e.confidence : 'low';
        s.notes = str(e.notes);
      });
    }
    // Run the batches together (the Firecrawl queue above does the throttling) and save as each one finishes.
    await Promise.all(batches.map(function (b) {
      return enrichBatch(b).then(function (res) {
        applyResult(res);
        return saveCache(userId, accessToken, { status: 'partial', songs: songs, sources: allUrls, note: 'Adding album cycle, BPM and key...' });
      });
    }));

    const filled = songs.filter(function (x) { return x.album || x.bpm; }).length;
    let finalNote = chartName + (chartDate && chartName.indexOf(chartDate) < 0 ? ', ' + chartDate : '');
    if (filled < songs.length / 2) {
      finalNote += ' \u2014 details lookup mostly failed (' + fcStats.ok + ' searches ok, ' + fcStats.fail + ' failed' + (fcStats.lastErr ? '; last error: ' + fcStats.lastErr : '') + ')';
    }
    console.log('Enrichment done. songs with details:', filled, 'of', songs.length, 'firecrawl', JSON.stringify(fcStats));
    await saveCache(userId, accessToken, { status: 'ready', songs: songs, sources: allUrls, note: finalNote });
  } catch (err) {
    console.log('Charts refresh error:', err.message);
    await saveCache(userId, accessToken, { status: 'error', note: 'Chart refresh failed: ' + err.message }).catch(function () {});
  }
  return { statusCode: 200, body: '' };
};
