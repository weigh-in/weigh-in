// Weigh-In fish ID. Send a photo, get a best guess at the kind of fish.
//
//   POST /api/fishid   { image: "data:image/jpeg;base64,..." }   (needs the person's sign-in)  -> { species, confidence, alt, lb, inches }
//
// It uses Cloudflare's AI (Workers AI). To turn it on: Cloudflare Pages > weighin-app > Settings > Bindings > Add > Workers AI,
// and name the variable AI. Until then this answers 503 and the app says the feature isn't turned on yet.
// It is only a guess: the app always tells the person to check it themselves.

const PROJECT = "weigh-in-a3bbe";
const MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";          // newer and better at telling fish apart
const MODEL_OLD = "@cf/meta/llama-3.2-11b-vision-instruct";       // used if the first one is unavailable
const MAX_CHARS = 700000;      // the app sends a small photo; this stops anything huge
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

const TIPS = [
  "Largemouth bass: the jaw reaches past the back of the eye, a dark stripe runs along the side, the two back fins are almost split, green on top.",
  "Smallmouth bass: the jaw ends under the eye, bronze or brown with faint vertical bars, red eye, fins joined.",
  "Spotted bass: like largemouth but a smaller mouth, a rough patch on the tongue, rows of dark dots under the stripe.",
  "White bass and striped bass: silver with thin dark horizontal lines. Striped bass is much bigger and has solid unbroken lines.",
  "Northern pike: long and green with light bean-shaped spots on a dark body, duck-bill snout, scales on the whole cheek. Muskie: dark vertical bars or spots on a light body, pointed tail lobes. Chain pickerel: chain-link pattern, dark bar under the eye.",
  "Walleye: gold-olive, big glassy eyes, a white tip on the lower tail, no spots on the back fin base. Sauger: spotted back fin and saddle blotches. Yellow perch: yellow with dark vertical bars and orange fins.",
  "Rainbow trout: pink stripe on the side and small black spots over the whole body, including the tail. Brown trout: golden brown with black and red spots with pale halos, few spots on the tail. Brook trout: wavy light worm-like marks on a dark green back, red spots with blue halos, white edges on the lower fins. Cutthroat: red slash under the jaw. Lake trout: gray and light spots, deeply forked tail.",
  "Bluegill: a dark ear flap on the gill, round flat body, often an orange belly. Pumpkinseed: orange spot on the ear flap, wavy blue lines on the cheek. Redear sunfish: red edge on the ear flap. Green sunfish: big mouth and white tips on the fins.",
  "Black crappie: scattered black blotches, 7 to 8 spines on the back fin. White crappie: faint vertical bars, 5 to 6 spines on the back fin.",
  "Channel catfish: forked tail, small black spots when young, whiskers. Blue catfish: forked tail, no spots, long anal fin with a straight edge. Flathead catfish: flat head, rounded tail, mottled yellow-brown. Bullhead: rounded tail, no fork.",
  "Common carp: gold-brown, big scales, two whiskers on each side of the mouth. Grass carp: no whiskers, rounded body.",
  "Red drum (redfish): copper body with a black spot near the tail. Speckled trout: lots of dark spots on a silvery body with canine teeth. Flounder: flat with both eyes on one side. Snook: black lateral line and a sloped forehead.",
].join(" ");
const PROMPT = (names) => 'You are an expert fish biologist helping an angler. Look carefully at the photo. First decide if a real fish (alive, held or on a table or deck) is clearly the main thing in the photo. Photos of people only, scenery, boats, food, pets, screenshots or drawings are NOT fish photos. Then study the body shape, the mouth and jaw, the fins, the tail, the stripes, spots and colors, and compare them with these tips: ' + TIPS + ' ' + (names.length ? 'Pick the species from this list if one fits: ' + names.join(", ") + '. If none fit, give your best common name. ' : '') + 'Never pick a different species than the one the features point to, and never default to largemouth bass. Answer with ONLY this JSON and nothing else: {"isFish":true or false,"features":"the key features you can see, under 25 words","species":"common name","confidence":"high or medium or low","alt":["another possible common name"],"lb":weight in pounds as a number,"inches":length in inches as a number}. Use confidence low when you are unsure. If it is not a fish, answer {"isFish":false,"species":"","confidence":"low","alt":[],"lb":0,"inches":0}.';
// A second, separate question just for where the fish is, so it does not distract the identification.
const LOC_PROMPT = 'Find the fish in this photo. Answer with ONLY this JSON: {"box":[left,top,width,height] of a tight rectangle around the whole fish including tail and fins,"outline":[[x,y],[x,y],... 16 to 24 points going around the edge of the fish clockwise starting at the nose, following its real shape]}. Every number is a fraction from 0 to 1 of the photo width or height (x across, y down). If there is no fish, answer {"box":[0,0,0,0],"outline":[]}.';
const pull = (r) => (r && (r.response ?? r.result?.response ?? r.result ?? "")) + "";

