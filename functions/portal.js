import { resp, clientIp } from "../lib/session.js";
import { ensureClientAccountTables, getClientSession, sanitizeClientRow, normClientKey as normalizeClientKey } from "../lib/client-accounts.js";
import { decryptVaultSharePayload, ensureVaultShareTables } from "../lib/vault-share-crypto.js";
import { fetchFacturapiInvoiceFile } from "./facturapi.js";

const pinAttempts = new Map();
const MAX_PIN_FAILS = 5;
const PIN_WINDOW_MS = 15 * 60 * 1000;

const TERMS_VERSION = "2026.1";
const TERMS_DEFAULT_GRACE_DAYS = 5;
const TERMS_MONTHLY_RATE_PCT = 3;

const GASO_PORTAL_TERMS_DOC = {
  title: "Términos y Condiciones Comerciales, Plazos de Pago y Política de Mora",
  subtitle: "GASO Ingeniería (Ing. José Miguel Gamboa Torres · RFC GATM851209T92) · Versión 2026.1",
  clauses: [
    {
      id: "1",
      heading: "1. Independencia de órdenes y prohibición de retención de pagos",
      body: "Cada cotización aprobada, fase, suministro o servicio técnico concluido constituye una obligación de pago independiente. La solicitud de trabajos adicionales, ampliaciones, ajustes posteriores o nuevos requerimientos no autoriza al Cliente a retener, condicionar ni diferir el pago de trabajos ya concluidos o entregados."
    },
    {
      id: "2",
      heading: "2. Plazo máximo de liquidación",
      body: "Salvo convenio expreso por escrito, el pago de equipo se liquida previo a pedido/suministro y el saldo de mano de obra o finiquito deberá cubrirse en una sola exhibición contra entrega o a más tardar dentro de los 5 (cinco) días naturales siguientes a la conclusión del servicio o fecha límite indicada en el estado de cuenta."
    },
    {
      id: "3",
      heading: "3. Política contra abonos parciales no pactados (Art. 2094 CCF)",
      body: "GASO Ingeniería no otorga esquemas de abonos parciales ni pagos diferidos sin convenio escrito previo. Cualquier pago parcial realizado sin convenio expreso se aplicará primero a intereses moratorios devengados y posteriormente a capital, sin suspender la mora sobre el saldo insoluto restante ni reactivar servicios pausados."
    },
    {
      id: "4",
      heading: "4. Interés moratorio pactado (Art. 362 Código de Comercio)",
      body: "Vencida la fecha límite de pago sin liquidación total, el saldo insoluto vencido generará un interés moratorio convencional del 3% (tres por ciento) mensual (36% anual, calculado proporcionalmente por día de atraso a partir del día siguiente al vencimiento), sin cobro simultáneo de comisiones duplicadas por pago tardío."
    },
    {
      id: "5",
      heading: "5. Suspensión automática de servicios y entregas por mora",
      body: "Mientras exista cualquier saldo vencido, GASO Ingeniería suspenderá automáticamente la atención de nuevos requerimientos, soporte técnico, visitas de garantía en sitio, liberación de documentación técnica (Memorias As-Built) y acceso a credenciales administrativas en el portal, reanudándolos una vez liquidado el adeudo total."
    },
    {
      id: "6",
      heading: "6. Validez del consentimiento electrónico (Arts. 89 bis, 90 bis y 93 CCom)",
      body: "Al marcar la casilla de aceptación, ingresar su nombre completo y estampar su firma digital en este portal (gaso-mx.pages.dev/cuenta), el Cliente manifiesta su consentimiento expreso y vinculante mediante Mensaje de Datos, generando un acuse con sello criptográfico SHA-256, fecha, hora e IP de conexión."
    },
    {
      id: "7",
      heading: "7. Jurisdicción y legislación aplicable",
      body: "Para la interpretación y cumplimiento de las presentes condiciones, las partes se someten a las leyes mercantiles y civiles aplicables en México y a la jurisdicción de los tribunales competentes de Puebla, Puebla, renunciando a cualquier otro fuero que pudiera corresponderles."
    }
  ]
};

