import { sign, verify } from "./session.js";

export const CLIENT_COOKIE_NAME = "gaso_client_sess";
export const CLIENT_TTL_SEC = 60 * 60 * 24 * 30; // 30 días

export function normClientKey(name) {
  return String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function normPhone(phone) {
  let d = String(phone || "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("52")) d = d.slice(2);
  if (d.length === 13 && d.startsWith("521")) d = d.slice(3);
  return d;
}

export function normEmail(email) {
  return String(email || "").trim().toLowerCase();
}

export function randomHex(bytesLen = 12) {
  const b = new Uint8Array(bytesLen);
  crypto.getRandomValues(b);
  return Array.from(b).map((x) => x.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(str)));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashClientPin(pin, existingSalt) {
  const salt = existingSalt || randomHex(10);
  const hash = await sha256Hex(`gaso_cli:${salt}:${String(pin || "").trim()}`);
  return `${salt}:${hash}`;
}

export async function verifyClientPin(pin, stored) {
  const parts = String(stored || "").split(":");
  if (parts.length !== 2) return false;
  const [salt, expected] = parts;
  const candidate = await sha256Hex(`gaso_cli:${salt}:${String(pin || "").trim()}`);
  if (candidate.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < candidate.length; i++) diff |= candidate.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function parseCookies(h) {
  const out = {};
  String(h || "").split(";").forEach((c) => {
    const i = c.indexOf("=");
    if (i > 0) out[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim());
  });
  return out;
}

export async function ensureClientAccountTables(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_client_accounts (
      id TEXT PRIMARY KEY,
      client_key TEXT NOT NULL,
      client_name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      pin_hash TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      allow_account_charge INTEGER NOT NULL DEFAULT 0,
      profile_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_gaso_ca_key ON gaso_client_accounts (client_key)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_gaso_ca_phone ON gaso_client_accounts (phone)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_gaso_ca_email ON gaso_client_accounts (email)`)
  ]);
}

export async function getClientSession(request, env) {
  try {
    const h = {};
    request.headers.forEach((v, k) => { h[k] = v; });
    const cookies = parseCookies(h.cookie || h.Cookie || "");
    const tok = cookies[CLIENT_COOKIE_NAME];
    if (!tok) return null;
    const payload = await verify(tok, env.SESSION_SECRET || "");
    if (!payload || payload.kind !== "client" || !payload.accountId || !payload.clientKey) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

export async function signClientSessionToken(row, secret) {
  return sign({
    kind: "client",
    accountId: row.id,
    clientKey: row.client_key,
    clientName: row.client_name,
    exp: Math.floor(Date.now() / 1000) + CLIENT_TTL_SEC
  }, secret);
}

export function buildClientCookie(token, maxAgeSec, isSecure = true) {
  const sec = isSecure ? "; Secure" : "";
  return `${CLIENT_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly${sec}; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
}

export function sanitizeClientRow(row) {
  if (!row) return null;
  let prof = {};
  try { prof = JSON.parse(row.profile_json || "{}") || {}; } catch (e) {}
  return {
    id: row.id,
    clientKey: row.client_key,
    name: row.client_name,
    phone: row.phone || prof.phone || "",
    email: row.email || prof.email || "",
    allowAccountCharge: Number(row.allow_account_charge) === 1,
    active: Number(row.active) === 1,
    hasPin: !!(row.pin_hash && row.pin_hash.length > 0),
    profile: {
      contact: String(prof.contact || row.client_name || ""),
      phone: String(row.phone || prof.phone || ""),
      email: String(row.email || prof.email || ""),
      address: String(prof.address || ""),
      rfc: String(prof.rfc || ""),
      type: prof.type === "moral" ? "moral" : "fisica",
      regimen: String(prof.regimen || ""),
      usoCfdi: String(prof.usoCfdi || "G03"),
      cpFiscal: String(prof.cpFiscal || "")
    }
  };
}

export async function syncProfileToCrmClient(db, accRow, prof) {
  try {
    const { results } = await db.prepare("SELECT id, name, data FROM gaso_clients").all();
    const targetKey = accRow.client_key;
    const targetPhone = normPhone(accRow.phone);
    let matched = null;
    for (const r of (results || [])) {
      let c = null;
      try { c = JSON.parse(r.data); } catch (e) {}
      if (!c) continue;
      if (normClientKey(c.name || r.name) === targetKey || (targetPhone && normPhone(c.phone) === targetPhone)) {
        matched = { rowId: r.id, obj: c };
        break;
      }
    }
    const now = Date.now();
    if (matched) {
      const c = Object.assign({}, matched.obj, {
        phone: prof.phone || matched.obj.phone || "",
        email: prof.email || matched.obj.email || "",
        address: prof.address || matched.obj.address || "",
        rfc: prof.rfc || matched.obj.rfc || "",
        type: prof.type || matched.obj.type || "fisica",
        regimen: prof.regimen || matched.obj.regimen || "",
        usoCfdi: prof.usoCfdi || matched.obj.usoCfdi || "G03",
        cpFiscal: prof.cpFiscal || matched.obj.cpFiscal || "",
        contact: prof.contact || matched.obj.contact || matched.obj.name,
        _u: Math.max(Number(matched.obj._u) || 0, now)
      });
      await db.prepare("UPDATE gaso_clients SET data = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2")
        .bind(JSON.stringify(c), matched.rowId).run();
    } else {
      const cliId = "cli-web-" + now.toString(36);
      const upperName = String(accRow.client_name || "").toUpperCase();
      const newCli = {
        id: cliId,
        name: upperName,
        type: prof.type === "moral" ? "moral" : "fisica",
        rfc: prof.rfc || "XAXX010101000",
        contact: prof.contact || accRow.client_name,
        phone: prof.phone || "",
        email: prof.email || "",
        address: prof.address || "",
        cpFiscal: prof.cpFiscal || "",
        regimen: prof.regimen || (prof.type === "moral" ? "601" : "626"),
        usoCfdi: prof.usoCfdi || "G03",
        lastDate: new Date().toISOString().slice(0, 10),
        lastFolio: "WEB",
        totalQuoted: 0,
        totalWon: 0,
        quotesCount: 0,
        source: "Sitio web",
        notes: "Cuenta Portal Cliente registrada",
        _u: now
      };
      await db.prepare("INSERT INTO gaso_clients (id, name, data, updated_at) VALUES (?1, ?2, ?3, CURRENT_TIMESTAMP)")
        .bind(cliId, upperName, JSON.stringify(newCli)).run();
    }
  } catch (e) {}
}
