import { sameOrigin, resp, clientIp } from "../lib/session.js";
import {
  CLIENT_TTL_SEC,
  normClientKey,
  normPhone,
  normEmail,
  randomHex,
  sha256Hex,
  hashClientPin,
  verifyClientPin,
  ensureClientAccountTables,
  getClientSession,
  signClientSessionToken,
  buildClientCookie,
  sanitizeClientRow,
  syncProfileToCrmClient
} from "../lib/client-accounts.js";

const LOGIN_RATE_MAP = new Map();
const MAX_FAILS = 6;
const WINDOW_MS = 15 * 60 * 1000;

export async function onRequestGet(context) {
  try {
    const db = context.env.DB;
    if (!db) return resp(500, { ok: false, authenticated: false });
    await ensureClientAccountTables(db);

    const sess = await getClientSession(context.request, context.env);
    if (!sess) return resp(200, { ok: true, authenticated: false, client: null });

    const row = await db.prepare("SELECT * FROM gaso_client_accounts WHERE id = ?1 AND active = 1").bind(sess.accountId).first();
    if (!row) return resp(200, { ok: true, authenticated: false, client: null });

    return resp(200, { ok: true, authenticated: true, client: sanitizeClientRow(row) });
  } catch (e) {
    return resp(500, { ok: false, authenticated: false });
  }
}

