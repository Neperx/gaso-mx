-- 0006_vault_shares.sql
-- Aislamiento por cliente para contraseñas compartidas desde Caja Fuerte hacia Mi Cuenta (cuenta.html)
-- y clasificación de propietario (gaso | personal | client) en gaso_vault.

-- Nota: Si la columna owner_type ya existe en producción (auto-migrada por vault-handler.js),
-- omitir la siguiente línea o ejecutar solo el bloque de gaso_vault_shares.
ALTER TABLE gaso_vault ADD COLUMN owner_type TEXT NOT NULL DEFAULT 'gaso';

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
);

CREATE INDEX IF NOT EXISTS idx_vault_shares_client ON gaso_vault_shares (client_key, revoked, expires_at);
CREATE INDEX IF NOT EXISTS idx_vault_shares_vault ON gaso_vault_shares (vault_id);
