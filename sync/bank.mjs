// Synchronizacja konta bankowego przez Enable Banking (PSD2) -> zaszyfrowany plik data/bank.enc.json
// Uruchamiane przez GitHub Actions. Bez zależności (Node 20+).
//   node sync/bank.mjs link <ca|revolut|nazwa banku> [kraj]   -> wypisuje link do logowania w banku
//   node sync/bank.mjs session <code>                          -> zapisuje zgodę (sesję) po zalogowaniu
//   node sync/bank.mjs sync                                    -> pobiera nowe transakcje
//   node sync/bank.mjs list [kraj]                             -> lista dostępnych banków
// Zmienne środowiskowe (GitHub Secrets): EB_APP_ID, EB_PRIVATE_KEY, BANK_PASSPHRASE, REDIRECT_URL
import { createSign, webcrypto } from "node:crypto";
import { readFile, writeFile, mkdir, appendFile } from "node:fs/promises";

const API = "https://api.enablebanking.com";
const FILE = "data/bank.enc.json";
const { EB_APP_ID, EB_PRIVATE_KEY, BANK_PASSPHRASE } = process.env;
const REPO = process.env.GITHUB_REPOSITORY || "";
const REDIRECT_URL = process.env.REDIRECT_URL || (REPO ? `https://${REPO.split("/")[0].toLowerCase()}.github.io/${REPO.split("/")[1]}/` : "");
const subtle = webcrypto.subtle;
const b64 = b => Buffer.from(b).toString("base64");
const unb64 = s => new Uint8Array(Buffer.from(s, "base64"));

function need(...names){ for(const n of names) if(!process.env[n]) throw new Error(`Brak sekretu ${n} (Settings → Secrets and variables → Actions).`); }

// klucz wklejony w dowolnej formie (spłaszczone linie, \n, spacje, sam base64)
function pem(raw){
  const s = raw.replace(/\\n/g,"\n").trim();
  const m = s.match(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/);
  const type = m ? m[1] : "PRIVATE KEY";
  const body = (m ? m[2] : s).replace(/[^A-Za-z0-9+/=]/g,"");
  if(body.length < 200) throw new Error("EB_PRIVATE_KEY wygląda na niepełny — wklej całą zawartość pliku .pem.");
  return `-----BEGIN ${type}-----\n${body.match(/.{1,64}/g).join("\n")}\n-----END ${type}-----\n`;
}

// ---------- JWT ----------
function jwt(){
  const enc = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now()/1000);
  const data = enc({typ:"JWT", alg:"RS256", kid:EB_APP_ID}) + "." + enc({iss:"enablebanking.com", aud:"api.enablebanking.com", iat:now, exp:now+3600});
  const key = pem(EB_PRIVATE_KEY);
  return data + "." + createSign("RSA-SHA256").update(data).sign(key, "base64url");
}
async function api(method, path, body){
  const r = await fetch(API+path, {method, headers:{Authorization:"Bearer "+jwt(), "Content-Type":"application/json"}, body: body?JSON.stringify(body):undefined});
  const t = await r.text();
  if(!r.ok) throw Object.assign(new Error(`${method} ${path} → ${r.status}: ${t.slice(0,400)}`), {status:r.status});
  return t ? JSON.parse(t) : {};
}

