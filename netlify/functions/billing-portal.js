// Opens Stripe's customer portal (update card, cancel, invoices) for the signed-in user.
const { json, getUser, getSub, stripe, SERVICE_KEY } = require('./lib/billing-common');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (!process.env.STRIPE_SECRET_KEY || !SERVICE_KEY) return json(500, { error: 'billing_not_configured' });
  try {
    const user = await getUser(event.headers);
    if (!user) return json(401, { error: 'not_signed_in' });
    const sub = await getSub(user.id);
    if (!sub || !sub.stripe_customer_id) return json(404, { error: 'no_customer' });
    const site = process.env.URL || 'https://' + (event.headers.host || '');
    const session = await stripe('/billing_portal/sessions', { customer: sub.stripe_customer_id, return_url: site + '/' });
    return json(200, { url: session.url });
  } catch (e) {
    console.log('billing-portal error:', e.message);
    return json(500, { error: 'portal_failed' });
  }
};
