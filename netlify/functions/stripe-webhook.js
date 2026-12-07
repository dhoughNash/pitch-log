// Receives Stripe events and keeps pitch_log.pl_subscriptions in sync. Needs env vars:
// STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SUPABASE_SERVICE_ROLE_KEY
// In Stripe: Developers > Webhooks > add endpoint  https://<your-site>/.netlify/functions/stripe-webhook
// Events: checkout.session.completed, customer.subscription.created, customer.subscription.updated,
//         customer.subscription.deleted, invoice.payment_failed
// Events that belong to your other apps are ignored (they are matched by metadata.app = 'pitch_log' or a known customer id).
const crypto = require('crypto');
const { json, getSub, findSubByCustomer, patchSub, SERVICE_KEY } = require('./lib/billing-common');

function verify(raw, header, secret) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  if (!parts.t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(parts.t + '.' + raw).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(parts.v1);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function mapStatus(s) {
  if (s === 'active' || s === 'trialing') return 'active';
  if (s === 'past_due' || s === 'unpaid') return 'past_due';
  return 'canceled';
}
function periodEnd(sub) {
  const t = sub.current_period_end || (sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].current_period_end);
  return t ? new Date(t * 1000).toISOString() : null;
}
async function userFor(obj) {
  const uid = obj.metadata && obj.metadata.app === 'pitch_log' && obj.metadata.user_id;
  if (uid) return uid;
  if (obj.customer) { const s = await findSubByCustomer(obj.customer); if (s) return s.user_id; }
  return null;
}

exports.handler = async (event) => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !SERVICE_KEY) return json(500, { error: 'not_configured' });
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  if (!verify(raw, event.headers['stripe-signature'] || event.headers['Stripe-Signature'], secret)) return json(400, { error: 'bad_signature' });
  const ev = JSON.parse(raw);
  const obj = ev.data && ev.data.object;
  try {
    if (ev.type === 'checkout.session.completed' && obj.mode === 'subscription' && obj.metadata && obj.metadata.app === 'pitch_log') {
      await patchSub(obj.metadata.user_id, { status: 'active', stripe_customer_id: obj.customer, stripe_subscription_id: obj.subscription });
    } else if (ev.type === 'customer.subscription.created' || ev.type === 'customer.subscription.updated' || ev.type === 'customer.subscription.deleted') {
      const uid = await userFor(obj);
      if (uid) {
        await patchSub(uid, {
          status: ev.type === 'customer.subscription.deleted' ? 'canceled' : mapStatus(obj.status),
          stripe_customer_id: obj.customer, stripe_subscription_id: obj.id, current_period_end: periodEnd(obj)
        });
      }
    } else if (ev.type === 'invoice.payment_failed') {
      const s = obj.customer ? await findSubByCustomer(obj.customer) : null;
      if (s) await patchSub(s.user_id, { status: 'past_due' });
    }
  } catch (e) {
    console.log('webhook error:', ev.type, e.message);
    return json(500, { error: 'handler_failed' });
  }
  return json(200, { received: true });
};
