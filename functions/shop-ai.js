import { resp, clientIp } from "../lib/session.js";
import { loadPublicCatalog, publicDto, buildDomainContext, extractHardwareSpecs, normSearch } from "../lib/shop-catalog.js";
import llm from "../lib/llm.js";

const shopAiRateMap = new Map();
const AI_WINDOW_MS = 10 * 60 * 1000;
const AI_MAX_PER_IP = 18;

function serializeSlotsForPrompt(slotGroups) {
  const out = {};
  for (const [slot, list] of Object.entries(slotGroups)) {
    out[slot] = list.map((it) => {
      const specs = extractHardwareSpecs(it);
      const tags = [];
      if (specs.socket) tags.push("socket:" + specs.socket);
      if (specs.ramType) tags.push("ram:" + specs.ramType);
      if (specs.formFactor) tags.push("form:" + specs.formFactor);
      if (specs.watts) tags.push("psu:" + specs.watts);
      if (specs.psuIncluded) tags.push("incluyeFuente");
      if (specs.channels) tags.push(specs.channels);
      return {
        id: it.id,
        sku: it.sku,
        brand: it.brand,
        desc: it.desc,
        specs: tags.join(", "),
        priceMxn: it.priceMxn,
        avail: it.availLabel
      };
    });
  }
  return out;
}

function extractStorageGb(desc) {
  const s = normSearch(desc || "");
  const mTb = s.match(/\b(1|2|4|6|8)\s*tb\b/);
  if (mTb) return (parseInt(mTb[1], 10) || 1) * 1000;
  const mGb = s.match(/\b(120|128|240|250|256|480|500|512|960)\s*g(?:b)?\b/);
  if (mGb) return parseInt(mGb[1], 10) || 0;
  return 0;
}

