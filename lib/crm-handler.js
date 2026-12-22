import { requireAuth, resp } from "./session.js";
import {
  normClientKey,
  normPhone,
  normEmail,
  randomHex,
  hashClientPin,
  ensureClientAccountTables,
  sanitizeClientRow
} from "./client-accounts.js";

const FOLIO_RE = /^(?:COT|NV)(?:-([A-Z0-9]+))?-(\d{4})-(\d+)$/;

function parseFolio(f) {
  const m = String(f || "").match(FOLIO_RE);
  if (!m) return null;
  const series = m[1] ? m[1].toUpperCase() : "";
  const year = Number(m[2]);
  const seq = parseInt(m[3], 10);
  const key = series ? `${series}_${year}` : String(year);
  return { series, year, seq, key };
}

function folioSeqOf(list) {
  const perKey = {};
  (list || []).forEach((q) => {
    [q && q.number, q && q.refCotFolio, q && q.folioCode].forEach((f) => {
      const parsed = parseFolio(f);
      if (parsed) {
        const { key, seq } = parsed;
        if (!perKey[key] || seq > perKey[key]) perKey[key] = seq;
      }
    });
  });
  return perKey;
}

function nextFolio(year, seq, series = "") {
  const prefix = series ? `COT-${series}-` : "COT-";
  return prefix + year + "-" + String(seq + 1).padStart(3, "0");
}