function computeProjectMoraInfo(p) {
  const balance = Number(p && p.balanceAmount) || 0;
  const status = String((p && p.status) || "");
  const dueDate = String((p && p.dueDate) || "").trim();
  const moraExempt = !!(p && p.moraExempt);
  const ratePct = (p && p.moraRateMonthly !== undefined && p.moraRateMonthly !== null && p.moraRateMonthly !== "")
    ? Math.max(0, Math.min(5, Number(p.moraRateMonthly) || 0))
    : TERMS_MONTHLY_RATE_PCT;

  if (moraExempt || status === "Corte Cerrado" || status === "Cancelado" || balance <= 0.01 || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
    return {
      dueDate,
      moraExempt,
      monthlyRatePct: ratePct,
      overdueDays: 0,
      isOverdue: false,
      accruedMora: 0,
      totalWithMora: Math.round(balance * 100) / 100
    };
  }
  const todayYmd = getMexicoCityTodayYmd();
  const dueMs = Date.parse(dueDate + "T00:00:00Z");
  const todMs = Date.parse(todayYmd + "T00:00:00Z");
  const diffDays = (Number.isFinite(dueMs) && Number.isFinite(todMs)) ? Math.round((todMs - dueMs) / 86400000) : 0;
  if (diffDays <= 0) {
    return {
      dueDate,
      moraExempt: false,
      monthlyRatePct: ratePct,
      overdueDays: 0,
      daysUntilDue: Math.abs(diffDays),
      isOverdue: false,
      accruedMora: 0,
      totalWithMora: Math.round(balance * 100) / 100
    };
  }
  const dailyRate = (ratePct / 100) / 30;
  const accruedMora = Math.round(balance * dailyRate * diffDays * 100) / 100;
  return {
    dueDate,
    moraExempt: false,
    monthlyRatePct: ratePct,
    overdueDays: diffDays,
    daysUntilDue: 0,
    isOverdue: true,
    accruedMora,
    totalWithMora: Math.round((balance + accruedMora) * 100) / 100
  };
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(str)));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function constantTimeEqHex(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function sanitizeProjectForClient(p) {
  if (!p || p.status === "Cancelado") return null;
  const moraInfo = computeProjectMoraInfo(p);
  const items = (Array.isArray(p.items) ? p.items : []).map((it, idx) => ({
    n: idx + 1,
    title: String(it.title || ""),
    desc: String(it.desc || ""),
    qty: Number(it.qty) || 0,
    unit: String(it.unit || "Serv."),
    unitPrice: Number(it.unitPrice) || 0,
    total: Number(it.total) || ((Number(it.qty) || 0) * (Number(it.unitPrice) || 0))
  }));
  const payments = (Array.isArray(p.payments) ? p.payments : []).map((pay) => ({
    date: String(pay.date || ""),
    concept: String(pay.concept || "Abono"),
    amount: Number(pay.amount) || 0
  }));
  return {
    id: String(p.id || ""),
    folioNum: parseInt(p.folioNum, 10) || 0,
    folioCode: String(p.folioCode || ""),
    refCotFolio: String(p.refCotFolio || ""),
    source: String(p.source || ""),
    date: String(p.date || ""),
    dueDate: moraInfo.dueDate,
    moraInfo,
    clientName: String(p.clientName || ""),
    concept: String(p.concept || ""),
    status: String(p.status || ""),
    prevFolioRef: p.prevFolioRef ? parseInt(p.prevFolioRef, 10) : null,
    prevBalanceAmount: Number(p.prevBalanceAmount) || 0,
    closedToFolio: p.closedToFolio ? parseInt(p.closedToFolio, 10) : null,
    carriedOverBalance: Number(p.carriedOverBalance) || 0,
    useIva: !!p.useIva,
    useResico: !!p.useResico,
    isRecurring: !!p.isRecurring,
    recurringPeriod: String(p.recurringPeriod || ""),
    subtotalAmount: Number(p.subtotalAmount) || 0,
    ivaAmount: Number(p.ivaAmount) || 0,
    resicoAmount: Number(p.resicoAmount) || 0,
    discountAmount: Number(p.discountAmount) || 0,
    discountReason: String(p.discountReason || ""),
    totalAmount: Number(p.totalAmount) || 0,
    paidAmount: Number(p.paidAmount) || 0,
    balanceAmount: Number(p.balanceAmount) || 0,
    mercadopagoUrl: String(p.mercadopagoUrl || ""),
    clientApproval: p.clientApproval && typeof p.clientApproval === "object"
      ? {
          approvedAt: String(p.clientApproval.approvedAt || ""),
          signerName: String(p.clientApproval.signerName || ""),
          comment: String(p.clientApproval.comment || ""),
          signatureDataUrl: String(p.clientApproval.signatureDataUrl || "")
        }
      : null,
    deliveryFeedback: p.deliveryFeedback && typeof p.deliveryFeedback === "object"
      ? {
          rating: Number(p.deliveryFeedback.rating) || 0,
          comment: String(p.deliveryFeedback.comment || ""),
          ratedAt: String(p.deliveryFeedback.ratedAt || "")
        }
      : null,
    deliveryHandover: p.deliveryHandover && typeof p.deliveryHandover === "object"
      ? {
          signedAt: String(p.deliveryHandover.signedAt || ""),
          signerName: String(p.deliveryHandover.signerName || ""),
          comment: String(p.deliveryHandover.comment || ""),
          signatureDataUrl: String(p.deliveryHandover.signatureDataUrl || ""),
          nextMaintenanceDate: String(p.deliveryHandover.nextMaintenanceDate || "")
        }
      : null,
    engineeringSummary: (p.engineeringPack && typeof p.engineeringPack === "object" && !moraInfo.isOverdue)
      ? {
          worldW: Number(p.engineeringPack.worldW) || 0,
          worldH: Number(p.engineeringPack.worldH) || 0,
          ceilH: Number(p.engineeringPack.ceilH) || 0,
          updatedAt: String(p.engineeringPack.asBuiltUpdatedAt || p.engineeringPack.updatedAt || ""),
          isAsBuilt: !!p.engineeringPack.asBuiltUpdatedAt,
          utpTotalCeil: Number(p.engineeringPack.bom && p.engineeringPack.bom.utpTotalCeil) || 0,
          conduitTubes3m: Number(p.engineeringPack.bom && p.engineeringPack.bom.conduitTubes3m) || 0,
          elecWire3M: Number(p.engineeringPack.bom && p.engineeringPack.bom.elecWire3M) || 0,
          dataCount: Number(p.engineeringPack.bom && p.engineeringPack.bom.dataCount) || 0,
          elecCount: Number(p.engineeringPack.bom && p.engineeringPack.bom.elecCount) || 0,
          memoryTechParagraph: String((p.engineeringPack.aiAudit && p.engineeringPack.aiAudit.result && p.engineeringPack.aiAudit.result.memoryTechParagraph) || "").slice(0, 800),
          assets: (Array.isArray(p.engineeringPack.nodes) ? p.engineeringPack.nodes : [])
            .filter((n) => n && (n.label || n.model || n.serial || n.ip || n.portOrBreaker))
            .slice(0, 40)
            .map((n) => ({
              label: String(n.label || ""),
              type: String(n.type || ""),
              model: String(n.model || ""),
              serial: String(n.serial || ""),
              ip: String(n.ip || ""),
              portOrBreaker: String(n.portOrBreaker || ""),
              z: Number(n.z) || 0
            }))
        }
      : null,
    evidences: (Array.isArray(p.evidences) ? p.evidences : [])
      .filter((ev) => ev && ev.visibleToClient && typeof ev.dataUrl === "string" && ev.dataUrl.startsWith("data:image/"))
      .slice(0, 12)
      .map((ev) => ({
        date: String(ev.date || ""),
        stage: String(ev.stage || "Avance"),
        caption: String(ev.caption || ""),
        dataUrl: ev.dataUrl
      })),
    tasks: (Array.isArray(p.tasks) ? p.tasks : [])
      .filter((t) => t && t.title)
      .slice(0, 30)
      .map((t) => ({
        title: String(t.title || ""),
        done: !!t.done
      })),
    reportedPayments: (Array.isArray(p.reportedPayments) ? p.reportedPayments : [])
      .slice(-10)
      .map((rp) => ({
        id: String(rp.id || ""),
        date: String(rp.date || ""),
        amount: Number(rp.amount) || 0,
        method: String(rp.method || "Transferencia"),
        reference: String(rp.reference || ""),
        status: String(rp.status || "pending")
      })),
    items,
    payments
  };
}

function getMexicoCityTodayYmd() {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Mexico_City",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(new Date());
  } catch (e) {
    return new Date(Date.now() - 6 * 3600 * 1000).toISOString().slice(0, 10);
  }
}

