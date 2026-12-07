// Runs every Wednesday at 8 AM Central (14:00 UTC) and refreshes the shared chart for the chart owner,
// so the chart no longer waits for you to open the app. Needs the Netlify env var CRON_SECRET (any long random string).
const { SERVICE_KEY } = require('./lib/billing-common');
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ydxriywpkkdptwcuqaaj.supabase.co';

exports.config = { schedule: '0 14 * * 3' };

exports.handler = async () => {
  if (!process.env.CRON_SECRET || !SERVICE_KEY) { console.log('charts-cron: CRON_SECRET or service key missing'); return { statusCode: 200 }; }
  const h = { apikey: SERVICE_KEY, 'Accept-Profile': 'pitch_log' };
  if (!/^sb_secret_/.test(SERVICE_KEY)) h.Authorization = 'Bearer ' + SERVICE_KEY;
  const r = await fetch(SUPABASE_URL + '/rest/v1/pl_settings?key=eq.chart_owner&select=value', { headers: h });
  const rows = r.ok ? await r.json() : [];
  const owner = rows[0] && rows[0].value;
  if (!owner) { console.log('charts-cron: no chart_owner set'); return { statusCode: 200 }; }
  const site = process.env.URL || 'https://pitchlog.masterbus.app';
  const res = await fetch(site + '/.netlify/functions/charts-refresh-background', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: owner, cronSecret: process.env.CRON_SECRET })
  });
  console.log('charts-cron: triggered refresh, status', res.status);
  return { statusCode: 200 };
};
