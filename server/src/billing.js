// Offres payantes (packs de scans, pass) et paiement par Stripe Checkout.
// Sans STRIPE_SECRET_KEY, les offres s'affichent mais l'achat est indisponible (l'admin peut en attribuer à la main).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { query, one, tx } from './db.js';
import { HttpError } from './http.js';
import { config } from './config.js';

const publicOffer = (o) => ({
  id: o.id, kind: o.kind, name: o.name, description: o.description, scans: o.scans,
  dailyQuota: o.daily_quota, days: o.days, priceCents: o.price_cents, currency: o.currency, active: o.active,
});

export async function offers({ all = false } = {}) {
  const rows = await query(`SELECT * FROM offers ${all ? '' : 'WHERE active'} ORDER BY sort, price_cents`);
  return { offers: rows.map(publicOffer), payable: !!config.stripe.secretKey };
}

async function stripe(path, params) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.stripe.secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('[stripe]', res.status, data.error?.message);
    throw new HttpError(502, 'payment', 'Le service de paiement ne répond pas. Réessaie plus tard.');
  }
  return data;
}

/** Crée une page de paiement Stripe pour une offre, et renvoie son adresse. */
export async function checkout(user, { offer: offerId }) {
  if (!config.stripe.secretKey) throw new HttpError(503, 'no_payment', 'Les achats ne sont pas encore ouverts');
  const o = await one('SELECT * FROM offers WHERE id = $1 AND active', [String(offerId ?? '')]);
  if (!o) throw new HttpError(404, 'not_found', 'Offre introuvable');
  const session = await stripe('checkout/sessions', {
    mode: 'payment',
    success_url: `${config.appUrl}/#/offers?paid=1`,
    cancel_url: `${config.appUrl}/#/offers`,
    client_reference_id: String(user.id),
    'metadata[offer]': o.id,
    'metadata[user]': String(user.id),
    ...(user.email ? { customer_email: user.email } : {}),
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': o.currency,
    'line_items[0][price_data][unit_amount]': String(o.price_cents),
    'line_items[0][price_data][product_data][name]': `PokeCollec – ${o.name}`,
    'line_items[0][price_data][product_data][description]': o.description || o.name,
  });
  await query('INSERT INTO payments (id, user_id, offer_id, amount_cents, currency, status) VALUES ($1, $2, $3, $4, $5, \'pending\')',
    [session.id, user.id, o.id, o.price_cents, o.currency]);
  return { url: session.url };
}

/** Ajoute l'offre au compte (une seule fois par paiement). */
export async function grant(paymentId, { userId, offerId, status = 'paid', amountCents, currency } = {}) {
  return tx(async (q) => {
    let p = await q.one('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]);
    if (!p) {
      const o = await q.one('SELECT * FROM offers WHERE id = $1', [offerId]);
      if (!o || !userId) throw new Error(`Paiement ${paymentId} : offre ou compte inconnu`);
      p = await q.one('INSERT INTO payments (id, user_id, offer_id, amount_cents, currency, status) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        [paymentId, userId, o.id, amountCents ?? o.price_cents, currency ?? o.currency, status]);
    }
    if (p.granted_at) return { already: true };
    const o = await q.one('SELECT * FROM offers WHERE id = $1', [p.offer_id]);
    if (!o || !p.user_id) throw new Error(`Paiement ${paymentId} : offre ou compte introuvable`);
    if (o.kind === 'pack') {
      await q.query('UPDATE users SET ai_credits = ai_credits + $2 WHERE id = $1', [p.user_id, o.scans]);
    } else {
      // Pass : prolongé si c'est le même, sinon remplace l'actuel à partir d'aujourd'hui.
      await q.query(
        `UPDATE users SET plan = $2,
           plan_until = (CASE WHEN plan = $2 AND plan_until > now() THEN plan_until ELSE now() END) + make_interval(days => $3)
         WHERE id = $1`, [p.user_id, o.id, o.days]);
    }
    await q.query('UPDATE payments SET status = $2, granted_at = now() WHERE id = $1', [paymentId, status]);
    return { granted: true };
  });
}

function verifySignature(raw, header) {
  const parts = Object.fromEntries(String(header || '').split(',').map((kv) => kv.split('=').map((s) => s.trim())).filter((p) => p.length === 2));
  const sigs = String(header || '').split(',').filter((kv) => kv.trim().startsWith('v1=')).map((kv) => kv.trim().slice(3));
  const t = parseInt(parts.t, 10);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = createHmac('sha256', config.stripe.webhookSecret).update(`${t}.`).update(raw).digest();
  return sigs.some((s) => {
    const b = Buffer.from(s, 'hex');
    return b.length === expected.length && timingSafeEqual(b, expected);
  });
}

/** POST /billing/webhook (appelé par Stripe). */
export async function webhook(raw, signature) {
  if (!config.stripe.webhookSecret || !verifySignature(raw, signature)) throw new HttpError(400, 'bad_signature', 'Signature invalide');
  const event = JSON.parse(raw.toString('utf8'));
  const s = event.data?.object;
  if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type) && s?.payment_status === 'paid') {
    await grant(s.id, { userId: parseInt(s.metadata?.user ?? s.client_reference_id, 10), offerId: s.metadata?.offer, amountCents: s.amount_total, currency: s.currency });
  } else if (event.type === 'checkout.session.expired' && s?.id) {
    await query('UPDATE payments SET status = \'expired\' WHERE id = $1 AND granted_at IS NULL', [s.id]);
  }
  return { received: true };
}

export async function history(user) {
  const rows = await query(
    `SELECT p.created_at, p.amount_cents, p.currency, p.status, o.name FROM payments p LEFT JOIN offers o ON o.id = p.offer_id
     WHERE p.user_id = $1 AND p.status IN ('paid', 'manual') ORDER BY p.created_at DESC LIMIT 50`, [user.id]);
  return rows.map((r) => ({ at: r.created_at.toISOString(), name: r.name, amountCents: r.amount_cents, currency: r.currency, status: r.status }));
}
