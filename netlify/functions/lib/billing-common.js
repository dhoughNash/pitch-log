// Shared helpers for the Stripe billing functions (kept in lib/ so Netlify does not publish it as an endpoint).
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ydxriywpkkdptwcuqaaj.supabase.co';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function json(statusCode, obj) {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) };
}

// Who is calling? Ask Supabase to validate the user's login token.
async function getUser(headers) {
  const auth = headers.authorization || headers.Authorization || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const anon = process.env.SUPABASE_ANON_KEY || SERVICE_KEY;
  const r = await fetch(SUPABASE_URL + '/auth/v1/user', { headers: { apikey: anon, Authorization: 'Bearer ' + token } });
  if (!r.ok) return null;
  const u = await r.json();
  return u && u.id ? u : null;
}

// Service-role access to pitch_log.pl_subscriptions (bypasses row security; server only).
function sbHeaders(extra) {
  // New-style secret keys (sb_secret_...) go in the apikey header only; old-style service_role keys are JWTs and also go in Authorization.
  const h = {
    apikey: SERVICE_KEY,
    'Content-Type': 'application/json', 'Accept-Profile': 'pitch_log', 'Content-Profile': 'pitch_log'
  };
  if (!/^sb_secret_/.test(SERVICE_KEY || '')) h.Authorization = 'Bearer ' + SERVICE_KEY;
  return Object.assign(h, extra || {});
}
async function getSub(userId) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/pl_subscriptions?user_id=eq.' + encodeURIComponent(userId) + '&select=*', { headers: sbHeaders() });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows[0] || null;
}
async function findSubByCustomer(customerId) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/pl_subscriptions?stripe_customer_id=eq.' + encodeURIComponent(customerId) + '&select=*', { headers: sbHeaders() });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows[0] || null;
}
async function patchSub(userId, patch) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/pl_subscriptions?user_id=eq.' + encodeURIComponent(userId), {
    method: 'PATCH', headers: sbHeaders({ Prefer: 'return=minimal' }),
    body: JSON.stringify(Object.assign({}, patch, { updated_at: new Date().toISOString() }))
  });
  if (!r.ok) throw new Error('Supabase update failed: ' + r.status + ' ' + (await r.text()));
}

async function stripe(path, params) {
  const r = await fetch('https://api.stripe.com/v1' + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString()
  });
  const body = await r.json();
  if (!r.ok) throw new Error((body.error && body.error.message) || ('Stripe error ' + r.status));
  return body;
}

module.exports = { json, getUser, getSub, findSubByCustomer, patchSub, stripe, SERVICE_KEY };
