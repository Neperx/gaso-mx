import { requireAuth, resp } from "./session.js";
import { normClientKey } from "./client-accounts.js";
import { encryptVaultSharePayload, ensureVaultShareTables } from "./vault-share-crypto.js";

function effectiveOwnerType(row) {
  const raw = String((row && row.owner_type) || "").trim().toLowerCase();
  if (raw === "personal" || raw === "client") return raw;
  if (row && (String(row.client_id || "").trim() || String(row.client_name || "").trim())) {
    return "client";
  }
  return "gaso";
}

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

  // Asegurar tabla gaso_vault, columna owner_type, gaso_settings y gaso_vault_shares
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS gaso_vault (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      owner_type TEXT NOT NULL DEFAULT 'gaso',
      client_id TEXT NOT NULL DEFAULT '',
      client_name TEXT NOT NULL DEFAULT '',
      username TEXT NOT NULL DEFAULT '',
      password_encrypted TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',
      port TEXT NOT NULL DEFAULT '',
      p2p TEXT NOT NULL DEFAULT '',
      notes_encrypted TEXT NOT NULL DEFAULT '',
      extra_creds_encrypted TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run().catch(() => {});

  await db.prepare("ALTER TABLE gaso_vault ADD COLUMN owner_type TEXT NOT NULL DEFAULT 'gaso'").run().catch(() => {});
  await db.prepare("ALTER TABLE gaso_vault ADD COLUMN extra_creds_encrypted TEXT NOT NULL DEFAULT ''").run().catch(() => {});

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS gaso_settings (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run().catch(() => {});

  await ensureVaultShareTables(db);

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

      const [vaultRes, shareRes] = await Promise.all([
        db.prepare("SELECT * FROM gaso_vault ORDER BY updated_at DESC").all(),
        db.prepare(`
          SELECT id, vault_id, client_key, client_name, include_notes, expires_at, revoked, shared_by, created_at, updated_at, last_viewed_at, view_count
          FROM gaso_vault_shares
          WHERE revoked = 0
          ORDER BY updated_at DESC
        `).all().catch(() => ({ results: [] }))
      ]);

      const sharesByVault = new Map();
      const nowMs = Date.now();
      for (const s of (shareRes.results || [])) {
        if (!sharesByVault.has(s.vault_id)) {
          const expMs = s.expires_at ? Date.parse(s.expires_at) : NaN;
          const isExpired = Number.isFinite(expMs) && expMs <= nowMs;
          sharesByVault.set(s.vault_id, {
            id: s.id,
            client_key: s.client_key,
            client_name: s.client_name,
            include_notes: !!s.include_notes,
            expires_at: s.expires_at || null,
            created_at: s.created_at,
            updated_at: s.updated_at,
            last_viewed_at: s.last_viewed_at || null,
            view_count: Number(s.view_count) || 0,
            expired: isExpired
          });
        }
      }

      const items = (vaultRes.results || []).map((row) => ({
        ...row,
        owner_type: effectiveOwnerType(row),
        share: sharesByVault.get(row.id) || null
      }));

      return resp(200, { ok: true, items });
    } catch (e) {
      return resp(500, { ok: false, message: "Error al leer bóveda: " + e.message });
    }
  }

  // POST: Crear, actualizar, eliminar registros, compartir con cliente o guardar secreto TOTP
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

    // Eliminar registro (+ cascada sobre accesos compartidos)
    if (action === "delete") {
      const id = body.id;
      if (!id) return resp(400, { ok: false, message: "ID requerido para eliminar." });
      try {
        await db.prepare("DELETE FROM gaso_vault_shares WHERE vault_id = ?1").bind(String(id)).run().catch(() => {});
        await db.prepare("DELETE FROM gaso_vault WHERE id = ?1").bind(String(id)).run();
        return resp(200, { ok: true, message: "Registro y accesos compartidos eliminados." });
      } catch (e) {
        return resp(500, { ok: false, message: "Error al eliminar: " + e.message });
      }
    }

    // Compartir explícitamente una credencial de propietario 'client' hacia la tabla aislada gaso_vault_shares
    if (action === "share_save") {
      const vaultId = String(body.vault_id || "").trim();
      const plainPassword = String(body.password || "");
      const plainNotes = String(body.notes || "");
      const extraCreds = Array.isArray(body.extra_creds) ? body.extra_creds.slice(0, 50).map(c => ({
        type: String((c && c.type) || "other").slice(0, 30),
        label: String((c && c.label) || "").slice(0, 120),
        username: String((c && c.username) || "").slice(0, 160),
        password: String((c && c.password) || "").slice(0, 200)
      })) : [];
      const includeNotes = body.include_notes === true;
      const duration = String(body.duration || "24h").trim().toLowerCase();
      const customExpiresAt = String(body.expires_at || "").trim();

      if (!vaultId || !plainPassword) {
        return resp(400, { ok: false, message: "Se requiere el registro y la contraseña descifrada para autorizar el acceso." });
      }

      const row = await db.prepare("SELECT * FROM gaso_vault WHERE id = ?1").bind(vaultId).first();
      if (!row) {
        return resp(404, { ok: false, message: "Credencial no encontrada en Caja Fuerte." });
      }

      const ownerType = effectiveOwnerType(row);
      if (ownerType !== "client" || !String(row.client_name || "").trim()) {
        return resp(403, {
          ok: false,
          message: "Bloqueado por seguridad: las credenciales de GASO o Personales nunca pueden compartirse en el portal de clientes."
        });
      }

      const clientKey = normClientKey(row.client_name);
      if (!clientKey) {
        return resp(400, { ok: false, message: "El cliente asociado no es válido para compartir en el portal." });
      }

      let expiresAtIso = null;
      const nowMs = Date.now();
      if (duration === "permanent") {
        expiresAtIso = null;
      } else if (duration === "1h") {
        expiresAtIso = new Date(nowMs + 1 * 3600 * 1000).toISOString();
      } else if (duration === "24h") {
        expiresAtIso = new Date(nowMs + 24 * 3600 * 1000).toISOString();
      } else if (duration === "7d") {
        expiresAtIso = new Date(nowMs + 7 * 24 * 3600 * 1000).toISOString();
      } else if (duration === "30d") {
        expiresAtIso = new Date(nowMs + 30 * 24 * 3600 * 1000).toISOString();
      } else if (duration === "custom" && customExpiresAt) {
        const parsedMs = Date.parse(customExpiresAt);
        if (!Number.isFinite(parsedMs) || parsedMs <= nowMs + 60000) {
          return resp(400, { ok: false, message: "La fecha de expiración personalizada debe ser futura." });
        }
        expiresAtIso = new Date(parsedMs).toISOString();
      } else {
        expiresAtIso = new Date(nowMs + 24 * 3600 * 1000).toISOString();
      }

      try {
        const shareId = "vs_" + crypto.randomUUID().replace(/-/g, "").slice(0, 18);
        const payloadEnc = await encryptVaultSharePayload(
          env.SESSION_SECRET || "",
          clientKey,
          shareId,
          {
            password: plainPassword,
            extra_creds: extraCreds,
            notes: includeNotes ? plainNotes : ""
          }
        );

        // Limpiar compartición previa de este vault_id antes de crear la nueva con clave/AAD frescos
        await db.prepare("DELETE FROM gaso_vault_shares WHERE vault_id = ?1").bind(vaultId).run();

        await db.prepare(`
          INSERT INTO gaso_vault_shares (
            id, vault_id, client_key, client_name, title, category, username, url, port, p2p,
            include_notes, payload_encrypted, expires_at, revoked, shared_by, created_at, updated_at
          ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
            ?11, ?12, ?13, 0, ?14, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
          )
        `).bind(
          shareId,
          vaultId,
          clientKey,
          String(row.client_name || ""),
          String(row.title || ""),
          String(row.category || "general"),
          String(row.username || ""),
          String(row.url || ""),
          String(row.port || ""),
          String(row.p2p || ""),
          includeNotes ? 1 : 0,
          payloadEnc,
          expiresAtIso,
          String(auth.session.u || auth.session.n || "SUPERADMIN")
        ).run();

        return resp(200, {
          ok: true,
          message: expiresAtIso
            ? "Acceso compartido de forma temporal y cifrada en el portal del cliente."
            : "Acceso compartido de forma permanente y cifrada en el portal del cliente.",
          share: {
            id: shareId,
            client_key: clientKey,
            client_name: String(row.client_name || ""),
            include_notes: includeNotes,
            expires_at: expiresAtIso,
            expired: false,
            view_count: 0,
            last_viewed_at: null
          }
        });
      } catch (e) {
        return resp(500, { ok: false, message: "Error al cifrar y compartir acceso: " + e.message });
      }
    }

    // Revocar inmediatamente un acceso compartido y destruir su texto cifrado
    if (action === "share_revoke") {
      const vaultId = String(body.vault_id || "").trim();
      const shareId = String(body.share_id || "").trim();
      if (!vaultId && !shareId) {
        return resp(400, { ok: false, message: "Se requiere vault_id o share_id para revocar." });
      }
      try {
        if (vaultId) {
          await db.prepare(
            "UPDATE gaso_vault_shares SET revoked = 1, payload_encrypted = '', updated_at = CURRENT_TIMESTAMP WHERE vault_id = ?1"
          ).bind(vaultId).run();
        } else {
          await db.prepare(
            "UPDATE gaso_vault_shares SET revoked = 1, payload_encrypted = '', updated_at = CURRENT_TIMESTAMP WHERE id = ?1"
          ).bind(shareId).run();
        }
        return resp(200, { ok: true, message: "Acceso revocado inmediatamente. El cliente ya no puede ver esta contraseña." });
      } catch (e) {
        return resp(500, { ok: false, message: "Error al revocar acceso: " + e.message });
      }
    }

    // Guardar (insert or update)
    if (action === "save") {
      const item = body.item;
      if (!item || !item.id || !item.title) {
        return resp(400, { ok: false, message: "Datos incompletos (id y title son obligatorios)." });
      }

      const rawOwner = String(item.owner_type || "").trim().toLowerCase();
      const ownerType = (rawOwner === "personal" || rawOwner === "client" || rawOwner === "gaso")
        ? rawOwner
        : (String(item.client_id || "").trim() || String(item.client_name || "").trim() ? "client" : "gaso");
      const safeClientId = ownerType === "client" ? String(item.client_id || "") : "";
      const safeClientName = ownerType === "client" ? String(item.client_name || "") : "";

      try {
        await db.prepare(`
          INSERT INTO gaso_vault (
            id, title, category, owner_type, client_id, client_name, username, password_encrypted, url, port, p2p, notes_encrypted, extra_creds_encrypted, updated_at
          )
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, CURRENT_TIMESTAMP)
          ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            category = excluded.category,
            owner_type = excluded.owner_type,
            client_id = excluded.client_id,
            client_name = excluded.client_name,
            username = excluded.username,
            password_encrypted = excluded.password_encrypted,
            url = excluded.url,
            port = excluded.port,
            p2p = excluded.p2p,
            notes_encrypted = excluded.notes_encrypted,
            extra_creds_encrypted = excluded.extra_creds_encrypted,
            updated_at = CURRENT_TIMESTAMP
        `).bind(
          String(item.id),
          String(item.title || ""),
          String(item.category || "general"),
          ownerType,
          safeClientId,
          safeClientName,
          String(item.username || ""),
          String(item.password_encrypted || ""),
          String(item.url || ""),
          String(item.port || ""),
          String(item.p2p || ""),
          String(item.notes_encrypted || ""),
          String(item.extra_creds_encrypted || "")
        ).run();

        // Si dejó de ser propiedad del cliente, revocar de inmediato cualquier acceso compartido
        if (ownerType !== "client" || !safeClientName) {
          await db.prepare(
            "UPDATE gaso_vault_shares SET revoked = 1, payload_encrypted = '', updated_at = CURRENT_TIMESTAMP WHERE vault_id = ?1 AND revoked = 0"
          ).bind(String(item.id)).run().catch(() => {});
        } else if (body.sync_share && typeof body.sync_share === "object") {
          // Si sigue compartido activamente, re-cifrar y sincronizar cambios
          const activeShare = await db.prepare(
            "SELECT id, include_notes FROM gaso_vault_shares WHERE vault_id = ?1 AND revoked = 0"
          ).bind(String(item.id)).first().catch(() => null);
          if (activeShare) {
            const nextClientKey = normClientKey(safeClientName);
            if (nextClientKey) {
              const incNotes = !!activeShare.include_notes;
              const syncExtra = Array.isArray(body.sync_share.extra_creds) ? body.sync_share.extra_creds.slice(0, 50).map(c => ({
                type: String((c && c.type) || "other").slice(0, 30),
                label: String((c && c.label) || "").slice(0, 120),
                username: String((c && c.username) || "").slice(0, 160),
                password: String((c && c.password) || "").slice(0, 200)
              })) : [];
              const reEnc = await encryptVaultSharePayload(
                env.SESSION_SECRET || "",
                nextClientKey,
                activeShare.id,
                {
                  password: String(body.sync_share.password || ""),
                  extra_creds: syncExtra,
                  notes: incNotes ? String(body.sync_share.notes || "") : ""
                }
              );
              await db.prepare(`
                UPDATE gaso_vault_shares
                SET client_key = ?1, client_name = ?2, title = ?3, category = ?4, username = ?5,
                    url = ?6, port = ?7, p2p = ?8, payload_encrypted = ?9, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?10
              `).bind(
                nextClientKey,
                safeClientName,
                String(item.title || ""),
                String(item.category || "general"),
                String(item.username || ""),
                String(item.url || ""),
                String(item.port || ""),
                String(item.p2p || ""),
                reEnc,
                activeShare.id
              ).run();
            }
          }
        }

        return resp(200, { ok: true, message: "Registro guardado exitosamente." });
      } catch (e) {
        return resp(500, { ok: false, message: "Error al guardar en bóveda: " + e.message });
      }
    }

    return resp(400, { ok: false, message: "Acción no reconocida." });
  }

  return resp(405, { ok: false, message: "Método no permitido." });
}
