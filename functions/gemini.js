import session from "../lib/session.js";
import llm from "../lib/llm.js";

const { requireAuth } = session;

const MAX_PROMPT = 60000;
const json = (status, obj) => new Response(typeof obj === "string" ? obj : JSON.stringify(obj), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});

function sanitizeContextData(obj, maxChars = 14000) {
  try {
    const str = JSON.stringify(obj || {});
    return str.slice(0, maxChars);
  } catch (e) {
    return "{}";
  }
}

async function handleAction(action, body, opts, env) {
  const ctx = body.context && typeof body.context === "object" ? body.context : {};

  if (action === "exec_brief") {
    const prompt = [
      "Eres el Director Comercial y Financiero IA de GASO INGENIERÍA (México). Analiza el pulso operativo actual y genera un Plan de Acción Diario conciso y accionable.",
      "CONTEXTO OPERATIVO REAL (JSON):",
      sanitizeContextData(ctx, 16000),
      "DEVUELVE EXCLUSIVAMENTE UN OBJETO JSON VÁLIDO:",
      "{",
      '  "headline": "Diagnóstico breve de 1 línea sobre el estado comercial hoy",',
      '  "priorities": [',
      '    { "tag": "COBRANZA"|"CIERRE"|"TIENDA"|"LEAD_WEB"|"REACTIVAR", "title": "Acción concreta", "detail": "Por qué urge y monto/impacto", "suggestedMessage": "Mensaje corto listo para WhatsApp si aplica o vacío" }',
      "  ],",
      '  "opportunity": "Recomendación estratégica corta para subir margen o ticket promedio esta semana"',
      "}"
    ].join("\n");
    const r = await llm.askJson(prompt, { ...opts, maxTokens: 1600, temperature: 0.35 }, env);
    if (!r.ok) return json(r.status || 502, { error: { message: r.message } });
    return json(200, { ok: true, action, brief: r.data, modelUsed: r.model, provider: r.provider });
  }

  if (action === "crm_followup") {
    const prompt = [
      "Eres el Asesor Comercial Técnico de GASO INGENIERÍA (Puebla, México).",
      "Redacta un mensaje profesional, humano y directo para enviar por WhatsApp (o correo) al cliente con base en sus datos reales. Sin relleno corporativo ni promesas falsas.",
      "DATOS DEL CLIENTE / LEAD:",
      sanitizeContextData(ctx, 6000),
      "DEVUELVE EXCLUSIVAMENTE JSON VÁLIDO:",
      "{",
      '  "whatsapp": "Mensaje listo para copiar o abrir en WhatsApp (máx 420 caracteres, tono cercano de ingeniero)",',
      '  "emailSubject": "Asunto breve de correo",',
      '  "nextStep": "Siguiente acción comercial sugerida (1 línea)"',
      "}"
    ].join("\n");
    const r = await llm.askJson(prompt, { ...opts, maxTokens: 900, temperature: 0.45 }, env);
    if (!r.ok) return json(r.status || 502, { error: { message: r.message } });
    return json(200, { ok: true, action, draft: r.data, modelUsed: r.model, provider: r.provider });
  }

  if (action === "project_summary") {
    const prompt = [
      "Eres el Coordinador de Obra e Ingeniería de GASO INGENIERÍA (Puebla, México).",
      "Con base en este proyecto, redacta un mensaje claro de actualización de avance/estatus para el cliente y un checklist de cierre técnico si faltan tareas.",
      "DATOS DEL PROYECTO:",
      sanitizeContextData(ctx, 10000),
      "DEVUELVE EXCLUSIVAMENTE JSON VÁLIDO:",
      "{",
      '  "clientUpdateWa": "Mensaje profesional de avance/estado de cuenta listo para WhatsApp al cliente (incluyendo saldo si hay saldo pendiente)",',
      '  "suggestedTasks": ["Tarea técnica específica 1", "Tarea técnica específica 2", "... hasta 6 tareas cortas"]',
      "}"
    ].join("\n");
    const r = await llm.askJson(prompt, { ...opts, maxTokens: 1200, temperature: 0.3 }, env);
    if (!r.ok) return json(r.status || 502, { error: { message: r.message } });
    return json(200, { ok: true, action, result: r.data, modelUsed: r.model, provider: r.provider });
  }

  if (action === "quote_redactor") {
    const prompt = [
      "Eres el Ingeniero de Preventa y Redactor Técnico Corporativo de GASO INGENIERÍA (Puebla, México).",
      "El usuario describirá un trabajo o necesidad técnica para cotizar a un cliente corporativo que exige validación formal bajo 6 criterios obligatorios:",
      "1. Descripción clara de cada trabajo: qué se hace, para qué sirve y por qué se recomienda.",
      "2. Lista de materiales/equipos con cantidad, marca sugerida (marcas reales del mercado mexicano como Hikvision, Epcom, Ubiquiti, Panduit, Belden, Charofil, Schneider, Condumex, etc.), precio unitario aproximado realista en la moneda indicada y para qué se usará.",
      "3. Clasificación explícita de cada partida como INDISPENSABLE u OPCIONAL.",
      "4. Mano de obra SIEMPRE separada en partidas propias (category='MANO_OBRA') por cada trabajo/frente, nunca mezclada con el costo de materiales.",
      "5. Fechas estimadas de inicio y entrega.",
      "6. Garantía formal por escrito.",
      "DATOS DE LA SOLICITUD (JSON):",
      sanitizeContextData(ctx, 8000),
      "REGLAS ESTRICTAS:",
      "- Redacta en español técnico corporativo mexicano, claro, profesional y convincente para áreas de Compras y Dirección.",
      "- En 'concept' incluye el prefijo '[INDISPENSABLE]' o '[OPCIONAL]' y el nombre técnico claro.",
      "- En 'description' explica de forma estructurada y concisa: Qué incluye / Marca o especificación / Para qué sirve y por qué se recomienda.",
      "- Usa categorías válidas únicamente: 'EQUIPO', 'MATERIAL', 'MANO_OBRA', 'SERVICIO'.",
      "- Usa unidades válidas únicamente: 'Pza', 'Serv.', 'Lote', 'Mts', 'Jgo', 'Kit'.",
      "- Proporciona precios unitarios aproximados realistas (número positivo, sin símbolo de moneda) en la moneda solicitada.",
      "DEVUELVE EXCLUSIVAMENTE UN OBJETO JSON VÁLIDO:",
      "{",
      '  "summary": "Resumen ejecutivo de 1-2 líneas del alcance y beneficio para el cliente",',
      '  "items": [',
      '    { "category": "EQUIPO"|"MATERIAL"|"MANO_OBRA"|"SERVICIO", "priority": "INDISPENSABLE"|"OPCIONAL", "concept": "[INDISPENSABLE] ...", "description": "...", "quantity": 1, "unit": "Pza", "unitPrice": 1500 }',
      "  ],",
      '  "schedule": "Propuesta de fechas de inicio y entrega (ej. Inicio: 48 horas hábiles tras autorización y anticipo. Tiempo estimado de ejecución y entrega: X días hábiles).",',
      '  "warranty": "Cláusula de garantía clara (ej. 12 meses en equipos por defecto de fábrica y 6 meses en mano de obra e instalación a partir de la entrega)."',
      "}"
    ].join("\n");
    const r = await llm.askJson(prompt, { ...opts, maxTokens: 2800, temperature: 0.35 }, env);
    if (!r.ok) return json(r.status || 502, { error: { message: r.message } });
    return json(200, { ok: true, action, result: r.data, modelUsed: r.model, provider: r.provider });
  }

  if (action === "quote_item_polish") {
    const prompt = [
      "Eres el Ingeniero de Preventa Corporativo de GASO INGENIERÍA (Puebla, México).",
      "Mejora y profesionaliza la redacción de esta partida manual de cotización para que pase validación de Compras/Dirección.",
      "DATOS DE LA PARTIDA ACTUAL:",
      sanitizeContextData(ctx, 4000),
      "REGLAS:",
      "- NO cambies ni inventes precios ni cantidades.",
      "- Conserva el sentido técnico original, agregando claridad sobre: qué es o qué trabajo incluye, marca/especificación si aplica, para qué sirve y por qué se recomienda.",
      "- Si el concepto ya trae [INDISPENSABLE] u [OPCIONAL], respétalo; si no, incluye el que mejor aplique según el contexto.",
      "- Mantén el texto conciso (máx 45 palabras en descripción) para que se lea limpio en el PDF de cotización.",
      "DEVUELVE EXCLUSIVAMENTE UN OBJETO JSON VÁLIDO:",
      "{",
      '  "concept": "Título técnico corporativo mejorado",',
      '  "description": "Especificación técnica clara: para qué sirve, qué incluye y por qué se recomienda."',
      "}"
    ].join("\n");
    const r = await llm.askJson(prompt, { ...opts, maxTokens: 700, temperature: 0.3 }, env);
    if (!r.ok) return json(r.status || 502, { error: { message: r.message } });
    return json(200, { ok: true, action, result: r.data, modelUsed: r.model, provider: r.provider });
  }

  return json(400, { error: { message: "Acción de IA no reconocida: " + action } });
}

