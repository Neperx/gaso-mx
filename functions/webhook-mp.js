import { resp } from "../lib/session.js";

function timingSafeEqualHex(a, b) {
  const sa = String(a || "").toLowerCase();
  const sb = String(b || "").toLowerCase();
  if (!sa.length || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

/**
 * Validador criptográfico HMAC-SHA256 para x-signature de Mercado Pago Webhook v2
 */
async function verifyMercadoPagoSignature(request, dataId, webhookSecret) {
  if (!webhookSecret) return false;
  const xSig = request.headers.get("x-signature");
  const xReqId = request.headers.get("x-request-id") || "";
  if (!xSig) return false;

  const parts = {};
  xSig.split(",").forEach((part) => {
    const [k, v] = part.split("=");
    if (k && v) parts[k.trim()] = v.trim();
  });

  const ts = parts.ts;
  const hash = parts.v1;
  if (!ts || !hash) return false;

  // Anti-replay: ts debe estar dentro de ±300 s (MP puede mandarlo en s o ms)
  const tsNum = Number(ts);
  if (!isFinite(tsNum) || tsNum <= 0) return false;
  const tsMs = tsNum > 1e11 ? tsNum : tsNum * 1000;
  if (Math.abs(Date.now() - tsMs) > 300 * 1000) return false;

  const manifest = `id:${dataId || ""};request-id:${xReqId};ts:${ts};`;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(manifest));
  const hex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return timingSafeEqualHex(hex, hash);
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function recomputeProjectServer(p) {
  p.items = Array.isArray(p.items) ? p.items : [];
  p.payments = Array.isArray(p.payments) ? p.payments : [];
  p.expenses = Array.isArray(p.expenses) ? p.expenses : [];
  let sub = 0;
  p.items.forEach((it) => {
    const qty = parseFloat(it.qty) || 0;
    const up = parseFloat(it.unitPrice) || 0;
    it.total = round2(qty * up);
    sub += it.total;
  });
  sub = round2(sub);
  const iva = p.useIva ? round2(sub * 0.16) : 0;
  const resico = p.useIva && p.useResico ? round2(sub * 0.0125) : 0;
  const prevBal = round2(parseFloat(p.prevBalanceAmount) || 0);
  const disc = round2(parseFloat(p.discountAmount) || 0);
  const total = round2(Math.max(0, sub + iva - resico + prevBal - disc));
  let paid = 0;
  p.payments.forEach((pay) => { paid += parseFloat(pay.amount) || 0; });
  paid = round2(paid);
  let expTotal = 0;
  p.expenses.forEach((ex) => { expTotal += parseFloat(ex.amount) || 0; });
  expTotal = round2(expTotal);
  const rawBalance = round2(total - paid);
  p.subtotalAmount = sub;
  p.ivaAmount = iva;
  p.resicoAmount = resico;
  p.prevBalanceAmount = prevBal;
  p.totalAmount = total;
  p.paidAmount = paid;
  p.expensesTotal = expTotal;
  p.netRevenue = round2(sub + prevBal - resico);
  p.netProfit = round2(p.netRevenue - expTotal);
  if (p.status === "Corte Cerrado") {
    p.carriedOverBalance = p.carriedOverBalance !== undefined ? round2(p.carriedOverBalance) : rawBalance;
    p.balanceAmount = 0;
  } else {
    p.balanceAmount = rawBalance;
  }
  return p;
}

/**
 * Webhook para recibir notificaciones de Mercado Pago (IPN / Webhooks v2)
 * URL: https://gaso-mx.pages.dev/webhook-mp (o /api/webhook-mp)
 */
export async function onRequestPost(context) {
  const request = context.request;
  const env = context.env;

  let body = {};
  try {
    body = await request.json();
  } catch (e) {
    // A veces Mercado Pago envía notification vía query params
  }

  const url = new URL(request.url);
  const topic = url.searchParams.get("topic") || body.type || body.action;
  const id = url.searchParams.get("id") || (body.data && body.data.id);

  // Obtener Access Token y Webhook Secret de Cloudflare o D1
  let accessToken = env.MP_ACCESS_TOKEN || "";
  let webhookSecret = env.MP_WEBHOOK_SECRET || "";
  if ((!accessToken || !webhookSecret) && env.DB) {
    try {
      const rows = await env.DB.prepare(
        "SELECT name, value FROM gaso_settings WHERE name IN ('MP_ACCESS_TOKEN', 'MP_WEBHOOK_SECRET')"
      ).all();
      (rows.results || []).forEach((r) => {
        if (r.name === "MP_ACCESS_TOKEN" && !accessToken) accessToken = r.value.trim();
        if (r.name === "MP_WEBHOOK_SECRET" && !webhookSecret) webhookSecret = r.value.trim();
      });
    } catch (e) {}
  }

  // Verificación: firma x-signature si hay secret; si no hay secret, se exige verificación con MP_ACCESS_TOKEN
  let verifiedByApi = false;
  if (id) {
    if (webhookSecret) {
      const isSigValid = await verifyMercadoPagoSignature(request, id, webhookSecret);
      if (!isSigValid) {
        console.warn("Firma de webhook Mercado Pago no coincide o es inválida.");
        return resp(401, { ok: false, message: "Firma inválida." });
      }
    } else {
      console.warn("[webhook-mp] MP_WEBHOOK_SECRET no configurado: se exige verificación con MP_ACCESS_TOKEN.");
      if (!accessToken) {
        console.warn("[webhook-mp] Sin MP_ACCESS_TOKEN: webhook rechazado (no verificable).");
        return resp(401, { ok: false, message: "Webhook no verificable." });
      }
    }
  }

  // Si es evento de pago aprobado, consultar detalle y actualizar estado en D1 si existe
  if ((topic === "payment" || topic === "payment.created" || topic === "payment.updated") && id && accessToken) {
    try {
      const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${id}`, {
        headers: { "Authorization": `Bearer ${accessToken}` }
      });
      if (mpRes.ok) {
        verifiedByApi = true;
        const paymentData = await mpRes.json();
        const status = paymentData.status; // 'approved', 'pending', 'rejected', etc.
        const externalRef = paymentData.external_reference; // Folio de la cotización, ej: COT-2026-001

        if (status === "approved" && externalRef && env.DB) {
          const ref = String(externalRef).trim();
          const paymentId = String(paymentData.id || id);
          const txAmount = round2(paymentData.transaction_amount || 0);
          const payDate = String(paymentData.date_approved || paymentData.date_created || new Date().toISOString()).slice(0, 10);
          const payMethod = paymentData.payment_method_id ? " (" + String(paymentData.payment_method_id).toUpperCase() + ")" : "";
          const nowTs = Date.now();

          // 1. Actualizar cotización en D1 (columna status + data JSON)
          try {
            const qRow = await env.DB.prepare(
              "SELECT number, status, data FROM gaso_quotes WHERE number = ?1 OR json_extract(data, '$.refCotFolio') = ?1 LIMIT 1"
            ).bind(ref).first();
            if (qRow && qRow.data) {
              const qObj = JSON.parse(qRow.data);
              qObj.mpPayments = Array.isArray(qObj.mpPayments) ? qObj.mpPayments : [];
              if (!qObj.mpPayments.some((m) => String(m.id || "") === paymentId)) {
                qObj.mpPayments.push({ id: paymentId, date: payDate, amount: txAmount, method: paymentData.payment_method_id || "" });
              }
              if (qObj.status === "draft" || qObj.status === "sent") qObj.status = "approved";
              qObj._u = Math.max(Number(qObj._u) || 0, nowTs);
              qObj.updatedAt = new Date().toISOString();
              await env.DB.prepare(
                "UPDATE gaso_quotes SET status = ?1, data = ?2, updated_at = CURRENT_TIMESTAMP WHERE number = ?3"
              ).bind(qObj.status, JSON.stringify(qObj), qRow.number).run();
            }
          } catch (eDb) {}

          // 2. Registrar abono automático e idempotente en el proyecto correspondiente (gaso_projects)
          try {
            const pRow = await env.DB.prepare(
              `SELECT id, data FROM gaso_projects
               WHERE json_extract(data, '$.folioCode') = ?1
                  OR json_extract(data, '$.refCotFolio') = ?1
                  OR ('NOTA-' || folio_num) = ?1
               ORDER BY updated_at DESC LIMIT 1`
            ).bind(ref).first();

            if (pRow && pRow.data && txAmount > 0) {
              const pObj = JSON.parse(pRow.data);
              pObj.payments = Array.isArray(pObj.payments) ? pObj.payments : [];
              const already = pObj.payments.some((pay) => String(pay.mpPaymentId || "") === paymentId);
              if (!already) {
                pObj.payments.push({
                  id: "mp-" + paymentId,
                  mpPaymentId: paymentId,
                  date: payDate,
                  method: "Mercado Pago",
                  concept: `Pago en línea Mercado Pago${payMethod} #${paymentId}`,
                  amount: txAmount
                });
                recomputeProjectServer(pObj);
                if (pObj.status !== "Corte Cerrado" && pObj.status !== "Cancelado") {
                  if (pObj.balanceAmount <= 0.01 && pObj.totalAmount > 0) {
                    pObj.status = "Liquidado";
                  } else if (pObj.paidAmount > 0) {
                    pObj.status = "En ejecución / Con saldo";
                  }
                }
                pObj._u = Math.max(Number(pObj._u) || 0, nowTs);
                await env.DB.prepare(
                  `UPDATE gaso_projects
                   SET status = ?1, total = ?2, paid = ?3, balance = ?4, data = ?5, updated_at = CURRENT_TIMESTAMP
                   WHERE id = ?6`
                ).bind(
                  pObj.status,
                  pObj.totalAmount,
                  pObj.paidAmount,
                  pObj.balanceAmount,
                  JSON.stringify(pObj),
                  pRow.id
                ).run();
              }
            }
          } catch (ePrj) {}
        }
      }
    } catch (err) {
      console.warn("Error al procesar webhook de Mercado Pago:", err);
    }
  }

  if (id && !webhookSecret && !verifiedByApi) {
    console.warn("[webhook-mp] Webhook sin firma y sin verificación por API: descartado.");
    return resp(401, { ok: false, message: "Webhook no verificado." });
  }

  // Mercado Pago requiere responder inmediatamente 200/201 OK para no reintentar
  return resp(200, { ok: true, received: true });
}

export async function onRequestGet(context) {
  return resp(200, { ok: true, message: "Webhook endpoint activo para Mercado Pago." });
}
