// ATNI-SHIELD tsunami module: the clock and the input store for the public page.
//
// Runs on Cloudflare Workers. Three jobs, nothing else:
//   1. Every minute, look at the official feeds (NTWC, NWS tsunami and coastal
//      alerts, Environment Canada alerts for BC, USGS large earthquakes). When
//      one changed, or when CADENCE_MINUTES have passed, start the GitHub
//      workflow that rebuilds and publishes the page.
//   2. GET /inputs/<name>: hand the built public (T0) model inputs to that
//      workflow. The caller proves who it is with the signed identity token
//      GitHub gives a workflow run; no shared password is stored anywhere.
//   3. GET /status: say when the last rebuild was started and why.
//
// This Worker never serves visitors and never changes any alert. It reads
// public feeds and starts a build. Bindings: WATCH (KV), INPUTS (R2), REPO,
// WORKFLOW, CADENCE_MINUTES (text), GITHUB_TOKEN (secret: a fine-grained token
// with "Actions: write" on REPO only). UPLOAD_TOKEN (secret) exists only while
// the inputs are being uploaded and is removed afterwards.
//
// No template literals and no backslashes in this file: it is deployed by
// pasting its text through the Cloudflare API.

const UA = "atni-shield-tsunami-watch (+https://github.com/atniclimate/atni-shield)";
const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const OIDC_AUDIENCE = "atni-shield-tsunami-inputs";
const MIN_GAP_MS = 2 * 60 * 1000;

const NWS_TSUNAMI = "https://api.weather.gov/alerts/active?event=Tsunami%20Warning,Tsunami%20Advisory,Tsunami%20Watch";
const NWS_COASTAL = "https://api.weather.gov/alerts/active?event=Coastal%20Flood%20Warning,Coastal%20Flood%20Watch," +
  "Coastal%20Flood%20Advisory,Coastal%20Flood%20Statement,High%20Surf%20Warning,High%20Surf%20Advisory," +
  "Storm%20Surge%20Warning,Storm%20Surge%20Watch&area=AK,WA,OR,CA";

function alertIds(text) {
  const data = JSON.parse(text);
  return (data.features || []).map(function (f) {
    const p = f.properties || {};
    return String(f.id || p.id || "") + "|" + String(p.sent || p.publication_datetime || "") + "|" + String(p.status_en || p.messageType || "");
  }).sort().join(";");
}

function bigQuakes(text) {
  const data = JSON.parse(text);
  return (data.features || []).filter(function (f) {
    const p = f.properties || {};
    return p.tsunami === 1 || (typeof p.mag === "number" && p.mag >= 6.5);
  }).map(function (f) { return String(f.id) + "|" + String((f.properties || {}).updated || ""); }).sort().join(";");
}

function atomEntries(text) {
  const parts = text.split("<entry");
  return parts.length > 1 ? parts.slice(1).join("<entry") : text;
}

// Each feed gives a small "signal" string. A different signal means something changed.
const FEEDS = [
  { id: "ntwc", url: "https://www.tsunami.gov/events/xml/PAAQAtom.xml", signal: atomEntries },
  { id: "nws_tsunami", url: NWS_TSUNAMI, signal: alertIds },
  { id: "nws_coastal", url: NWS_COASTAL, signal: alertIds },
  { id: "eccc_bc", url: "https://api.weather.gc.ca/collections/weather-alerts/items?f=json&province=BC&limit=500", signal: alertIds },
  { id: "usgs_significant", url: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/significant_day.geojson", signal: bigQuakes },
  { id: "usgs_m45_hour", url: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_hour.geojson", signal: bigQuakes }
];

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
}

async function readFeed(feed) {
  try {
    const res = await fetch(feed.url, { headers: { "User-Agent": UA, "Accept": "application/geo+json, application/json, application/atom+xml, */*" }, cf: { cacheTtl: 0 } });
    if (!res.ok) return { id: feed.id, ok: false, error: "HTTP " + res.status };
    const text = await res.text();
    return { id: feed.id, ok: true, sig: await sha256Hex(feed.signal(text)) };
  } catch (err) {
    return { id: feed.id, ok: false, error: String(err && err.message ? err.message : err).slice(0, 160) };
  }
}

async function dispatch(env, reason) {
  if (!env.GITHUB_TOKEN) return { ok: false, status: 0, error: "GITHUB_TOKEN is not set" };
  const url = "https://api.github.com/repos/" + env.REPO + "/actions/workflows/" + env.WORKFLOW + "/dispatches";
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": UA,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ ref: "main", inputs: { reason: reason.slice(0, 200) } })
  });
  if (res.status === 204 || res.status === 200) return { ok: true, status: res.status };
  return { ok: false, status: res.status, error: (await res.text()).slice(0, 200) };
}

