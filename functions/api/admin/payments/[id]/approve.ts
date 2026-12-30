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
    //    FIX: tolerate schema variants (different table/column names, missing
    //    unique constraint on wallets.user_id, etc.) and surface the real error
    //    instead of a generic 500.
    let walletError: string | null = null;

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
          INSERT INTO wallet_transactions (id, user_id, type, amount_tsh, description, created_at)
          VALUES (?, ?, 'credit', ?, ?, ?)
        `).bind(txId, payment.user_id, amountTsh, description, nowIso),
      ]);
    } catch (walletErr: any) {
      walletError = walletErr?.message ?? String(walletErr);

      // Try a plain INSERT INTO wallets (no ON CONFLICT) — many schemas don't
      // have a UNIQUE constraint on user_id, or the row may already exist.
      try {
        const existing: any = await DB.prepare(
          `SELECT balance_tsh FROM wallets WHERE user_id = ? LIMIT 1`
        ).bind(payment.user_id).first();

        if (existing) {
          await DB.prepare(
            `UPDATE wallets SET balance_tsh = balance_tsh + ?, updated_at = ? WHERE user_id = ?`
          ).bind(amountTsh, nowIso, payment.user_id).run();
        } else {
          await DB.prepare(
            `INSERT INTO wallets (user_id, balance_tsh, updated_at) VALUES (?, ?, ?)`
          ).bind(payment.user_id, amountTsh, nowIso).run();
        }

        // Also insert the transaction row
        await DB.prepare(
          `INSERT INTO wallet_transactions (id, user_id, type, amount_tsh, description, created_at)
           VALUES (?, ?, 'credit', ?, ?, ?)`
        ).bind(txId, payment.user_id, amountTsh, description, nowIso).run();

        walletError = null; // recovered
      } catch (fallbackErr: any) {
        walletError = `${walletError} | fallback: ${fallbackErr?.message ?? String(fallbackErr)}`;
      }
    }

    if (walletError) {
      // Revert status so admin can retry cleanly.
      await DB.prepare(`
        UPDATE payment_requests
        SET status = 'PENDING', reviewed_by = NULL, reviewed_at = NULL, review_note = NULL
        WHERE id = ? AND status = 'APPROVED'
      `).bind(paymentId).run();

      return jsonResponse(
        {
          error: 'Failed to approve payment',
          debug: walletError,
          hint: 'Check wallets and wallet_transactions schema: PRAGMA table_info(wallets); PRAGMA table_info(wallet_transactions);',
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
    // FIX: surface the real error so we can diagnose 500s from curl.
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
