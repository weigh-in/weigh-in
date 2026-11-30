// Weigh-In: owner removes a person's sign-in for good.
//
//   POST /api/removeuser   { uid }   (only the owner's sign-in works)  -> { ok: true }
//
// Needs a secret. In Firebase console > Project settings > Service accounts > Generate new private key (an adult should do this).
// Then Cloudflare Pages > weighin-app > Settings > Variables and Secrets > add a secret named FIREBASE_SA and paste the whole file.
// Until then this answers 503 and the app says it isn't turned on yet. Never put that file in the app or on GitHub.

const PROJECT = "weigh-in-a3bbe";
const OWNER_UID = "whNN0b8nbhdQiK8osrBa48SEtm82";
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const JWKS = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const b64 = (s) => { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
const text = (s) => new TextDecoder().decode(b64(s));

let keyList = null, keyAt = 0; const keyCache = new Map();
async function keyFor(kid) {
  const now = Date.now();
  if (!keyList || now - keyAt > 3600e3 || (!keyList[kid] && now - keyAt > 60e3)) {
    const r = await fetch(JWKS);
    if (r.ok) { const j = await r.json(); keyList = {}; for (const k of j.keys || []) keyList[k.kid] = k; keyAt = now; keyCache.clear(); }
  }
  const jwk = keyList && keyList[kid]; if (!jwk) return null;
  if (!keyCache.has(kid)) keyCache.set(kid, crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  return keyCache.get(kid);
}
async function who(request) {
  try {
    const h = request.headers.get("Authorization") || ""; if (!h.startsWith("Bearer ")) return "";
    const parts = h.slice(7).trim().split("."); if (parts.length !== 3) return "";
    const head = JSON.parse(text(parts[0])), body = JSON.parse(text(parts[1]));
    if (head.alg !== "RS256" || !head.kid) return "";
    const now = Math.floor(Date.now() / 1000);
    if (body.aud !== PROJECT || body.iss !== "https://securetoken.google.com/" + PROJECT) return "";
    if (!(body.exp > now) || body.iat > now + 300) return "";
    if (typeof body.sub !== "string" || !UID_RE.test(body.sub)) return "";
    const key = await keyFor(head.kid); if (!key) return "";
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
    return ok ? body.sub : "";
  } catch { return ""; }
}


const enc = (o) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function adminToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = enc({ alg: "RS256", typ: "JWT" }) + "." + enc({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/identitytoolkit", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3000 });
  const pem = String(sa.private_key).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  let s = ""; for (const b of sig) s += String.fromCharCode(b);
  const jwt = unsigned + "." + btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + jwt });
  const j = await r.json(); if (!j.access_token) throw new Error("token"); return j.access_token;
}

export async function onRequestPost({ request, env }) {
  if (!env.FIREBASE_SA) return json({ error: "off" }, 503);
  const me = await who(request);
  if (me !== OWNER_UID) return json({ error: "owner only" }, 403);
  let body; try { body = await request.json(); } catch { return json({ error: "bad" }, 400); }
  const uid = String((body && body.uid) || "");
  if (!UID_RE.test(uid) || uid === OWNER_UID) return json({ error: "bad uid" }, 400);
  try {
    const sa = JSON.parse(env.FIREBASE_SA);
    const tok = await adminToken(sa);
    const r = await fetch("https://identitytoolkit.googleapis.com/v1/projects/" + PROJECT + "/accounts:delete", { method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ localId: uid }) });
    if (!r.ok) return json({ error: "failed" }, 502);
    return json({ ok: true });
  } catch { return json({ error: "failed" }, 500); }
}