function resolveQuoteExpiryInfo(q) {
  const todayYmd = getMexicoCityTodayYmd();
  const rawStatus = String((q && q.status) || "sent").trim().toLowerCase();
  let effectiveExpiryDate = String((q && q.expiryDate) || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveExpiryDate)) {
    const rawDate = String((q && q.date) || "").trim();
    const vDays = parseInt(q && q.validityDays, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate) && Number.isFinite(vDays) && vDays > 0) {
      const baseMs = Date.parse(rawDate + "T00:00:00Z");
      if (Number.isFinite(baseMs)) {
        effectiveExpiryDate = new Date(baseMs + vDays * 86400000).toISOString().slice(0, 10);
      }
    } else {
      effectiveExpiryDate = "";
    }
  }
  let daysRemaining = null;
  if (effectiveExpiryDate) {
    const expMs = Date.parse(effectiveExpiryDate + "T00:00:00Z");
    const todMs = Date.parse(todayYmd + "T00:00:00Z");
    if (Number.isFinite(expMs) && Number.isFinite(todMs)) {
      daysRemaining = Math.round((expMs - todMs) / 86400000);
    }
  }
  const isFinalApproved = rawStatus === "approved" || rawStatus === "sales_note" || !!(q && q.clientApproval && q.clientApproval.approvedAt);
  const isExpired = !isFinalApproved && rawStatus === "sent" && daysRemaining !== null && daysRemaining < 0;
  return { todayYmd, effectiveExpiryDate, daysRemaining, isExpired, isFinalApproved, status: rawStatus };
}

function sanitizeQuoteForClient(q) {
  if (!q) return null;
  const status = String(q.status || "sent").trim().toLowerCase();
  if (status === "cancelled" || status === "draft") return null;
  const exp = resolveQuoteExpiryInfo(q);
  const phases = (Array.isArray(q.phases) ? q.phases : [])
    .filter((ph) => ph && String(ph.id || "").trim())
    .map((ph, idx) => ({
      id: String(ph.id || `F${idx + 1}`).trim().slice(0, 16),
      num: Number(ph.num) || (idx + 1),
      title: String(ph.title || `Fase ${idx + 1}`).trim().slice(0, 80),
      color: /^#[0-9a-fA-F]{6}$/.test(String(ph.color || "").trim()) ? String(ph.color).trim() : "#059669"
    }));
  const items = (Array.isArray(q.items) ? q.items : []).map((it, idx) => ({
    n: idx + 1,
    concept: String(it.concept || it.title || `Concepto ${idx + 1}`),
    description: String(it.description || ""),
    quantity: Number(it.quantity) || 1,
    unit: String(it.unit || "Pza"),
    price: Number(it.price) || 0,
    total: Number(it.total) || ((Number(it.quantity) || 1) * (Number(it.price) || 0)),
    phaseId: String(it.phaseId || "").trim(),
    itemCategory: String(it.itemCategory || "EQUIPO"),
    applyIva: it.applyIva !== false
  }));
  const qSt = (q.settings && typeof q.settings === "object") ? q.settings : {};
  return {
    number: String(q.number || ""),
    refCotFolio: String(q.refCotFolio || ""),
    date: String(q.date || ""),
    expiryDate: exp.effectiveExpiryDate,
    validityDays: Number(q.validityDays) || 0,
    daysRemaining: exp.daysRemaining,
    isExpired: exp.isExpired,
    effectiveStatus: exp.isExpired ? "expired" : status,
    status,
    currency: String(q.currency || "MXN"),
    billingWithInvoice: q.billingWithInvoice !== false,
    taxRate: (qSt.taxRate !== undefined && qSt.taxRate !== "") ? (Number(qSt.taxRate) || 0) : 16,
    discountPct: (qSt.discountPct !== undefined && qSt.discountPct !== "") ? (Number(qSt.discountPct) || 0) : (Number(q.discountPct) || 0),
    subtotalAmount: Number(q.subtotalAmount) || 0,
    ivaAmount: Number(q.ivaAmount) || 0,
    resicoAmount: Number(q.resicoAmount) || 0,
    totalAmount: Number(q.totalAmount) || 0,
    linkedProjectId: String(q.linkedProjectId || ""),
    phases,
    clientApproval: q.clientApproval && typeof q.clientApproval === "object"
      ? {
          approvedAt: String(q.clientApproval.approvedAt || ""),
          signerName: String(q.clientApproval.signerName || ""),
          approvedScope: String(q.clientApproval.approvedScope || "all"),
          approvedPhaseIds: Array.isArray(q.clientApproval.approvedPhaseIds) ? q.clientApproval.approvedPhaseIds.map((x) => String(x || "")).filter(Boolean) : [],
          approvedAmount: Number(q.clientApproval.approvedAmount) || 0
        }
      : null,
    items
  };
}

async function loadClientQuotes(db, clientKey) {
  const { results } = await db.prepare("SELECT status, data FROM gaso_quotes ORDER BY quote_date DESC, updated_at DESC").all().catch(() => ({ results: [] }));
  const list = [];
  for (const row of (results || [])) {
    try {
      const q = JSON.parse(row.data);
      if (q && !q.status && row.status) q.status = String(row.status);
      const qKey = normalizeClientKey(q && q.client && q.client.name);
      if (qKey === clientKey) {
        const clean = sanitizeQuoteForClient(q);
        if (clean) list.push(clean);
      }
    } catch (e) {}
  }
  return list;
}

async function loadClientVaultShares(db, clientKey, hasStrongAuth) {
  if (!hasStrongAuth || !clientKey) return [];
  try {
    await ensureVaultShareTables(db);
    const { results } = await db.prepare(`
      SELECT id, title, category, username, url, port, p2p, include_notes, expires_at, created_at, last_viewed_at, view_count
      FROM gaso_vault_shares
      WHERE client_key = ?1 AND revoked = 0
      ORDER BY created_at DESC
    `).bind(clientKey).all();
    const nowMs = Date.now();
    return (results || []).filter((s) => {
      if (!s.expires_at) return true;
      const expMs = Date.parse(s.expires_at);
      return !Number.isFinite(expMs) || expMs > nowMs;
    }).map((s) => ({
      id: String(s.id || ""),
      title: String(s.title || ""),
      category: String(s.category || "general"),
      username: String(s.username || ""),
      url: String(s.url || ""),
      port: String(s.port || ""),
      p2p: String(s.p2p || ""),
      includeNotes: !!s.include_notes,
      expiresAt: s.expires_at || null,
      createdAt: s.created_at || null,
      lastViewedAt: s.last_viewed_at || null,
      viewCount: Number(s.view_count) || 0
    }));
  } catch (e) {
    return [];
  }
}