function parseRowData(raw) {
  if (raw == null) return null;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

async function readFolioSeq(db) {
  const out = {};
  try {
    const { results } = await db.prepare("SELECT year, seq FROM gaso_folio_seq").all();
    (results || []).forEach((r) => { out[String(r.year)] = r.seq; });
  } catch (e) {}
  try {
    const { results: sResults } = await db.prepare("SELECT series_key, seq FROM gaso_series_seq").all();
    (sResults || []).forEach((r) => {
      out[String(r.series_key)] = Math.max(out[String(r.series_key)] || 0, r.seq);
    });
  } catch (e) {}
  return out;
}

async function bumpFolioSeq(db, perKey) {
  for (const k of Object.keys(perKey)) {
    const key = String(k);
    const seq = perKey[k];
    if (/^\d+$/.test(key)) {
      try {
        await db
          .prepare(
            "INSERT INTO gaso_folio_seq (year, seq) VALUES (?1, ?2) ON CONFLICT(year) DO UPDATE SET seq = MAX(gaso_folio_seq.seq, excluded.seq)"
          )
          .bind(Number(key), seq)
          .run();
      } catch (e) {}
    }
    try {
      await db
        .prepare(
          "INSERT INTO gaso_series_seq (series_key, seq) VALUES (?1, ?2) ON CONFLICT(series_key) DO UPDATE SET seq = MAX(gaso_series_seq.seq, excluded.seq)"
        )
        .bind(key, seq)
        .run();
    } catch (e) {}
  }
}

async function ensureTables(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_clients (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_quotes (
      number TEXT PRIMARY KEY,
      client_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      quote_date TEXT NOT NULL DEFAULT '',
      total REAL NOT NULL DEFAULT 0,
      data TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_gaso_quotes_client ON gaso_quotes (client_name)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_folio_seq (
      year INTEGER PRIMARY KEY,
      seq INTEGER NOT NULL DEFAULT 0
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_series_seq (
      series_key TEXT PRIMARY KEY,
      seq INTEGER NOT NULL DEFAULT 0
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_tombstones (
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      deleted_at INTEGER NOT NULL,
      PRIMARY KEY (kind, key)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_projects (
      id TEXT PRIMARY KEY,
      folio_num INTEGER NOT NULL DEFAULT 0,
      client_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Cotizado',
      total REAL NOT NULL DEFAULT 0,
      paid REAL NOT NULL DEFAULT 0,
      balance REAL NOT NULL DEFAULT 0,
      data TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_gaso_projects_folio ON gaso_projects (folio_num)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_portal_links (
      token TEXT PRIMARY KEY,
      client_key TEXT NOT NULL,
      client_name TEXT NOT NULL,
      pin_hash TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at INTEGER NOT NULL DEFAULT 0
    )`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_gaso_portal_client ON gaso_portal_links (client_key)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_payables (
      id TEXT PRIMARY KEY,
      vendor TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Por pagar',
      due_date TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      data TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_finance_records (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'mov',
      data TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`)
  ]);
}

function normPortalClientKey(name) {
  return String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(str)));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function generatePortalToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const BATCH_SIZE = 50;

function tombKey(kind, key) {
  return kind + "\u0000" + key;
}

/** Prefetch de tombstones en UNA consulta (antes: un SELECT por cada fila). */
async function loadTombstoneMap(db) {
  const map = new Map();
  try {
    const { results } = await db.prepare("SELECT kind, key, deleted_at FROM gaso_tombstones").all();
    (results || []).forEach((r) => map.set(tombKey(r.kind, r.key), Number(r.deleted_at) || 0));
  } catch (e) {}
  return map;
}

function newSyncCtx(tomb) {
  return { tomb: tomb || new Map(), stmts: [], tombDel: [] };
}

function passTombstone(ctx, kind, key, u) {
  const k = tombKey(kind, key);
  if (!ctx.tomb.has(k)) return true;
  if (ctx.tomb.get(k) >= u) return false;
  ctx.tomb.delete(k);
  ctx.tombDel.push([kind, key]);
  return true;
}

/** Ejecuta las sentencias en bloques de 50 (evita timeouts/subrequest limits del Worker). */
async function flushCtx(db, ctx) {
  for (const [kind, key] of ctx.tombDel) {
    ctx.stmts.push(
      db.prepare("DELETE FROM gaso_tombstones WHERE kind = ?1 AND key = ?2").bind(kind, key)
    );
  }
  ctx.tombDel = [];
  const stmts = ctx.stmts.splice(0, ctx.stmts.length);
  for (let i = 0; i < stmts.length; i += BATCH_SIZE) {
    await db.batch(stmts.slice(i, i + BATCH_SIZE));
  }
}

async function upsertClients(db, clients, ctx) {
  const own = !ctx;
  if (own) ctx = newSyncCtx(await loadTombstoneMap(db));
  for (const c of (clients || []).slice(0, 2000)) {
    if (!c || !c.id || !c.name) continue;
    const id = String(c.id);
    const u = Number(c._u) || 0;
    if (!passTombstone(ctx, "client", id, u)) continue;
    const data = JSON.stringify(Object.assign({}, c, { _u: u }));
    ctx.stmts.push(
      db
        .prepare(
          `INSERT INTO gaso_clients (id, name, data, updated_at)
           VALUES (?1, ?2, ?3, CURRENT_TIMESTAMP)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             data = excluded.data,
             updated_at = CURRENT_TIMESTAMP
           WHERE COALESCE(CAST(json_extract(gaso_clients.data, '$._u') AS INTEGER), 0) < ?4`
        )
        .bind(id, c.name, data, u)
    );
  }
  if (own) {
    await flushCtx(db, ctx);
    return ctx;
  }
  return ctx;
}

async function upsertQuotes(db, quotes, ctx) {
  const own = !ctx;
  if (own) ctx = newSyncCtx(await loadTombstoneMap(db));
  for (const q of (quotes || []).slice(0, 2000)) {
    if (!q || !q.number) continue;
    const number = String(q.number);
    const u = Number(q._u) || 0;
    if (!passTombstone(ctx, "quote", number, u)) continue;
    const total = parseFloat(q.totalAmount) || 0;
    const data = JSON.stringify(Object.assign({}, q, { _u: u }));
    ctx.stmts.push(
      db
        .prepare(
          `INSERT INTO gaso_quotes (number, client_name, status, quote_date, total, data, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, CURRENT_TIMESTAMP)
           ON CONFLICT(number) DO UPDATE SET
             client_name = excluded.client_name,
             status = excluded.status,
             quote_date = excluded.quote_date,
             total = excluded.total,
             data = excluded.data,
             updated_at = CURRENT_TIMESTAMP
           WHERE COALESCE(CAST(json_extract(gaso_quotes.data, '$._u') AS INTEGER), 0) < ?7`
        )
        .bind(
          number,
          String((q.client && q.client.name) || ""),
          String(q.status || "draft"),
          String(q.date || ""),
          total,
          data,
          u
        )
    );
  }
  if (own) {
    await flushCtx(db, ctx);
    return ctx;
  }
  return ctx;
}

async function upsertProjects(db, projects, ctx) {
  const own = !ctx;
  if (own) ctx = newSyncCtx(await loadTombstoneMap(db));
  // Guardia: un mismo refCotFolio no debe generar dos proyectos activos
  const refOwner = new Map();
  try {
    const { results: rows } = await db
      .prepare("SELECT id, status, json_extract(data, '$.refCotFolio') AS ref FROM gaso_projects")
      .all();
    (rows || []).forEach((r) => {
      const ref = String(r.ref || "").trim();
      if (!ref) return;
      if (/cancel/i.test(String(r.status || ""))) return;
      refOwner.set(ref, String(r.id));
    });
  } catch (e) {}
  let maxSeq = 0;
  for (const p of (projects || []).slice(0, 2000)) {
    if (!p || !p.id) continue;
    const id = String(p.id);
    const u = Number(p._u) || 0;
    if (!passTombstone(ctx, "project", id, u)) continue;
    const ref = String(p.refCotFolio || "").trim();
    if (ref) {
      const owner = refOwner.get(ref);
      if (owner && owner !== id) continue;
      refOwner.set(ref, id);
    }
    const folioNum = parseInt(p.folioNum, 10) || 0;
    if (folioNum > maxSeq) maxSeq = folioNum;
    const total = parseFloat(p.totalAmount) || 0;
    const paid = parseFloat(p.paidAmount) || 0;
    const balance = parseFloat(p.balanceAmount) || 0;
    const data = JSON.stringify(Object.assign({}, p, { _u: u }));
    ctx.stmts.push(
      db
        .prepare(
          `INSERT INTO gaso_projects (id, folio_num, client_name, status, total, paid, balance, data, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, CURRENT_TIMESTAMP)
           ON CONFLICT(id) DO UPDATE SET
             folio_num = excluded.folio_num,
             client_name = excluded.client_name,
             status = excluded.status,
             total = excluded.total,
             paid = excluded.paid,
             balance = excluded.balance,
             data = excluded.data,
             updated_at = CURRENT_TIMESTAMP
           WHERE COALESCE(CAST(json_extract(gaso_projects.data, '$._u') AS INTEGER), 0) < ?9`
        )
        .bind(
          id,
          folioNum,
          String(p.clientName || ""),
          String(p.status || "Cotizado"),
          total,
          paid,
          balance,
          data,
          u
        )
    );
  }
  if (own) await flushCtx(db, ctx);
  if (maxSeq > 0) {
    await bumpFolioSeq(db, { PROJECT_NUM: maxSeq });
  }
  const projectFolios = folioSeqOf(projects);
  if (Object.keys(projectFolios).length > 0) {
    await bumpFolioSeq(db, projectFolios);
  }
  return ctx;
}

async function upsertPayables(db, payables, ctx) {
  const own = !ctx;
  if (own) ctx = newSyncCtx(await loadTombstoneMap(db));
  for (const x of (payables || []).slice(0, 2000)) {
    if (!x || !x.id) continue;
    const id = String(x.id);
    const u = Number(x._u) || 0;
    if (!passTombstone(ctx, "payable", id, u)) continue;
    const amt = parseFloat(x.amount) || 0;
    const data = JSON.stringify(Object.assign({}, x, { _u: u }));
    ctx.stmts.push(
      db
        .prepare(
          `INSERT INTO gaso_payables (id, vendor, status, due_date, amount, data, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, CURRENT_TIMESTAMP)
           ON CONFLICT(id) DO UPDATE SET
             vendor = excluded.vendor,
             status = excluded.status,
             due_date = excluded.due_date,
             amount = excluded.amount,
             data = excluded.data,
             updated_at = CURRENT_TIMESTAMP
           WHERE COALESCE(CAST(json_extract(gaso_payables.data, '$._u') AS INTEGER), 0) < ?7`
        )
        .bind(
          id,
          String(x.vendor || ""),
          String(x.status || "Por pagar"),
          String(x.dueDate || x.date || ""),
          amt,
          data,
          u
        )
    );
  }
  if (own) {
    await flushCtx(db, ctx);
    return ctx;
  }
  return ctx;
}

async function upsertFinanceRecords(db, records, ctx) {
  const own = !ctx;
  if (own) ctx = newSyncCtx(await loadTombstoneMap(db));
  for (const r of (records || []).slice(0, 3000)) {
    if (!r || !r.id) continue;
    const id = String(r.id);
    const u = Number(r._u) || 0;
    if (!passTombstone(ctx, "finance", id, u)) continue;
    const data = JSON.stringify(Object.assign({}, r, { _u: u }));
    ctx.stmts.push(
      db
        .prepare(
          `INSERT INTO gaso_finance_records (id, kind, data, updated_at)
           VALUES (?1, ?2, ?3, CURRENT_TIMESTAMP)
           ON CONFLICT(id) DO UPDATE SET
             kind = excluded.kind,
             data = excluded.data,
             updated_at = CURRENT_TIMESTAMP
           WHERE COALESCE(CAST(json_extract(gaso_finance_records.data, '$._u') AS INTEGER), 0) < ?4`
        )
        .bind(id, String(r.kind || "mov"), data, u)
    );
  }
  if (own) {
    await flushCtx(db, ctx);
    return ctx;
  }
  return ctx;
}

async function applyDeletes(db, kind, items, ctx) {
  const own = !ctx;
  if (own) ctx = newSyncCtx(await loadTombstoneMap(db));
  for (const x of items || []) {
    if (!x || !x.key) continue;
    ctx.stmts.push(
      db
        .prepare("INSERT OR IGNORE INTO gaso_tombstones (kind, key, deleted_at) VALUES (?1, ?2, ?3)")
        .bind(kind, x.key, x._d || Date.now())
    );
    if (kind === "client") ctx.stmts.push(db.prepare("DELETE FROM gaso_clients WHERE id = ?1").bind(x.key));
    if (kind === "quote") ctx.stmts.push(db.prepare("DELETE FROM gaso_quotes WHERE number = ?1").bind(x.key));
    if (kind === "project") ctx.stmts.push(db.prepare("DELETE FROM gaso_projects WHERE id = ?1").bind(x.key));
    if (kind === "payable") ctx.stmts.push(db.prepare("DELETE FROM gaso_payables WHERE id = ?1").bind(x.key));
    if (kind === "finance") ctx.stmts.push(db.prepare("DELETE FROM gaso_finance_records WHERE id = ?1").bind(x.key));
  }
  if (own) {
    await flushCtx(db, ctx);
    return ctx;
  }
  return ctx;
}

async function loadSnapshot(db) {
  const [cRes, qRes, pRes, pyRes, finRes, tRes, seq] = await Promise.all([
    db.prepare("SELECT data FROM gaso_clients ORDER BY updated_at DESC").all(),
    db.prepare("SELECT data FROM gaso_quotes ORDER BY updated_at DESC").all(),
    db.prepare("SELECT data FROM gaso_projects ORDER BY folio_num DESC, updated_at DESC").all(),
    db.prepare("SELECT data FROM gaso_payables ORDER BY updated_at DESC").all(),
    db.prepare("SELECT data FROM gaso_finance_records ORDER BY updated_at DESC").all(),
    db.prepare("SELECT kind, key, deleted_at FROM gaso_tombstones").all(),
    readFolioSeq(db)
  ]);
  return {
    clients: (cRes.results || []).map((r) => parseRowData(r.data)).filter(Boolean),
    quotes: (qRes.results || []).map((r) => parseRowData(r.data)).filter(Boolean),
    projects: (pRes.results || []).map((r) => parseRowData(r.data)).filter(Boolean),
    payables: (pyRes.results || []).map((r) => parseRowData(r.data)).filter(Boolean),
    financeRecords: (finRes.results || []).map((r) => parseRowData(r.data)).filter(Boolean),
    tombstones: (tRes.results || []).map((r) => ({
      kind: String(r.kind || ""),
      key: String(r.key || ""),
      deleted_at: Number(r.deleted_at) || 0
    })),
    folioSeq: seq
  };
}

export default async function crmHandler(request, env) {
  try {
    const headers = {};
    request.headers.forEach((v, k) => { headers[k] = v; });
    const auth = await requireAuth({ headers }, env.SESSION_SECRET || "", env);
    if (auth.error) return auth.error;
    const role = String((auth.session && auth.session.r) || "").toUpperCase();
    const ADMIN_ONLY_OPS = new Set([
      "reset-projects",
      "delete-project",
      "delete-quote",
      "portal-revoke",
      "client-access-save",
      "client-access-revoke"
    ]);

    const db = env.DB;
    if (!db) return resp(500, { status: false, message: "Base D1 no vinculada (binding DB)." });
    await ensureTables(db);

    if (request.method === "GET") {
      const url = new URL(request.url);
      if (url.searchParams.get("op") === "next-folio") {
        const year = parseInt(url.searchParams.get("year") || String(new Date().getFullYear()), 10);
        const series = (url.searchParams.get("series") || "").toUpperCase();
        const key = series ? `${series}_${year}` : String(year);
        const seq = await readFolioSeq(db);
        const { results: rows } = await db.prepare("SELECT number FROM gaso_quotes").all();
        const fromRows = folioSeqOf((rows || []).map((r) => ({ number: r.number })));
        const cur = Math.max(seq[key] || 0, fromRows[key] || 0);
        return resp(200, { status: true, year, series, seq: cur, folio: nextFolio(year, cur, series) });
      }
      const snap = await loadSnapshot(db);
      return resp(200, { status: true, ...snap }, { "Cache-Control": "private, no-store" });
    }

    if (request.method !== "POST") return resp(405, { status: false, message: "Método no permitido" });

    let body = {};
    try {
      body = await request.json();
    } catch (e) {
      return resp(400, { status: false, message: "JSON inválido" });
    }

    if (ADMIN_ONLY_OPS.has(String(body.op || "")) && role !== "SUPERADMIN") {
      return resp(403, { status: false, message: "Sin permiso: operación exclusiva de SUPERADMIN." });
    }

    if (body.op === "save-quote" && body.quote) {
      await upsertQuotes(db, [body.quote]);
      await bumpFolioSeq(db, folioSeqOf([body.quote]));
      const parsed = parseFolio(body.quote.number) || { year: new Date().getFullYear(), series: "" };
      const key = parsed.series ? `${parsed.series}_${parsed.year}` : String(parsed.year);
      const seq = await readFolioSeq(db);
      return resp(200, { status: true, folio: nextFolio(parsed.year, seq[key] || 0, parsed.series) });
    }

    if (body.op === "save-clients" && Array.isArray(body.clients)) {
      await upsertClients(db, body.clients);
      return resp(200, { status: true, count: body.clients.length });
    }

    if (body.op === "delete-quote" && body.number) {
      await applyDeletes(db, "quote", [{ key: body.number, _d: Date.now() }]);
      return resp(200, { status: true });
    }

    if (body.op === "save-project" && body.project) {
      await upsertProjects(db, [body.project]);
      const seq = await readFolioSeq(db);
      return resp(200, { status: true, nextProjectFolio: (seq.PROJECT_NUM || 0) + 1 });
    }

    if (body.op === "delete-project" && body.id) {
      await applyDeletes(db, "project", [{ key: body.id, _d: Date.now() }]);
      return resp(200, { status: true });
    }

    if (body.op === "reset-projects") {
      const startAt = Math.max(1, parseInt(body.startFolio, 10) || 1);
      await db.prepare("DELETE FROM gaso_projects").run();
      await db.prepare("DELETE FROM gaso_tombstones WHERE kind = 'project'").run();
      await db
        .prepare("INSERT INTO gaso_series_seq (series_key, seq) VALUES ('PROJECT_NUM', ?1) ON CONFLICT(series_key) DO UPDATE SET seq = excluded.seq")
        .bind(startAt - 1)
        .run();
      if (Array.isArray(body.projects) && body.projects.length) {
        await upsertProjects(db, body.projects);
      }
      const snap = await loadSnapshot(db);
      return resp(200, { status: true, ...snap });
    }

    if (body.op === "portal-create") {
      const clientName = String(body.clientName || "").trim();
      const clientKey = normPortalClientKey(clientName);
      if (!clientKey) return resp(400, { status: false, message: "El proyecto debe tener un nombre de cliente." });
      const usePin = body.usePin !== false;
      let pin = "";
      if (usePin) {
        const rawPin = String(body.customPin || "").replace(/\D/g, "");
        pin = rawPin.length >= 4 ? rawPin.slice(0, 6) : String(Math.floor(1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000)));
      }
      const token = generatePortalToken();
      const pinHash = pin ? await sha256Hex(`${token}:${pin}`) : "";
      await db.prepare("UPDATE gaso_portal_links SET active = 0 WHERE client_key = ?1").bind(clientKey).run();
      await db
        .prepare("INSERT INTO gaso_portal_links (token, client_key, client_name, pin_hash, active, expires_at) VALUES (?1, ?2, ?3, ?4, 1, 0)")
        .bind(token, clientKey, clientName, pinHash)
        .run();
      return resp(200, { status: true, token, pin, hasPin: !!pinHash, clientKey, clientName });
    }

    if (body.op === "portal-list") {
      const { results } = await db
        .prepare("SELECT token, client_key, client_name, CASE WHEN pin_hash != '' THEN 1 ELSE 0 END AS has_pin, created_at FROM gaso_portal_links WHERE active = 1 ORDER BY created_at DESC")
        .all();
      return resp(200, { status: true, links: results || [] });
    }

    if (body.op === "portal-revoke") {
      const token = String(body.token || "").trim();
      const clientKey = normPortalClientKey(body.clientName || body.clientKey || "");
      if (token) await db.prepare("UPDATE gaso_portal_links SET active = 0 WHERE token = ?1").bind(token).run();
      if (clientKey) await db.prepare("UPDATE gaso_portal_links SET active = 0 WHERE client_key = ?1").bind(clientKey).run();
      return resp(200, { status: true });
    }

    if (body.op === "client-access-get") {
      await ensureClientAccountTables(db);
      const clientKey = normClientKey(body.clientName || "");
      const phone = normPhone(body.phone || "");
      let row = clientKey ? await db.prepare("SELECT * FROM gaso_client_accounts WHERE client_key = ?1").bind(clientKey).first() : null;
      if (!row && phone.length >= 10) {
        row = await db.prepare("SELECT * FROM gaso_client_accounts WHERE phone = ?1").bind(phone).first();
      }
      return resp(200, { status: true, account: sanitizeClientRow(row) });
    }

    if (body.op === "client-access-save") {
      await ensureClientAccountTables(db);
      const clientName = String(body.clientName || "").trim().slice(0, 140);
      const clientKey = normClientKey(clientName);
      const phone = normPhone(body.phone || "");
      const email = normEmail(body.email || "").slice(0, 140);
      const rawPin = String(body.pin || "").replace(/\D/g, "").slice(0, 6);
      const allowCharge = body.allowAccountCharge ? 1 : 0;
      const profIn = body.profile && typeof body.profile === "object" ? body.profile : {};

      if (!clientKey) return resp(400, { status: false, message: "Falta el nombre del cliente." });
      let existing = await db.prepare("SELECT * FROM gaso_client_accounts WHERE client_key = ?1").bind(clientKey).first();
      if (!existing && phone.length >= 10) {
        existing = await db.prepare("SELECT * FROM gaso_client_accounts WHERE phone = ?1").bind(phone).first();
      }

      if (!existing && phone.length < 10 && !email.includes("@")) {
        return resp(400, { status: false, message: "El cliente necesita teléfono de 10 dígitos o correo para iniciar sesión." });
      }

      const issuedPin = rawPin.length >= 4 ? rawPin : (!existing ? String(Math.floor(1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000))) : "");
      const pinHash = issuedPin ? await hashClientPin(issuedPin) : (existing ? existing.pin_hash : "");
      let prevProf = {};
      if (existing && existing.profile_json) {
        try { prevProf = JSON.parse(existing.profile_json) || {}; } catch (e) {}
      }
      const nextProf = Object.assign({}, prevProf, {
        contact: String(profIn.contact || prevProf.contact || clientName),
        phone: phone || prevProf.phone || "",
        email: email || prevProf.email || "",
        address: String(profIn.address || prevProf.address || ""),
        rfc: String(profIn.rfc || prevProf.rfc || ""),
        type: profIn.type === "moral" ? "moral" : (prevProf.type || "fisica"),
        regimen: String(profIn.regimen || prevProf.regimen || ""),
        usoCfdi: String(profIn.usoCfdi || prevProf.usoCfdi || "G03"),
        cpFiscal: String(profIn.cpFiscal || prevProf.cpFiscal || "")
      });

      const accId = existing ? existing.id : ("ca-" + Date.now().toString(36) + "-" + randomHex(3));
      if (existing) {
        await db.prepare(
          `UPDATE gaso_client_accounts SET client_key = ?1, client_name = ?2, phone = COALESCE(NULLIF(?3,''), phone),
           email = COALESCE(NULLIF(?4,''), email), pin_hash = COALESCE(NULLIF(?5,''), pin_hash),
           active = 1, allow_account_charge = ?6, profile_json = ?7, updated_at = CURRENT_TIMESTAMP WHERE id = ?8`
        ).bind(clientKey, clientName, phone, email, pinHash, allowCharge, JSON.stringify(nextProf), accId).run();
      } else {
        await db.prepare(
          `INSERT INTO gaso_client_accounts (id, client_key, client_name, phone, email, pin_hash, active, allow_account_charge, profile_json)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8)`
        ).bind(accId, clientKey, clientName, phone, email, pinHash, allowCharge, JSON.stringify(nextProf)).run();
      }
      const saved = await db.prepare("SELECT * FROM gaso_client_accounts WHERE id = ?1").bind(accId).first();
      return resp(200, { status: true, account: sanitizeClientRow(saved), issuedPin });
    }

    if (body.op === "client-access-revoke") {
      await ensureClientAccountTables(db);
      const clientKey = normClientKey(body.clientName || "");
      if (clientKey) {
        await db.prepare("UPDATE gaso_client_accounts SET active = 0, updated_at = CURRENT_TIMESTAMP WHERE client_key = ?1").bind(clientKey).run();
      }
      return resp(200, { status: true });
    }

    if (body.op === "sync") {
      const isTecnico = role === "TECNICO";
      const ctx = newSyncCtx(await loadTombstoneMap(db));
      if (!isTecnico) {
        await applyDeletes(db, "client", body.delClients, ctx);
        await applyDeletes(db, "quote", body.delQuotes, ctx);
        await applyDeletes(db, "project", body.delProjects, ctx);
        await applyDeletes(db, "payable", body.delPayables, ctx);
        await applyDeletes(db, "finance", body.delFinanceRecords, ctx);
      }
      await upsertClients(db, body.clients || [], ctx);
      await upsertQuotes(db, body.quotes || [], ctx);
      await upsertProjects(db, body.projects || [], ctx);
      if (!isTecnico) {
        await upsertPayables(db, body.payables || [], ctx);
        await upsertFinanceRecords(db, body.financeRecords || [], ctx);
      }
      await flushCtx(db, ctx);
      await bumpFolioSeq(db, folioSeqOf([...(body.quotes || []), ...(body.projects || [])]));
      const snap = await loadSnapshot(db);
      return resp(200, { status: true, ...snap });
    }

    return resp(400, { status: false, message: "Operación inválida" });
  } catch (e) {
    return resp(500, { status: false, message: "CRM: " + (e && e.message ? e.message : String(e)) });
  }
}