async function ask(env, image, text) {
  try {
    // Llama 4 Scout takes the picture inside the message
    return await env.AI.run(MODEL, { messages: [{ role: "user", content: [{ type: "text", text }, { type: "image_url", image_url: { url: image } }] }], max_tokens: 900 });
  } catch (e) {
    // fall back to the older vision model
    const run = () => env.AI.run(MODEL_OLD, { messages: [{ role: "user", content: text }], image, max_tokens: 900 });
    try { return await run(); }
    catch (e2) {
      // The first use asks to accept Meta's license once. Accept it, then try again.
      if (/agree|licen[cs]e|terms/i.test(String(e2 && e2.message))) { await env.AI.run(MODEL_OLD, { prompt: "agree" }); return await run(); }
      throw e2;
    }
  }
}

export async function onRequestPost({ request, env }) {
  if (!env.AI) return json({ error: "off" }, 503);
  const uid = await who(request);
  if (!uid) return json({ error: "sign in" }, 401);
  let body; try { body = await request.json(); } catch { return json({ error: "bad" }, 400); }
  const image = body && body.image;
  if (typeof image !== "string" || !/^data:image\/(jpeg|webp|png);base64,/.test(image) || image.length > MAX_CHARS) return json({ error: "bad image" }, 400);
  try {
    const names = (Array.isArray(body.names) ? body.names : []).map((n) => String(n).replace(/[^A-Za-z '()\-]/g, "").trim().slice(0, 40)).filter(Boolean).slice(0, 150);
    const [idRes, locRes] = await Promise.all([ask(env, image, PROMPT(names)), ask(env, image, LOC_PROMPT).catch(() => null)]);
    const parse = (r) => { const m = pull(r).match(/\{[\s\S]*\}/); try { return m ? JSON.parse(m[0]) : null; } catch { return null; } };
    let j = parse(idRes); const loc = locRes ? parse(locRes) : null;
    if (j && loc) { j.box = loc.box; j.outline = loc.outline; }
    if (!j) return json({ species: "", confidence: "low", alt: [], detail: "unreadable answer: " + String(out).slice(0, 120) });
    const isFish = j.isFish !== false && String(j.isFish).toLowerCase() !== "false";
    const clean = (s) => String(s || "").replace(/[^A-Za-z '()\-]/g, "").trim().slice(0, 40);
    const num = (v, max) => { const n = parseFloat(v); return isFinite(n) && n > 0 && n <= max ? Math.round(n * 100) / 100 : 0; };
    // where the fish is (box) and its shape (outline), as fractions 0 to 1 of the photo; dropped if they look wrong
    let box = null, outline = null;
    if (isFish && Array.isArray(j.outline) && j.outline.length >= 8) {
      const pts = j.outline.slice(0, 32).map((p) => (Array.isArray(p) ? [parseFloat(p[0]), parseFloat(p[1])] : [NaN, NaN]));
      if (pts.every((p) => isFinite(p[0]) && isFinite(p[1]) && p[0] >= -0.02 && p[0] <= 1.02 && p[1] >= -0.02 && p[1] <= 1.02)) {
        const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]), w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
        if (w >= 0.1 && h >= 0.04) outline = pts.map((p) => [Math.min(1, Math.max(0, Math.round(p[0] * 1000) / 1000)), Math.min(1, Math.max(0, Math.round(p[1] * 1000) / 1000))]);
      }
    }
    if (isFish && Array.isArray(j.box) && j.box.length === 4) {
      const [x, y, w, h] = j.box.map((v) => parseFloat(v));
      if ([x, y, w, h].every((v) => isFinite(v)) && x >= 0 && y >= 0 && w >= 0.08 && h >= 0.05 && x + w <= 1.02 && y + h <= 1.02) box = [x, y, Math.min(w, 1 - x), Math.min(h, 1 - y)].map((v) => Math.round(v * 1000) / 1000);
    }
    if (!box && outline) { const xs = outline.map((p) => p[0]), ys = outline.map((p) => p[1]); box = [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)].map((v) => Math.round(v * 1000) / 1000); }
    return json({ isFish, box, outline, lb: isFish ? num(j.lb, 500) : 0, inches: isFish ? num(j.inches, 200) : 0, species: isFish ? clean(j.species) : "", confidence: ["high", "medium", "low"].includes(j.confidence) ? j.confidence : "low", alt: (Array.isArray(j.alt) ? j.alt : []).map(clean).filter(Boolean).slice(0, 3) });
  } catch (e) { return json({ error: "ai failed", detail: String((e && e.message) || e).slice(0, 200) }, 502); }
}
export const onRequest = () => json({ error: "use POST" }, 405);