// ---------- szyfrowanie (zgodne z przeglądarką) ----------
async function keyFrom(pass, salt){
  const base = await subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey({name:"PBKDF2", salt, iterations:200000, hash:"SHA-256"}, base, {name:"AES-GCM", length:256}, false, ["encrypt","decrypt"]);
}
async function load(){
  let raw; try{ raw = JSON.parse(await readFile(FILE, "utf8")); }catch{ return {sessions:[], txs:[], balances:{}}; }
  if(REPO && (raw.repo || "HubKot37/budzet").toLowerCase() !== REPO.toLowerCase()) return {sessions:[], txs:[], balances:{}};   // plik skopiowany z cudzego repo
  const key = await keyFrom(BANK_PASSPHRASE, unb64(raw.salt));
  try{
    const pt = await subtle.decrypt({name:"AES-GCM", iv:unb64(raw.iv)}, key, unb64(raw.data));
    return JSON.parse(new TextDecoder().decode(pt));
  }catch{ throw new Error("Nie da się odszyfrować data/bank.enc.json — BANK_PASSPHRASE jest inne niż przy pierwszym zapisie."); }
}
async function store(state){
  state.updatedAt = new Date().toISOString();
  const salt = webcrypto.getRandomValues(new Uint8Array(16)), iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({name:"AES-GCM", iv}, await keyFrom(BANK_PASSPHRASE, salt), new TextEncoder().encode(JSON.stringify(state)));
  await mkdir("data", {recursive:true});
  await writeFile(FILE, JSON.stringify({app:"budzet-bank", v:1, repo:REPO, salt:b64(salt), iv:b64(iv), data:b64(ct), updatedAt:state.updatedAt}) + "\n");
}
async function summary(md){ console.log(md); if(process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, md+"\n"); }

// ---------- banki ----------
const ALIASES = { ca: /cr[ée]dit\s*agricole/i, revolut: /revolut/i };
async function findBank(q, country){
  const re = ALIASES[q.toLowerCase()] || new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"), "i");
  const list = (await api("GET", "/aspsps" + (country?`?country=${country}`:""))).aspsps || [];
  const hits = list.filter(a => re.test(a.name) && (!a.psu_types || a.psu_types.includes("personal")));
  if(!hits.length) throw new Error(`Nie znalazłem banku "${q}"${country?` w kraju ${country}`:""}. Uruchom akcję z opcją "list".`);
  hits.sort((a,b) => (b.country==="PL") - (a.country==="PL"));
  return hits[0];
}

async function link(q, country){
  need("EB_APP_ID","EB_PRIVATE_KEY"); if(!REDIRECT_URL) throw new Error("Brak adresu powrotu (REDIRECT_URL).");
  const bank = await findBank(q, country || (q.toLowerCase()==="ca" ? "PL" : ""));
  const days = Math.min(180, Math.floor((bank.maximum_consent_validity || 180*86400)/86400));
  const r = await api("POST", "/auth", {
    access:{valid_until:new Date(Date.now()+days*86400e3).toISOString()},
    aspsp:{name:bank.name, country:bank.country}, state:"budzet-"+Date.now(), redirect_url:REDIRECT_URL, psu_type:"personal"
  });
  await summary(`### Logowanie do: ${bank.name} (${bank.country})\n\nAdres powrotu (musi być taki sam w Enable Banking): ${REDIRECT_URL}\n\nZgoda na ${days} dni. Otwórz link, zaloguj się w banku i zatwierdź dostęp:\n\n**${r.url}**\n\nPo powrocie do aplikacji skopiuj pokazany kod i uruchom akcję **Bank** z opcją \`session\`.`);
}

async function session(code){
  need("EB_APP_ID","EB_PRIVATE_KEY","BANK_PASSPHRASE");
  code = (code||"").trim().replace(/^.*[?&]code=([^&]+).*$/,"$1");
  if(!code) throw new Error("Podaj kod z aplikacji.");
  const s = await api("POST", "/sessions", {code});
  const state = await load();
  const accounts = (s.accounts||[]).map(a => typeof a==="string" ? {uid:a} : {uid:a.uid, name:a.name||a.product||"", iban:a.account_id?.iban||"", currency:a.currency||""});
  state.sessions = state.sessions.filter(x => x.bank!==s.aspsp?.name);
  state.sessions.push({id:s.session_id, bank:s.aspsp?.name||"", validUntil:s.access?.valid_until||"", since:new Date().toISOString().slice(0,10), accounts});
  await store(state);
  await summary(`### Połączono: ${s.aspsp?.name||"bank"}\n\nZgoda ważna do ${(s.access?.valid_until||"?").slice(0,10)}. Transakcje pojawią się po najbliższej synchronizacji.`);
}

