import { loadFx } from "./fx.js";
import { CAT_NAMES as CT_CATS } from "./ct-excel.js";
import settings from "./settings.js";

const CACHE_TTL_MS = 5 * 60 * 1000;
let _catalogCache = null;
let _catalogLoadedAt = 0;
let _catalogCacheSig = "";

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function normSearch(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

const HTML_ENT_MAP = {
  aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú",
  Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú",
  ntilde: "ñ", Ntilde: "Ñ", uuml: "ü", Uuml: "Ü",
  iexcl: "¡", iquest: "¿", deg: "°", nbsp: " ", amp: "&",
  lt: "<", gt: ">", quot: '"', apos: "'", rdquo: '"', ldquo: '"'
};

export function decodeHtmlEntities(str) {
  let s = String(str || "");
  for (let pass = 0; pass < 2; pass++) {
    s = s
      .replace(/&#(\d+);/g, (_, n) => {
        const c = parseInt(n, 10);
        return c >= 32 && c <= 65535 ? String.fromCharCode(c) : " ";
      })
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
        const c = parseInt(h, 16);
        return c >= 32 && c <= 65535 ? String.fromCharCode(c) : " ";
      })
      .replace(/&([a-z]+);/gi, (m, k) => (HTML_ENT_MAP[k] !== undefined ? HTML_ENT_MAP[k] : m));
  }
  return s;
}

export function stripWholesalerNoise(str) {
  return decodeHtmlEntities(str)
    .replace(/<[^>]+>/g, " ")
    .replace(/precio\s+distribuidor[^.,;\n]*/gi, "")
    .replace(/venta\s+en\s+l[ií]nea\s+(no\s+)?permitida/gi, "")
    .replace(/\b(syscom|tecnosinergia|ct\s*internacional)\b/gi, "GASO")
    .replace(/\s+/g, " ")
    .trim();
}

export function cleanPublicBrand(rawBrand, desc, sku) {
  const b = String(rawBrand || "").trim();
  const up = `${b} ${desc} ${sku}`.toUpperCase();
  const known = [
    ["INTELLINET", "Intellinet"], ["UNIVIEW", "Uniview"], ["UNIARCH", "Uniarch"], ["\\bUNV\\b", "Uniview"],
    ["HIKVISION", "Hikvision"], ["DAHUA", "Dahua"], ["EPCOM", "Epcom"], ["SAXXON", "Saxxon"],
    ["EZVIZ", "EZVIZ"], ["IMOU", "Imou"], ["TP-?LINK", "TP-Link"], ["UBIQUITI", "Ubiquiti"],
    ["RUIJIE", "Ruijie"], ["MIKROTIK", "MikroTik"], ["CISCO", "Cisco"], ["GRANDSTREAM", "Grandstream"],
    ["AJAX", "Ajax"], ["ZKTECO", "ZKTeco"], ["SONOFF", "SONOFF"], ["\\bINTEL\\b", "Intel"],
    ["\\bAMD\\b", "AMD"], ["KINGSTON", "Kingston"], ["ADATA", "ADATA"], ["SAMSUNG", "Samsung"],
    ["\\bLG\\b", "LG"], ["ASUS", "ASUS"], ["GIGABYTE", "Gigabyte"], ["\\bDELL\\b", "Dell"],
    ["\\bHP\\b", "HP"], ["LENOVO", "Lenovo"], ["EPSON", "Epson"], ["BROTHER", "Brother"],
    ["CANON", "Canon"], ["WESTERN DIGITAL", "Western Digital"], ["SEAGATE", "Seagate"],
    ["TRIPP\\s*LITE", "Tripp Lite"], ["\\bAPC\\b", "APC"], ["CYBERPOWER", "CyberPower"],
    ["HONEYWELL", "Honeywell"], ["FLUKE", "Fluke"], ["XZEAL", "Xzeal"], ["MANHATTAN", "Manhattan"],
    ["STEREN", "Steren"], ["ENSON", "Enson"]
  ];
  if (!b || /^(ct|syscom|tecnosinergia|n\/a|generico|genérico)$/i.test(b)) {
    for (const [pat, label] of known) {
      if (new RegExp(pat, "i").test(up)) return label;
    }
    return "Marca Certificada";
  }
  return b;
}

