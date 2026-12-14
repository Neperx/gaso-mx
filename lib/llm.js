import settings from "./settings.js";

// Acepta modelos actuales de AI Studio / generateContent (flash, pro, etc.)
const MODEL_RE = /^gemini-[a-z0-9][a-z0-9.\-_]{1,80}$/i;
const DEFAULT_MODEL = "gemini-flash-latest";
const FALLBACK_MODELS = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-flash-latest", "gemini-flash-lite-latest"];

async function ready(env, force = false) {
  await settings.load(env && env.DB, !!force, (env && env.SESSION_SECRET) || "", env);
}

const provider = (env) => {
  const p = String(settings.get("AI_PROVIDER") || (env && env.AI_PROVIDER) || "gemini").trim().toLowerCase();
  return p === "anthropic" ? "anthropic" : "gemini";
};

async function configured(env) {
  await ready(env);
  if (provider(env) === "anthropic") {
    return !!(settings.get("ANTHROPIC_API_KEY") || (env && env.ANTHROPIC_API_KEY) || settings.get("GEMINI_API_KEY") || (env && env.GEMINI_API_KEY));
  }
  return !!(settings.get("GEMINI_API_KEY") || (env && env.GEMINI_API_KEY));
}

function resolveKey(name, env) {
  return settings.get(name) || (env && env[name]) || "";
}

const geminiBase = () => "https://generativelanguage.googleapis.com";
const errBody = (m) => JSON.stringify({ error: { message: m } });

function normalizeImages(images) {
  if (!Array.isArray(images)) return [];
  const out = [];
  for (const img of images.slice(0, 4)) {
    if (!img || typeof img !== "object") continue;
    let mime = String(img.mimeType || img.mime || "image/jpeg").trim();
    let data = String(img.data || "");
    const m = data.match(/^data:([^;]+);base64,(.+)$/i);
    if (m) {
      mime = m[1];
      data = m[2];
    }
    data = data.replace(/\s+/g, "");
    if (!/^image\/(jpeg|jpg|png|webp|gif)$/i.test(mime) || data.length < 16 || data.length > 4500000) continue;
    out.push({ mimeType: mime.toLowerCase(), data });
  }
  return out;
}

function supportsThinkingBudget(model) {
  return /^gemini-(?:2\.5|flash-latest|flash-lite-latest)/i.test(String(model || "")) && !/\bpro\b/i.test(String(model || ""));
}

function buildGeminiPayload(prompt, opts = {}, model = "") {
  const gen = {
    temperature: opts.temperature == null ? 0.25 : opts.temperature,
    maxOutputTokens: opts.maxTokens || 8192
  };
  if (opts.json) gen.responseMimeType = "application/json";
  if (!opts.noThinkingConfig && supportsThinkingBudget(model)) {
    gen.thinkingConfig = {
      thinkingBudget: Number.isFinite(Number(opts.thinkingBudget)) ? Number(opts.thinkingBudget) : 0
    };
  }

  const contents = [];
  if (Array.isArray(opts.history)) {
    for (const h of opts.history.slice(-10)) {
      if (!h || !h.text) continue;
      contents.push({
        role: h.role === "assistant" || h.role === "model" ? "model" : "user",
        parts: [{ text: String(h.text).slice(0, 2500) }]
      });
    }
  }

  const userParts = [{ text: String(prompt || "") }];
  for (const img of normalizeImages(opts.images)) {
    userParts.push({ inline_data: { mime_type: img.mimeType, data: img.data } });
  }
  contents.push({ role: "user", parts: userParts });

  const body = { contents, generationConfig: gen };
  if (opts.system && String(opts.system).trim()) {
    body.systemInstruction = { parts: [{ text: String(opts.system).slice(0, 12000) }] };
  }
  return body;
}

async function geminiCall(model, prompt, key, signal, opts) {
  const payload = buildGeminiPayload(prompt, opts, model);
  const res = await fetch(`${geminiBase()}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key
    },
    body: JSON.stringify(payload),
    signal
  });
  if (res.status === 400 && payload.generationConfig && payload.generationConfig.thinkingConfig) {
    const bodyText = await res.clone().text().catch(() => "");
    if (/thinking/i.test(bodyText)) {
      const retryPayload = buildGeminiPayload(prompt, { ...opts, noThinkingConfig: true }, model);
      return fetch(`${geminiBase()}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": key
        },
        body: JSON.stringify(retryPayload),
        signal
      });
    }
  }
  return res;
}

async function geminiRaw(prompt, signal, opts = {}, env) {
  await ready(env, false);
  let key = resolveKey("GEMINI_API_KEY", env);
  if (!key) {
    await ready(env, true);
    key = resolveKey("GEMINI_API_KEY", env);
  }
  if (!key) return { status: 500, text: errBody("GEMINI_API_KEY no está configurada en Cloudflare.") };
  let model = (opts.model && MODEL_RE.test(opts.model) ? opts.model : "") || settings.get("GEMINI_MODEL") || (env && env.GEMINI_MODEL) || DEFAULT_MODEL;
  if (!MODEL_RE.test(model)) {
    return { status: 500, text: errBody("GEMINI_MODEL tiene un formato inválido: " + model) };
  }
  const chain = [model, ...FALLBACK_MODELS].filter((m, i, a) => a.indexOf(m) === i);
  let last = null;
  for (const m of chain) {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    if (signal) signal.addEventListener("abort", onAbort);
    const timer = setTimeout(() => ctl.abort(), 14500);
    try {
      const r = await geminiCall(m, prompt, key, ctl.signal, opts);
      const text = await r.text();
      last = { status: r.status, text, model: m };
      if (![404, 429, 500, 503].includes(r.status)) return last;
    } catch (e) {
      if (signal && signal.aborted) throw e;
      last = { status: 504, text: errBody("El modelo " + m + " tardó demasiado en responder."), model: m };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }
  if (last && last.status === 404) {
    const next = await discoverFlashModel(key, chain, signal);
    if (next) {
      const r = await geminiCall(next, prompt, key, signal, opts);
      return { status: r.status, text: await r.text(), model: next };
    }
  }
  return last;
}

async function discoverFlashModel(key, skip, signal) {
  try {
    const r = await fetch(`${geminiBase()}/v1beta/models?pageSize=200`, {
      headers: { "x-goog-api-key": key },
      signal
    });
    const d = await r.json();
    const list = (d.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m) => String(m.name || "").replace(/^models\//, ""))
      .filter((n) => /flash/i.test(n) && !skip.includes(n))
      .sort((a, b) => b.length - a.length);
    return list[0] || null;
  } catch (e) {
    return null;
  }
}

async function anthropicRaw(prompt, signal, opts = {}, env) {
  await ready(env);
  const key = resolveKey("ANTHROPIC_API_KEY", env);
  if (!key) {
    return { status: 500, data: { error: { message: "ANTHROPIC_API_KEY no está configurada en Cloudflare." } } };
  }
  const model = settings.get("AI_MODEL") || (env && env.AI_MODEL) || "claude-sonnet-5-5";
  const messages = [];
  if (Array.isArray(opts.history)) {
    for (const h of opts.history.slice(-10)) {
      if (!h || !h.text) continue;
      messages.push({
        role: h.role === "assistant" || h.role === "model" ? "assistant" : "user",
        content: String(h.text).slice(0, 2500)
      });
    }
  }
  const contentBlocks = [{ type: "text", text: String(prompt || "") }];
  for (const img of normalizeImages(opts.images)) {
    contentBlocks.push({
      type: "image",
      source: { type: "base64", media_type: img.mimeType, data: img.data }
    });
  }
  messages.push({ role: "user", content: contentBlocks });

  const body = {
    model,
    max_tokens: opts.maxTokens || 8192,
    messages
  };
  if (opts.system && String(opts.system).trim()) {
    body.system = String(opts.system).slice(0, 12000);
  }
  if (opts.temperature != null) {
    body.temperature = opts.temperature;
  }

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify(body),
    signal
  });
  let data = {};
  try { data = await r.json(); } catch (e) {}
  return { status: r.ok && !data.error ? 200 : (r.status || 502), data, model };
}

async function askText(prompt, opts = {}, env) {
  await ready(env);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs || 35000);
  const prov = opts.provider === "anthropic" || opts.provider === "gemini" ? opts.provider : provider(env);
  try {
    if (prov === "anthropic" && resolveKey("ANTHROPIC_API_KEY", env)) {
      const r = await anthropicRaw(prompt, ctl.signal, opts, env);
      if (r.status !== 200) {
        return { ok: false, status: r.status, message: (r.data.error && r.data.error.message) || "Error del proveedor de IA" };
      }
      return {
        ok: true,
        provider: "anthropic",
        model: r.model,
        text: (r.data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("")
      };
    }
    const r = await geminiRaw(prompt, ctl.signal, opts, env);
    let d = {};
    try { d = JSON.parse(r.text); } catch (e) {}
    if (r.status !== 200) {
      return { ok: false, status: r.status, message: (d.error && d.error.message) || "Error del proveedor de IA" };
    }
    const parts = (((d.candidates || [])[0] || {}).content || {}).parts || [];
    return { ok: true, provider: "gemini", text: parts.map((p) => p.text || "").join(""), model: r.model };
  } catch (e) {
    return {
      ok: false,
      status: e.name === "AbortError" ? 504 : 502,
      message: e.name === "AbortError" ? "La IA tardó demasiado" : "No se pudo contactar a la IA"
    };
  } finally {
    clearTimeout(timer);
  }
}

export function extractJsonObject(text) {
  let t = String(text || "").replace(/```json/gi, "").replace(/```/g, "").trim();
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a === -1 || b === -1 || b <= a) return null;
  try {
    return JSON.parse(t.slice(a, b + 1));
  } catch (e) {
    return null;
  }
}

async function askJson(prompt, opts = {}, env) {
  const res = await askText(prompt, { ...opts, json: true }, env);
  if (!res.ok) return res;
  const parsed = extractJsonObject(res.text);
  if (!parsed) return { ok: false, status: 502, message: "La IA no devolvió JSON válido.", raw: res.text };
  return { ...res, data: parsed };
}

export { ready, provider, configured, geminiRaw, anthropicRaw, askText, askJson, DEFAULT_MODEL };
export default { ready, provider, configured, geminiRaw, anthropicRaw, askText, askJson, extractJsonObject, DEFAULT_MODEL };
