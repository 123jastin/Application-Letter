import { PagesFunction } from '@cloudflare/workers-types';
import { getUserFromRequest, jsonResponse } from '../../../_lib/userAuth';

type Env = {
  DB: D1Database;
  USER_JWT_SECRET: string;
  ADMIN_PHONES?: string; // optional comma-separated env var, e.g. "0616069692"
  ADMIN_EMAILS?: string; // optional comma-separated env var
};

const ADMIN_ROLES = new Set([
  'admin',
  'superadmin',
  'super_admin',
  'platform_admin',
  'owner',
]);

function isAdminUser(
  role: string | null | undefined,
  phone: string | null | undefined,
  email: string | null | undefined,
  env: Env
): boolean {
  const normalizedRole = String(role || 'user').trim().toLowerCase();
  if (ADMIN_ROLES.has(normalizedRole)) return true;

  if (phone && env.ADMIN_PHONES) {
    const userDigits = phone.replace(/\D/g, '');
    const allowed = env.ADMIN_PHONES.split(',')
      .map((p) => p.replace(/\D/g, ''))
      .filter(Boolean);
    if (
      allowed.some(
        (a) =>
          userDigits === a ||
          (userDigits.length >= 9 && a.length >= 9 && userDigits.slice(-9) === a.slice(-9))
      )
    ) {
      return true;
    }
  }

  if (email && env.ADMIN_EMAILS) {
    const normalizedEmail = email.trim().toLowerCase();
    const allowed = env.ADMIN_EMAILS.split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    if (allowed.includes(normalizedEmail)) return true;
  }

  return false;
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { DB, USER_JWT_SECRET } = context.env;

  try {
    const payload = await getUserFromRequest(context.request, USER_JWT_SECRET);
    if (!payload) return jsonResponse({ error: 'Unauthorized' }, 401);

    const user: any = await DB.prepare(`
      SELECT id, name, username, email,
             profile_image_url, cover_image_url,
             bio, headline, work, education, location, website, linkedin_url,
             country, role, is_verified, created_at
      FROM users WHERE id = ?
    `).bind(payload.sub).first();

    if (!user) return jsonResponse({ error: 'User not found' }, 404);

    // Best-effort phone lookup from side table (never fails the request).
    let phone: string | null = null;
    try {
      const row: any = await DB.prepare(
        `SELECT phone FROM user_phones WHERE user_id = ? LIMIT 1`
      ).bind(user.id).first();
      phone = row?.phone ?? null;
    } catch {
      // user_phones may not exist yet — ignore, phone stays null.
    }

    const dbRole = String(user.role || 'user').trim() || 'user';
    const isAdmin = isAdminUser(dbRole, phone, user.email, context.env);
    const effectiveRole = isAdmin && dbRole.toLowerCase() === 'user' ? 'admin' : dbRole;

    return jsonResponse({
      user: {
        id: user.id,
        name: user.name,
        username: user.username || null,
        email: user.email,
        phone,
        profile_image_url: user.profile_image_url || '',
        cover_image_url: user.cover_image_url || '',
        bio: user.bio || '',
        headline: user.headline || '',
        work: user.work || '',
        education: user.education || '',
        location: user.location || '',
        website: user.website || '',
        linkedin_url: user.linkedin_url || '',
        country: user.country || 'TZ',
        role: effectiveRole,
        isAdmin,
        is_verified: user.is_verified || 0,
        created_at: user.created_at,
      },
    });
  } catch (err) {
    console.error('Me error:', err);
    return jsonResponse({ error: 'Failed to fetch user' }, 500);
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
