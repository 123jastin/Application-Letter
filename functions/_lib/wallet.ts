// functions/_lib/wallet.ts
export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

export interface WalletRow {
  user_id: string;
  balance_tsh: number;
  currency: string;
  updated_at: string;
}

/** Ensure a wallet row exists for the user. Returns the current wallet. */
export async function ensureWallet(DB: D1Database, userId: string): Promise<WalletRow> {
  await DB.prepare(
    `INSERT OR IGNORE INTO user_wallets (user_id, balance_tsh) VALUES (?, 0)`
  ).bind(userId).run();
  const row = await DB.prepare(
    `SELECT user_id, balance_tsh, currency, updated_at FROM user_wallets WHERE user_id = ?`
  ).bind(userId).first<WalletRow>();
  if (!row) throw new Error('Failed to ensure wallet');
  return row;
}

export async function getBalance(DB: D1Database, userId: string): Promise<number> {
  const row = await ensureWallet(DB, userId);
  return row.balance_tsh;
}

/**
 * Atomically add or deduct.
 * - delta > 0 → topup
 * - delta < 0 → deduct (fails if balance would go negative)
 * Returns new balance. Throws on insufficient funds.
 */
export async function applyDelta(
  DB: D1Database,
  userId: string,
  deltaTsh: number,
  opts: { type: 'topup' | 'deduct' | 'refund'; description?: string; reference?: string }
): Promise<{ balance: number; txId: string }> {
  if (deltaTsh === 0) throw new Error('Amount must be non-zero');

  await ensureWallet(DB, userId);

  // Atomic conditional update — prevents overdraft under concurrency.
  let updateResult;
  if (deltaTsh > 0) {
    updateResult = await DB.prepare(
      `UPDATE user_wallets
       SET balance_tsh = balance_tsh + ?, updated_at = CURRENT_TIMESTAMP
       WHERE user_id = ?`
    ).bind(deltaTsh, userId).run();
  } else {
    const amount = Math.abs(deltaTsh);
    updateResult = await DB.prepare(
      `UPDATE user_wallets
       SET balance_tsh = balance_tsh - ?, updated_at = CURRENT_TIMESTAMP
       WHERE user_id = ? AND balance_tsh >= ?`
    ).bind(amount, userId, amount).run();
    if (updateResult.meta.changes === 0) {
      throw new Error('Insufficient balance');
    }
  }

  const wallet = await DB.prepare(
    `SELECT balance_tsh FROM user_wallets WHERE user_id = ?`
  ).bind(userId).first<{ balance_tsh: number }>();
  const balanceAfter = wallet?.balance_tsh ?? 0;

  // Ledger row
  const txId = `tx_${crypto.randomUUID().replace(/-/g, '')}`;
  await DB.prepare(
    `INSERT INTO wallet_transactions
       (id, user_id, type, amount_tsh, balance_after_tsh, description, reference)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    txId, userId, opts.type, Math.abs(deltaTsh), balanceAfter,
    opts.description ?? null, opts.reference ?? null
  ).run();

  return { balance: balanceAfter, txId };
}
