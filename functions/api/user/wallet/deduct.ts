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
    const description = body.description ? String(body.description) : 'Service charge';
    const reference = body.reference ? String(body.reference) : null;

    if (!Number.isFinite(amount) || amount <= 0) {
      return jsonResponse({ error: 'Invalid amount' }, 400);
    }

    try {
      const result = await applyDelta(DB, payload.sub, -amount, {
        type: 'deduct',
        description,
        reference: reference ?? undefined,
      });
      return jsonResponse({
        balance_tsh: result.balance,
        transaction_id: result.txId,
      }, 200);
    } catch (e: any) {
      if (String(e?.message).includes('Insufficient')) {
        return jsonResponse({ error: 'Insufficient balance' }, 400);
      }
      throw e;
    }
  } catch (err: any) {
    console.error('Wallet deduct error:', err);
    return jsonResponse({ error: 'Deduction failed' }, 500);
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