export async function onRequestPost(context) {
  try {
    const headers = {};
    context.request.headers.forEach((v, k) => { headers[k] = v; });
    if (!(await sameOrigin({ headers }, context.env))) {
      return resp(403, { ok: false, message: "Origen no permitido" });
    }
    const db = context.env.DB;
    if (!db) return resp(500, { ok: false, message: "Base de datos no disponible." });
    await ensureClientAccountTables(db);

    let body = {};
    try { body = await context.request.json(); } catch (e) { return resp(400, { ok: false, message: "JSON inválido" }); }

    const action = String(body.action || "").trim();
    const isHttps = new URL(context.request.url).protocol === "https:";
    const reqIp = clientIp({ headers });

    if (action === "logout") {
      return resp(200, { ok: true, authenticated: false }, {
        "Set-Cookie": buildClientCookie("", 0, isHttps)
      });
    }

    if (action === "login") {
      const rawId = String(body.identifier || "").trim();
      const pin = String(body.pin || "").replace(/\D/g, "");
      if (!rawId || pin.length < 4) {
        return resp(400, { ok: false, message: "Ingresa tu teléfono/correo y tu NIP de 4 a 6 dígitos." });
      }

      const now = Date.now();
      const rl = LOGIN_RATE_MAP.get(reqIp);
      if (rl && rl.until > now) {
        const mins = Math.ceil((rl.until - now) / 60000);
        return resp(429, { ok: false, message: `Demasiados intentos. Espera ${mins} minutos o solicita ayuda por WhatsApp.` });
      }

      const idPhone = normPhone(rawId);
      const idEmail = normEmail(rawId);
      let row = null;
      if (idEmail.includes("@")) {
        row = await db.prepare("SELECT * FROM gaso_client_accounts WHERE LOWER(email) = ?1 AND active = 1").bind(idEmail).first();
      } else if (idPhone.length >= 10) {
        row = await db.prepare("SELECT * FROM gaso_client_accounts WHERE phone = ?1 AND active = 1").bind(idPhone).first();
      }

      const ok = row && row.pin_hash && await verifyClientPin(pin, row.pin_hash);
      if (!ok) {
        const fails = (rl && rl.resetAt > now ? rl.fails : 0) + 1;
        LOGIN_RATE_MAP.set(reqIp, { fails, resetAt: now + WINDOW_MS, until: fails >= MAX_FAILS ? now + WINDOW_MS : 0 });
        return resp(401, { ok: false, message: "Teléfono/correo o NIP incorrecto. Si eres cliente previo y aún no activas tu PIN, solicita tu acceso o regístrate." });
      }
      LOGIN_RATE_MAP.delete(reqIp);

      const tok = await signClientSessionToken(row, context.env.SESSION_SECRET || "");
      return resp(200, { ok: true, authenticated: true, client: sanitizeClientRow(row) }, {
        "Set-Cookie": buildClientCookie(tok, CLIENT_TTL_SEC, isHttps)
      });
    }

    if (action === "register") {
      const name = String(body.name || "").trim().slice(0, 140);
      const phone = normPhone(body.phone || "");
      const email = normEmail(body.email || "").slice(0, 140);
      const pin = String(body.pin || "").replace(/\D/g, "").slice(0, 6);
      const address = String(body.address || body.zone || "").trim().slice(0, 200);
      const rfc = String(body.rfc || "").toUpperCase().replace(/[^A-ZÑ&0-9]/g, "").slice(0, 13);

      if (name.length < 3 || phone.length < 10) {
        return resp(400, { ok: false, message: "Ingresa tu nombre completo (mínimo 3 letras) y teléfono a 10 dígitos." });
      }
      if (pin.length < 4) {
        return resp(400, { ok: false, message: "Elige un NIP numérico de 4 a 6 dígitos para entrar." });
      }

      const dupPhone = await db.prepare("SELECT id FROM gaso_client_accounts WHERE phone = ?1 AND active = 1").bind(phone).first();
      if (dupPhone) {
        return resp(409, { ok: false, message: "Ya existe una cuenta registrada con este teléfono. Inicia sesión con tu NIP." });
      }
      if (email && email.includes("@")) {
        const dupEmail = await db.prepare("SELECT id FROM gaso_client_accounts WHERE LOWER(email) = ?1 AND active = 1").bind(email).first();
        if (dupEmail) {
          return resp(409, { ok: false, message: "Este correo ya está registrado. Inicia sesión con tu NIP." });
        }
      }

      let canonicalName = name.toUpperCase();
      let matchedCrm = null;
      const wantKey = normClientKey(name);
      try {
        const { results } = await db.prepare("SELECT id, name, data FROM gaso_clients").all();
        for (const r of (results || [])) {
          let c = null;
          try { c = JSON.parse(r.data); } catch (e) {}
          if (!c) continue;
          if ((phone && normPhone(c.phone) === phone) || normClientKey(c.name || r.name) === wantKey) {
            matchedCrm = c;
            canonicalName = String(c.name || r.name || canonicalName);
            break;
          }
        }
      } catch (e) {}

      // Si no estaba en gaso_clients (o faltaba el teléfono), buscar coincidencia en obras/cuentas previas (gaso_projects)
      if (!matchedCrm) {
        try {
          const { results: pRows } = await db.prepare("SELECT client_name, data FROM gaso_projects ORDER BY folio_num DESC").all();
          for (const pr of (pRows || [])) {
            let p = null;
            try { p = JSON.parse(pr.data); } catch (e) {}
            const pName = String((p && p.clientName) || pr.client_name || "").trim();
            const pPhone = normPhone((p && p.clientPhone) || "");
            if ((phone && pPhone === phone) || (wantKey && normClientKey(pName) === wantKey)) {
              if (pName) canonicalName = pName.toUpperCase();
              break;
            }
          }
        } catch (e) {}
      }

      const clientKey = normClientKey(canonicalName);
      const accId = "ca-" + Date.now().toString(36) + "-" + randomHex(3);
      const pinHash = await hashClientPin(pin);
      const profileObj = {
        contact: (matchedCrm && matchedCrm.contact) || name,
        phone,
        email: email || (matchedCrm && matchedCrm.email) || "",
        address: address || (matchedCrm && matchedCrm.address) || "",
        rfc: rfc || (matchedCrm && matchedCrm.rfc) || "",
        type: (rfc.length === 12 || (matchedCrm && matchedCrm.type === "moral")) ? "moral" : "fisica",
        regimen: (matchedCrm && matchedCrm.regimen) || "",
        usoCfdi: (matchedCrm && matchedCrm.usoCfdi) || "G03",
        cpFiscal: (matchedCrm && matchedCrm.cpFiscal) || ""
      };

      await db.prepare(
        `INSERT INTO gaso_client_accounts (id, client_key, client_name, phone, email, pin_hash, active, allow_account_charge, profile_json, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, 0, ?7, CURRENT_TIMESTAMP)`
      ).bind(accId, clientKey, canonicalName, phone, profileObj.email, pinHash, JSON.stringify(profileObj)).run();

      const row = await db.prepare("SELECT * FROM gaso_client_accounts WHERE id = ?1").bind(accId).first();
      await syncProfileToCrmClient(db, row, profileObj);

      const tok = await signClientSessionToken(row, context.env.SESSION_SECRET || "");
      return resp(200, { ok: true, authenticated: true, client: sanitizeClientRow(row) }, {
        "Set-Cookie": buildClientCookie(tok, CLIENT_TTL_SEC, isHttps)
      });
    }

    if (action === "activate_from_token") {
      const token = String(body.token || "").trim();
      const linkPin = String(body.linkPin || "").trim();
      const phone = normPhone(body.phone || "");
      const email = normEmail(body.email || "").slice(0, 140);
      const newPin = String(body.newPin || "").replace(/\D/g, "").slice(0, 6);

      if (!token || phone.length < 10 || newPin.length < 4) {
        return resp(400, { ok: false, message: "Ingresa tu teléfono a 10 dígitos y un nuevo NIP de 4 a 6 dígitos." });
      }
      const link = await db.prepare("SELECT * FROM gaso_portal_links WHERE token = ?1 AND active = 1").bind(token).first();
      if (!link) return resp(404, { ok: false, message: "Enlace inválido o revocado." });
      if (link.pin_hash) {
        const cand = await sha256Hex(`${token}:${linkPin}`);
        if (cand !== link.pin_hash) return resp(401, { ok: false, message: "NIP del enlace incorrecto." });
      }

      const existingByKey = await db.prepare("SELECT * FROM gaso_client_accounts WHERE client_key = ?1 AND active = 1").bind(link.client_key).first();
      const dupPhone = await db.prepare("SELECT id FROM gaso_client_accounts WHERE phone = ?1 AND active = 1").bind(phone).first();
      if (dupPhone && (!existingByKey || dupPhone.id !== existingByKey.id)) {
        return resp(409, { ok: false, message: "Ese teléfono ya pertenece a otra cuenta." });
      }

      const pinHash = await hashClientPin(newPin);
      const accId = existingByKey ? existingByKey.id : ("ca-" + Date.now().toString(36) + "-" + randomHex(3));
      let prof = {};
      if (existingByKey) {
        try { prof = JSON.parse(existingByKey.profile_json || "{}") || {}; } catch (e) {}
        prof.phone = phone;
        if (email) prof.email = email;
        await db.prepare(
          "UPDATE gaso_client_accounts SET phone = ?1, email = COALESCE(NULLIF(?2,''), email), pin_hash = ?3, profile_json = ?4, updated_at = CURRENT_TIMESTAMP WHERE id = ?5"
        ).bind(phone, email, pinHash, JSON.stringify(prof), accId).run();
      } else {
        prof = { contact: link.client_name, phone, email, address: "", rfc: "", type: "fisica", regimen: "", usoCfdi: "G03", cpFiscal: "" };
        await db.prepare(
          "INSERT INTO gaso_client_accounts (id, client_key, client_name, phone, email, pin_hash, active, allow_account_charge, profile_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, 0, ?7)"
        ).bind(accId, link.client_key, link.client_name, phone, email, pinHash, JSON.stringify(prof)).run();
      }

      const row = await db.prepare("SELECT * FROM gaso_client_accounts WHERE id = ?1").bind(accId).first();
      await syncProfileToCrmClient(db, row, prof);

      const tok = await signClientSessionToken(row, context.env.SESSION_SECRET || "");
      return resp(200, { ok: true, authenticated: true, client: sanitizeClientRow(row) }, {
        "Set-Cookie": buildClientCookie(tok, CLIENT_TTL_SEC, isHttps)
      });
    }

    if (action === "update_profile") {
      const sess = await getClientSession(context.request, context.env);
      if (!sess) return resp(401, { ok: false, message: "Inicia sesión para actualizar tus datos." });
      const row = await db.prepare("SELECT * FROM gaso_client_accounts WHERE id = ?1 AND active = 1").bind(sess.accountId).first();
      if (!row) return resp(404, { ok: false, message: "Cuenta no encontrada." });

      let prof = {};
      try { prof = JSON.parse(row.profile_json || "{}") || {}; } catch (e) {}
      const phone = body.phone ? normPhone(body.phone) : row.phone;
      const email = body.email !== undefined ? normEmail(body.email).slice(0, 140) : row.email;
      const rfc = body.rfc !== undefined ? String(body.rfc).toUpperCase().replace(/[^A-ZÑ&0-9]/g, "").slice(0, 13) : (prof.rfc || "");
      const nextProf = Object.assign({}, prof, {
        contact: body.contact !== undefined ? String(body.contact).trim().slice(0, 120) : (prof.contact || row.client_name),
        phone,
        email,
        address: body.address !== undefined ? String(body.address).trim().slice(0, 220) : (prof.address || ""),
        rfc,
        type: rfc.length === 12 ? "moral" : (body.type === "moral" ? "moral" : "fisica"),
        regimen: body.regimen !== undefined ? String(body.regimen).trim().slice(0, 20) : (prof.regimen || ""),
        usoCfdi: body.usoCfdi !== undefined ? String(body.usoCfdi).trim().slice(0, 10) : (prof.usoCfdi || "G03"),
        cpFiscal: body.cpFiscal !== undefined ? String(body.cpFiscal).replace(/\D/g, "").slice(0, 5) : (prof.cpFiscal || "")
      });

      await db.prepare(
        "UPDATE gaso_client_accounts SET phone = ?1, email = ?2, profile_json = ?3, updated_at = CURRENT_TIMESTAMP WHERE id = ?4"
      ).bind(phone, email, JSON.stringify(nextProf), row.id).run();

      const updated = await db.prepare("SELECT * FROM gaso_client_accounts WHERE id = ?1").bind(row.id).first();
      await syncProfileToCrmClient(db, updated, nextProf);
      return resp(200, { ok: true, client: sanitizeClientRow(updated) });
    }

    return resp(400, { ok: false, message: "Acción inválida." });
  } catch (e) {
    return resp(500, { ok: false, message: "Error en autenticación de clientes." });
  }
}
