import { requireAuth, resp } from "./session.js";

/* ---------- TOTP (RFC 6238): HMAC-SHA1, 30 s, 6 dígitos, ventana ±1 ---------- */

function vaultBase32Decode(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = String(input || "").toUpperCase().replace(/=+$/, "").replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = alphabet.indexOf(clean[i]);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function vaultTimingSafeEqual(a, b) {
  const sa = String(a == null ? "" : a);
  const sb = String(b == null ? "" : b);
  if (!sa.length || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

async function vaultTotpAt(secretBytes, counter) {
  const buf = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) {
    buf[i] = c & 0xff;
    c = Math.floor(c / 256);
  }
  const key = await crypto.subtle.importKey("raw", secretBytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, buf));
  const offset = sig[sig.length - 1] & 0x0f;
  const bin =
    ((sig[offset] & 0x7f) << 24) |
    ((sig[offset + 1] & 0xff) << 16) |
    ((sig[offset + 2] & 0xff) << 8) |
    (sig[offset + 3] & 0xff);
  return String(bin % 1000000).padStart(6, "0");
}

async function vaultVerifyTotp(secretBase32, code) {
  const digits = String(code || "").trim();
  if (!/^\d{6}$/.test(digits)) return false;
  const secretBytes = vaultBase32Decode(secretBase32);
  if (!secretBytes.length) return false;
  const counter = Math.floor(Date.now() / 1000 / 30);
  for (const delta of [-1, 0, 1]) {
    const expected = await vaultTotpAt(secretBytes, counter + delta);
    if (vaultTimingSafeEqual(expected, digits)) return true;
  }
  return false;
}


/**
 * Endpoint para gestión de la Caja Fuerte (Vault).
 * Almacena los registros con los campos sensibles ya cifrados desde el cliente
 * mediante Web Crypto API (AES-GCM-256) con el PIN / Clave Maestra / TOTP del usuario.
 * También gestiona el secreto TOTP de forma persistente en D1 (gaso_settings).
 */
export default async function vaultHandler(request, env) {
  const headers = {};
  request.headers.forEach((v, k) => { headers[k] = v; });

  const auth = await requireAuth({ headers }, env.SESSION_SECRET || "", env);
  if (auth.error) {
    return auth.error;
  }

  // Restricción: solo SUPERADMIN
  if (auth.session.r !== "SUPERADMIN") {
    return resp(403, { ok: false, message: "Acceso exclusivo para Superusuario." });
  }

  const db = env.DB;
  if (!db) {
    return resp(500, { ok: false, message: "Base de datos D1 no vinculada (env.DB falta)." });
  }

  // Asegurar tabla gaso_vault y gaso_settings
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS gaso_vault (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      client_id TEXT NOT NULL DEFAULT '',
      client_name TEXT NOT NULL DEFAULT '',
      username TEXT NOT NULL DEFAULT '',
      password_encrypted TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',
      port TEXT NOT NULL DEFAULT '',
      p2p TEXT NOT NULL DEFAULT '',
      notes_encrypted TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run().catch(() => {});

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS gaso_settings (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run().catch(() => {});

  const method = request.method.toUpperCase();

  // GET: Listar todos los registros y estado del TOTP
  if (method === "GET") {
    try {
      const url = new URL(request.url);
      const action = url.searchParams.get("action");

      // Consultar secreto TOTP configurado en D1
      if (action === "get_totp") {
        const row = await db.prepare("SELECT value FROM gaso_settings WHERE name = 'VAULT_TOTP_SECRET'").first();
        // Nunca se devuelve el secreto en claro una vez configurado.
        return resp(200, { ok: true, hasTotp: !!(row && row.value) });
      }

      const { results } = await db.prepare("SELECT * FROM gaso_vault ORDER BY updated_at DESC").all();
      return resp(200, { ok: true, items: results || [] });
    } catch (e) {
      return resp(500, { ok: false, message: "Error al leer bóveda: " + e.message });
    }
  }

  // POST: Crear, actualizar, eliminar registros o guardar secreto TOTP
  if (method === "POST") {
    let body = {};
    try {
      body = await request.json();
    } catch (e) {
      return resp(400, { ok: false, message: "JSON inválido." });
    }

    const action = body.action || "save";

    // Verificar código TOTP en el servidor (nuevo dispositivo / sin secreto local)
    if (action === "verify_totp") {
      const code = String(body.code || "").trim();
      if (!/^\d{6}$/.test(code)) {
        return resp(400, { ok: false, verified: false, message: "Código TOTP inválido (6 dígitos)." });
      }
      let row = null;
      try {
        row = await db.prepare("SELECT value FROM gaso_settings WHERE name = 'VAULT_TOTP_SECRET'").first();
      } catch (e) {
        return resp(500, { ok: false, message: "Error al leer TOTP: " + e.message });
      }
      if (!row || !row.value) {
        return resp(200, { ok: false, hasTotp: false, message: "TOTP no configurado." });
      }
      const valid = await vaultVerifyTotp(row.value, code);
      if (!valid) {
        return resp(401, { ok: false, verified: false, hasTotp: true, message: "Código TOTP incorrecto." });
      }
      return resp(200, { ok: true, verified: true, hasTotp: true, secret: row.value });
    }

    // Guardar secreto TOTP en D1 de forma permanente (para no perderlo al borrar cookies o cambiar de PC)
    if (action === "save_totp") {
      const secret = String(body.secret || "").trim();
      if (!secret) return resp(400, { ok: false, message: "Secreto TOTP requerido." });
      try {
        await db.prepare(`
          INSERT INTO gaso_settings (name, value, updated_at)
          VALUES ('VAULT_TOTP_SECRET', ?1, CURRENT_TIMESTAMP)
          ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
        `).bind(secret).run();
        return resp(200, { ok: true, message: "Google Authenticator configurado permanentemente en la base de datos." });
      } catch (e) {
        return resp(500, { ok: false, message: "Error al guardar TOTP en DB: " + e.message });
      }
    }

    // Eliminar registro
    if (action === "delete") {
      const id = body.id;
      if (!id) return resp(400, { ok: false, message: "ID requerido para eliminar." });
      try {
        await db.prepare("DELETE FROM gaso_vault WHERE id = ?").bind(id).run();
        return resp(200, { ok: true, message: "Registro eliminado." });
      } catch (e) {
        return resp(500, { ok: false, message: "Error al eliminar: " + e.message });
      }
    }

    // Guardar (insert or update)
    if (action === "save") {
      const item = body.item;
      if (!item || !item.id || !item.title) {
        return resp(400, { ok: false, message: "Datos incompletos (id y title son obligatorios)." });
      }

      try {
        await db.prepare(`
          INSERT INTO gaso_vault (
            id, title, category, client_id, client_name, username, password_encrypted, url, port, p2p, notes_encrypted, updated_at
          )
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, CURRENT_TIMESTAMP)
          ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            category = excluded.category,
            client_id = excluded.client_id,
            client_name = excluded.client_name,
            username = excluded.username,
            password_encrypted = excluded.password_encrypted,
            url = excluded.url,
            port = excluded.port,
            p2p = excluded.p2p,
            notes_encrypted = excluded.notes_encrypted,
            updated_at = CURRENT_TIMESTAMP
        `).bind(
          String(item.id),
          String(item.title || ""),
          String(item.category || "general"),
          String(item.client_id || ""),
          String(item.client_name || ""),
          String(item.username || ""),
          String(item.password_encrypted || ""),
          String(item.url || ""),
          String(item.port || ""),
          String(item.p2p || ""),
          String(item.notes_encrypted || "")
        ).run();

        return resp(200, { ok: true, message: "Registro guardado exitosamente." });
      } catch (e) {
        return resp(500, { ok: false, message: "Error al guardar en bóveda: " + e.message });
      }
    }

    return resp(400, { ok: false, message: "Acción no reconocida." });
  }

  return resp(405, { ok: false, message: "Método no permitido." });
}