export function mapPublicCategory(rawCat, desc) {
  const t = normSearch(`${rawCat} ${desc}`);
  if (/\b(camara|cctv|nvr|dvr|videovigilancia|domo|bala|ptz|colorvu|alarma)\b/.test(t)) return "Videovigilancia CCTV";
  if (/\b(wifi|wi-fi|router|switch|access point|antena|fibra|utp|cat6|enlace|conectividad|patch|rack|carril din)\b/.test(t)) return "Redes, Wi-Fi y Enlaces";
  if (/\b(biometrico|checador|control de acceso|chapa|cerradura|domotica|smart|apagador|interfon|videoportero)\b/.test(t)) return "Control de Acceso y Domótica";
  if (/\b(ups|no break|regulador|bateria|energia|inversor|supresor|fuente de poder|poe)\b/.test(t)) return "Energía, UPS y Protección";
  if (/\b(disco duro|ssd|nvme|memoria ram|microsd|nas|almacenamiento|purple|skyhawk)\b/.test(t)) return "Almacenamiento y Memorias";
  if (/\b(impresora|escaner|toner|multifuncional|miniprinter|codigo de barras|punto de venta|pos)\b/.test(t)) return "Impresión y Punto de Venta";
  if (/\b(laptop|computadora|desktop|mini pc|monitor|servidor|procesador|tarjeta madre|gabinete|teclado|mouse|licencia|mochila)\b/.test(t)) return "Cómputo, Laptops y Servidores";
  return "Accesorios y Cableado";
}

function isStoreJunkItem(sku, desc, sellMxn) {
  const n = normSearch(`${sku} ${desc}`);
  if (/\b(poster publicitario|catalogo tecnosin|flyer|folleto|calcomania|cubrebocas|kn95|pegamento|resistol|bota plastica|sin costo por promocion)\b/.test(n)) {
    return true;
  }
  if (sellMxn < 25) return true;
  if (sellMxn < 55 && !/\b(cable|conector|jack|rj45|patch|capuchon|bnc|cople)\b/.test(n)) return true;
  return false;
}

function parsePriceNum(v) {
  if (v == null || v === "") return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "object") {
    v = v.precio_distribuidor || v.precio_descuento || v.precio || v.price || v.amount || v.valor || v.value || 0;
  }
  const s = String(v).trim().replace(/[^0-9.\-]/g, "");
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

function extractTecnoItem(it, idx) {
  if (!it || typeof it !== "object") return null;
  const active = it.active !== 0 && it.active !== false && it.active !== "0";
  if (!active) return null;
  const model = String(it.modelo || it.model || it.sku || "").trim();
  const code = String(it.code || it.item_code || it.codigo || "").trim();
  const sku = model || code || ("GS-" + (idx + 1));
  const title = stripWholesalerNoise(it.titulo || it.title || it.name || it.nombre || "");
  const detail = stripWholesalerNoise(it.descripcion || it.description || it.short_description || it.specs || "");
  const desc = (title && detail && title !== detail) ? `${title} · ${detail}`.slice(0, 240) : (title || detail || sku).slice(0, 240);
  const cands = [it.precio_distribuidor, it.precio_descuento, it.sale_price, it.precio_especial, it.precio_neto, it.price, it.precio_lista, it.precio];
  let rawPrice = 0;
  for (const c of cands) {
    const n = parsePriceNum(c);
    if (n > 0) { rawPrice = n; break; }
  }
  if (!(rawPrice > 0)) return null;
  const stTot = Number(it.stock_total ?? it.stock ?? it.existencia ?? 0) || 0;
  return {
    sku,
    brand: cleanPublicBrand(it.marca || it.brand || it.brand_name, desc, sku),
    rawCat: String(it.categoria || it.category || it.category_name || ""),
    desc,
    rawPrice,
    currency: "MXN",
    stockPuebla: 0,
    stockTotal: stTot
  };
}

