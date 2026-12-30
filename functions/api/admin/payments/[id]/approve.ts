import { PagesFunction } from '@cloudflare/workers-types';
import { getUserFromRequest, jsonResponse } from '../../../../_lib/userAuth';
import { PaymentsEnv, corsHeaders, mapPaymentRow, requireAdminUser } from '../../../../_lib/adminPayments';
import { applyDelta, ensureWallet } from '../../../../_lib/wallet';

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
      // Optional body — allow empty POST.
    }

    const nowIso = new Date().toISOString();

    // 1. Atomically claim PENDING -> APPROVED so double-clicks cannot double-credit.
    const claim = await DB.prepare(`
      UPDATE payment_requests
      SET status = 'APPROVED',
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

    const amountTsh = Number(payment.amount_tsh);
    const description = `Halotel Top-Up Approved (${payment.payer_name})`;

    // 2. Credit the user's wallet via the canonical helper.
    //    applyDelta:
    //      - ensures the user_wallets row exists
    //      - atomically increments balance_tsh
    //      - inserts the ledger row with correct balance_after_tsh
    //      - returns { balance, txId }
    try {
      const result = await applyDelta(DB, payment.user_id, amountTsh, {
        type: 'topup',
        description,
        reference: paymentId,
      });

      return jsonResponse({
        success: true,
        message: 'Payment approved and wallet updated.',
        payment: mapPaymentRow(payment),
        userNewBalanceTsh: Number(result.balance ?? 0),
        transactionId: result.txId,
      });
    } catch (walletErr: any) {
      // Revert status so admin can retry cleanly.
      await DB.prepare(`
        UPDATE payment_requests
        SET status = 'PENDING', reviewed_by = NULL, reviewed_at = NULL, review_note = NULL
        WHERE id = ? AND status = 'APPROVED'
      `).bind(paymentId).run();

      console.error('Admin approve wallet credit error:', walletErr);
      return jsonResponse(
        {
          error: 'Failed to approve payment',
          debug: walletErr?.message ?? String(walletErr),
        },
        500
      );
    }
  } catch (err: any) {
    console.error('Admin approve payment error:', err);
    return jsonResponse(
      {
        error: 'Failed to approve payment',
        debug: err?.message ?? String(err),
      },
      500
    );
  }
};

export const onRequestOptions: PagesFunction = async () =>
  new Response(null, { status: 204, headers: corsHeaders('POST, OPTIONS') });
