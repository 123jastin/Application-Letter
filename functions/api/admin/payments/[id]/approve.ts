import { PagesFunction } from '@cloudflare/workers-types';
import { getUserFromRequest, jsonResponse } from '../../../../_lib/userAuth';
import { PaymentsEnv, corsHeaders, mapPaymentRow, requireAdminUser } from '../../../../_lib/adminPayments';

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

    const txId = `tx_pay_${paymentId}`;
    const amountTsh = Number(payment.amount_tsh);
    const description = `Halotel Top-Up Approved (${payment.payer_name})`;

    // 2. Credit the user's wallet and log the transaction atomically.
    //    - balance_after_tsh computed via subquery reading the row just written
    //      by the first statement in the same batch (atomic).
    //    - type must match the CHECK constraint: 'topup' | 'deduct' | 'refund'.
    try {
      await DB.batch([
        DB.prepare(`
          INSERT INTO wallets (user_id, balance_tsh, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            balance_tsh = balance_tsh + excluded.balance_tsh,
            updated_at = excluded.updated_at
        `).bind(payment.user_id, amountTsh, nowIso),
        DB.prepare(`
          INSERT INTO wallet_transactions
            (id, user_id, type, amount_tsh, balance_after_tsh, description, created_at)
          VALUES (
            ?, ?, 'topup', ?,
            (SELECT balance_tsh FROM wallets WHERE user_id = ?),
            ?, ?
          )
        `).bind(txId, payment.user_id, amountTsh, payment.user_id, description, nowIso),
      ]);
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
          hint: 'Compare INSERT column list with: PRAGMA table_info(wallet_transactions);',
        },
        500
      );
    }

    const walletRow: any = await DB.prepare(
      `SELECT balance_tsh FROM wallets WHERE user_id = ? LIMIT 1`
    ).bind(payment.user_id).first();

    return jsonResponse({
      success: true,
      message: 'Payment approved and wallet updated.',
      payment: mapPaymentRow(payment),
      userNewBalanceTsh: Number(walletRow?.balance_tsh ?? 0),
    });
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
