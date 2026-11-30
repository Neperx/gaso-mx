import { resp, clientIp } from "../lib/session.js";
import { loadPublicCatalog, publicDto, searchPublicItemsByQuery, normSearch } from "../lib/shop-catalog.js";
import llm from "../lib/llm.js";

const shopAiRateMap = new Map();
const AI_WINDOW_MS = 10 * 60 * 1000;
const AI_MAX_PER_IP = 18;

export async function onRequestPost(context) {
  try {
    const db = context.env.DB;
    if (!db) return resp(500, { ok: false, message: "Servicio temporalmente no disponible." });

    let body = {};
    try {
      body = await context.request.json();
    } catch (e) {
      return resp(400, { ok: false, message: "Solicitud JSON inválida." });
    }

    if (String(body.botField || "").trim()) {
      return resp(200, { ok: true, reply: "Consulta recibida.", recommendedItems: [] });
    }

    const headers = {};
    context.request.headers.forEach((v, k) => { headers[k] = v; });
    const reqIp = clientIp({ headers });
    const now = Date.now();
    const rec = shopAiRateMap.get(reqIp);
    if (rec && rec.resetAt > now && rec.count >= AI_MAX_PER_IP) {
      return resp(429, {
        ok: false,
        message: "Has realizado muchas consultas seguidas. Espera unos minutos o contáctanos directo por WhatsApp."
      });
    }
    shopAiRateMap.set(reqIp, {
      count: (rec && rec.resetAt > now ? rec.count : 0) + 1,
      resetAt: rec && rec.resetAt > now ? rec.resetAt : now + AI_WINDOW_MS
    });

    const message = String(body.message || "").trim().slice(0, 700);
    if (message.length < 2) {
      return resp(400, { ok: false, message: "Escribe tu consulta para ayudarte." });
    }

    const history = Array.isArray(body.history)
      ? body.history
          .slice(-6)
          .filter((h) => h && typeof h.text === "string" && (h.role === "user" || h.role === "assistant"))
          .map((h) => ({ role: h.role, text: h.text.slice(0, 700) }))
      : [];

    const cartIds = Array.isArray(body.cart)
      ? body.cart.slice(0, 20).map((c) => ({
          id: normSearch(c && c.id).replace(/[^a-z0-9]/g, ""),
          qty: Math.max(1, Math.min(99, parseInt(c && c.qty, 10) || 1))
        })).filter((c) => c.id)
      : [];

    const catData = await loadPublicCatalog(db, context.env);

    // Contexto del carrito actual (solo datos públicos reales)
    const cartSummary = [];
    for (const ci of cartIds) {
      const found = catData.byId.get(ci.id);
      if (found) {
        cartSummary.push({ sku: found.sku, brand: found.brand, category: found.category, desc: found.desc, priceMxn: found.priceMxn, qty: ci.qty });
      }
    }

    await llm.ready(context.env);
    const hasAi = await llm.configured(context.env);

    let plannedQueries = [];
    let maxBudget = 0;

    if (hasAi) {
      const planPrompt = [
        "Eres el planificador de búsqueda de la Tienda Virtual GASO Ingeniería (Puebla, México: CCTV, redes Wi-Fi, energía UPS, control de acceso, cómputo e impresión).",
        "Convierte la solicitud del cliente en 1 a 5 búsquedas técnicas cortas (2 a 4 palabras en español) para consultar el inventario real.",
        "Si pide un sistema completo (ej. cámaras para negocio o Wi-Fi para casa 2 pisos), incluye búsquedas separadas por componente necesario (cámaras, NVR/XVR, disco vigilancia, UPS o access point, switch PoE, bobina cat6).",
        "Si menciona presupuesto máximo total, ponlo aproximado por equipo o en maxBudgetMxn (0 si no menciona).",
        history.length ? ("CONVERSACIÓN PREVIA:\n" + history.map((h) => `${h.role === "user" ? "CLIENTE" : "ASESOR"}: ${h.text}`).join("\n")) : "",
        `CONSULTA DEL CLIENTE: ${message}`,
        'RESPONDE SOLO JSON: {"queries": ["..."], "maxBudgetMxn": 0}'
      ].filter(Boolean).join("\n");

      const planRes = await llm.askJson(planPrompt, { maxTokens: 320, temperature: 0.15, timeoutMs: 12000 }, context.env);
      if (planRes.ok && planRes.data && Array.isArray(planRes.data.queries)) {
        plannedQueries = planRes.data.queries.map((q) => String(q || "").trim().slice(0, 60)).filter(Boolean).slice(0, 5);
        const mb = Number(planRes.data.maxBudgetMxn) || 0;
        if (mb >= 300 && mb <= 500000) maxBudget = mb;
      }
    }

    if (!plannedQueries.length) plannedQueries = [message];

    const candidatesMap = new Map();
    const addCandidates = (list) => {
      for (const it of list) {
        if (!candidatesMap.has(it.id) && candidatesMap.size < 38) {
          candidatesMap.set(it.id, it);
        }
      }
    };

    for (const pq of plannedQueries) {
      addCandidates(searchPublicItemsByQuery(catData, pq, 9, maxBudget));
    }
    addCandidates(searchPublicItemsByQuery(catData, message, 10, maxBudget));
    const candidates = Array.from(candidatesMap.values());

    // Fallback determinista si no hay llave IA o falla el proveedor
    const fallbackResponse = (reasonNote) => {
      const top = candidates.slice(0, 4).map((it) => ({
        role: it.category,
        qty: 1,
        item: publicDto(it)
      }));
      const reply = top.length
        ? `Encontré **${top.length} opción(es) disponibles** en nuestro catálogo relacionadas con "${message}". Puedes revisarlas aquí abajo, agregarlas al carrito o pedir apoyo a un ingeniero por WhatsApp.`
        : `No encontré coincidencias exactas para "${message}" en este momento${reasonNote ? " (" + reasonNote + ")" : ""}. Prueba con otro modelo/marca o escríbenos por WhatsApp para cotizarlo sobre pedido.`;
      return resp(200, {
        ok: true,
        aiUsed: false,
        reply,
        recommendedItems: top,
        followUpSuggestions: ["Kit 4 cámaras IP exterior", "Wi-Fi empresarial 2 pisos", "No-Break UPS respaldo"]
      });
    };

    if (!hasAi) {
      return fallbackResponse("");
    }

    const compactCandidates = candidates.map((it) => ({
      id: it.id,
      sku: it.sku,
      brand: it.brand,
      cat: it.category,
      desc: it.desc,
      priceMxn: it.priceMxn,
      avail: it.availLabel
    }));

    const advisorSystem = [
      "Eres el Ingeniero Asesor Virtual de la Tienda GASO Ingeniería (Puebla, México).",
      "Ayudas a clientes finales y empresas a elegir equipos reales de videovigilancia, redes Wi-Fi, respaldo UPS, control de acceso y cómputo.",
      "REGLAS ESTRICTAS:",
      "- NUNCA inventes precios, modelos ni IDs: solo puedes recomendar productos que aparezcan exactamente en CANDIDATOS_CATALOGO usando su `id` exacto.",
      "- NUNCA menciones nombres de distribuidores mayoristas ni costos internos. Los precios mostrados ya son precio público antes de IVA.",
      "- Sé claro, amigable, honesto y técnico sin ser abrumador. Si faltó algún dato para afinar (ej. metros de distancia o si requiere instalación), pregúntalo brevemente al final.",
      "- Recomienda entre 0 y 5 productos concretos y explica en 1 frase corta el rol de cada uno (y la compatibilidad entre sí o con su carrito actual)."
    ].join("\n");

    const advisorPrompt = [
      cartSummary.length ? `CARRITO ACTUAL DEL CLIENTE (precios antes de IVA):\n${JSON.stringify(cartSummary)}` : "CARRITO ACTUAL DEL CLIENTE: vacío",
      `CANDIDATOS_CATALOGO (${compactCandidates.length} reales en stock/pedido):\n${JSON.stringify(compactCandidates)}`,
      `CONSULTA DEL CLIENTE: ${message}`,
      "RESPONDE EXCLUSIVAMENTE UN OBJETO JSON VÁLIDO:",
      "{",
      '  "reply": "Explicación técnica amable y concisa en español (puedes usar **negritas**)",',
      '  "recommendations": [',
      '    { "id": "id_exacto_de_CANDIDATOS", "qty": 1, "role": "Para qué sirve en esta solución (máx 45 chars)" }',
      "  ],",
      '  "followUpSuggestions": ["Pregunta sugerida corta 1", "Pregunta sugerida corta 2"]',
      "}"
    ].join("\n");

    const aiRes = await llm.askJson(
      advisorPrompt,
      { system: advisorSystem, history, maxTokens: 1400, temperature: 0.35, timeoutMs: 22000 },
      context.env
    );

    if (!aiRes.ok || !aiRes.data) {
      return fallbackResponse("");
    }

    const outItems = [];
    const seenIds = new Set();
    const rawRecs = Array.isArray(aiRes.data.recommendations) ? aiRes.data.recommendations : [];
    for (const r of rawRecs.slice(0, 6)) {
      if (!r || !r.id) continue;
      const cleanId = normSearch(r.id).replace(/[^a-z0-9]/g, "");
      const found = catData.byId.get(cleanId) || candidates.find((c) => normSearch(c.sku).replace(/[^a-z0-9]/g, "") === cleanId);
      if (!found || seenIds.has(found.id)) continue;
      seenIds.add(found.id);
      outItems.push({
        role: String(r.role || found.category).slice(0, 65),
        qty: Math.max(1, Math.min(50, parseInt(r.qty, 10) || 1)),
        item: publicDto(found)
      });
    }

    const followUps = Array.isArray(aiRes.data.followUpSuggestions)
      ? aiRes.data.followUpSuggestions.map((s) => String(s || "").trim().slice(0, 60)).filter(Boolean).slice(0, 3)
      : [];

    return resp(200, {
      ok: true,
      aiUsed: true,
      reply: String(aiRes.data.reply || "Aquí tienes mi recomendación técnica basada en nuestro catálogo actual:"),
      recommendedItems: outItems,
      followUpSuggestions: followUps
    });
  } catch (e) {
    return resp(500, { ok: false, message: "No se pudo procesar tu consulta en este momento." });
  }
}