function hashId(s){ let h1=0xdeadbeef,h2=0x41c6ce57; for(let i=0;i<s.length;i++){const c=s.charCodeAt(i);h1=Math.imul(h1^c,2654435761);h2=Math.imul(h2^c,1597334677);} h1=Math.imul(h1^(h1>>>16),2246822507)^Math.imul(h2^(h2>>>13),3266489909); h2=Math.imul(h2^(h2>>>16),2246822507)^Math.imul(h1^(h1>>>13),3266489909); return (4294967296*(2097151&h2)+(h1>>>0)).toString(36); }

function dupKey(t){ return [t.bank, t.date, t.amount.toFixed(2), (t.cp||"").toLowerCase().replace(/s+/g," ").trim(), (t.desc||"").toLowerCase().replace(/s+/g," ").trim()].join("|"); }
function mapTx(t, acc, bank){
  const amt = parseFloat(t.transaction_amount?.amount);
  if(!isFinite(amt) || amt===0) return null;
  const amount = Math.round((t.credit_debit_indicator==="DBIT" ? -Math.abs(amt) : Math.abs(amt))*100)/100;
  const date = (t.booking_date || t.value_date || t.transaction_date || "").slice(0,10);
  if(!date) return null;
  const other = amount<0 ? (t.creditor?.name || t.debtor?.name) : (t.debtor?.name || t.creditor?.name);
  const rem = [].concat(t.remittance_information||[]).filter(Boolean).join(" · ");
  const cp = (other || rem || t.bank_transaction_code?.description || "").trim();
  const desc = (other ? rem : "").replace(cp,"").trim();
  const ref = t.entry_reference || t.transaction_id || `${date}|${amount}|${cp}|${rem}`;
  return {id:"b"+hashId(acc.uid+"|"+ref), date, amount, cp:cp.slice(0,120), desc:desc.slice(0,240), bank, cur:t.transaction_amount?.currency||""};
}

