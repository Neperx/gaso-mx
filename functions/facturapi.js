import { requireAuth, resp } from "../lib/session.js";
import { normClientKey } from "../lib/client-accounts.js";

const FACTURAPI_BASE = "https://www.facturapi.io/v2";

function getFacturapiKey(env) {
  return String((env && env.FACTURAPI_API_KEY) || "").trim();
}

function getFacturapiMode(apiKey) {
  if (!apiKey) return "unconfigured";
  if (apiKey.startsWith("sk_live_")) return "live";
  if (apiKey.startsWith("sk_test_")) return "test";
  return "custom";
}

function facturapiHeaders(apiKey, extra = {}) {
  return Object.assign(
    {
      Authorization: "Basic " + btoa(apiKey + ":"),
      Accept: "application/json"
    },
    extra
  );
}

export async function testFacturapiConnection(env) {
  const apiKey = getFacturapiKey(env);
  if (!apiKey) {
    return { ok: false, mode: "unconfigured", detail: "FACTURAPI_API_KEY no configurada en Cloudflare Secrets.", fix: "Agrega el secreto FACTURAPI_API_KEY en Cloudflare Pages → Variables and secrets." };
  }
  const mode = getFacturapiMode(apiKey).toUpperCase();
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(`${FACTURAPI_BASE}/invoices?limit=1`, {
      method: "GET",
      headers: facturapiHeaders(apiKey),
      signal: ctl.signal
    });
    if (r.status === 200) {
      return { ok: true, mode, detail: `Conectado en modo ${mode} (secreto Cloudflare env).`, fix: "" };
    }
    const txt = await r.text().catch(() => "");
    return { ok: false, mode, detail: `HTTP ${r.status} (${mode}): ${txt.slice(0, 140)}`, fix: "Verifica FACTURAPI_API_KEY en Cloudflare Pages → Variables and secrets." };
  } catch (e) {
    return { ok: false, mode, detail: e.name === "AbortError" ? "Tiempo de espera agotado" : e.message, fix: "Reintenta en un momento." };
  } finally {
    clearTimeout(t);
  }
}

export async function fetchFacturapiInvoiceFile(env, facturapiId, format) {
  const apiKey = getFacturapiKey(env);
  if (!apiKey) return { ok: false, status: 503, message: "FACTURAPI_API_KEY no configurada en Cloudflare Secrets." };
  const fmt = String(format || "pdf").trim().toLowerCase();
  if (!facturapiId || (fmt !== "pdf" && fmt !== "xml")) {
    return { ok: false, status: 400, message: "Formato inválido (usa pdf o xml)." };
  }
  const fRes = await fetch(`${FACTURAPI_BASE}/invoices/${encodeURIComponent(facturapiId)}/${fmt}`, {
    method: "GET",
    headers: facturapiHeaders(apiKey, { Accept: fmt === "pdf" ? "application/pdf" : "application/xml" })
  });
  if (!fRes.ok) {
    const txt = await fRes.text().catch(() => "");
    return { ok: false, status: fRes.status, message: "Facturapi no pudo entregar el archivo: " + txt.slice(0, 180) };
  }
  const bytes = await fRes.arrayBuffer();
  return { ok: true, status: 200, bytes, format: fmt };
}

async function ensureInvoicesTable(db) {
  if (!db) return;
  await db.prepare(`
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
    )
  `).run().catch(() => {});
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_gaso_invoices_quote ON gaso_invoices (quote_number)").run().catch(() => {});
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_gaso_invoices_client ON gaso_invoices (client_key, created_at)").run().catch(() => {});
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_gaso_invoices_created ON gaso_invoices (created_at)").run().catch(() => {});
}

function round2(n) {
  return Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;
}

function parseUnit(unitStr) {
  const raw = String(unitStr || "H87 - Pieza").trim();
  const parts = raw.split(" - ");
  const key = (parts[0] || "H87").trim().toUpperCase();
  const validKey = /^[A-Z0-9]{2,3}$/.test(key) ? key : "H87";
  const name = parts.length > 1 ? parts.slice(1).join(" - ").trim() : raw;
  return { unit_key: validKey, unit_name: name || "Pieza" };
}