export function publicDto(it) {
  return {
    id: it.id,
    sku: it.sku,
    brand: it.brand,
    category: it.category,
    desc: it.desc,
    priceMxn: it.priceMxn,
    avail: it.avail,
    availLabel: it.availLabel
  };
}

export async function loadPublicCatalog(db, env) {
  let fxRate = 19.5;
  try {
    const fx = await loadFx(db);
    if (fx && Number(fx.rate) > 10) fxRate = Number(fx.rate);
  } catch (e) {}

  let marginPct = 30;
  try {
    await settings.load(db, false, env.SESSION_SECRET || "", env);
    const mCfg = Number(settings.get("SHOP_MARGIN_PCT") || env.SHOP_MARGIN_PCT || 30);
    if (Number.isFinite(mCfg) && mCfg >= 10 && mCfg <= 75) marginPct = mCfg;
  } catch (e) {}

  const sig = `${fxRate}:${marginPct}`;
  if (_catalogCache && _catalogCacheSig === sig && (Date.now() - _catalogLoadedAt < CACHE_TTL_MS)) {
    return _catalogCache;
  }

  const byKey = new Map();
  const addNormalized = (raw) => {
    if (!raw || !raw.sku || !(raw.rawPrice > 0)) return;
    const baseMxn = raw.currency === "USD" ? raw.rawPrice * fxRate : raw.rawPrice;
    const sell = round2(baseMxn / (1 - marginPct / 100));
    if (!(sell > 0)) return;

    const cleanSku = String(raw.sku).trim();
    const key = normSearch(cleanSku).replace(/[^a-z0-9]/g, "");
    if (!key) return;

    const avail = raw.stockPuebla > 0 ? "puebla" : (raw.stockTotal > 0 ? "envio" : "pedido");
    const availRank = avail === "puebla" ? 3 : (avail === "envio" ? 2 : 1);
    const prev = byKey.get(key);
    if (prev && prev._rank > availRank) return;
    if (prev && prev._rank === availRank && prev.priceMxn <= sell) return;

    const cleanDesc = stripWholesalerNoise(raw.desc || cleanSku);
    if (isStoreJunkItem(cleanSku, cleanDesc, sell)) return;

    const cat = mapPublicCategory(raw.rawCat, cleanDesc);
    const brand = cleanPublicBrand(raw.brand, cleanDesc, cleanSku);
    const descNorm = normSearch(`${cleanSku} ${cleanDesc}`);
    const isCoreGear = /\b(camara|nvr|dvr|switch|access point|router|ups|no break|disco duro|ssd|biometrico|checador|apagador|smart|laptop|servidor|antena|colorvu)\b/.test(descNorm) && sell >= 450;

    byKey.set(key, {
      id: key,
      sku: cleanSku.slice(0, 64),
      brand,
      category: cat,
      desc: cleanDesc.slice(0, 220),
      priceMxn: sell,
      avail,
      availLabel: avail === "puebla"
        ? "🟢 Entrega rápida en Puebla"
        : (avail === "envio" ? "🔵 Disponible 24–48h" : "🟡 Disponible bajo pedido"),
      _rank: availRank,
      _core: isCoreGear ? 1 : 0,
      _norm: normSearch(`${cleanSku} ${key} ${brand} ${cat} ${cleanDesc}`),
      _normClean: normSearch(`${cleanSku} ${brand} ${cleanDesc}`).replace(/[^a-z0-9]/g, ""),
      _isAcc: /\b(cable|conector|tornillo|soporte|bracket|plug|cople|etiqueta|limpiador|mousepad|adaptador|eliminador|garantia extendida)\b/.test(normSearch(cleanDesc.slice(0, 65)))
    });
  };

  try {
    const { results: partRows } = await db.prepare(
      "SELECT name, data FROM gaso_catalog_parts WHERE name IN ('syscom', 'ct') ORDER BY name, part ASC"
    ).all();

    for (const row of (partRows || [])) {
      let arr = [];
      try { arr = JSON.parse(row.data); } catch (e) {}
      if (!Array.isArray(arr)) continue;
      for (const entry of arr) {
        if (row.name === "ct" && Array.isArray(entry)) {
          addNormalized({
            sku: entry[1],
            brand: entry[2],
            rawCat: CT_CATS[entry[0]] || "General",
            desc: entry[3],
            rawPrice: Number(entry[4]) || 0,
            currency: Number(entry[5]) === 1 ? "MXN" : "USD",
            stockPuebla: 0,
            stockTotal: 1
          });
        } else if (entry && typeof entry === "object") {
          addNormalized({
            sku: entry.sku,
            brand: entry.brand,
            rawCat: entry.category || "",
            desc: entry.desc,
            rawPrice: Number(entry.rawPrice) || 0,
            currency: entry.currency === "USD" ? "USD" : "MXN",
            stockPuebla: Number(entry.stockPuebla) || 0,
            stockTotal: Number(entry.stockTotal) || 0
          });
        }
      }
    }
  } catch (e) {}

  try {
    const { results: tecRows } = await db.prepare("SELECT data FROM gaso_tecno_chunks ORDER BY idx ASC").all();
    for (const row of (tecRows || [])) {
      let arr = [];
      try { arr = JSON.parse(row.data); } catch (e) {}
      if (!Array.isArray(arr)) continue;
      arr.forEach((it, idx) => addNormalized(extractTecnoItem(it, idx)));
    }
  } catch (e) {}

  const items = Array.from(byKey.values());
  const catCounts = {};
  const brandCounts = {};
  for (const it of items) {
    catCounts[it.category] = (catCounts[it.category] || 0) + 1;
    if (it.brand && it.brand !== "Marca Certificada") {
      brandCounts[it.brand] = (brandCounts[it.brand] || 0) + 1;
    }
  }

  const categories = Object.entries(catCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ name, count }));
  const topBrands = Object.entries(brandCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 24)
    .map(([name, count]) => ({ name, count }));

  _catalogCache = { items, byId: byKey, categories, topBrands };
  _catalogCacheSig = sig;
  _catalogLoadedAt = Date.now();
  return _catalogCache;
}

