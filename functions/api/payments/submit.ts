import { PagesFunction } from '@cloudflare/workers-types';
import { getUserFromRequest, jsonResponse } from '../../_lib/userAuth';
import {
  PaymentsEnv,
  corsHeaders,
  mapPaymentRow,
} from '../../_lib/adminPayments';

const MAX_PAYER_NAME = 80;
const MAX_SENDER = 60;
const MAX_PAYMENT_METHOD = 32;
const MAX_AMOUNT_TSH = 50_000_000; // safety cap: 50M TZS
const MIN_AMOUNT_TSH = 500;

export const onRequestPost: PagesFunction<PaymentsEnv> = async (context) => {
  const { DB, USER_JWT_SECRET } = context.env;

  try {
    const payload = await getUserFromRequest(context.request, USER_JWT_SECRET);
    if (!payload) return jsonResponse({ error: 'Unauthorized' }, 401);

    let body: any;
    try {
      body = await context.request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, 400);
    }

    const payerName = String(body?.payerName ?? '').trim().slice(0, MAX_PAYER_NAME);
    const senderPhoneOrAgent = String(body?.senderPhoneOrAgent ?? '')
      .trim()
      .slice(0, MAX_SENDER);
    const paymentMethodRaw = String(body?.paymentMethod ?? 'Halotel').trim();
    const paymentMethod = (paymentMethodRaw || 'Halotel').slice(0, MAX_PAYMENT_METHOD);

    const amountNum = Number(body?.amountTsh);
    if (!Number.isFinite(amountNum)) {
      return jsonResponse({ error: 'Invalid amount' }, 400);
    }
    const amountTsh = Math.trunc(amountNum);
    if (amountTsh < MIN_AMOUNT_TSH || amountTsh > MAX_AMOUNT_TSH) {
      return jsonResponse(
        {
          error: `Amount must be between ${MIN_AMOUNT_TSH} and ${MAX_AMOUNT_TSH} TZS`,
        },
        400
      );
    }

    if (!payerName || payerName.length < 2) {
      return jsonResponse({ error: 'Payer name is required' }, 400);
    }
    if (!senderPhoneOrAgent || senderPhoneOrAgent.length < 4) {
      return jsonResponse(
        { error: 'Sender phone number or agent is required' },
        400
      );
    }

    // Pull authoritative user info from DB — never trust client-supplied name/mobile.
    // users table has `name`; phone lives in user_phones.
    const user: any = await DB.prepare(
      `SELECT id, name FROM users WHERE id = ? LIMIT 1`
    )
      .bind(payload.sub)
      .first();

    if (!user) return jsonResponse({ error: 'User not found' }, 404);

    // FIX: Look up the user's phone defensively. `user_phones` schema may not
    // have is_primary/created_at — fall back to a plain SELECT so we don't 500.
    let phoneRow: any = null;
    try {
      phoneRow = await DB.prepare(
        `SELECT phone FROM user_phones WHERE user_id = ? ORDER BY is_primary DESC, created_at ASC LIMIT 1`
      )
        .bind(user.id)
        .first();
    } catch {
      try {
        phoneRow = await DB.prepare(
          `SELECT phone FROM user_phones WHERE user_id = ? LIMIT 1`
        )
          .bind(user.id)
          .first();
      } catch {
        phoneRow = null;
      }
    }

    const userFullName = String(user.name ?? '').trim();
    const userMobile = String(phoneRow?.phone ?? '').trim();

    if (!userFullName || !userMobile) {
      return jsonResponse(
        {
          error:
            'Your profile is incomplete (missing name or phone). Please update your profile before submitting a payment.',
        },
        400
      );
    }

    // Rate-limit guard: block spam if the same user has >= 5 pending requests.
    const pendingRow: any = await DB.prepare(
      `SELECT COUNT(*) AS c FROM payment_requests WHERE user_id = ? AND status = 'PENDING'`
    )
      .bind(user.id)
      .first();
    const pendingCount = Number(pendingRow?.c || 0);
    if (pendingCount >= 5) {
      return jsonResponse(
        {
          error:
            'You already have 5 pending payment requests. Please wait for admin review.',
        },
        429
      );
    }

    const id = crypto.randomUUID();
    const nowIso = new Date().toISOString();

    await DB.prepare(
      `INSERT INTO payment_requests
        (id, user_id, user_full_name, user_mobile, payer_name,
         sender_phone_or_agent, amount_tsh, payment_method, status,
         created_at, server_synced)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, 1)`
    )
      .bind(
        id,
        user.id,
        userFullName,
        userMobile,
        payerName,
        senderPhoneOrAgent,
        amountTsh,
        paymentMethod,
        nowIso
      )
      .run();

    const created: any = await DB.prepare(
      `SELECT * FROM payment_requests WHERE id = ? LIMIT 1`
    )
      .bind(id)
      .first();

    return jsonResponse({
      success: true,
      message: 'Payment request submitted. Awaiting admin approval.',
      payment: created ? mapPaymentRow(created) : null,
    });
  } catch (err: any) {
    // FIX: surface the real error so we can diagnose 500s from curl.
    console.error('Submit payment error:', err);
    return jsonResponse(
      {
        error: 'Failed to submit payment request',
        debug: err?.message ?? String(err),
      },
      500
    );
  }
};

export const onRequestOptions: PagesFunction = async () =>
  new Response(null, { status: 204, headers: corsHeaders('POST, OPTIONS') });
