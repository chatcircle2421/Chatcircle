// CHATCIRCLE — GIF and sticker search proxy (Phase 3b).
// The Giphy key lives in the Supabase secret GIPHY_API_KEY. It is never sent to the browser.
// Search text is checked with the same abuse rules as chat messages before any request goes out.
import { createClient } from 'npm:@supabase/supabase-js@2';

// Browser origins allowed to call this function. Set the Supabase secret ALLOWED_ORIGINS
// to a comma-separated list, e.g. "https://chatcircle.example.com". Empty = no browser origin.
const ALLOWED_ORIGINS = (Deno.env.get('ALLOWED_ORIGINS') || '')
  .split(',').map((o) => o.trim()).filter(Boolean);

// Per-user limit: at most SEARCHES_PER_MINUTE searches per user per minute, enforced in the database.
const SEARCHES_PER_MINUTE = 20;

function corsFor(origin: string | null) {
  const h: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
  if (origin && ALLOWED_ORIGINS.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function json(body: unknown, status = 200, cors: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
}

Deno.serve(async (req) => {
  const origin = req.headers.get('Origin');
  const CORS = corsFor(origin);
  // A browser request from a non-allowed origin is refused outright.
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: 'FORBIDDEN_ORIGIN' }, 403, CORS);
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405, CORS);

  // Require a signed-in user. The public publishable key alone is not enough.
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'UNAUTHORIZED' }, 401, CORS);
  const { data: userData, error: userErr } = await admin.auth.getUser(token);
  if (userErr || !userData?.user) return json({ error: 'UNAUTHORIZED' }, 401, CORS);
  const { data: allowed, error: limitErr } = await admin.rpc('check_gif_search_limit', { p_user: userData.user.id, p_limit: SEARCHES_PER_MINUTE });
  if (limitErr) return json({ error: 'SERVICE_UNAVAILABLE' }, 503, CORS);
  if (allowed !== true) return json({ error: 'RATE_LIMITED' }, 429, CORS);

  const apiKey = Deno.env.get('GIPHY_API_KEY');
  if (!apiKey) return json({ error: 'SERVICE_UNAVAILABLE' }, 503, CORS);

  let input: { q?: unknown; type?: unknown; offset?: unknown };
  try { input = await req.json(); } catch { return json({ error: 'INVALID_REQUEST' }, 400, CORS); }

  const q = typeof input.q === 'string' ? input.q.trim() : '';
  const type = input.type === 'stickers' ? 'stickers' : 'gifs';
  const offset = Number.isInteger(input.offset) && (input.offset as number) >= 0 ? Math.min(input.offset as number, 500) : 0;
  if (q.length < 1 || q.length > 50) return json({ error: 'INVALID_QUERY' }, 400, CORS);

  // Same moderation as messages (server-side rules table, service role only).
  const { data: mod, error: modErr } = await admin.rpc('moderate_text', { p_text: q });
  if (modErr) return json({ error: 'SERVICE_UNAVAILABLE' }, 503, CORS);
  const severity = Array.isArray(mod) && mod[0] ? mod[0].max_severity : 'none';
  if (severity === 'high' || severity === 'mask') return json({ error: 'QUERY_BLOCKED' }, 422, CORS);

  const url = new URL(`https://api.giphy.com/v1/${type}/search`);
  url.searchParams.set('api_key', apiKey);
  url.searchParams.set('q', q);
  url.searchParams.set('limit', '24');
  url.searchParams.set('offset', String(offset));
  url.searchParams.set('rating', 'g');
  url.searchParams.set('lang', 'en');

  let res: Response;
  try { res = await fetch(url); } catch { return json({ error: 'SERVICE_UNAVAILABLE' }, 503, CORS); }
  if (!res.ok) return json({ error: 'SERVICE_UNAVAILABLE' }, 503, CORS);

  const payload = await res.json();
  const items = (payload.data || []).map((g: any) => ({
    id: String(g.id),
    title: String(g.title || '').slice(0, 120),
    preview: g.images?.fixed_width?.url || null,   // small, for the picker grid
    url: g.images?.original?.url || null,          // sent in the chat; DB accepts only giphy.com URLs
  })).filter((g: any) => g.preview && g.url);

  return json({ items, next: offset + items.length }, 200, CORS);
});