async function sync(){
  need("EB_APP_ID","EB_PRIVATE_KEY","BANK_PASSPHRASE");
  const state = await load();
  if(!state.sessions.length){ await summary("Brak połączonych banków — najpierw uruchom akcję Bank z opcją `link`."); return; }
  // jednorazowe sprzątanie powtórek (CA zmienia numer transakcji między pobraniami)
  state.removed = state.removed || [];
  const dedupNow = !state.dedup1;
  if(!state.dedup1){ const seenK=new Set(); state.txs = state.txs.filter(t=>{ const k=dupKey(t); if(seenK.has(k)){ state.removed.push(t.id); return false; } seenK.add(k); return true; }); state.dedup1 = true; }
  const known = new Set(state.txs.map(t=>t.id)); let added = 0; const notes = [];
  const newPending = [], pendingBefore = JSON.stringify(state.pending||[]);
  const before = JSON.stringify(Object.values(state.balances).map(b=>b.amount)), notesBefore = JSON.stringify(state.notes||[]);
  const firstRun = state.sessions.some(s=>s.accounts.some(a=>!a.backfilled));
  const from = new Date(Date.now()-10*86400e3).toISOString().slice(0,10);
  for(const s of state.sessions){
    if(s.validUntil && new Date(s.validUntil) < new Date()){ notes.push(`⚠️ ${s.bank}: zgoda wygasła — połącz ponownie (link).`); continue; }
    if(s.validUntil && new Date(s.validUntil) < new Date(Date.now()+7*86400e3)) notes.push(`ℹ️ ${s.bank}: zgoda wygasa ${s.validUntil.slice(0,10)} — odnów ją.`);
    for(const acc of s.accounts){
      const tries = (acc.backfilled ? [from] : [89,60,30,14,7,0].map(d=>new Date(Date.now()-d*86400e3).toISOString().slice(0,10))).concat([""]);   // "" = bez daty (domyślny okres banku)   // pierwsze pobranie: jak najdłuższa historia, którą bank przyjmie
      let dateFrom = tries[0];
      try{
        let ck = null, n = 0; const batch = [];
        do{
          let r;
          for(;;){ try{ r = await api("GET", `/accounts/${acc.uid}/transactions?${dateFrom?`date_from=${dateFrom}`:""}${ck?`&continuation_key=${encodeURIComponent(ck)}`:""}`); break; }
            catch(e){ const k=tries.indexOf(dateFrom); if(ck || e.status!==400 || k<0 || k>=tries.length-1) throw e; dateFrom=tries[k+1]; } }
          for(const t of r.transactions||[]){
            const m = mapTx(t, acc, s.bank); if(!m) continue;
            if(m.cur && m.cur!=="PLN") continue;
            if(t.status && t.status!=="BOOK"){ if(t.status==="PDNG"){ m.id = "p"+m.id.slice(1); m.pending = true; newPending.push(m); } continue; }
            batch.push(m);
          }
          ck = r.continuation_key;
        } while(ck);
        // ta sama data+kwota+opis: dodaj tylko tyle, ile jest ich więcej niż już zapisanych
        const have = {}; for(const t of state.txs) if(t.bank===s.bank){ const k=dupKey(t); have[k]=(have[k]||0)+1; }
        const got = {};
        for(const m of batch){ const k=dupKey(m); got[k]=(got[k]||0)+1; if(known.has(m.id) || got[k] <= (have[k]||0)) continue; known.add(m.id); state.txs.push(m); added++; n++; }
        acc.synced = true; acc.backfilled = true;
        try{
          const b = (await api("GET", `/accounts/${acc.uid}/balances`)).balances||[];
          const pick = ["ITAV","CLAV","ITBD","CLBD","XPCD"].map(k=>b.find(x=>x.balance_type===k)).find(Boolean) || b[0];
          if(pick && (pick.balance_amount?.currency||"PLN")==="PLN") state.balances[acc.uid] = {amount:parseFloat(pick.balance_amount.amount), at:new Date().toISOString()};
        }catch(e){}
      }catch(e){
        notes.push(`⚠️ ${s.bank}: ${e.status===401||e.status===403 ? "bank odrzucił dostęp — połącz ponownie (link)." : e.message}`);
      }
    }
  }
  const cut = new Date(Date.now()-400*86400e3).toISOString().slice(0,10);
  state.txs = state.txs.filter(t=>t.date>=cut); if(state.removed.length>3000) state.removed = state.removed.slice(-3000);
  { const act=new Set(state.sessions.flatMap(x=>x.accounts.map(a=>a.uid))); for(const u of Object.keys(state.balances)) if(!act.has(u)) delete state.balances[u]; }
  state.notes = notes;
  state.pending = newPending.filter(p=>!state.txs.some(t=>t.bank===p.bank && Math.abs(t.amount-p.amount)<0.005 && Math.abs(Date.parse(t.date)-Date.parse(p.date))<=4*864e5));
  const sameBal = JSON.stringify(Object.values(state.balances).map(b=>b.amount)) === before;
  if(added || dedupNow || JSON.stringify(state.pending)!==pendingBefore || !sameBal || JSON.stringify(notes)!==notesBefore || firstRun) await store(state);
  await summary(notes.length ? "⚠️ Synchronizacja zakończona z ostrzeżeniami — szczegóły w aplikacji (zakładka Bank)." : "✅ Synchronizacja zakończona.");
}

async function list(country){
  need("EB_APP_ID","EB_PRIVATE_KEY");
  const l = (await api("GET", "/aspsps"+(country?`?country=${country}`:"?country=PL"))).aspsps||[];
  await summary(l.map(a=>`- ${a.name} (${a.country})`).join("\n") || "Brak banków.");
}

const [cmd, a1, a2] = process.argv.slice(2);
try{
  if(cmd==="link") await link(a1||"ca", a2);
  else if(cmd==="session") await session(a1);
  else if(cmd==="sync") await sync();
  else if(cmd==="list") await list(a1);
  else throw new Error("Nieznana komenda: "+cmd);
}catch(e){ await summary("❌ "+String(e.message).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,"…")); process.exit(1); }