function checkAuthAndRole(auth) {
  if (auth.error) return auth.error;
  const r = String((auth.session && auth.session.r) || "").toUpperCase();
  if (r !== "SUPERADMIN" && r !== "ADMIN") {
    return resp(403, { ok: false, message: "Solo administradores pueden emitir o consultar facturas CFDI." });
  }
  return null;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const headers = {};
  request.headers.forEach((v, k) => { headers[k] = v; });

  const auth = await requireAuth({ headers }, env.SESSION_SECRET || "", env);
  const roleErr = checkAuthAndRole(auth);
  if (roleErr) return roleErr;

  const apiKey = getFacturapiKey(env);
  const mode = getFacturapiMode(apiKey);
  const url = new URL(request.url);
  const action = String(url.searchParams.get("action") || "list").trim().toLowerCase();

  if (action === "status") {
    return resp(200, {
      ok: true,
      configured: !!apiKey,
      mode,
      series: String(env.FACTURAPI_SERIES || "").trim()
    });
  }

  if (action === "download") {
    if (!apiKey) return resp(503, { ok: false, message: "FACTURAPI_API_KEY no configurada en Cloudflare Secrets." });
    const facturapiId = String(url.searchParams.get("id") || "").trim();
    const format = String(url.searchParams.get("format") || "pdf").trim().toLowerCase();
    if (!facturapiId || (format !== "pdf" && format !== "xml")) {
      return resp(400, { ok: false, message: "Parámetros inválidos (id y format=pdf|xml)." });
    }
    try {
      const fRes = await fetch(`${FACTURAPI_BASE}/invoices/${encodeURIComponent(facturapiId)}/${format}`, {
        method: "GET",
        headers: facturapiHeaders(apiKey, { Accept: format === "pdf" ? "application/pdf" : "application/xml" })
      });
      if (!fRes.ok) {
        const txt = await fRes.text().catch(() => "");
        return resp(fRes.status, { ok: false, message: "Facturapi no pudo entregar el archivo: " + txt.slice(0, 180) });
      }
      const bytes = await fRes.arrayBuffer();
      const safeName = facturapiId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "factura";
      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": format === "pdf" ? "application/pdf" : "application/xml; charset=utf-8",
          "Content-Disposition": `attachment; filename="CFDI_${safeName}.${format}"`,
          "Cache-Control": "no-store"
        }
      });
    } catch (e) {
      return resp(502, { ok: false, message: "Error al descargar desde Facturapi: " + e.message });
    }
  }

  // list
  try {
    await ensureInvoicesTable(env.DB);
    const quoteFilter = String(url.searchParams.get("quote") || "").trim();
    let results = [];
    if (quoteFilter) {
      const r = await env.DB.prepare(
        "SELECT * FROM gaso_invoices WHERE quote_number = ?1 AND mode = ?2 ORDER BY created_at DESC LIMIT 50"
      ).bind(quoteFilter, mode).all();
      results = r.results || [];
    } else {
      const r = await env.DB.prepare(
        "SELECT * FROM gaso_invoices WHERE mode = ?1 ORDER BY created_at DESC LIMIT 100"
      ).bind(mode).all();
      results = r.results || [];
    }
    return resp(200, {
      ok: true,
      configured: !!apiKey,
      mode,
      series: String(env.FACTURAPI_SERIES || "").trim(),
      invoices: results
    });
  } catch (e) {
    return resp(500, { ok: false, message: "Error al consultar historial de facturas: " + e.message });
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const headers = {};
  request.headers.forEach((v, k) => { headers[k] = v; });

  const auth = await requireAuth({ headers }, env.SESSION_SECRET || "", env);
  const roleErr = checkAuthAndRole(auth);
  if (roleErr) return roleErr;

  const apiKey = getFacturapiKey(env);
  const mode = getFacturapiMode(apiKey);
  if (!apiKey) {
    return resp(503, {
      ok: false,
      message: "FACTURAPI_API_KEY no está configurada en Cloudflare Pages → Variables and secrets."
    });
  }

  let body = {};
  try {
    body = await request.json();
  } catch (e) {
    return resp(400, { ok: false, message: "JSON inválido." });
  }

  const action = String(body.action || "").trim().toLowerCase();

  // 1. Probar conexión contra Facturapi
  if (action === "test") {
    try {
      const r = await fetch(`${FACTURAPI_BASE}/invoices?limit=1`, {
        method: "GET",
        headers: facturapiHeaders(apiKey)
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        return resp(r.status, {
          ok: false,
          mode,
          message: data.message || `Facturapi rechazó la llave (HTTP ${r.status}).`
        });
      }
      return resp(200, {
        ok: true,
        mode,
        totalInvoices: Number(data.total_results) || 0,
        message: mode === "live"
          ? "Conexión Facturapi LIVE activa (timbrado real SAT)."
          : "Conexión Facturapi TEST activa (modo pruebas, sin validez fiscal)."
      });
    } catch (e) {
      return resp(502, { ok: false, mode, message: "No se pudo conectar con Facturapi: " + e.message });
    }
  }

  await ensureInvoicesTable(env.DB);

  // 2. Timbrar factura CFDI 4.0 o crear Prefactura (Borrador status="draft")
  if (action === "create_invoice") {
    const isDraft = body.draft === true;
    const rec = body.receptor && typeof body.receptor === "object" ? body.receptor : {};
    const comp = body.comprobante && typeof body.comprobante === "object" ? body.comprobante : {};
    const rawItems = Array.isArray(body.items) ? body.items : [];

    const rfc = String(rec.rfc || "").trim().toUpperCase();
    const rawName = String(rec.name || rec.legal_name || "").trim().toUpperCase();
    const isGenericRfc = rfc === "XAXX010101000" || rfc === "XEXX010101000";
    const normalizedNoAccent = rawName.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ");
    const isPublicGeneral = rfc === "XAXX010101000" && (
      !rawName ||
      normalizedNoAccent === "PUBLICO EN GENERAL" ||
      normalizedNoAccent.includes("VENTA AL PUBLICO EN GENERAL")
    );
    const cleanedLegalName = rawName
      .replace(/,?\s*\b(S\.?\s*A\.?\s*DE\s*C\.?\s*V\.?|S\.?\s*DE\s*R\.?\s*L\.?\s*DE\s*C\.?\s*V\.?|S\.?\s*A\.?\s*P\.?\s*I\.?\s*DE\s*C\.?\s*V\.?|S\.?\s*A\.?\s*S\.?\s*DE\s*C\.?\s*V\.?|S\.?\s*C\.?|A\.?\s*C\.?|S\.?\s*A\.?)\.?$/i, "")
      .replace(/[,\s]+$/, "")
      .trim();
    const legalName = isPublicGeneral ? "PUBLICO EN GENERAL" : (cleanedLegalName || rawName);
    const zip = String(rec.cp || rec.zip || "").trim();
    const taxSystem = isGenericRfc ? "616" : String(rec.regimen || rec.tax_system || "").trim();
    const useCfdi = isGenericRfc ? "S01" : String(rec.usoCfdi || rec.use || "G03").trim().toUpperCase();
    const email = String(rec.email || "").trim();

    if (!legalName) return resp(400, { ok: false, message: "Falta la Razón Social o Nombre del receptor." });
    if (!/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(rfc)) {
      return resp(400, { ok: false, message: "El RFC del receptor no tiene un formato válido (12 o 13 caracteres)." });
    }
    if (!/^\d{5}$/.test(zip)) {
      return resp(400, { ok: false, message: "El Código Postal fiscal del receptor debe tener 5 dígitos." });
    }
    if (!/^\d{3}$/.test(taxSystem)) {
      return resp(400, { ok: false, message: "Selecciona el Régimen Fiscal del receptor (clave de 3 dígitos)." });
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return resp(400, { ok: false, message: "El correo electrónico del receptor no tiene un formato válido." });
    }
    if (!rawItems.length) {
      return resp(400, { ok: false, message: "Agrega al menos una partida con cantidad y precio mayor a 0." });
    }

    const VALID_PAYMENT_FORMS = new Set(["01","02","03","04","05","06","08","12","13","14","15","17","23","24","25","26","27","28","29","30","31","99"]);
    const paymentMethod = isPublicGeneral
      ? "PUE"
      : (String(comp.payment_method || "PUE").trim().toUpperCase() === "PPD" ? "PPD" : "PUE");
    const paymentForm = paymentMethod === "PPD"
      ? "99"
      : (String(comp.payment_form || "03").trim() || "03");
    if (!VALID_PAYMENT_FORMS.has(paymentForm)) {
      return resp(400, { ok: false, message: `Forma de pago SAT inválida (${paymentForm}).` });
    }
    if (!isDraft && paymentMethod === "PUE" && paymentForm === "99") {
      return resp(400, { ok: false, message: "En método PUE la forma de pago no puede ser 99 (Por definir). Cambia la forma de pago o usa PPD." });
    }
    const currency = String(comp.currency || "MXN").trim().toUpperCase() === "USD" ? "USD" : "MXN";
    const exchangeRate = Number(comp.exchange_rate) || 0;
    if (currency === "USD" && !(exchangeRate > 0)) {
      return resp(400, { ok: false, message: "Para facturar en USD debes indicar un tipo de cambio mayor a 0." });
    }
    const taxRatePct = Math.max(0, Math.min(100, comp.tax_rate != null ? Number(comp.tax_rate) : 16));
    const discountPct = Math.max(0, Math.min(99, Number(comp.discount_pct) || 0));
    const emisorRegimen = String(env.EMISOR_REGIMEN || "626").trim();
    const applyResicoRet = !!comp.apply_resico_ret && !isGenericRfc && emisorRegimen === "626";
    const resicoPct = Math.max(0, Math.min(100, Number(comp.resico_pct) || 1.25));
    const applyRetIva = !!comp.apply_ret_iva && !isGenericRfc;
    const retIvaPct = Math.max(0, Math.min(100, Number(comp.ret_iva_pct) || 10.6667));

    const items = [];
    for (let i = 0; i < rawItems.length; i++) {
      const it = rawItems[i] || {};
      const qty = Number(it.quantity) || 0;
      const unitPrice = Number(it.price) || 0;
      if (qty <= 0 || unitPrice <= 0) continue;

      const concept = String(it.concept || "").trim();
      const desc = String(it.description || "").trim();
      const fullDesc = (concept && desc && !desc.toLowerCase().startsWith(concept.toLowerCase()))
        ? `${concept} — ${desc}`
        : (concept || desc || `Partida ${i + 1}`);
      const satCodeRaw = String(it.satCode || "").trim();
      const productKey = /^\d{8}$/.test(satCodeRaw) ? satCodeRaw : "43211500";
      const { unit_key, unit_name } = parseUnit(it.unit);
      const applyIva = it.applyIva !== false && taxRatePct > 0;

      const taxes = [];
      if (applyIva) {
        taxes.push({ type: "IVA", rate: round2(taxRatePct) / 100 });
        if (applyResicoRet && resicoPct > 0) {
          taxes.push({ type: "ISR", rate: resicoPct / 100, withholding: true });
        }
        if (applyRetIva && retIvaPct > 0) {
          taxes.push({ type: "IVA", rate: retIvaPct / 100, withholding: true });
        }
      }

      const lineSubtotal = round2(qty * unitPrice);
      const lineDiscount = discountPct > 0 ? round2(lineSubtotal * (discountPct / 100)) : 0;

      const productObj = {
        description: fullDesc.slice(0, 1000),
        product_key: productKey,
        unit_key,
        unit_name: unit_name.slice(0, 20),
        price: unitPrice,
        tax_included: false,
        taxes: taxes.length ? taxes : [{ type: "IVA", rate: 0, factor: "Exento" }]
      };
      if (it.sku) productObj.sku = String(it.sku).trim().slice(0, 50);

      const itemEntry = { quantity: qty, product: productObj };
      if (lineDiscount > 0) itemEntry.discount = lineDiscount;
      items.push(itemEntry);
    }

    if (!items.length) {
      return resp(400, { ok: false, message: "No hay partidas válidas (cantidad > 0 y precio > 0) para timbrar." });
    }

    const customerObj = {
      legal_name: legalName,
      tax_id: rfc,
      tax_system: taxSystem,
      address: { zip }
    };
    if (email) customerObj.email = email;

    const invoicePayload = {
      type: "I",
      customer: customerObj,
      items,
      use: useCfdi,
      payment_form: paymentForm,
      payment_method: paymentMethod,
      currency
    };
    if (isPublicGeneral) {
      const mxParts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Mexico_City",
        year: "numeric",
        month: "2-digit"
      }).formatToParts(new Date());
      const mxYear = Number((mxParts.find(p => p.type === "year") || {}).value) || new Date().getUTCFullYear();
      const mxMonth = (mxParts.find(p => p.type === "month") || {}).value || String(new Date().getUTCMonth() + 1).padStart(2, "0");
      const VALID_PERIODICITY = new Set(["day", "week", "fortnight", "month", "two_months"]);
      const gIn = comp.global && typeof comp.global === "object" ? comp.global : {};
      const rawPeriodicity = String(gIn.periodicity || "day").trim();
      invoicePayload.global = {
        periodicity: VALID_PERIODICITY.has(rawPeriodicity) ? rawPeriodicity : "day",
        months: String(gIn.months || mxMonth).trim().padStart(2, "0"),
        year: Number(gIn.year) || mxYear
      };
    }
    if (currency === "USD" && exchangeRate > 0) {
      invoicePayload.exchange = exchangeRate;
    }
    const series = String(comp.series || env.FACTURAPI_SERIES || "").trim();
    if (series) invoicePayload.series = series;
    const quoteNumber = String(comp.quote_number || "").trim();
    if (quoteNumber) invoicePayload.external_id = quoteNumber;
    const conditions = String(comp.conditions || "").trim();
    if (conditions) invoicePayload.conditions = conditions.slice(0, 1000);
    if (isDraft) invoicePayload.status = "draft";

    // Guardia anti-doble timbrado por cotización en el mismo entorno (test/live)
    if (!isDraft && quoteNumber && body.force_duplicate !== true) {
      const existing = await env.DB.prepare(
        "SELECT id, series, folio_number, uuid FROM gaso_invoices WHERE quote_number = ?1 AND status = 'valid' AND mode = ?2 LIMIT 1"
      ).bind(quoteNumber, mode).first().catch(() => null);
      if (existing) {
        const exFolio = `${existing.series || ""}${existing.folio_number || ""}` || existing.id;
        return resp(409, {
          ok: false,
          mode,
          existing,
          message: `La cotización ${quoteNumber} ya tiene una factura vigente (${exFolio} · UUID ${String(existing.uuid || "").slice(0, 12)}…). Cancela la anterior antes de timbrar otra.`
        });
      }
    }

    try {
      const fRes = await fetch(`${FACTURAPI_BASE}/invoices`, {
        method: "POST",
        headers: facturapiHeaders(apiKey, { "Content-Type": "application/json" }),
        body: JSON.stringify(invoicePayload)
      });
      const fData = await fRes.json().catch(() => ({}));
      if (!fRes.ok) {
        return resp(fRes.status, {
          ok: false,
          mode,
          message: fData.message || `Error al timbrar en Facturapi (HTTP ${fRes.status}).`,
          detail: fData.path || fData.details || null
        });
      }

      const invId = "inv_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      const clientKey = normClientKey(rec.commercial_name || rec.name || legalName);
      const projectId = String(comp.project_id || "").trim();
      const createdBy = String((auth.session && (auth.session.u || auth.session.n)) || "ADMIN");

      let d1Warning = false;
      try {
        await env.DB.prepare(`
          INSERT INTO gaso_invoices (
            id, facturapi_id, uuid, series, folio_number, quote_number, project_id,
            client_key, client_name, client_rfc, client_email, total, currency,
            payment_form, payment_method, use_cfdi, status, cancellation_status,
            mode, verification_url, created_by, created_at, updated_at
          ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7,
            ?8, ?9, ?10, ?11, ?12, ?13,
            ?14, ?15, ?16, ?17, ?18,
            ?19, ?20, ?21, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
          )
        `).bind(
          invId,
          String(fData.id || ""),
          String(fData.uuid || ""),
          String(fData.series || ""),
          Number(fData.folio_number) || 0,
          quoteNumber,
          projectId,
          clientKey,
          legalName,
          rfc,
          email,
          Number(fData.total) || 0,
          String(fData.currency || currency),
          paymentForm,
          paymentMethod,
          useCfdi,
          String(fData.status || (isDraft ? "draft" : "valid")),
          String(fData.cancellation_status || ""),
          mode,
          String(fData.verification_url || ""),
          createdBy
        ).run();
      } catch (dbErr) {
        d1Warning = true;
      }

      // Si el usuario marcó enviar correo automáticamente y NO es borrador, disparar envío en Facturapi
      let emailSent = false;
      if (!isDraft && body.send_email === true && email && fData.id) {
        const mailRes = await fetch(`${FACTURAPI_BASE}/invoices/${encodeURIComponent(fData.id)}/email`, {
          method: "POST",
          headers: facturapiHeaders(apiKey, { "Content-Type": "application/json" }),
          body: JSON.stringify({ email })
        }).catch(() => null);
        emailSent = !!(mailRes && mailRes.ok);
      }

      return resp(200, {
        ok: true,
        mode,
        emailSent,
        d1Warning,
        invoice: {
          id: invId,
          facturapi_id: String(fData.id || ""),
          uuid: String(fData.uuid || ""),
          series: String(fData.series || ""),
          folio_number: Number(fData.folio_number) || 0,
          quote_number: quoteNumber,
          client_name: legalName,
          client_rfc: rfc,
          client_email: email,
          total: Number(fData.total) || 0,
          currency: String(fData.currency || currency),
          payment_form: paymentForm,
          payment_method: paymentMethod,
          use_cfdi: useCfdi,
          status: String(fData.status || (isDraft ? "draft" : "valid")),
          is_ready_to_stamp: fData.is_ready_to_stamp !== false,
          mode,
          verification_url: String(fData.verification_url || "")
        }
      });
    } catch (e) {
      return resp(502, { ok: false, mode, message: "Error de comunicación con Facturapi: " + e.message });
    }
  }

  // 3. Enviar PDF + XML por correo vía Facturapi
  if (action === "send_email") {
    const facturapiId = String(body.facturapi_id || "").trim();
    const email = String(body.email || "").trim();
    if (!facturapiId || !email) {
      return resp(400, { ok: false, message: "Se requiere facturapi_id y correo electrónico destino." });
    }
    try {
      const fRes = await fetch(`${FACTURAPI_BASE}/invoices/${encodeURIComponent(facturapiId)}/email`, {
        method: "POST",
        headers: facturapiHeaders(apiKey, { "Content-Type": "application/json" }),
        body: JSON.stringify({ email })
      });
      const fData = await fRes.json().catch(() => ({}));
      if (!fRes.ok) {
        return resp(fRes.status, { ok: false, message: fData.message || "Facturapi no pudo enviar el correo." });
      }
      return resp(200, { ok: true, message: `Factura enviada (PDF + XML) a ${email}.` });
    } catch (e) {
      return resp(502, { ok: false, message: "Error al enviar correo vía Facturapi: " + e.message });
    }
  }

  // 4. Cancelar CFDI en Facturapi
  if (action === "cancel_invoice") {
    const facturapiId = String(body.facturapi_id || "").trim();
    const motive = String(body.motive || "02").trim();
    const substitution = String(body.substitution || "").trim();
    if (!facturapiId) return resp(400, { ok: false, message: "Falta facturapi_id para cancelar." });
    if (!["01", "02", "03", "04"].includes(motive)) {
      return resp(400, { ok: false, message: "Motivo SAT inválido (usa 01, 02, 03 o 04)." });
    }
    if (motive === "01") {
      if (!substitution) {
        return resp(400, { ok: false, message: "El motivo 01 requiere el UUID o ID de la factura sustituta." });
      }
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(substitution);
      const isFapiId = /^[0-9a-f]{24}$/i.test(substitution);
      if (!isUuid && !isFapiId) {
        return resp(400, { ok: false, message: "La factura sustituta debe ser un UUID fiscal válido (36 caracteres) o un ID de Facturapi (24 caracteres hex)." });
      }
    }
    try {
      const qs = new URLSearchParams({ motive });
      if (substitution) qs.set("substitution", substitution);
      const fRes = await fetch(`${FACTURAPI_BASE}/invoices/${encodeURIComponent(facturapiId)}?${qs.toString()}`, {
        method: "DELETE",
        headers: facturapiHeaders(apiKey)
      });
      const fData = await fRes.json().catch(() => ({}));
      if (!fRes.ok) {
        return resp(fRes.status, { ok: false, message: fData.message || "Facturapi rechazó la cancelación." });
      }
      const nextStatus = String(fData.status || "canceled");
      const cancelSt = String(fData.cancellation_status || "");
      await env.DB.prepare(
        "UPDATE gaso_invoices SET status = ?1, cancellation_status = ?2, updated_at = CURRENT_TIMESTAMP WHERE facturapi_id = ?3"
      ).bind(nextStatus, cancelSt, facturapiId).run().catch(() => {});
      return resp(200, {
        ok: true,
        status: nextStatus,
        cancellation_status: cancelSt,
        message: nextStatus === "canceled"
          ? "Factura cancelada correctamente en Facturapi."
          : `Solicitud de cancelación registrada (${cancelSt || nextStatus}).`
      });
    } catch (e) {
      return resp(502, { ok: false, message: "Error al cancelar en Facturapi: " + e.message });
    }
  }

  // 5. Timbrar un borrador / prefactura existente (POST /v2/invoices/:id/stamp)
  if (action === "stamp_draft") {
    const facturapiId = String(body.facturapi_id || "").trim();
    if (!facturapiId) return resp(400, { ok: false, message: "Falta facturapi_id del borrador a timbrar." });
    try {
      const fRes = await fetch(`${FACTURAPI_BASE}/invoices/${encodeURIComponent(facturapiId)}/stamp`, {
        method: "POST",
        headers: facturapiHeaders(apiKey, { "Content-Type": "application/json" })
      });
      const fData = await fRes.json().catch(() => ({}));
      if (!fRes.ok) {
        return resp(fRes.status, {
          ok: false,
          mode,
          message: fData.message || `Facturapi rechazó el timbrado del borrador (HTTP ${fRes.status}).`
        });
      }
      await env.DB.prepare(`
        UPDATE gaso_invoices
        SET uuid = ?1, series = ?2, folio_number = ?3, total = ?4, status = ?5,
            verification_url = ?6, updated_at = CURRENT_TIMESTAMP
        WHERE facturapi_id = ?7
      `).bind(
        String(fData.uuid || ""),
        String(fData.series || ""),
        Number(fData.folio_number) || 0,
        Number(fData.total) || 0,
        String(fData.status || "valid"),
        String(fData.verification_url || ""),
        facturapiId
      ).run().catch(() => {});

      let emailSent = false;
      const targetEmail = String(body.email || (fData.customer && fData.customer.email) || "").trim();
      if (body.send_email === true && targetEmail) {
        const mailRes = await fetch(`${FACTURAPI_BASE}/invoices/${encodeURIComponent(facturapiId)}/email`, {
          method: "POST",
          headers: facturapiHeaders(apiKey, { "Content-Type": "application/json" }),
          body: JSON.stringify({ email: targetEmail })
        }).catch(() => null);
        emailSent = !!(mailRes && mailRes.ok);
      }

      return resp(200, {
        ok: true,
        mode,
        emailSent,
        invoice: {
          facturapi_id: String(fData.id || facturapiId),
          uuid: String(fData.uuid || ""),
          series: String(fData.series || ""),
          folio_number: Number(fData.folio_number) || 0,
          quote_number: String(fData.external_id || ""),
          total: Number(fData.total) || 0,
          currency: String(fData.currency || "MXN"),
          client_name: String((fData.customer && fData.customer.legal_name) || ""),
          client_rfc: String((fData.customer && fData.customer.tax_id) || ""),
          client_email: targetEmail,
          status: String(fData.status || "valid"),
          mode,
          verification_url: String(fData.verification_url || "")
        }
      });
    } catch (e) {
      return resp(502, { ok: false, mode, message: "Error al timbrar borrador en Facturapi: " + e.message });
    }
  }

  // 6. Eliminar un borrador / prefactura (DELETE /v2/invoices/:id sin motivo SAT)
  if (action === "delete_draft") {
    const facturapiId = String(body.facturapi_id || "").trim();
    if (!facturapiId) return resp(400, { ok: false, message: "Falta facturapi_id del borrador a eliminar." });
    try {
      const fRes = await fetch(`${FACTURAPI_BASE}/invoices/${encodeURIComponent(facturapiId)}`, {
        method: "DELETE",
        headers: facturapiHeaders(apiKey)
      });
      const fData = await fRes.json().catch(() => ({}));
      if (!fRes.ok && fRes.status !== 404) {
        return resp(fRes.status, { ok: false, message: fData.message || "No se pudo eliminar el borrador en Facturapi." });
      }
      await env.DB.prepare(
        "DELETE FROM gaso_invoices WHERE facturapi_id = ?1 AND status = 'draft'"
      ).bind(facturapiId).run().catch(() => {});
      return resp(200, { ok: true, message: "Prefactura (borrador) eliminada." });
    } catch (e) {
      return resp(502, { ok: false, message: "Error al eliminar borrador en Facturapi: " + e.message });
    }
  }

  return resp(400, { ok: false, message: "Acción de Facturapi no reconocida: " + action });
}