export async function onRequestPost(context) {
  const request = context.request;
  const env = context.env;

  const headers = {};
  request.headers.forEach((v, k) => { headers[k] = v; });
  const auth = await requireAuth({ headers }, env.SESSION_SECRET || "", env);
  if (auth.error) return auth.error;
  if (request.method !== "POST") return json(405, { error: { message: "Método no permitido" } });

  let b = {};
  try { b = await request.json(); } catch (e) { return json(400, { error: { message: "JSON inválido" } }); }

  const opts = { json: b.json === true };
  if (b.system) opts.system = String(b.system).slice(0, 12000);
  if (Array.isArray(b.history)) opts.history = b.history;
  if (Array.isArray(b.images)) opts.images = b.images;
  if (b.model) opts.model = String(b.model).trim();
  const mt = parseInt(b.maxTokens, 10);
  if (mt >= 256 && mt <= 8192) opts.maxTokens = mt;
  const temp = parseFloat(b.temperature);
  if (temp >= 0 && temp <= 1) opts.temperature = temp;

  await llm.ready(env);

  const action = String(b.action || "").trim();
  if (action === "warmup") {
    await llm.ready(env, true);
    const readyFlag = await llm.configured(env);
    return json(200, { ok: true, action: "warmup", ready: readyFlag, provider: llm.provider(env) });
  }
  if (action) {
    return handleAction(action, b, opts, env);
  }

  const prompt = String(b.prompt || "");
  if (!prompt || prompt.length > MAX_PROMPT) {
    return json(400, { error: { message: "Prompt vacío o demasiado largo" } });
  }

  const requestedProv = String(b.provider || "").trim().toLowerCase();
  const activeProvider = (requestedProv === "anthropic" || requestedProv === "gemini")
    ? requestedProv
    : llm.provider(env);

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 38000);
  try {
    if (activeProvider === "anthropic") {
      const r = await llm.anthropicRaw(prompt, ctl.signal, opts, env);
      if (r.status !== 200) {
        return json(r.status, { error: { message: "Claude: " + ((r.data.error && r.data.error.message) || "error del proveedor de IA") } });
      }
      const text = (r.data.content || []).filter((x) => x.type === "text").map((x) => x.text).join("");
      return json(200, { candidates: [{ content: { parts: [{ text }] } }], modelUsed: r.model, provider: activeProvider });
    }
    const r = await llm.geminiRaw(prompt, ctl.signal, opts, env);
    if (r.status !== 200) {
      let m = "error del proveedor de IA";
      try { m = JSON.parse(r.text).error.message || m; } catch (e) { /* no JSON */ }
      return json(r.status, { error: { message: "Gemini: " + m } });
    }
    let parsed = {};
    try { parsed = JSON.parse(r.text); } catch (e) { parsed = null; }
    if (parsed && typeof parsed === "object") {
      parsed.modelUsed = r.model;
      parsed.provider = "gemini";
      return json(200, parsed);
    }
    return new Response(r.text, {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
    });
  } catch (err) {
    const timeout = err.name === "AbortError";
    return json(timeout ? 504 : 502, { error: { message: timeout ? "La IA tardó demasiado en responder" : "No se pudo contactar al proveedor de IA" } });
  } finally { clearTimeout(timer); }
}