async function tick(env) {
  const now = Date.now();
  const cadenceMs = Math.max(2, Number(env.CADENCE_MINUTES) || 10) * 60 * 1000;
  const state = (await env.WATCH.get("state", "json")) || { signals: {}, lastDispatch: 0 };
  const results = await Promise.all(FEEDS.map(readFeed));
  const signals = Object.assign({}, state.signals);
  const changed = [];
  const feeds = {};
  for (const r of results) {
    feeds[r.id] = r.ok ? "ok" : r.error;
    if (!r.ok) continue;               // a feed that did not answer keeps its last signal
    if (signals[r.id] !== undefined && signals[r.id] !== r.sig) changed.push(r.id);
    signals[r.id] = r.sig;
  }
  const first = Object.keys(state.signals || {}).length === 0;
  const due = now - (state.lastDispatch || 0) >= cadenceMs;
  const gapOk = now - (state.lastDispatch || 0) >= MIN_GAP_MS;
  if (!(due || changed.length || first)) return { action: "none", feeds: feeds };
  if (!gapOk) return { action: "wait", changed: changed, feeds: feeds };   // signals are not saved, so the change is seen again
  const reason = changed.length ? "changed: " + changed.join(", ") : first ? "first run" : "cadence";
  const sent = await dispatch(env, reason);
  // Save the new signals only when the build was started; otherwise try again next minute.
  const next = {
    signals: sent.ok ? signals : (state.signals || {}),
    lastDispatch: sent.ok ? now : (state.lastDispatch || 0),
    lastDispatchIso: sent.ok ? new Date(now).toISOString() : (state.lastDispatchIso || null),
    lastReason: sent.ok ? reason : (state.lastReason || null),
    lastAttemptIso: new Date(now).toISOString(),
    lastAttempt: sent.ok ? "started" : "failed: " + (sent.error || sent.status),
    feeds: feeds
  };
  // A failed start is recorded at most once a cadence, to stay well inside the KV write allowance.
  if (sent.ok || state.lastAttempt !== next.lastAttempt || due) await env.WATCH.put("state", JSON.stringify(next));
  return { action: sent.ok ? "dispatched" : "dispatch_failed", reason: reason, feeds: feeds, error: sent.error || null };
}

// ---- GitHub Actions identity token (OIDC) ----

function b64urlBytes(s) {
  const pad = s.length % 4 === 0 ? "" : "====".slice(s.length % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let jwksCache = { at: 0, keys: [] };

async function jwks() {
  if (Date.now() - jwksCache.at < 10 * 60 * 1000 && jwksCache.keys.length) return jwksCache.keys;
  const res = await fetch(OIDC_ISSUER + "/.well-known/jwks", { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error("could not read GitHub signing keys");
  jwksCache = { at: Date.now(), keys: (await res.json()).keys || [] };
  return jwksCache.keys;
}

async function verifyGitHubToken(token, env) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return "not a token";
  let header;
  let claims;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[1])));
  } catch (err) {
    return "unreadable token";
  }
  if (header.alg !== "RS256") return "unexpected algorithm";
  const jwk = (await jwks()).find(function (k) { return k.kid === header.kid; });
  if (!jwk) return "unknown signing key";
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const good = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!good) return "bad signature";
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== OIDC_ISSUER) return "wrong issuer";
  if (claims.aud !== OIDC_AUDIENCE) return "wrong audience";
  if (typeof claims.exp !== "number" || claims.exp < now) return "expired";
  if (typeof claims.nbf === "number" && claims.nbf > now + 60) return "not yet valid";
  if (claims.repository !== env.REPO) return "wrong repository";
  if (claims.ref !== "refs/heads/main") return "wrong branch";
  return null;
}

function sameText(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function json(body, status) {
  return new Response(JSON.stringify(body, null, 1), { status: status || 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/status") {
      const s = (await env.WATCH.get("state", "json")) || {};
      return json({
        what: "ATNI-SHIELD tsunami page rebuild clock",
        repository: env.REPO,
        cadence_minutes: Number(env.CADENCE_MINUTES) || 10,
        last_rebuild_started: s.lastDispatchIso || null,
        last_reason: s.lastReason || null,
        last_attempt: s.lastAttemptIso || null,
        last_attempt_result: s.lastAttempt || null,
        feeds: s.feeds || {},
        token_set: !!env.GITHUB_TOKEN
      });
    }
    if (url.pathname.indexOf("/inputs/") === 0) {
      const name = url.pathname.slice("/inputs/".length);
      if (!name || name.indexOf("/") >= 0 || name.indexOf("..") >= 0) return json({ error: "bad name" }, 400);
      const auth = request.headers.get("Authorization") || "";
      const bearer = auth.indexOf("Bearer ") === 0 ? auth.slice(7) : "";
      if (request.method === "GET") {
        const problem = await verifyGitHubToken(bearer, env);
        if (problem) return json({ error: "not allowed: " + problem }, 403);
        const obj = await env.INPUTS.get(name);
        if (!obj) return json({ error: "not found" }, 404);
        return new Response(obj.body, { headers: { "Content-Type": "application/gzip", "Content-Length": String(obj.size), "ETag": obj.httpEtag, "Cache-Control": "no-store" } });
      }
      if (request.method === "PUT") {
        if (!env.UPLOAD_TOKEN || !sameText(bearer, env.UPLOAD_TOKEN)) return json({ error: "uploads are closed" }, 403);
        const put = await env.INPUTS.put(name, request.body);
        return json({ stored: name, size: put.size, etag: put.httpEtag });
      }
    }
    return json({ error: "not found" }, 404);
  }
};