async function loadClientInvoices(db, clientKey, env) {
  if (!clientKey) return [];
  try {
    const isLiveEnv = String((env && env.FACTURAPI_API_KEY) || "").trim().startsWith("sk_live_");
    const expectedMode = isLiveEnv ? "live" : "test";
    const { results } = await db.prepare(`
      SELECT id, facturapi_id, uuid, series, folio_number, quote_number, client_name, client_rfc,
             total, currency, payment_form, payment_method, use_cfdi, status, mode, created_at
      FROM gaso_invoices
      WHERE client_key = ?1 AND status != 'draft' AND mode = ?2
      ORDER BY created_at DESC
      LIMIT 100
    `).bind(clientKey, expectedMode).all();
    return (results || []).map((inv) => ({
      id: String(inv.id || ""),
      uuid: String(inv.uuid || ""),
      series: String(inv.series || ""),
      folioNumber: Number(inv.folio_number) || 0,
      quoteNumber: String(inv.quote_number || ""),
      clientName: String(inv.client_name || ""),
      clientRfc: String(inv.client_rfc || ""),
      total: Number(inv.total) || 0,
      currency: String(inv.currency || "MXN"),
      paymentForm: String(inv.payment_form || "03"),
      paymentMethod: String(inv.payment_method || "PUE"),
      useCfdi: String(inv.use_cfdi || "G03"),
      status: String(inv.status || "valid"),
      mode: String(inv.mode || "test"),
      createdAt: String(inv.created_at || "")
    }));
  } catch (e) {
    return [];
  }
}

async function loadClientAccountSafe(db, clientKey) {
  try {
    await ensureClientAccountTables(db);
    const row = await db.prepare("SELECT * FROM gaso_client_accounts WHERE client_key = ?1 AND active = 1").bind(clientKey).first();
    return sanitizeClientRow(row);
  } catch (e) {
    return null;
  }
}

