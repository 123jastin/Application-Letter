
import { PagesFunction } from '@cloudflare/workers-types';
import { verifyUserPassword, signUserJwt, jsonResponse } from '../../../_lib/userAuth';

type Env = { DB: D1Database; USER_JWT_SECRET: string };

// Same profile columns as before — never touch these.
const USER_COLUMNS = `
  u.id, u.name, u.username, u.email, u.password_hash,
  u.profile_image_url, u.cover_image_url,
  u.bio, u.headline, u.work, u.education, u.location, u.website, u.linkedin_url,
  u.country, u.role, u.is_verified, u.created_at
`;

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { DB, USER_JWT_SECRET } = context.env;

  try {
    const body: any = await context.request.json();

    // Accept `identifier` (email or phone) OR legacy `email` / `phone` fields.
    const rawIdentifier = String(
      body.identifier ?? body.email ?? body.phone ?? body.mobileNumber ?? body.mobile_number ?? ''
    ).trim();
    const password = String(body.password || '');

    if (!rawIdentifier || !password) {
      return jsonResponse({ error: 'Email or phone and password are required' }, 400);
    }

    // Detect: has "@" → email. Otherwise → phone (strip spaces/dashes/+).
    const looksLikeEmail = rawIdentifier.includes('@');
    const email = looksLikeEmail ? rawIdentifier.toLowerCase() : null;
    const phone = looksLikeEmail ? null : normalizePhone(rawIdentifier);

    if (!looksLikeEmail && !phone) {
      return jsonResponse({ error: 'Invalid email or phone' }, 400);
    }

    let user: any = null;

    if (email) {
      // ── Email path: identical to before ──
      user = await DB.prepare(`
        SELECT ${USER_COLUMNS}
        FROM users u
        WHERE lower(u.email) = ?
      `).bind(email).first();
    } else {
      // ── Phone path: resolve via user_phones side table ──
      // Try the normalized form, then also raw digits (in case stored differently).
      const phoneCandidates = buildPhoneCandidates(rawIdentifier);
      for (const candidate of phoneCandidates) {
        user = await DB.prepare(`
          SELECT ${USER_COLUMNS}
          FROM users u
          JOIN user_phones p ON p.user_id = u.id
          WHERE p.phone = ?
          LIMIT 1
        `).bind(candidate).first();
        if (user) break;
      }
    }

    if (!user) {
      return jsonResponse({ error: 'Invalid email or phone or password' }, 401);
    }

    const ok = await verifyUserPassword(password, user.password_hash);
    if (!ok) {
      return jsonResponse({ error: 'Invalid email or phone or password' }, 401);
    }

    const token = await signUserJwt(
      { sub: user.id, email: user.email, role: user.role || 'user' },
      USER_JWT_SECRET
    );

    // Best-effort: include phone in response if available (doesn't break old clients).
    let phoneOnUser: string | null = null;
    try {
      const row: any = await DB.prepare(
        `SELECT phone FROM user_phones WHERE user_id = ? LIMIT 1`
      ).bind(user.id).first();
      phoneOnUser = row?.phone ?? null;
    } catch {
      // user_phones may not exist yet in some environments — ignore.
    }

    return jsonResponse({
      token,
      user: {
        id: user.id,
        name: user.name,
        username: user.username || null,
        email: user.email,
        phone: phoneOnUser,                    // ← new, additive only
        profile_image_url: user.profile_image_url || '',
        cover_image_url: user.cover_image_url || '',
        bio: user.bio || '',
        headline: user.headline || '',
        work: user.work || '',                 // ← CRITICAL, unchanged
        education: user.education || '',
        location: user.location || '',
        website: user.website || '',
        linkedin_url: user.linkedin_url || '',
        country: user.country || 'TZ',
        role: user.role || 'user',
        is_verified: user.is_verified || 0,
        created_at: user.created_at,
      },
    });
  } catch (err) {
    console.error('User login error:', err);
    return jsonResponse({ error: 'Login failed' }, 500);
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

// ── Phone helpers ─────────────────────────────────────────────

/** Keep digits and a single leading '+'; drop spaces, dashes, parens. */
function normalizePhone(input: string): string {
  const trimmed = input.trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  return (hasPlus ? '+' : '') + digits;
}

/**
 * Produce plausible stored forms so login matches however the phone was saved:
 * - as typed/normalized: "+255712345678"
 * - digits without '+':  "255712345678"
 * - last 9 digits (local TZ form): "712345678"
 *   (also try last 10 for other countries)
 */
function buildPhoneCandidates(raw: string): string[] {
  const normalized = normalizePhone(raw);
  const digits = normalized.replace(/\D/g, '');
  const set = new Set<string>();
  if (normalized) set.add(normalized);
  if (digits) set.add(digits);
  if (digits.length >= 9) set.add(digits.slice(-9));
  if (digits.length >= 10) set.add(digits.slice(-10));
  return [...set];
}
