/**
 * Cifrado aislado por cliente (AES-256-GCM + HKDF-SHA256 + AAD) para credenciales
 * compartidas explícitamente desde Caja Fuerte hacia el portal del cliente (cuenta.html).
 *
 * Cada registro en gaso_vault_shares usa una clave derivada única por (SESSION_SECRET, client_key, share_id)
 * y AAD = `${client_key}|${share_id}`, garantizando aislamiento criptográfico entre clientes.
 */

function toB64Url(bytes) {
  let bin = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64Url(str) {
  const b64 = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveClientShareKey(secret, clientKey, shareId) {
  const enc = new TextEncoder();
  const baseSecret = String(secret || "").trim();
  if (!baseSecret) {
    throw new Error("SESSION_SECRET no configurado para cifrado de accesos compartidos.");
  }
  const ikm = await crypto.subtle.importKey(
    "raw",
    enc.encode("gaso-vault-share-v1:" + baseSecret),
    "HKDF",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: enc.encode(String(clientKey || "")),
      info: enc.encode("share:" + String(shareId || ""))
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptVaultSharePayload(secret, clientKey, shareId, payloadObj) {
  const key = await deriveClientShareKey(secret, clientKey, shareId);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const enc = new TextEncoder();
  const aad = enc.encode(`${String(clientKey || "")}|${String(shareId || "")}`);
  const plaintext = enc.encode(JSON.stringify(payloadObj || {}));
  const cipherBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    key,
    plaintext
  );
  return `v1:${toB64Url(iv)}:${toB64Url(new Uint8Array(cipherBuf))}`;
}

export async function decryptVaultSharePayload(secret, clientKey, shareId, encoded) {
  const parts = String(encoded || "").split(":");
  if (parts.length !== 3 || parts[0] !== "v1") {
    throw new Error("Formato de payload cifrado inválido.");
  }
  const key = await deriveClientShareKey(secret, clientKey, shareId);
  const iv = fromB64Url(parts[1]);
  const cipherBytes = fromB64Url(parts[2]);
  const enc = new TextEncoder();
  const aad = enc.encode(`${String(clientKey || "")}|${String(shareId || "")}`);
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    key,
    cipherBytes
  );
  return JSON.parse(new TextDecoder().decode(plainBuf));
}

export async function ensureVaultShareTables(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS gaso_vault_shares (
      id TEXT PRIMARY KEY,
      vault_id TEXT NOT NULL,
      client_key TEXT NOT NULL,
      client_name TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      username TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      port TEXT NOT NULL DEFAULT '',
      p2p TEXT NOT NULL DEFAULT '',
      include_notes INTEGER NOT NULL DEFAULT 0,
      payload_encrypted TEXT NOT NULL,
      expires_at TEXT DEFAULT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      shared_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_viewed_at TEXT DEFAULT NULL,
      view_count INTEGER NOT NULL DEFAULT 0
    )
  `).run().catch(() => {});

  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_vault_shares_client ON gaso_vault_shares (client_key, revoked, expires_at)"
  ).run().catch(() => {});

  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_vault_shares_vault ON gaso_vault_shares (vault_id)"
  ).run().catch(() => {});
}