async function ensurePortalTables(db) {
  await db.batch([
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
    db.prepare(`CREATE TABLE IF NOT EXISTS gaso_client_terms_acceptances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_key TEXT NOT NULL,
      client_name TEXT NOT NULL DEFAULT '',
      terms_version TEXT NOT NULL,
      terms_hash TEXT NOT NULL,
      signer_name TEXT NOT NULL,
      signature_data_url TEXT NOT NULL DEFAULT '',
      accepted_at TEXT NOT NULL,
      ip_address TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      cf_country TEXT NOT NULL DEFAULT '',
      receipt_hash TEXT NOT NULL,
      auth_mode TEXT NOT NULL DEFAULT 'session'
    )`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_gaso_terms_client_ver ON gaso_client_terms_acceptances (client_key, terms_version)`)
  ]);
}

async function getCanonicalTermsHash() {
  const canonical = `${TERMS_VERSION}|${GASO_PORTAL_TERMS_DOC.title}|${GASO_PORTAL_TERMS_DOC.clauses.map(c => c.id + ':' + c.body).join('|')}`;
  return sha256Hex(canonical);
}

async function getClientTermsAcceptance(db, clientKey) {
  if (!clientKey) return null;
  const row = await db.prepare(
    `SELECT terms_version, terms_hash, signer_name, accepted_at, receipt_hash, auth_mode
     FROM gaso_client_terms_acceptances
     WHERE client_key = ?1 AND terms_version = ?2
     ORDER BY id DESC LIMIT 1`
  ).bind(clientKey, TERMS_VERSION).first().catch(() => null);
  if (!row) return null;
  return {
    version: String(row.terms_version || TERMS_VERSION),
    termsHash: String(row.terms_hash || ""),
    signerName: String(row.signer_name || ""),
    acceptedAt: String(row.accepted_at || ""),
    receiptHash: String(row.receipt_hash || ""),
    authMode: String(row.auth_mode || "session")
  };
}

async function buildTermsGatePayload(clientName, mode) {
  const textHash = await getCanonicalTermsHash();
  return {
    ok: true,
    locked: true,
    requiresPin: false,
    requiresTermsAcceptance: true,
    mode: mode || "session",
    clientName: String(clientName || "Cliente"),
    terms: {
      version: TERMS_VERSION,
      title: GASO_PORTAL_TERMS_DOC.title,
      subtitle: GASO_PORTAL_TERMS_DOC.subtitle,
      graceDays: TERMS_DEFAULT_GRACE_DAYS,
      monthlyRatePct: TERMS_MONTHLY_RATE_PCT,
      textHash,
      clauses: GASO_PORTAL_TERMS_DOC.clauses
    }
  };
}

function computeAccountStanding(projects) {
  const list = Array.isArray(projects) ? projects : [];
  let overdueCount = 0;
  let overduePrincipal = 0;
  let overdueMora = 0;
  let maxOverdueDays = 0;
  for (const p of list) {
    if (p && p.moraInfo && p.moraInfo.isOverdue) {
      overdueCount++;
      overduePrincipal += Number(p.balanceAmount) || 0;
      overdueMora += Number(p.moraInfo.accruedMora) || 0;
      if (p.moraInfo.overdueDays > maxOverdueDays) maxOverdueDays = p.moraInfo.overdueDays;
    }
  }
  overduePrincipal = Math.round(overduePrincipal * 100) / 100;
  overdueMora = Math.round(overdueMora * 100) / 100;
  return {
    hasOverdueBalance: overdueCount > 0,
    overdueCount,
    maxOverdueDays,
    overduePrincipal,
    overdueMora,
    overdueTotal: Math.round((overduePrincipal + overdueMora) * 100) / 100,
    monthlyRatePct: TERMS_MONTHLY_RATE_PCT,
    graceDays: TERMS_DEFAULT_GRACE_DAYS
  };
}

async function loadClientProjects(db, clientKey) {
  const { results } = await db
    .prepare("SELECT data FROM gaso_projects WHERE LOWER(TRIM(client_name)) = ?1 ORDER BY folio_num DESC")
    .bind(clientKey)
    .all();

  const list = [];
  for (const row of (results || [])) {
    try {
      const parsed = JSON.parse(row.data);
      const clean = sanitizeProjectForClient(parsed);
      if (clean) list.push(clean);
    } catch (e) {}
  }
  // Si el nombre en JSON tenía múltiples espacios internos, validar normalizado
  if (!list.length) {
    const { results: allRows } = await db.prepare("SELECT data FROM gaso_projects ORDER BY folio_num DESC").all();
    for (const row of (allRows || [])) {
      try {
        const parsed = JSON.parse(row.data);
        if (normalizeClientKey(parsed && parsed.clientName) === clientKey) {
          const clean = sanitizeProjectForClient(parsed);
          if (clean) list.push(clean);
        }
      } catch (e) {}
    }
  }
  return list;
}

async function lookupToken(db, token) {
  if (!token || token.length < 16) return null;
  const { results } = await db
    .prepare("SELECT token, client_key, client_name, pin_hash, active, expires_at FROM gaso_portal_links WHERE token = ?1")
    .bind(token)
    .all();
  if (!results || !results.length) return null;
  const link = results[0];
  if (Number(link.active) !== 1) return null;
  if (Number(link.expires_at) > 0 && Date.now() > Number(link.expires_at)) return null;
  return link;
}

export async function onRequestGet(context) {
  try {
    const db = context.env.DB;
    if (!db) return resp(500, { ok: false, message: "Base de datos no disponible." });
    await ensurePortalTables(db);

    const url = new URL(context.request.url);
    const token = (url.searchParams.get("t") || "").trim();
    const sess = await getClientSession(context.request, context.env);

    if (!token) {
      if (!sess) {
        return resp(401, { ok: false, requiresAuth: true, message: "Inicia sesión en tu cuenta o abre tu enlace único." });
      }
      const existingTerms = await getClientTermsAcceptance(db, sess.clientKey);
      if (!existingTerms) {
        const gatePayload = await buildTermsGatePayload(sess.clientName, "session");
        return resp(200, gatePayload);
      }
      const [projects, quotes, client, vaultShares, invoices] = await Promise.all([
        loadClientProjects(db, sess.clientKey),
        loadClientQuotes(db, sess.clientKey),
        loadClientAccountSafe(db, sess.clientKey),
        loadClientVaultShares(db, sess.clientKey, true),
        loadClientInvoices(db, sess.clientKey, context.env)
      ]);
      const accountStanding = computeAccountStanding(projects);
      return resp(200, {
        ok: true,
        locked: false,
        requiresPin: false,
        mode: "session",
        clientName: (client && client.name) || sess.clientName,
        client,
        projects,
        quotes,
        vaultShares: accountStanding.hasOverdueBalance ? [] : vaultShares,
        vaultLockedByOverdue: accountStanding.hasOverdueBalance && vaultShares.length > 0,
        invoices,
        termsAcceptance: existingTerms,
        accountStanding
      });
    }

    const link = await lookupToken(db, token);
    if (!link) {
      return resp(404, { ok: false, message: "Este enlace no es válido, ha expirado o fue revocado por GASO Ingeniería." });
    }

    const hasMatchingSession = !!(sess && sess.clientKey === link.client_key);
    const requiresPin = !!(link.pin_hash && link.pin_hash.length > 0) && !hasMatchingSession;
    if (requiresPin) {
      return resp(200, {
        ok: true,
        locked: true,
        requiresPin: true,
        mode: "token",
        clientName: link.client_name
      });
    }

    const existingTokenTerms = await getClientTermsAcceptance(db, link.client_key);
    if (!existingTokenTerms) {
      const gatePayload = await buildTermsGatePayload(link.client_name, hasMatchingSession ? "session" : "token");
      return resp(200, gatePayload);
    }

    // Enlaces abiertos sin NIP nunca exponen contraseñas compartidas (solo sesión Mi Cuenta o enlace con NIP verificado)
    const [projects, quotes, client, vaultShares, invoices] = await Promise.all([
      loadClientProjects(db, link.client_key),
      loadClientQuotes(db, link.client_key),
      loadClientAccountSafe(db, link.client_key),
      loadClientVaultShares(db, link.client_key, hasMatchingSession),
      loadClientInvoices(db, link.client_key, context.env)
    ]);
    const accountStanding = computeAccountStanding(projects);
    return resp(200, {
      ok: true,
      locked: false,
      requiresPin: false,
      mode: hasMatchingSession ? "session" : "token",
      clientName: link.client_name,
      client,
      projects,
      quotes,
      vaultShares: accountStanding.hasOverdueBalance ? [] : vaultShares,
      vaultLockedByOverdue: accountStanding.hasOverdueBalance && vaultShares.length > 0,
      invoices,
      termsAcceptance: existingTokenTerms,
      accountStanding
    });
  } catch (e) {
    return resp(500, { ok: false, message: "Error al consultar estado de cuenta." });
  }
}

export async function onRequestPost(context) {
  try {
    const db = context.env.DB;
    if (!db) return resp(500, { ok: false, message: "Base de datos no disponible." });
    await ensurePortalTables(db);

    let body = {};
    try { body = await context.request.json(); } catch (e) { return resp(400, { ok: false, message: "Solicitud inválida." }); }

    const token = String(body.token || "").trim();
    const pin = String(body.pin || "").trim();
    const action = String(body.action || "view").trim();
    const sess = await getClientSession(context.request, context.env);

    const headers = {};
    context.request.headers.forEach((v, k) => { headers[k] = v; });
    const reqIp = clientIp({ headers });

    let authKey = "";
    let authName = "";
    let authMode = "token";
    let hasStrongAuth = false;

    if (token) {
      const link = await lookupToken(db, token);
      if (!link) {
        return resp(404, { ok: false, message: "Este enlace no es válido, ha expirado o fue revocado." });
      }
      const hasMatchingSession = !!(sess && sess.clientKey === link.client_key);
      const linkHasPin = !!(link.pin_hash && link.pin_hash.length > 0);
      if (linkHasPin && !hasMatchingSession) {
        const rlKey = reqIp + ":" + token.slice(0, 12);
        const now = Date.now();
        const rec = pinAttempts.get(rlKey);
        if (rec && rec.until > now) {
          const mins = Math.ceil((rec.until - now) / 60000);
          return resp(429, { ok: false, message: `Demasiados intentos fallidos. Espera ${mins} minutos o solicita un nuevo enlace.` });
        }

        const candidateHash = await sha256Hex(`${token}:${pin}`);
        const ok = await constantTimeEqHex(candidateHash, link.pin_hash);
        if (!ok) {
          const fails = (rec && rec.resetAt > now ? rec.fails : 0) + 1;
          const left = Math.max(0, MAX_PIN_FAILS - fails);
          pinAttempts.set(rlKey, {
            fails,
            resetAt: now + PIN_WINDOW_MS,
            until: fails >= MAX_PIN_FAILS ? now + PIN_WINDOW_MS : 0
          });
          return resp(401, {
            ok: false,
            message: left > 0 ? `NIP incorrecto. Te quedan ${left} intentos.` : "Demasiados intentos fallidos. Acceso bloqueado 15 minutos."
          });
        }
        pinAttempts.delete(rlKey);
      }
      authKey = link.client_key;
      authName = link.client_name;
      authMode = hasMatchingSession ? "session" : "token";
      hasStrongAuth = hasMatchingSession || linkHasPin;
    } else if (sess) {
      authKey = sess.clientKey;
      authName = sess.clientName;
      authMode = "session";
      hasStrongAuth = true;
    } else {
      return resp(401, { ok: false, requiresAuth: true, message: "Sesión requerida." });
    }

    const loadAllForAuth = async () => {
      const [projects, quotes, client, vaultShares, invoices, termsAcceptance] = await Promise.all([
        loadClientProjects(db, authKey),
        loadClientQuotes(db, authKey),
        loadClientAccountSafe(db, authKey),
        loadClientVaultShares(db, authKey, hasStrongAuth),
        loadClientInvoices(db, authKey, context.env),
        getClientTermsAcceptance(db, authKey)
      ]);
      const accountStanding = computeAccountStanding(projects);
      return {
        projects,
        quotes,
        client,
        vaultShares: accountStanding.hasOverdueBalance ? [] : vaultShares,
        vaultLockedByOverdue: accountStanding.hasOverdueBalance && vaultShares.length > 0,
        invoices,
        termsAcceptance,
        accountStanding,
        mode: authMode,
        clientName: (client && client.name) || authName
      };
    };

    if (action === "accept_terms") {
      const acceptedCheckbox = body.accepted === true;
      const signerName = String(body.signerName || "").trim().slice(0, 120);
      const rawSig = typeof body.signatureDataUrl === "string" ? body.signatureDataUrl.trim() : "";
      const signatureDataUrl = (rawSig.startsWith("data:image/png;base64,") && rawSig.length <= 120000) ? rawSig : "";
      if (!acceptedCheckbox) {
        return resp(400, { ok: false, message: "Debes marcar la casilla de aceptación de los Términos y Condiciones." });
      }
      if (signerName.length < 3) {
        return resp(400, { ok: false, message: "Escribe tu nombre completo para registrar tu aceptación legal." });
      }
      if (!signatureDataUrl) {
        return resp(400, { ok: false, message: "Dibuja tu firma autógrafa digital para validar el acuse de aceptación." });
      }
      const termsHash = await getCanonicalTermsHash();
      const acceptedAt = new Date().toISOString();
      const userAgent = String(headers["user-agent"] || "").slice(0, 240);
      const cfCountry = String(headers["cf-ipcountry"] || "").slice(0, 16);
      const receiptHash = await sha256Hex(`${authKey}|${TERMS_VERSION}|${termsHash}|${signerName}|${acceptedAt}|${reqIp}`);
      await db.prepare(
        `INSERT INTO gaso_client_terms_acceptances
          (client_key, client_name, terms_version, terms_hash, signer_name, signature_data_url, accepted_at, ip_address, user_agent, cf_country, receipt_hash, auth_mode)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`
      ).bind(
        authKey,
        authName || signerName,
        TERMS_VERSION,
        termsHash,
        signerName,
        signatureDataUrl,
        acceptedAt,
        reqIp,
        userAgent,
        cfCountry,
        receiptHash,
        authMode
      ).run();

      const pack = await loadAllForAuth();
      return resp(200, Object.assign({ ok: true, termsAccepted: true, locked: false }, pack));
    }

    // Hard Gate en servidor: ninguna acción ni dato del portal se libera sin aceptación vigente de Términos
    const existingTerms = await getClientTermsAcceptance(db, authKey);
    if (!existingTerms) {
      if (action === "view" || !action) {
        const gatePayload = await buildTermsGatePayload(authName, authMode);
        return resp(200, gatePayload);
      }
      return resp(403, {
        ok: false,
        requiresTermsAcceptance: true,
        message: "Debes aceptar los Términos y Condiciones vigentes de GASO Ingeniería antes de realizar esta acción."
      });
    }

    if (action === "download_invoice") {
      const invoiceId = String(body.invoiceId || "").trim();
      const format = String(body.format || "pdf").trim().toLowerCase();
      if (!invoiceId || (format !== "pdf" && format !== "xml")) {
        return resp(400, { ok: false, message: "Parámetros de descarga inválidos." });
      }
      const isLiveEnv = String((context.env && context.env.FACTURAPI_API_KEY) || "").trim().startsWith("sk_live_");
      const expectedMode = isLiveEnv ? "live" : "test";
      const row = await db.prepare(
        "SELECT id, facturapi_id, series, folio_number, mode FROM gaso_invoices WHERE id = ?1 AND client_key = ?2 AND status != 'draft' AND mode = ?3"
      ).bind(invoiceId, authKey, expectedMode).first().catch(() => null);
      if (!row || !row.facturapi_id) {
        return resp(404, { ok: false, message: "Factura no encontrada para tu cuenta." });
      }
      const fRes = await fetchFacturapiInvoiceFile(context.env, row.facturapi_id, format);
      if (!fRes.ok) {
        return resp(fRes.status || 502, { ok: false, message: fRes.message || "No se pudo descargar el comprobante." });
      }
      const folioTag = String((row.series || "") + (row.folio_number || row.id)).replace(/[^a-zA-Z0-9_-]/g, "") || "CFDI";
      return new Response(fRes.bytes, {
        status: 200,
        headers: {
          "Content-Type": format === "pdf" ? "application/pdf" : "application/xml; charset=utf-8",
          "Content-Disposition": `attachment; filename="CFDI_${folioTag}.${format}"`,
          "Cache-Control": "no-store"
        }
      });
    }

    if (action === "reveal_vault_share") {
      if (!hasStrongAuth) {
        return resp(403, { ok: false, message: "Por seguridad, inicia sesión con tu NIP en Mi Cuenta o usa un enlace protegido con NIP para revelar contraseñas." });
      }
      const curProjects = await loadClientProjects(db, authKey);
      const standing = computeAccountStanding(curProjects);
      if (standing.hasOverdueBalance) {
        return resp(402, {
          ok: false,
          overdueBlocked: true,
          message: "Acceso a credenciales pausado temporalmente por saldo vencido. Liquida tu adeudo en una sola exhibición para reactivar accesos y soporte."
        });
      }
      const shareId = String(body.shareId || "").trim();
      if (!shareId) return resp(400, { ok: false, message: "Falta identificar el acceso a revelar." });
      await ensureVaultShareTables(db);
      const row = await db.prepare(
        "SELECT id, client_key, include_notes, payload_encrypted, expires_at, revoked FROM gaso_vault_shares WHERE id = ?1 AND client_key = ?2"
      ).bind(shareId, authKey).first();
      if (!row || Number(row.revoked) === 1 || !row.payload_encrypted) {
        return resp(404, { ok: false, message: "Este acceso fue revocado o ya no está disponible." });
      }
      if (row.expires_at) {
        const expMs = Date.parse(row.expires_at);
        if (Number.isFinite(expMs) && expMs <= Date.now()) {
          return resp(410, { ok: false, message: "Este acceso temporal ha expirado. Solicita una nueva autorización a GASO Ingeniería." });
        }
      }
      try {
        const dec = await decryptVaultSharePayload(context.env.SESSION_SECRET || "", authKey, shareId, row.payload_encrypted);
        await db.prepare(
          "UPDATE gaso_vault_shares SET view_count = COALESCE(view_count, 0) + 1, last_viewed_at = CURRENT_TIMESTAMP WHERE id = ?1"
        ).bind(shareId).run().catch(() => {});
        return resp(200, {
          ok: true,
          shareId,
          password: String(dec.password || ""),
          extraCreds: Array.isArray(dec.extra_creds) ? dec.extra_creds : [],
          notes: row.include_notes ? String(dec.notes || "") : ""
        });
      } catch (eDec) {
        return resp(500, { ok: false, message: "No se pudo descifrar el acceso. Solicita reenvío a GASO Ingeniería." });
      }
    }

    if (action === "approve_quote") {
      const quoteNumber = String(body.quoteNumber || "").trim();
      const signerName = String(body.signerName || authName || "").trim().slice(0, 120);
      if (!quoteNumber) return resp(400, { ok: false, message: "Falta el folio de cotización." });
      const qRow = await db.prepare("SELECT number, data FROM gaso_quotes WHERE number = ?1").bind(quoteNumber).first();
      if (!qRow || !qRow.data) return resp(404, { ok: false, message: "Cotización no encontrada." });
      const qObj = JSON.parse(qRow.data);
      if (normalizeClientKey(qObj.client && qObj.client.name) !== authKey) {
        return resp(403, { ok: false, message: "No autorizado para esta cotización." });
      }
      const expInfo = resolveQuoteExpiryInfo(qObj);
      if (expInfo.status === "draft") {
        return resp(409, { ok: false, message: "Esta cotización aún está en borrador y no puede aprobarse todavía." });
      }
      if (expInfo.status === "rejected" || expInfo.status === "cancelled") {
        return resp(409, { ok: false, message: "Esta cotización ya no está disponible para aprobación." });
      }
      if (expInfo.isExpired) {
        return resp(409, {
          ok: false,
          expired: true,
          message: `Esta cotización venció el ${expInfo.effectiveExpiryDate}. Solicita a GASO Ingeniería una actualización de precios y vigencia.`
        });
      }
      const qPhases = Array.isArray(qObj.phases) ? qObj.phases : [];
      const validPhaseIds = new Set(qPhases.map((p) => String(p && p.id || "").trim()).filter(Boolean));
      const reqPhaseIds = Array.isArray(body.approvedPhaseIds)
        ? body.approvedPhaseIds.map((x) => String(x || "").trim()).filter((id) => validPhaseIds.has(id))
        : [];
      const approvedScope = (body.approvedScope === "phases" && reqPhaseIds.length > 0 && reqPhaseIds.length < validPhaseIds.size)
        ? "phases"
        : "all";
      const approvedAmount = Number(body.approvedAmount) > 0 ? Math.round(Number(body.approvedAmount) * 100) / 100 : (Number(qObj.totalAmount) || 0);
      if (qObj.status === "sent" || qObj.status === "draft") qObj.status = "approved";
      qObj.clientApproval = {
        approvedAt: new Date().toISOString(),
        signerName,
        ip: reqIp,
        approvedScope,
        approvedPhaseIds: approvedScope === "phases" ? reqPhaseIds : Array.from(validPhaseIds),
        approvedAmount
      };
      qObj._u = Math.max(Number(qObj._u) || 0, Date.now());
      await db.prepare("UPDATE gaso_quotes SET status = ?1, data = ?2, updated_at = CURRENT_TIMESTAMP WHERE number = ?3")
        .bind(qObj.status, JSON.stringify(qObj), qRow.number).run();
      const pack = await loadAllForAuth();
      return resp(200, Object.assign({ ok: true, quoteApproved: true, locked: false }, pack));
    }

    if (action === "approve") {
      const projectId = String(body.projectId || "").trim();
      const signerName = String(body.signerName || "").trim().slice(0, 120);
      const comment = String(body.comment || "").trim().slice(0, 300);
      const rawSig = String(body.signatureDataUrl || "").trim();
      const signatureDataUrl = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(rawSig) && rawSig.length <= 120000 ? rawSig : "";

      if (!projectId) return resp(400, { ok: false, message: "Falta el proyecto a autorizar." });
      if (signerName.length < 2) return resp(400, { ok: false, message: "Ingresa tu nombre completo para autorizar el presupuesto." });

      const pRow = await db.prepare("SELECT id, data FROM gaso_projects WHERE id = ?1").bind(projectId).first();
      if (!pRow || !pRow.data) return resp(404, { ok: false, message: "Proyecto no encontrado." });
      const pObj = JSON.parse(pRow.data);
      if (normalizeClientKey(pObj.clientName) !== authKey) {
        return resp(403, { ok: false, message: "No autorizado para este proyecto." });
      }
      if (pObj.clientApproval && pObj.clientApproval.approvedAt) {
        const pack = await loadAllForAuth();
        return resp(200, Object.assign({ ok: true, approved: true, alreadyApproved: true, locked: false }, pack));
      }

      const nowIso = new Date().toISOString();
      pObj.clientApproval = {
        approvedAt: nowIso,
        signerName,
        comment,
        signatureDataUrl,
        ip: reqIp,
        viaTokenPrefix: token ? token.slice(0, 8) : "session"
      };
      if (pObj.status === "Cotizado") {
        pObj.status = (Number(pObj.paidAmount) || 0) > 0 ? "En ejecución / Con saldo" : "En ejecución / Por cobrar";
      }
      pObj._u = Math.max(Number(pObj._u) || 0, Date.now());

      await db.prepare(
        "UPDATE gaso_projects SET status = ?1, data = ?2, updated_at = CURRENT_TIMESTAMP WHERE id = ?3"
      ).bind(pObj.status, JSON.stringify(pObj), pRow.id).run();

      if (pObj.refCotFolio) {
        try {
          const qRow = await db.prepare("SELECT number, data FROM gaso_quotes WHERE number = ?1").bind(pObj.refCotFolio).first();
          if (qRow && qRow.data) {
            const qObj = JSON.parse(qRow.data);
            if (qObj.status === "draft" || qObj.status === "sent") qObj.status = "approved";
            qObj.clientApproval = pObj.clientApproval;
            qObj._u = Math.max(Number(qObj._u) || 0, Date.now());
            await db.prepare("UPDATE gaso_quotes SET status = ?1, data = ?2, updated_at = CURRENT_TIMESTAMP WHERE number = ?3")
              .bind(qObj.status, JSON.stringify(qObj), qRow.number).run();
          }
        } catch (eQ) {}
      }

      const pack = await loadAllForAuth();
      return resp(200, Object.assign({ ok: true, approved: true, locked: false }, pack));
    }

    if (action === "report_payment") {
      const projectId = String(body.projectId || "").trim();
      const amount = Number(body.amount);
      const method = String(body.method || "Transferencia SPEI").trim().slice(0, 40);
      const reference = String(body.reference || "").trim().slice(0, 160);
      const note = String(body.note || "").trim().slice(0, 240);

      if (!projectId) return resp(400, { ok: false, message: "Falta identificar el proyecto." });
      if (!Number.isFinite(amount) || amount <= 0) return resp(400, { ok: false, message: "Ingresa un monto mayor a $0.00 MXN." });

      const pRow = await db.prepare("SELECT id, data FROM gaso_projects WHERE id = ?1").bind(projectId).first();
      if (!pRow || !pRow.data) return resp(404, { ok: false, message: "Proyecto no encontrado." });
      const pObj = JSON.parse(pRow.data);
      if (normalizeClientKey(pObj.clientName) !== authKey) {
        return resp(403, { ok: false, message: "No autorizado para este proyecto." });
      }

      const nowIso = new Date().toISOString();
      pObj.reportedPayments = Array.isArray(pObj.reportedPayments) ? pObj.reportedPayments : [];
      if (pObj.reportedPayments.length >= 20) pObj.reportedPayments = pObj.reportedPayments.slice(-19);
      pObj.reportedPayments.push({
        id: "rp-" + Date.now().toString(36),
        date: nowIso.slice(0, 10),
        reportedAt: nowIso,
        amount: Math.round(amount * 100) / 100,
        method,
        reference,
        note,
        status: "pending",
        viaTokenPrefix: token ? token.slice(0, 8) : "session"
      });
      pObj._u = Math.max(Number(pObj._u) || 0, Date.now());

      await db.prepare(
        "UPDATE gaso_projects SET data = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2"
      ).bind(JSON.stringify(pObj), pRow.id).run();

      const pack = await loadAllForAuth();
      return resp(200, Object.assign({ ok: true, paymentReported: true, locked: false }, pack));
    }

    if (action === "sign_handover") {
      const projectId = String(body.projectId || "").trim();
      const signerName = String(body.signerName || "").trim().slice(0, 120);
      const comment = String(body.comment || "").trim().slice(0, 300);
      const maintMonths = [0, 6, 12].includes(Number(body.maintenanceMonths)) ? Number(body.maintenanceMonths) : 6;
      const rawSig = typeof body.signatureDataUrl === "string" ? body.signatureDataUrl.trim() : "";
      const signatureDataUrl = (rawSig.startsWith("data:image/png;base64,") && rawSig.length <= 120000) ? rawSig : "";

      if (!projectId) return resp(400, { ok: false, message: "Falta identificar el proyecto." });
      if (signerName.length < 2) return resp(400, { ok: false, message: "Escribe tu nombre completo para firmar el Acta de Entrega-Recepción." });

      const pRow = await db.prepare("SELECT id, data FROM gaso_projects WHERE id = ?1").bind(projectId).first();
      if (!pRow || !pRow.data) return resp(404, { ok: false, message: "Proyecto no encontrado." });
      const pObj = JSON.parse(pRow.data);
      if (normalizeClientKey(pObj.clientName) !== authKey) {
        return resp(403, { ok: false, message: "No autorizado para este proyecto." });
      }
      if (pObj.deliveryHandover && pObj.deliveryHandover.signedAt) {
        const pack = await loadAllForAuth();
        return resp(200, Object.assign({ ok: true, handoverSigned: true, alreadySigned: true, locked: false }, pack));
      }

      const now = new Date();
      const nowIso = now.toISOString();
      let nextMaintenanceDate = "";
      if (maintMonths > 0) {
        const nextM = new Date(now.getTime());
        nextM.setMonth(nextM.getMonth() + maintMonths);
        nextMaintenanceDate = nextM.toISOString().slice(0, 10);
      }

      pObj.deliveryHandover = {
        signedAt: nowIso,
        signerName,
        comment,
        signatureDataUrl,
        maintenanceMonths: maintMonths,
        nextMaintenanceDate,
        ip: reqIp,
        viaTokenPrefix: token ? token.slice(0, 8) : "session"
      };
      pObj._u = Math.max(Number(pObj._u) || 0, Date.now());

      await db.prepare(
        "UPDATE gaso_projects SET data = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2"
      ).bind(JSON.stringify(pObj), pRow.id).run();

      const pack = await loadAllForAuth();
      return resp(200, Object.assign({ ok: true, handoverSigned: true, locked: false }, pack));
    }

    if (action === "rate_delivery") {
      const projectId = String(body.projectId || "").trim();
      const rating = Math.min(5, Math.max(1, parseInt(body.rating, 10) || 0));
      const comment = String(body.comment || "").trim().slice(0, 300);

      if (!projectId || !(rating >= 1 && rating <= 5)) {
        return resp(400, { ok: false, message: "Selecciona una calificación entre 1 y 5 estrellas." });
      }
      const pRow = await db.prepare("SELECT id, data FROM gaso_projects WHERE id = ?1").bind(projectId).first();
      if (!pRow || !pRow.data) return resp(404, { ok: false, message: "Proyecto no encontrado." });
      const pObj = JSON.parse(pRow.data);
      if (normalizeClientKey(pObj.clientName) !== authKey) {
        return resp(403, { ok: false, message: "No autorizado para este proyecto." });
      }

      pObj.deliveryFeedback = {
        rating,
        comment,
        ratedAt: new Date().toISOString()
      };
      pObj._u = Math.max(Number(pObj._u) || 0, Date.now());
      await db.prepare("UPDATE gaso_projects SET data = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2")
        .bind(JSON.stringify(pObj), pRow.id).run();

      const pack = await loadAllForAuth();
      return resp(200, Object.assign({ ok: true, rated: true, locked: false }, pack));
    }

    const pack = await loadAllForAuth();
    return resp(200, Object.assign({ ok: true, locked: false }, pack));
  } catch (e) {
    return resp(500, { ok: false, message: "Error al verificar acceso." });
  }
}
