import { PagesFunction } from '@cloudflare/workers-types';
import { getUserFromRequest, jsonResponse } from '../../../_lib/userAuth';
import { ensureWallet } from '../../../_lib/wallet';

type Env = { DB: D1Database; USER_JWT_SECRET: string };

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { DB, USER_JWT_SECRET } = context.env;
  try {
    const payload = await getUserFromRequest(context.request, USER_JWT_SECRET);
    if (!payload) return jsonResponse({ error: 'Unauthorized' }, 401);

    const wallet = await ensureWallet(DB, payload.sub);

    const txs = await DB.prepare(`
      SELECT id, type, amount_tsh, balance_after_tsh, description, reference, created_at
      FROM wallet_transactions
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 20
    `).bind(payload.sub).all();

    return jsonResponse({
      wallet: {
        user_id: wallet.user_id,
        balance_tsh: wallet.balance_tsh,
        currency: wallet.currency,
        updated_at: wallet.updated_at,
      },
      transactions: txs.results || [],
    });
  } catch (err: any) {
    console.error('Wallet me error:', err);
    return jsonResponse({ error: 'Failed to load wallet' }, 500);
  }
};

export const onRequestOptions: PagesFunction = async () =>
  new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });
