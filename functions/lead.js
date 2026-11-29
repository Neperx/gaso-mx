import { resp, clientIp } from "../lib/session.js";

const leadRateMap = new Map();
const LEAD_WINDOW_MS = 10 * 60 * 1000;
const LEAD_MAX_PER_IP = 8;

async function ensureLeadTables(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_clients (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_web_leads (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      rfc TEXT NOT NULL DEFAULT '',
      zone TEXT NOT NULL DEFAULT '',
      need TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`)
  ]);
}

export async function onRequestPost(context) {
  try {
    const db = context.env.DB;
    if (!db) return resp(500, { ok: false, message: "Base de datos no disponible." });

    let body = {};
    try {
      body = await context.request.json();
    } catch (e) {
      return resp(400, { ok: false, message: "Solicitud inválida." });
    }

    // Honeypot anti-bots: responder OK silencioso sin guardar
    if (String(body.botField || "").trim()) {
      return resp(200, { ok: true, id: "ok" });
    }

    const headers = {};
    context.request.headers.forEach((v, k) => { headers[k] = v; });
    const reqIp = clientIp({ headers });
    const now = Date.now();
    const rec = leadRateMap.get(reqIp);
    if (rec && rec.resetAt > now && rec.count >= LEAD_MAX_PER_IP) {
      return resp(429, { ok: false, message: "Demasiados envíos en pocos minutos. Contáctanos directo por WhatsApp." });
    }
    leadRateMap.set(reqIp, {
      count: (rec && rec.resetAt > now ? rec.count : 0) + 1,
      resetAt: rec && rec.resetAt > now ? rec.resetAt : now + LEAD_WINDOW_MS
    });

    const name = String(body.name || "").trim().slice(0, 140);
    const phone = String(body.phone || "").replace(/\D/g, "").slice(0, 14);
    const clientType = body.clientType === "moral" ? "moral" : "fisica";
    const rfc = String(body.rfc || "").toUpperCase().replace(/[^A-ZÑ&0-9]/g, "").slice(0, 13);
    const email = String(body.email || "").trim().slice(0, 140);
    const zone = String(body.zone || "").trim().slice(0, 180);
    const need = String(body.need || "").trim().slice(0, 600);
    const promos = !!body.promos;

    if (name.length < 3 || phone.length < 10) {
      return resp(400, { ok: false, message: "Nombre y teléfono de 10 dígitos son requeridos." });
    }

    await ensureLeadTables(db);

    const upperName = name.toUpperCase();
    const leadId = "cli-web-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 6);
    const today = new Date().toISOString().slice(0, 10);

    const clientObj = {
      id: leadId,
      name: upperName,
      type: clientType,
      rfc: rfc || (clientType === "moral" ? "XAXX010101000" : "XAXX010101000"),
      contact: name,
      phone,
      email,
      address: zone,
      cpFiscal: "",
      regimen: clientType === "moral" ? "601" : "626",
      usoCfdi: "G03",
      lastDate: today,
      lastFolio: "WEB",
      totalQuoted: 0,
      totalWon: 0,
      quotesCount: 0,
      source: "Sitio web",
      notes: need + (promos ? " [Acepta promos]" : ""),
      _u: now
    };

    await db.batch([
      db.prepare(
        "INSERT INTO gaso_clients (id, name, data, updated_at) VALUES (?1, ?2, ?3, CURRENT_TIMESTAMP)"
      ).bind(leadId, upperName, JSON.stringify(clientObj)),
      db.prepare(
        "INSERT INTO gaso_web_leads (id, name, phone, email, rfc, zone, need, ip, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, CURRENT_TIMESTAMP)"
      ).bind(leadId, upperName, phone, email, rfc, zone, need, reqIp)
    ]);

    return resp(200, { ok: true, id: leadId });
  } catch (e) {
    return resp(500, { ok: false, message: "Error al registrar solicitud." });
  }
}
