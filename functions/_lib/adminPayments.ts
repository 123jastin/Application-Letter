
export type PaymentsEnv = {
  DB: D1Database;
  USER_JWT_SECRET: string;
  ADMIN_PHONES?: string;
  ADMIN_EMAILS?: string;
};

export const ADMIN_ROLES = new Set([
  'admin',
  'superadmin',
  'super_admin',
  'platform_admin',
  'owner',
]);

export function corsHeaders(methods: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

export async function lookupUserPhone(DB: D1Database, userId: string): Promise<string> {
  try {
    const row: any = await DB.prepare(
      `SELECT phone FROM user_phones WHERE user_id = ? LIMIT 1`
    ).bind(userId).first();
    return String(row?.phone ?? '').trim();
  } catch {
    return '';
  }
}

export async function requireAdminUser(
  DB: D1Database,
  userId: string,
  env: PaymentsEnv
): Promise<{ id: string; name: string; email: string; role: string } | null> {
  const user: any = await DB.prepare(
    `SELECT id, name, email, role FROM users WHERE id = ? LIMIT 1`
  ).bind(userId).first();
  if (!user) return null;

  const role = String(user.role || 'user').trim().toLowerCase();
  if (ADMIN_ROLES.has(role)) {
    return { id: user.id, name: user.name || 'Admin', email: user.email || '', role };
  }

  if (env.ADMIN_PHONES) {
    const phone = await lookupUserPhone(DB, user.id);
    const userDigits = phone.replace(/\D/g, '');
    const allowed = env.ADMIN_PHONES.split(',').map((p) => p.replace(/\D/g, '')).filter(Boolean);
    if (
      userDigits &&
      allowed.some(
        (a) =>
          userDigits === a ||
          (userDigits.length >= 9 && a.length >= 9 && userDigits.slice(-9) === a.slice(-9))
      )
    ) {
      return { id: user.id, name: user.name || 'Admin', email: user.email || '', role: 'admin' };
    }
  }

  if (env.ADMIN_EMAILS && user.email) {
    const email = String(user.email).trim().toLowerCase();
    const allowed = env.ADMIN_EMAILS.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
    if (allowed.includes(email)) {
      return { id: user.id, name: user.name || 'Admin', email, role: 'admin' };
    }
  }

  return null;
}

export function mapPaymentRow(row: any) {
  return {
    id: row.id,
    user_id: row.user_id,
    user_full_name: row.user_full_name,
    user_mobile: row.user_mobile,
    payer_name: row.payer_name,
    sender_phone_or_agent: row.sender_phone_or_agent,
    amount_tsh: Number(row.amount_tsh || 0),
    payment_method: row.payment_method || 'Halotel',
    status: row.status,
    created_at: row.created_at,
    reviewed_by: row.reviewed_by || null,
    reviewed_at: row.reviewed_at || null,
    review_note: row.review_note || null,
    server_synced: Number(row.server_synced || 0),
  };
}
