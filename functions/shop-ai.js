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

    // Expansión rápida local de sinónimos por solución (evita doble ronda LLM y baja latencia ~50%)
    const msgLower = normSearch(message);
    const budgetMatch = msgLower.match(/\$\s*([0-9][0-9,]{2,6})|hasta\s+([0-9][0-9,]{2,6})/);
    const maxBudgetRaw = budgetMatch ? Number(String(budgetMatch[1] || budgetMatch[2]).replace(/,/g, "")) : 0;
    const maxBudget = (maxBudgetRaw >= 300 && maxBudgetRaw <= 500000) ? maxBudgetRaw : 0;

    const plannedQueries = [message];
    if (/camara|cctv|videovigilancia|dvr|nvr|seguridad/.test(msgLower)) {
      plannedQueries.push("camara exterior bala", "nvr xvr 4 8 canales", "disco duro vigilancia purple", "no break ups");
    }
    if (/wifi|wi-fi|red|piso|local|oficina|oficinas|router|switch/.test(msgLower)) {
      plannedQueries.push("access point wifi", "switch poe 8 puertos", "bobina cable cat6");
    }
    if (/checador|biometrico|huella|asistencia|acceso|puerta/.test(msgLower)) {
      plannedQueries.push("checador biometrico zkteco", "no break ups", "chapa magnetica control acceso");
    }
    if (/laptop|computadora|pc|ofimatica|servidor|impresora/.test(msgLower)) {
      plannedQueries.push("laptop computadora", "no break ups", "impresora multifuncional");
    }
    if (/carrito|complement|compatibl/.test(msgLower) && cartSummary.length) {
      cartSummary.slice(0, 3).forEach((cs) => plannedQueries.push(`${cs.brand} ${cs.category}`));
    }

    const candidatesMap = new Map();
    const addCandidates = (list) => {
      for (const it of list) {
        if (!candidatesMap.has(it.id) && candidatesMap.size < 28) {
          candidatesMap.set(it.id, it);
        }
      }
    };

    for (const pq of plannedQueries.slice(0, 6)) {
      addCandidates(searchPublicItemsByQuery(catData, pq, 7, maxBudget));
    }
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
      ? aiRes.data.followUpSuggestions.map((s) => String(s || "").trim().slice(0, 95)).filter(Boolean).slice(0, 3)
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
