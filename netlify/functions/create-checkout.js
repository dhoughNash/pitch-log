// Starts a Stripe Checkout for the signed-in user. Needs env vars:
// STRIPE_SECRET_KEY, STRIPE_PRICE_ID, SUPABASE_SERVICE_ROLE_KEY
const { json, getUser, getSub, stripe, SERVICE_KEY } = require('./lib/billing-common');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_PRICE_ID || !SERVICE_KEY) return json(500, { error: 'billing_not_configured' });
  try {
    const user = await getUser(event.headers);
    if (!user) return json(401, { error: 'not_signed_in' });
    const sub = await getSub(user.id);
    if (!sub) return json(403, { error: 'no_account' });
    if (sub.status === 'active' && sub.stripe_subscription_id) return json(409, { error: 'already_subscribed' });
    const site = process.env.URL || 'https://' + (event.headers.host || '');
    const params = {
      mode: 'subscription',
      'line_items[0][price]': process.env.STRIPE_PRICE_ID,
      'line_items[0][quantity]': '1',
      client_reference_id: user.id,
      'metadata[app]': 'pitch_log',
      'metadata[user_id]': user.id,
      'subscription_data[metadata][app]': 'pitch_log',
      'subscription_data[metadata][user_id]': user.id,
      allow_promotion_codes: 'true',
      'automatic_tax[enabled]': 'true',   // Stripe Tax adds sales tax based on the customer's address
      billing_address_collection: 'required',
      success_url: site + '/?billing=success',
      cancel_url: site + '/?billing=cancel'
    };
    if (sub.stripe_customer_id) { params.customer = sub.stripe_customer_id; params['customer_update[address]'] = 'auto'; } else params.customer_email = user.email;
    const session = await stripe('/checkout/sessions', params);
    return json(200, { url: session.url });
  } catch (e) {
    console.log('create-checkout error:', e.message);
    return json(500, { error: 'checkout_failed' });
  }
};
