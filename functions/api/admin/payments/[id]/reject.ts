import { PagesFunction } from '@cloudflare/workers-types';
import { getUserFromRequest, jsonResponse } from '../../../../../_lib/userAuth';
import { PaymentsEnv, corsHeaders, mapPaymentRow, requireAdminUser } from '../../../../../_lib/adminPayments';

export const onRequestPost: PagesFunction<PaymentsEnv> = async (context) => {
  const { DB, USER_JWT_SECRET } = context.env;

  try {
    const payload = await getUserFromRequest(context.request, USER_JWT_SECRET);
    if (!payload) return jsonResponse({ error: 'Unauthorized' }, 401);

    const admin = await requireAdminUser(DB, payload.sub, context.env);
    if (!admin) return jsonResponse({ error: 'Forbidden: admin access required' }, 403);

    const paymentId = String(context.params.id || '').trim();
    if (!paymentId) return jsonResponse({ error: 'Missing payment ID' }, 400);

    let note = '';
    try {
      const body: any = await context.request.json();
      note = String(body?.note ?? body?.reviewNote ?? '').trim().slice(0, 200);
    } catch {
      // Optional body.
    }

    const nowIso = new Date().toISOString();
    const claim = await DB.prepare(`
      UPDATE payment_requests
      SET status = 'REJECTED',
          reviewed_by = ?,
          reviewed_at = ?,
          review_note = ?,
          server_synced = 1
      WHERE id = ? AND status = 'PENDING'
    `).bind(admin.name, nowIso, note || null, paymentId).run();

    if (!claim.meta || claim.meta.changes !== 1) {
      const existing: any = await DB.prepare(
        `SELECT status FROM payment_requests WHERE id = ? LIMIT 1`
      ).bind(paymentId).first();
      if (!existing) return jsonResponse({ error: 'Payment request not found' }, 404);
      return jsonResponse({ error: `Payment already ${String(existing.status).toLowerCase()}` }, 409);
    }

    const payment: any = await DB.prepare(
      `SELECT * FROM payment_requests WHERE id = ? LIMIT 1`
    ).bind(paymentId).first();

    return jsonResponse({
      success: true,
      message: 'Payment rejected.',
      payment: mapPaymentRow(payment),
    });
  } catch (err) {
    console.error('Admin reject payment error:', err);
    return jsonResponse({ error: 'Failed to reject payment' }, 500);
  }
};

export const onRequestOptions: PagesFunction = async () =>
  new Response(null, { status: 204, headers: corsHeaders('POST, OPTIONS') });
