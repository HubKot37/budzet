// Budżet domowy — serwer na Cloudflare Workers (bez GitHuba).
// Strona (index.html itd.) + API + automatyczna synchronizacja z bankiem (Enable Banking, PSD2) + powiadomienia push.
// Sekrety (wrangler secret): EB_APP_ID, EB_PRIVATE_KEY, BANK_PASSPHRASE, VAPID_PUBLIC, VAPID_PRIVATE
// KV: DATA  — klucze: bank (zaszyfrowany stan), settings (zaszyfrowane ustawienia z aplikacji), subs, notify, notified, linkstate:*

const EB = "https://api.enablebanking.com";
const te = new TextEncoder(), td = new TextDecoder();
const b64 = u => { let s = ""; const a = new Uint8Array(u); for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const b64u = u => b64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = s => unb64(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
const json = (o, status = 200, h = {}) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...h } });
const concat = (...a) => { const n = a.reduce((x, y) => x + y.length, 0), o = new Uint8Array(n); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };

// ---------- szyfrowanie (zgodne z aplikacją i z wersją na GitHubie) ----------
async function keyFrom(pass, salt) {
  const base = await crypto.subtle.importKey("raw", te.encode(pass), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 200000, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
// Workers nie pozwalają na PBKDF2 > 100 tys. iteracji, więc klucz (PBKDF2 z hasła i stałej soli DATA_SALT, 200 tys.)
// jest wyliczony raz poza serwerem i zapisany jako sekret DATA_KEY. Aplikacja wylicza ten sam klucz z hasła i soli z pliku.
let dataKey = null;
async function fixedKey(env) { if (!dataKey) dataKey = await crypto.subtle.importKey("raw", unb64(env.DATA_KEY), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]); return dataKey; }
async function decryptBlob(raw, pass, env) {
  const key = env && env.DATA_KEY && raw.salt === env.DATA_SALT ? await fixedKey(env) : await keyFrom(pass, unb64(raw.salt));
  return JSON.parse(td.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(raw.iv) }, key, unb64(raw.data))));
}
async function encryptBlob(obj, pass, app, env) {
  const fixed = env && env.DATA_KEY;
  const salt = fixed ? unb64(env.DATA_SALT) : crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, fixed ? await fixedKey(env) : await keyFrom(pass, salt), te.encode(JSON.stringify(obj)));
  return { app, v: 1, salt: b64(salt), iv: b64(iv), data: b64(ct) };
}
async function sha256hex(s) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(s)))].map(b => b.toString(16).padStart(2, "0")).join(""); }
const accessKey = env => sha256hex("budzet|" + env.BANK_PASSPHRASE);

async function loadState(env) {
  const raw = await env.DATA.get("bank", "json");
  if (!raw) return { sessions: [], txs: [], balances: {} };
  return decryptBlob(raw, env.BANK_PASSPHRASE, env);
}
async function storeState(env, state) {
  state.updatedAt = new Date().toISOString();
  const blob = await encryptBlob(state, env.BANK_PASSPHRASE, "budzet-bank", env); blob.updatedAt = state.updatedAt;
  await env.DATA.put("bank", JSON.stringify(blob));
}