function validateAndAuditRecommendations(blueprint, rawRecs, slotGroups, catData, domainCtx = {}) {
  const outItems = [];
  const seenIds = new Set();
  const warnings = [];
  const allCandidates = Object.values(slotGroups).flat();
  const { storagePref, isBudgetBuild, ramSizeReq } = domainCtx;

  for (const r of rawRecs.slice(0, 8)) {
    if (!r || !r.id) continue;
    const cleanId = normSearch(r.id).replace(/[^a-z0-9]/g, "");
    const found = catData.byId.get(cleanId) || allCandidates.find((c) => normSearch(c.sku).replace(/[^a-z0-9]/g, "") === cleanId);
    if (!found || seenIds.has(found.id)) continue;

    const specs = extractHardwareSpecs(found);
    // Regla estricta: si el usuario pidió ensamble PC escritorio / gabinete, NO dejar pasar laptops, maletines ni docks
    if (blueprint === "pc_desktop_build") {
      if (specs.isLaptop || /\b(maletin|funda|mochila|docking|tableta|tablet)\b/i.test(found._head || found.desc)) {
        continue;
      }
    }

    seenIds.add(found.id);
    outItems.push({
      role: String(r.role || found.category).slice(0, 65),
      qty: Math.max(1, Math.min(50, parseInt(r.qty, 10) || 1)),
      item: publicDto(found),
      _specs: specs,
      _raw: found
    });
  }

  // Corrector determinista de almacenamiento: si pidió 240GB / 256GB / 480GB SSD y el LLM metió 1TB por error, corregir contra el SSD real disponible en ALMACENAMIENTO_INTERNO
  if (blueprint === "pc_desktop_build" && storagePref && storagePref.targetGb > 0 && Array.isArray(slotGroups.ALMACENAMIENTO_INTERNO)) {
    const storIdx = outItems.findIndex((x) => /^(DDU|SSD)/i.test(x.item.sku) || /\b(ssd|disco duro|nvme|m\.2)\b/i.test(x.item.desc.slice(0, 50)));
    if (storIdx >= 0) {
      const chosenGb = extractStorageGb(outItems[storIdx].item.desc);
      const tgt = storagePref.targetGb;
      if (chosenGb && Math.abs(chosenGb - tgt) > 100) {
        const exactMatch = slotGroups.ALMACENAMIENTO_INTERNO.find((c) => {
          const g = extractStorageGb(c.desc);
          return g >= tgt * 0.9 && g <= tgt * 1.15 && (!isBudgetBuild || c.priceMxn < 4500);
        });
        if (exactMatch && exactMatch.id !== outItems[storIdx].item.id) {
          seenIds.delete(outItems[storIdx].item.id);
          seenIds.add(exactMatch.id);
          outItems[storIdx] = {
            role: `Almacenamiento SSD ${storagePref.label}`,
            qty: 1,
            item: publicDto(exactMatch),
            _specs: extractHardwareSpecs(exactMatch),
            _raw: exactMatch
          };
        } else {
          warnings.push(`Capacidad solicitada (${storagePref.label}): no hubo stock exacto económico; se sugiere ${chosenGb >= 1000 ? (chosenGb / 1000) + "TB" : chosenGb + "GB"}.`);
        }
      }
    }
  }

  if (blueprint === "pc_desktop_build" && outItems.length) {
    const cpus = outItems.filter((x) => /^(CPUINT|CPUAMD)/i.test(x.item.sku) || /\bprocesador\b/i.test(x.item.desc.slice(0, 40)));
    const mobos = outItems.filter((x) => /^MBD/i.test(x.item.sku) || /\b(motherboard|tarjeta madre)\b/i.test(x.item.desc.slice(0, 45)));
    const rams = outItems.filter((x) => /^MEM/i.test(x.item.sku) || /\b(memoria ram|ddr4|ddr5|udimm|dimm)\b/i.test(x.item.desc.slice(0, 55)));
    const cases = outItems.filter((x) => /^GAB/i.test(x.item.sku) && /\bgabinete\b/i.test(x.item.desc.slice(0, 35)));

    if (cpus.length && mobos.length) {
      const cSock = cpus[0]._specs.socket;
      const mSock = mobos[0]._specs.socket;
      if (cSock && mSock && cSock !== mSock) {
        warnings.push(`⚠️ Revisa compatibilidad de socket: procesador ${cSock} vs tarjeta madre ${mSock}.`);
      }
    }
    if (cpus.length) {
      const cpuTxt = cpus[0].item.desc;
      if (/\bi[3579]-\d{4,5}k[f]?\b/i.test(cpuTxt)) {
        warnings.push("Nota técnica: los procesadores Intel serie K no incluyen disipador/cooler en caja; agrega un disipador LGA1700 compatible.");
      }
      if (/\bi[3579]-\d{4,5}f\b|\bi[3579]-\d{4,5}kf\b/i.test(cpuTxt)) {
        warnings.push("Nota técnica: este procesador serie F no incluye gráficos integrados; requiere tarjeta de video dedicada.");
      }
    }
    if (mobos.length && rams.length) {
      const mRam = mobos[0]._specs.ramType;
      const rRam = rams[0]._specs.ramType;
      if (mRam && rRam && mRam !== rRam) {
        warnings.push(`⚠️ Revisa memoria RAM: la tarjeta madre usa ${mRam} y se incluyó ${rRam}.`);
      }
    }
    if (!mobos.length) warnings.push("Nota: verifica agregar una Tarjeta Madre compatible con tu procesador.");
    if (!rams.length) warnings.push("Nota: no incluimos módulo RAM UDIMM compatible directo en este bloque; un ingeniero puede confirmarte stock DDR4/DDR5 para escritorio.");
    if (cases.length && !cases[0]._specs.psuIncluded && !outItems.some((x) => /\bfuente\s+de\s+poder\b/i.test(x.item.desc.slice(0, 45)))) {
      warnings.push("Nota: el gabinete elegido no especifica fuente incluida; considera sumar Fuente de Poder ATX (500W–650W).");
    }
  }

  return {
    items: outItems.map(({ role, qty, item }) => ({ role, qty, item })),
    warnings
  };
}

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

    const cartSummary = [];
    for (const ci of cartIds) {
      const found = catData.byId.get(ci.id);
      if (found) {
        cartSummary.push({ sku: found.sku, brand: found.brand, category: found.category, desc: found.desc, priceMxn: found.priceMxn, qty: ci.qty });
      }
    }

    const domainCtx = buildDomainContext(catData, message, cartSummary);
    const { blueprint, slotGroups, candidates } = domainCtx;

    await llm.ready(context.env);
    const hasAi = await llm.configured(context.env);

    const fallbackResponse = () => {
      const picks = [];
      for (const [slot, list] of Object.entries(slotGroups)) {
        if (list[0] && picks.length < 6) {
          picks.push({ role: slot.replace(/_/g, " "), qty: 1, item: publicDto(list[0]) });
        }
      }
      const reply = picks.length
        ? `Armé una selección preliminar con **${picks.length} equipo(s) disponibles** en inventario para tu consulta "${message}".`
        : `No encontré coincidencias exactas para "${message}" en este momento. Escríbenos por WhatsApp para cotizarlo sobre pedido.`;
      return resp(200, {
        ok: true,
        aiUsed: false,
        blueprint,
        reply,
        recommendedItems: picks,
        followUpSuggestions: ["¿Necesitas ayuda de un ingeniero por WhatsApp?", "Quiero cotizar otro modelo o capacidad"]
      });
    };

    if (!hasAi) return fallbackResponse();

    const groupedPayload = serializeSlotsForPrompt(slotGroups);

    const blueprintRules = {
      pc_desktop_build: [
        "INTENCIÓN DETECTADA: ENSAMBLE / PC DE ESCRITORIO POR COMPONENTES.",
        "- ESTÁ ESTRICTAMENTE PROHIBIDO recomendar laptops, portátiles, tabletas, maletines o docks.",
        "- Arma el ensamble completo eligiendo UNA pieza compatible por cada componente disponible en CANDIDATOS_POR_COMPONENTE:",
        "  1) CPU_PROCESADOR (ej. Core i7 LGA1700)",
        "  2) TARJETA_MADRE cuyo socket (`socket:...`) COINCIDA EXACTAMENTE con el CPU elegido (ej. LGA1700 con LGA1700)",
        "  3) MEMORIA_RAM_ESCRITORIO cuyo tipo (`ram:DDR4` o `ram:DDR5`) COINCIDA con la Tarjeta Madre y sume la capacidad pedida (si son módulos de 8GB para llegar a 16GB pon `qty: 2`). Si NO hay RAM compatible en MEMORIA_RAM_ESCRITORIO, NO inventes ni metas switches/tablets/laptops: dilo con honestidad.",
        "  4) ALMACENAMIENTO_INTERNO (SSD/HDD interno de la capacidad pedida)",
        "  5) GABINETE ATX/Micro-ATX compatible",
        "  6) FUENTE_PODER ATX (inclúyela si el gabinete elegido NO tiene `incluyeFuente`)."
      ].join("\n"),
      cctv_kit: "INTENCIÓN DETECTADA: KIT VIDEOVIGILANCIA CCTV. Elige grabador (NVR si cámaras IP, XVR si cámaras HD/TurboHD) con canales suficientes, cámaras compatibles, disco duro de vigilancia (Purple/SkyHawk) y respaldo UPS si lo pidió.",
      wifi_network: "INTENCIÓN DETECTADA: RED WI-FI EMPRESARIAL. Elige Access Points reales, Switch PoE si aplica y bobina Cat6 si requiere cableado.",
      access_control: "INTENCIÓN DETECTADA: CONTROL DE ACCESO / ASISTENCIA. Elige terminal biométrica o chapas y respaldo UPS compatible.",
      laptop_request: "INTENCIÓN DETECTADA: LAPTOP / PORTÁTIL. Recomienda equipos portátiles que cumplan CPU, RAM y almacenamiento pedidos, sin accesorios de relleno no solicitados.",
      general: "INTENCIÓN GENERAL: Recomienda únicamente equipos reales pertinentes a lo que pidió el cliente, sin relleno innecesario."
    }[blueprint] || "";

    const advisorSystem = [
      "Eres el Ingeniero Asesor Técnico Senior de la Tienda GASO Ingeniería (Puebla, México).",
      "REGLAS ESTRICTAS DE INGENIERÍA Y CATÁLOGO:",
      "- NUNCA inventes precios, modelos ni IDs: solo usa `id` exactos de CANDIDATOS_POR_COMPONENTE.",
      "- NUNCA incluyas accesorios de relleno que el cliente NO pidió (prohibido meter maletines, docks, etc. salvo que los pida).",
      "- NUNCA menciones nombres de distribuidores mayoristas ni costos internos.",
      "- Verifica compatibilidad física y lógica ANTES de responder (socket CPU = socket Motherboard, DDR4 vs DDR5, Laptop vs Desktop, IP vs Analógico).",
      blueprintRules
    ].join("\n");

    const constraintsNote = blueprint === "pc_desktop_build"
      ? [
          domainCtx.isBudgetBuild ? "- PRIORIDAD ECONÓMICA: elige la opción más económica y compatible en cada slot." : "",
          domainCtx.ramSizeReq ? `- RAM SOLICITADA: ${domainCtx.ramSizeReq.toUpperCase()} exactos (o 2 módulos que sumen esa capacidad).` : "",
          domainCtx.storagePref && domainCtx.storagePref.label
            ? `- ALMACENAMIENTO SOLICITADO: ${domainCtx.storagePref.isSsd ? "SSD " : ""}${domainCtx.storagePref.label}. ELIGE DE PREFERENCIA ESA CAPACIDAD EXACTA en ALMACENAMIENTO_INTERNO (NUNCA digas que no hay ni pongas 1TB si en ALMACENAMIENTO_INTERNO aparece uno de ${domainCtx.storagePref.label}).`
            : ""
        ].filter(Boolean).join("\n")
      : "";

    const advisorPrompt = [
      cartSummary.length ? `CARRITO ACTUAL DEL CLIENTE (precios antes de IVA):\n${JSON.stringify(cartSummary)}` : "CARRITO ACTUAL DEL CLIENTE: vacío",
      constraintsNote ? `RESTRICCIONES_DEL_CLIENTE:\n${constraintsNote}` : "",
      `CANDIDATOS_POR_COMPONENTE (reales en inventario):\n${JSON.stringify(groupedPayload)}`,
      `CONSULTA DEL CLIENTE: ${message}`,
      "RESPONDE EXCLUSIVAMENTE UN OBJETO JSON VÁLIDO:",
      "{",
      '  "reply": "Explicación técnica clara, compatibilidad verificada (ej. Socket LGA1700, DDR4) y solo menciona faltantes si realmente no aparecen en CANDIDATOS_POR_COMPONENTE",',
      '  "recommendations": [',
      '    { "id": "id_exacto", "qty": 1, "role": "Rol del componente (máx 45 chars)" }',
      "  ],",
      '  "followUpSuggestions": ["Pregunta técnica útil 1", "Pregunta técnica útil 2"]',
      "}"
    ].filter(Boolean).join("\n");

    const aiRes = await llm.askJson(
      advisorPrompt,
      { system: advisorSystem, history, maxTokens: 1400, temperature: 0.25, timeoutMs: 22000 },
      context.env
    );

    if (!aiRes.ok || !aiRes.data) {
      return fallbackResponse();
    }

    const rawRecs = Array.isArray(aiRes.data.recommendations) ? aiRes.data.recommendations : [];
    const audited = validateAndAuditRecommendations(blueprint, rawRecs, slotGroups, catData, domainCtx);
    let replyText = String(aiRes.data.reply || "Aquí tienes la propuesta técnica compatible basada en nuestro inventario:");
    if (audited.warnings.length) {
      replyText += "\n\n**Revisión técnica:**\n• " + audited.warnings.join("\n• ");
    }

    const followUps = Array.isArray(aiRes.data.followUpSuggestions)
      ? aiRes.data.followUpSuggestions.map((s) => String(s || "").trim().slice(0, 95)).filter(Boolean).slice(0, 3)
      : [];

    return resp(200, {
      ok: true,
      aiUsed: true,
      blueprint,
      reply: replyText,
      recommendedItems: audited.items,
      followUpSuggestions: followUps
    });
  } catch (e) {
    return resp(500, { ok: false, message: "No se pudo procesar tu consulta en este momento." });
  }
}
