// Hands signed-in players short-lived Cloudflare TURN logins for match connections (js/net/p2p.js).
//
// Secrets (Supabase Dashboard → Edge Functions → Secrets):
//   CLOUDFLARE_TURN_KEY_ID     the TURN key's ID ("Turn Token ID") from the Cloudflare dashboard
//   CLOUDFLARE_TURN_API_TOKEN  that key's API token
// Deployed with "Verify JWT" off: the game uses a publishable key, so this function checks the player's
// session itself and turns everyone else away.
import { createClient } from 'npm:@supabase/supabase-js@2';

const TTL = 4 * 60 * 60; // seconds a login works; matches never run this long
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

// Browsers refuse port 53, and trying it only slows connecting down.
const usable = (u: string) => !/:53(\?|$)/.test(u);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const url = Deno.env.get('SUPABASE_URL'), anon = Deno.env.get('SUPABASE_ANON_KEY') || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!token || !url || !anon) return json({ error: 'Not signed in' }, 401);
  const { data, error } = await createClient(url, anon).auth.getUser(token);
  if (error || !data?.user) return json({ error: 'Not signed in' }, 401);

  const keyId = Deno.env.get('CLOUDFLARE_TURN_KEY_ID'), apiToken = Deno.env.get('CLOUDFLARE_TURN_API_TOKEN');
  if (!keyId || !apiToken) return json({ error: 'TURN is not set up' }, 503);

  const base = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials`;
  const ask = (path: string) => fetch(`${base}/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: TTL }),
  });
  try {
    // Cloudflare's current endpoint returns a ready list; the older one returns a single entry.
    let res = await ask('generate-ice-servers');
    if (res.status === 404) res = await ask('generate');
    if (!res.ok) return json({ error: `Cloudflare said ${res.status}` }, 502);
    const body = await res.json();
    const list = (Array.isArray(body.iceServers) ? body.iceServers : [body.iceServers]).filter(Boolean)
      .map((s: { urls: string | string[]; username?: string; credential?: string }) => ({ ...s, urls: [s.urls].flat().filter(usable) }))
      .filter((s: { urls: string[] }) => s.urls.length);
    if (!list.length) return json({ error: 'No servers returned' }, 502);
    return json({ iceServers: list, ttl: TTL });
  } catch (e) {
    return json({ error: 'Could not reach Cloudflare: ' + (e as Error).message }, 502);
  }
});