const STOPWORDS = new Set([
  "para", "con", "una", "uno", "unos", "unas", "del", "las", "los", "que", "como",
  "quiero", "necesito", "busco", "precio", "cuesta", "mejor", "bueno", "algo", "sobre",
  "pero", "mas", "por", "favor", "hola", "tienes", "tienen", "recomienda", "armar",
  "equipo", "equipos", "sistema", "tienda", "gaso", "mxn", "pesos", "cual", "cuales"
]);

export function searchPublicItemsByQuery(catData, queryText, limit = 16, maxBudget = 0) {
  const qNorm = normSearch(queryText || "").replace(/[^a-z0-9\s]/g, " ").trim();
  const tokens = qNorm.split(/\s+/).filter((w) => w.length >= 2 && !STOPWORDS.has(w));
  if (!tokens.length) return [];

  const qClean = qNorm.replace(/[^a-z0-9]/g, "");
  const scored = [];
  for (const it of catData.items) {
    if (maxBudget > 0 && it.priceMxn > maxBudget * 1.15) continue;
    let hits = 0;
    let s = 0;
    for (const tk of tokens) {
      const tkSing = tk.length > 4 && tk.endsWith("s") ? tk.slice(0, -1) : tk;
      const tkC = tk.replace(/[^a-z0-9]/g, "");
      if (it.id === tkC) {
        hits += 2;
        s += 180;
      } else if (it._norm.includes(tk) || (tkSing !== tk && it._norm.includes(tkSing)) || (tkC && it._normClean.includes(tkC))) {
        hits += 1;
        s += 24;
      }
    }
    if (!hits) continue;
    if (hits >= Math.min(2, tokens.length)) s += 30;
    if (qClean && it.id === qClean) s += 200;
    s += hits * 15 + it._rank * 8 + (it._core ? 28 : 0) + (it._isAcc ? -14 : 6);
    scored.push({ it, s });
  }
  scored.sort((a, b) => b.s - a.s || a.it.priceMxn - b.it.priceMxn);
  return scored.slice(0, limit).map((x) => x.it);
}
