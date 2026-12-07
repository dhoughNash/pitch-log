// Deletes the signed-in user's Pitch Log data. Cancels their Stripe subscription first, then runs the database delete as that user.
const { json, getUser, getSub, SERVICE_KEY } = require('./lib/billing-common');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ydxriywpkkdptwcuqaaj.supabase.co';

async function stripeCall(method, path) {
  const r = await fetch('https://api.stripe.com/v1' + path, { method, headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY } });
  const body = await r.json();
  if (!r.ok) throw new Error((body.error && body.error.message) || ('Stripe error ' + r.status));
  return body;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (!SERVICE_KEY) return json(500, { error: 'not_configured' });
  try {
    const user = await getUser(event.headers);
    if (!user) return json(401, { error: 'not_signed_in' });

    // 1. Cancel any live Stripe subscription so they are not billed again.
    const sub = await getSub(user.id);
    if (sub && sub.stripe_customer_id && process.env.STRIPE_SECRET_KEY) {
      const list = await stripeCall('GET', '/subscriptions?customer=' + encodeURIComponent(sub.stripe_customer_id) + '&status=all&limit=20');
      for (const s of list.data) {
        if (['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(s.status)) {
          await stripeCall('DELETE', '/subscriptions/' + s.id);
        }
      }
    }

    // 2. Delete their data, running as the user so the database knows who is asking.
    const token = (event.headers.authorization || event.headers.Authorization || '').replace(/^Bearer\s+/i, '');
    const anon = process.env.SUPABASE_ANON_KEY || SERVICE_KEY;
    const r = await fetch(SUPABASE_URL + '/rest/v1/rpc/pitch_log_delete_my_data', {
      method: 'POST',
      headers: { apikey: anon, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: '{}'
    });
    if (!r.ok) {
      const t = await r.text();
      console.log('delete-account rpc failed:', r.status, t);
      return json(r.status === 400 ? 400 : 500, { error: 'delete_failed', detail: /chart account/.test(t) ? 'This account runs the shared chart and cannot be deleted here.' : undefined });
    }
    return json(200, { ok: true });
  } catch (e) {
    console.log('delete-account error:', e.message);
    return json(500, { error: 'delete_failed' });
  }
};
