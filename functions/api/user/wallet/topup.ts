import { PagesFunction } from '@cloudflare/workers-types';
import { getUserFromRequest, jsonResponse } from '../../../_lib/userAuth';
import { applyDelta } from '../../../_lib/wallet';

type Env = { DB: D1Database; USER_JWT_SECRET: string };

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { DB, USER_JWT_SECRET } = context.env;
  try {
    const payload = await getUserFromRequest(context.request, USER_JWT_SECRET);
    if (!payload) return jsonResponse({ error: 'Unauthorized' }, 401);

    const body: any = await context.request.json();
    const amount = Number(body.amount);
    const reference = body.reference ? String(body.reference) : null;

    if (!Number.isFinite(amount) || amount <= 0) {
      return jsonResponse({ error: 'Invalid amount' }, 400);
    }
    if (amount < 500) {
      return jsonResponse({ error: 'Minimum top-up is TSh 500' }, 400);
    }
    if (amount > 5_000_000) {
      return jsonResponse({ error: 'Top-up limit exceeded' }, 400);
    }

    // TODO: insert payment-gateway verification here (M-Pesa/Selcom/Azampay)
    // e.g. verify `reference` with the provider BEFORE crediting. For now we
    // trust the authenticated user (dev/test only).

    const result = await applyDelta(DB, payload.sub, amount, {
      type: 'topup',
      description: 'Wallet top-up',
      reference: reference ?? undefined,
    });

    return jsonResponse({
      balance_tsh: result.balance,
      transaction_id: result.txId,
    }, 200);
  } catch (err: any) {
    console.error('Wallet topup error:', err);
    return jsonResponse({ error: 'Top-up failed' }, 500);
  }
};

export const onRequestOptions: PagesFunction = async () =>
  new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });
