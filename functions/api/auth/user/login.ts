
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

  // Fail fast with a clear message if the secret is missing.
  if (!USER_JWT_SECRET) {
    console.error('USER_JWT_SECRET is not set in Pages env');
    return jsonResponse({ error: 'Server auth config error' }, 500);
  }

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

    // ── Password verify: wrapped so a bad hash gives a clear error ──
    let ok = false;
    try {
      ok = await verifyUserPassword(password, user.password_hash);
    } catch (e: any) {
      console.error('verifyUserPassword threw:', e);
      return jsonResponse({
        error: 'Login failed (password verify error)',
        debug: String(e?.message || e),
        hashPrefix: String(user.password_hash || '').slice(0, 12),
        hashLength: String(user.password_hash || '').length,
      }, 500);
    }
    if (!ok) {
      return jsonResponse({ error: 'Invalid email or phone or password' }, 401);
    }

    // ── Sign JWT: wrapped so a crypto error gives a clear message ──
    let token: string;
    try {
      token = await signUserJwt(
        { sub: user.id, email: user.email, role: user.role || 'user' },
        USER_JWT_SECRET
      );
    } catch (e: any) {
      console.error('signUserJwt threw:', e);
      return jsonResponse({
        error: 'Login failed (JWT sign error)',
        debug: String(e?.message || e),
      }, 500);
    }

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
        phone: phoneOnUser,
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
  } catch (err: any) {
    console.error('User login error:', err);
    // Surface the real error while debugging.
    return jsonResponse({
      error: 'Login failed',
      debug: String(err?.message || err || ''),
      stack: String(err?.stack || '').split('\n').slice(0, 3).join(' | '),
    }, 500);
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

function normalizePhone(input: string): string {
  const trimmed = input.trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  return (hasPlus ? '+' : '') + digits;
}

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
