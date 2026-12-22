-- 0007_invoices.sql
-- Historial de facturas CFDI 4.0 timbradas vía Facturapi (modo test y live)

CREATE TABLE IF NOT EXISTS gaso_invoices (
  id TEXT PRIMARY KEY,
  facturapi_id TEXT NOT NULL UNIQUE,
  uuid TEXT NOT NULL DEFAULT '',
  series TEXT NOT NULL DEFAULT '',
  folio_number INTEGER NOT NULL DEFAULT 0,
  quote_number TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  client_key TEXT NOT NULL DEFAULT '',
  client_name TEXT NOT NULL DEFAULT '',
  client_rfc TEXT NOT NULL DEFAULT '',
  client_email TEXT NOT NULL DEFAULT '',
  total REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'MXN',
  payment_form TEXT NOT NULL DEFAULT '03',
  payment_method TEXT NOT NULL DEFAULT 'PUE',
  use_cfdi TEXT NOT NULL DEFAULT 'G03',
  status TEXT NOT NULL DEFAULT 'valid',
  cancellation_status TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'test',
  verification_url TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_gaso_invoices_quote ON gaso_invoices (quote_number);
CREATE INDEX IF NOT EXISTS idx_gaso_invoices_client ON gaso_invoices (client_key, created_at);
CREATE INDEX IF NOT EXISTS idx_gaso_invoices_created ON gaso_invoices (created_at);
