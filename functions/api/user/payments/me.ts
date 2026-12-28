import { PagesFunction } from '@cloudflare/workers-types';
import { getUserFromRequest, jsonResponse } from '../../../../_lib/userAuth';
import { PaymentsEnv, corsHeaders, mapPaymentRow } from '../../../../_lib/adminPayments';

export const onRequestGet: PagesFunction<PaymentsEnv> = async (context) => {
  const { DB, USER_JWT_SECRET } = context.env;

  try {
    const payload = await getUserFromRequest(context.request, USER_JWT_SECRET);
    if (!payload) return jsonResponse({ error: 'Unauthorized' }, 401);

    const { results } = await DB.prepare(`
      SELECT *
      FROM payment_requests
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 50
    `).bind(payload.sub).all();

    return jsonResponse({
      success: true,
      payments: (results || []).map(mapPaymentRow),
    });
  } catch (err) {
    console.error('List user payments error:', err);
    return jsonResponse({ error: 'Failed to fetch payment requests' }, 500);
  }
};

export const onRequestOptions: PagesFunction = async () =>
  new Response(null, { status: 204, headers: corsHeaders('GET, OPTIONS') });