// ---------- Enable Banking ----------
function pemBody(raw) {
  const s = raw.replace(/\\n/g, "\n").trim();
  const m = s.match(/-----BEGIN [A-Z ]+-----([\s\S]*?)-----END [A-Z ]+-----/);
  return unb64((m ? m[1] : s).replace(/[^A-Za-z0-9+/=]/g, ""));
}
let rsaKey = null;
async function ebJwt(env) {
  if (!rsaKey) rsaKey = await crypto.subtle.importKey("pkcs8", pemBody(env.EB_PRIVATE_KEY), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const enc = o => b64u(te.encode(JSON.stringify(o)));
  const now = Math.floor(Date.now() / 1000);
  const data = enc({ typ: "JWT", alg: "RS256", kid: env.EB_APP_ID }) + "." + enc({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat: now, exp: now + 3600 });
  return data + "." + b64u(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", rsaKey, te.encode(data)));
}
async function eb(env, method, path, body, psu) {
  const headers = { Authorization: "Bearer " + await ebJwt(env), "Content-Type": "application/json" };
  if (psu && psu.ip) { headers["Psu-Ip-Address"] = psu.ip; headers["Psu-User-Agent"] = psu.ua || "Mozilla/5.0"; }
  const r = await fetch(EB + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  if (!r.ok) throw Object.assign(new Error(`${method} ${path} → ${r.status}: ${t.slice(0, 300)}`), { status: r.status });
  return t ? JSON.parse(t) : {};
}
const ALIASES = { ca: /cr[ée]dit\s*agricole/i, revolut: /revolut/i };
async function findBank(env, q) {
  const re = ALIASES[q.toLowerCase()] || new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  const list = (await eb(env, "GET", "/aspsps")).aspsps || [];
  const hits = list.filter(a => re.test(a.name) && (!a.psu_types || a.psu_types.includes("personal")));
  if (!hits.length) throw new Error(`Nie znalazłem banku „${q}”.`);
  hits.sort((a, b) => (b.country === "PL") - (a.country === "PL"));
  return hits[0];
}
function hashId(s) { let h1 = 0xdeadbeef, h2 = 0x41c6ce57; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); } h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909); h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909); return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36); }
// identyczne jak w sync/bank.mjs (zgodność z zapisanym stanem)
function dupKey(t) { return [t.bank, t.date, t.amount.toFixed(2), (t.cp || "").toLowerCase().replace(/s+/g, " ").trim(), (t.desc || "").toLowerCase().replace(/s+/g, " ").trim()].join("|"); }
function mapTx(t, acc, bank) {
  const amt = parseFloat(t.transaction_amount?.amount);
  if (!isFinite(amt) || amt === 0) return null;
  const amount = Math.round((t.credit_debit_indicator === "DBIT" ? -Math.abs(amt) : Math.abs(amt)) * 100) / 100;
  const date = (t.booking_date || t.value_date || t.transaction_date || "").slice(0, 10);
  if (!date) return null;
  const other = amount < 0 ? (t.creditor?.name || t.debtor?.name) : (t.debtor?.name || t.creditor?.name);
  const rem = [].concat(t.remittance_information || []).filter(Boolean).join(" · ");
  const cp = (other || rem || t.bank_transaction_code?.description || "").trim();
  const desc = (other ? rem : "").replace(cp, "").trim();
  const ref = t.entry_reference || t.transaction_id || `${date}|${amount}|${cp}|${rem}`;
  return { id: "b" + hashId(acc.uid + "|" + ref), date, amount, cp: cp.slice(0, 120), desc: desc.slice(0, 240), bank, cur: t.transaction_amount?.currency || "" };
}

async function sync(env, psu) {
  const state = await loadState(env);
  if (!state.sessions.length) return { added: 0, fresh: [], notes: ["Brak połączonych banków."] };
  state.removed = state.removed || [];
  const known = new Set(state.txs.map(t => t.id)); let added = 0; const notes = [], fresh = [];
  const newPending = [];
  const from = new Date(Date.now() - 10 * 86400e3).toISOString().slice(0, 10);
  for (const s of state.sessions) {
    if (s.validUntil && new Date(s.validUntil) < new Date()) { notes.push(`⚠️ ${s.bank}: zgoda wygasła — połącz ponownie.`); continue; }
    if (s.validUntil && new Date(s.validUntil) < new Date(Date.now() + 7 * 86400e3)) notes.push(`ℹ️ ${s.bank}: zgoda wygasa ${s.validUntil.slice(0, 10)} — odnów ją.`);
    for (const acc of s.accounts) {
      const tries = (acc.backfilled ? [from] : [89, 60, 30, 14, 7, 0].map(d => new Date(Date.now() - d * 86400e3).toISOString().slice(0, 10))).concat([""]);
      let dateFrom = tries[0];
      try {
        let ck = null; const batch = [];
        do {
          let r;
          for (;;) {
            try { r = await eb(env, "GET", `/accounts/${acc.uid}/transactions?${dateFrom ? `date_from=${dateFrom}` : ""}${ck ? `&continuation_key=${encodeURIComponent(ck)}` : ""}`, null, psu); break; }
            catch (e) { const k = tries.indexOf(dateFrom); if (ck || e.status !== 400 || k < 0 || k >= tries.length - 1) throw e; dateFrom = tries[k + 1]; }
          }
          for (const t of r.transactions || []) {
            const m = mapTx(t, acc, s.bank); if (!m) continue;
            if (m.cur && m.cur !== "PLN") continue;
            if (t.status && t.status !== "BOOK") { if (t.status === "PDNG") { m.id = "p" + m.id.slice(1); m.pending = true; newPending.push(m); } continue; }
            batch.push(m);
          }
          ck = r.continuation_key;
        } while (ck);
        const have = {}; for (const t of state.txs) if (t.bank === s.bank) { const k = dupKey(t); have[k] = (have[k] || 0) + 1; }
        const got = {};
        for (const m of batch) { const k = dupKey(m); got[k] = (got[k] || 0) + 1; if (known.has(m.id) || got[k] <= (have[k] || 0)) continue; known.add(m.id); state.txs.push(m); fresh.push(m); added++; }
        acc.synced = true; acc.backfilled = true;
        try {
          const b = (await eb(env, "GET", `/accounts/${acc.uid}/balances`, null, psu)).balances || [];
          const pick = ["ITAV", "CLAV", "ITBD", "CLBD", "XPCD"].map(k => b.find(x => x.balance_type === k)).find(Boolean) || b[0];
          if (pick && (pick.balance_amount?.currency || "PLN") === "PLN") state.balances[acc.uid] = { amount: parseFloat(pick.balance_amount.amount), at: new Date().toISOString() };
        } catch (e) { }
      } catch (e) {
        notes.push(`⚠️ ${s.bank}: ${e.status === 401 || e.status === 403 ? "bank odrzucił dostęp — połącz ponownie." : e.status === 429 ? "bank chwilowo ogranicza zapytania — spróbuję później." : `błąd banku (${e.status||"?"}: ${String(e.message).replace(/^.*?→ \d+: /,"").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi,"…").slice(0,140)}), spróbuję później.`}`);
      }
    }
  }
  const cut = new Date(Date.now() - 400 * 86400e3).toISOString().slice(0, 10);
  state.txs = state.txs.filter(t => t.date >= cut); if (state.removed.length > 3000) state.removed = state.removed.slice(-3000);
  { const act = new Set(state.sessions.flatMap(x => x.accounts.map(a => a.uid))); for (const u of Object.keys(state.balances)) if (!act.has(u)) delete state.balances[u]; }
  state.notes = notes;
  state.pending = newPending.filter(p => !state.txs.some(t => t.bank === p.bank && Math.abs(t.amount - p.amount) < 0.005 && Math.abs(Date.parse(t.date) - Date.parse(p.date)) <= 4 * 864e5));
  state.lastSync = new Date().toISOString();
  await storeState(env, state);
  return { added, fresh, pending: state.pending, notes, sessions: state.sessions };
}

// ---------- Web Push (RFC 8291 + VAPID RFC 8292) ----------
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
async function encryptPush(sub, payload) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const local = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(auth, ecdh, concat(te.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(te.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
let vapidKey = null;
async function vapidAuth(env, endpoint) {
  if (!vapidKey) {
    const pub = unb64u(env.VAPID_PUBLIC);
    vapidKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", d: env.VAPID_PRIVATE, x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33, 65)), ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  }
  const enc = o => b64u(te.encode(JSON.stringify(o)));
  const aud = new URL(endpoint).origin;
  const data = enc({ typ: "JWT", alg: "ES256" }) + "." + enc({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || "https://budzet.app" });
  const sig = b64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapidKey, te.encode(data)));
  return `vapid t=${data}.${sig}, k=${env.VAPID_PUBLIC}`;
}
async function pushAll(env, msg) {
  const subs = (await env.DATA.get("subs", "json")) || [];
  if (!subs.length) return { sent: 0 };
  const body = JSON.stringify(msg); let sent = 0; const keep = [];
  for (const sub of subs) {
    try {
      const r = await fetch(sub.endpoint, { method: "POST", headers: { "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "normal", Authorization: await vapidAuth(env, sub.endpoint) }, body: await encryptPush(sub, body) });
      if (r.status === 404 || r.status === 410) continue;
      if (r.ok) sent++;
      keep.push(sub);
    } catch (e) { keep.push(sub); }
  }
  if (keep.length !== subs.length) await env.DATA.put("subs", JSON.stringify(keep));
  return { sent };
}
const PLN = new Intl.NumberFormat("pl-PL", { style: "currency", currency: "PLN" });
const clean = s => (s || "").replace(/\s*\d{4} \d{2}\*\*.*$/, "").replace(/\s+/g, " ").trim().slice(0, 60);
async function notify(env, res) {
  const cfg = Object.assign({ minOut: 100, income: true, consent: true, all: false }, (await env.DATA.get("notify", "json")) || {});
  const seen = (await env.DATA.get("notified", "json")) || [];
  const isSeen = t => seen.some(x => x.b === t.bank && Math.abs(x.a - t.amount) < 0.005 && Math.abs(Date.parse(x.d) - Date.parse(t.date)) <= 4 * 864e5);
  const items = [...(res.pending || []), ...(res.fresh || [])].filter(t => !isSeen(t));
  const out = [];
  for (const t of items) {
    seen.push({ b: t.bank, a: t.amount, d: t.date });
    const name = clean(t.cp || t.desc) || t.bank;
    if (t.amount > 0 && cfg.income && t.amount >= 50) out.push({ title: `💰 Wpływ +${PLN.format(t.amount)}`, body: `${name} · ${t.bank}` });
    else if (t.amount < 0 && (cfg.all || -t.amount >= cfg.minOut)) out.push({ title: `💸 ${PLN.format(t.amount)}`, body: `${name} · ${t.bank}${t.pending ? " · oczekuje" : ""}` });
  }
  await env.DATA.put("notified", JSON.stringify(seen.slice(-500)));
  if (out.length > 4) await pushAll(env, { title: `🧾 ${out.length} nowych transakcji`, body: out.slice(0, 3).map(o => o.title.replace(/^\S+ /, "") + " " + o.body.split(" · ")[0]).join(", ") + "…", url: "/#transakcje" });
  else for (const o of out) await pushAll(env, { ...o, url: "/#transakcje" });
  if (cfg.consent) {
    const today = new Date().toISOString().slice(0, 10), last = await env.DATA.get("consentWarned");
    const soon = (res.sessions || []).filter(s => s.validUntil && Date.parse(s.validUntil) - Date.now() < 7 * 864e5);
    if (soon.length && last !== today) { await env.DATA.put("consentWarned", today); await pushAll(env, { title: "🏦 Odnów zgodę banku", body: soon.map(s => `${s.bank}: do ${s.validUntil.slice(0, 10)}`).join(", "), url: "/#import" }); }
  }
  return out.length;
}

// ---------- HTTP ----------
async function authed(req, env) { const k = req.headers.get("x-key"); return k && k === await accessKey(env); }
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    try {
      if (p === "/callback") {
        const code = url.searchParams.get("code"), st = url.searchParams.get("state") || "";
        if (url.searchParams.get("error") || !code) return Response.redirect(url.origin + "/?bankerr=" + encodeURIComponent(url.searchParams.get("error_description") || url.searchParams.get("error") || "brak kodu") + "#import", 302);
        if (!st || !(await env.DATA.get("linkstate:" + st))) return Response.redirect(url.origin + "/?bankerr=" + encodeURIComponent("link wygasł — spróbuj jeszcze raz") + "#import", 302);
        await env.DATA.delete("linkstate:" + st);
        const s = await eb(env, "POST", "/sessions", { code });
        const state = await loadState(env);
        const accounts = (s.accounts || []).map(a => typeof a === "string" ? { uid: a } : { uid: a.uid, name: a.name || a.product || "", iban: a.account_id?.iban || "", currency: a.currency || "" });
        state.sessions = state.sessions.filter(x => x.bank !== s.aspsp?.name);
        state.sessions.push({ id: s.session_id, bank: s.aspsp?.name || "", validUntil: s.access?.valid_until || "", since: new Date().toISOString().slice(0, 10), accounts });
        await storeState(env, state);
        ctx.waitUntil(sync(env).catch(() => { }));
        return Response.redirect(url.origin + "/?linked=" + encodeURIComponent(s.aspsp?.name || "bank") + "#import", 302);
      }
      if (p.startsWith("/api/")) {
        const origin = req.headers.get("origin") || "";
        if (origin === "https://hubkot37.github.io") {
          const cors = { "access-control-allow-origin": origin, "access-control-allow-methods": "GET,PUT,POST,OPTIONS", "access-control-allow-headers": "x-key,content-type", "access-control-max-age": "86400" };
          if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
          if (p === "/api/settings" && (req.method === "PUT" || req.method === "GET")) {
            if (!(await authed(req, env))) return json({ error: "Złe hasło." }, 401, cors);
            if (req.method === "GET") { const raw = await env.DATA.get("settings"); return json(raw ? { exists: true, savedAt: JSON.parse(raw).savedAt } : { exists: false }, 200, cors); }
            const b = await req.text(); if (b.length > 2e6) return json({ error: "za duże" }, 413, cors); JSON.parse(b); await env.DATA.put("settings", b); return json({ ok: true }, 200, cors);
          }
          return json({ error: "nie ma" }, 404, cors);
        }
        if (p === "/api/push/key") return json({ key: env.VAPID_PUBLIC });
        if (p === "/api/ping") return json({ ok: true, mode: "cloudflare" });
        if (!(await authed(req, env))) return json({ error: "Złe hasło." }, 401);
        if (p === "/api/bank" && req.method === "GET") { const raw = await env.DATA.get("bank"); return raw ? new Response(raw, { headers: { "content-type": "application/json", "cache-control": "no-store" } }) : json({ error: "brak" }, 404); }
        if (p === "/api/settings" && req.method === "GET") { const raw = await env.DATA.get("settings"); return raw ? new Response(raw, { headers: { "content-type": "application/json", "cache-control": "no-store" } }) : json({ error: "brak" }, 404); }
        if (p === "/api/settings" && req.method === "PUT") { const b = await req.text(); if (b.length > 2e6) return json({ error: "za duże" }, 413); JSON.parse(b); await env.DATA.put("settings", b); return json({ ok: true }); }
        if (p === "/api/sync" && req.method === "POST") {
          const last = await env.DATA.get("manualSync");
          if (last && Date.now() - +last < 60e3) return json({ ok: true, skipped: true });
          await env.DATA.put("manualSync", String(Date.now()));
          const res = await sync(env, { ip: req.headers.get("cf-connecting-ip"), ua: req.headers.get("user-agent") });
          ctx.waitUntil(notify(env, res).catch(() => { }));
          return json({ ok: true, added: res.added, notes: res.notes });
        }
        if (p === "/api/link") {
          const bank = await findBank(env, url.searchParams.get("bank") || "ca");
          const days = Math.min(180, Math.floor((bank.maximum_consent_validity || 180 * 86400) / 86400));
          const st = crypto.randomUUID(); await env.DATA.put("linkstate:" + st, "1", { expirationTtl: 3600 });
          const r = await eb(env, "POST", "/auth", { access: { valid_until: new Date(Date.now() + days * 86400e3).toISOString() }, aspsp: { name: bank.name, country: bank.country }, state: st, redirect_url: url.origin + "/callback", psu_type: "personal" });
          return json({ url: r.url, bank: bank.name, days });
        }
        if (p === "/api/push/subscribe" && req.method === "POST") {
          const sub = await req.json(); if (!sub?.endpoint || !sub?.keys?.p256dh) return json({ error: "zła subskrypcja" }, 400);
          const subs = ((await env.DATA.get("subs", "json")) || []).filter(s => s.endpoint !== sub.endpoint); subs.push({ endpoint: sub.endpoint, keys: sub.keys });
          await env.DATA.put("subs", JSON.stringify(subs.slice(-10))); return json({ ok: true, count: subs.length });
        }
        if (p === "/api/push/unsubscribe" && req.method === "POST") { const { endpoint } = await req.json(); const subs = ((await env.DATA.get("subs", "json")) || []).filter(s => s.endpoint !== endpoint); await env.DATA.put("subs", JSON.stringify(subs)); return json({ ok: true }); }
        if (p === "/api/push/test" && req.method === "POST") return json(await pushAll(env, { title: "🔔 Powiadomienia działają", body: "Tak będą wyglądać wiadomości o wpływach i wydatkach.", url: "/" }));
        if (p === "/api/notify") {
          if (req.method === "PUT") { const c = await req.json(); await env.DATA.put("notify", JSON.stringify({ minOut: Math.max(0, +c.minOut || 0), income: !!c.income, consent: !!c.consent, all: !!c.all })); }
          return json(Object.assign({ minOut: 100, income: true, consent: true, all: false }, (await env.DATA.get("notify", "json")) || {}));
        }
        return json({ error: "nie ma" }, 404);
      }
      const res = await env.ASSETS.fetch(req);
      if (p === "/" || p.endsWith(".html") || p === "/sw.js") { const h = new Headers(res.headers); h.set("cache-control", "no-cache"); return new Response(res.body, { status: res.status, headers: h }); }
      return res;
    } catch (e) {
      return json({ error: String(e.message || e).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "…") }, 500);
    }
  },
  async scheduled(evt, env, ctx) {
    const res = await sync(env);
    await notify(env, res);
  }
};
