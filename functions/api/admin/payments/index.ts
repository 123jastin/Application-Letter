import { PagesFunction } from '@cloudflare/workers-types';
import { getUserFromRequest, jsonResponse } from '../../../../_lib/userAuth';
import { PaymentsEnv, corsHeaders, mapPaymentRow, requireAdminUser } from '../../../../_lib/adminPayments';

const ALLOWED_STATUSES = new Set(['PENDING', 'APPROVED', 'REJECTED', 'ALL']);

export const onRequestGet: PagesFunction<PaymentsEnv> = async (context) => {
  const { DB, USER_JWT_SECRET } = context.env;

  try {
    const payload = await getUserFromRequest(context.request, USER_JWT_SECRET);
    if (!payload) return jsonResponse({ error: 'Unauthorized' }, 401);

    const admin = await requireAdminUser(DB, payload.sub, context.env);
    if (!admin) return jsonResponse({ error: 'Forbidden: admin access required' }, 403);

    const url = new URL(context.request.url);
    const rawStatus = (url.searchParams.get('status') || 'PENDING').trim().toUpperCase();
    const status = ALLOWED_STATUSES.has(rawStatus) ? rawStatus : 'PENDING';
    const rawSearch = (url.searchParams.get('search') || '').trim().slice(0, 80);
    const parsedLimit = Number(url.searchParams.get('limit') || 100);
    const limit = Number.isFinite(parsedLimit)
      ? Math.max(1, Math.min(200, Math.trunc(parsedLimit)))
      : 100;

    const whereClauses: string[] = [];
    const params: any[] = [];

    if (status !== 'ALL') {
      whereClauses.push('status = ?');
      params.push(status);
    }
    if (rawSearch) {
      const escaped = rawSearch.replace(/[\\%_]/g, '\\$&');
      const like = `%${escaped}%`;
      whereClauses.push(`(
        lower(user_full_name) LIKE lower(?) ESCAPE '\\' OR
        lower(user_mobile) LIKE lower(?) ESCAPE '\\' OR
        lower(payer_name) LIKE lower(?) ESCAPE '\\' OR
        lower(sender_phone_or_agent) LIKE lower(?) ESCAPE '\\' OR
        CAST(amount_tsh AS TEXT) LIKE ? ESCAPE '\\'
      )`);
      params.push(like, like, like, like, like);
    }

    const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const { results } = await DB.prepare(`
      SELECT *
      FROM payment_requests
      ${whereSql}
      ORDER BY created_at DESC
      LIMIT ?
    `).bind(...params, limit).all();

    const summaryRow: any = await DB.prepare(`
      SELECT
        SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending_count,
        SUM(CASE WHEN status = 'PENDING' THEN amount_tsh ELSE 0 END) AS pending_total_tsh,
        SUM(CASE WHEN status = 'APPROVED' THEN 1 ELSE 0 END) AS approved_count,
        SUM(CASE WHEN status = 'APPROVED' THEN amount_tsh ELSE 0 END) AS approved_total_tsh,
        SUM(CASE WHEN status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected_count
      FROM payment_requests
    `).first();

    return jsonResponse({
      success: true,
      summary: {
        pendingCount: Number(summaryRow?.pending_count || 0),
        pendingTotalTsh: Number(summaryRow?.pending_total_tsh || 0),
        approvedCount: Number(summaryRow?.approved_count || 0),
        approvedTotalTsh: Number(summaryRow?.approved_total_tsh || 0),
        rejectedCount: Number(summaryRow?.rejected_count || 0),
      },
      payments: (results || []).map(mapPaymentRow),
    });
  } catch (err) {
    console.error('Admin list payments error:', err);
    return jsonResponse({ error: 'Failed to load payment requests' }, 500);
  }
};

export const onRequestOptions: PagesFunction = async () =>
  new Response(null, { status: 204, headers: corsHeaders('GET, OPTIONS') });
