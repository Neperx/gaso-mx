import { loadFx } from "./fx.js";
import { CAT_NAMES as CT_CATS } from "./ct-excel.js";
import settings from "./settings.js";

const CACHE_TTL_MS = 5 * 60 * 1000;
let _catalogCache = null;
let _catalogLoadedAt = 0;
let _catalogCacheSig = "";
let _catalogInflight = null;

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function normSearch(str) {
  const s = String(str || "").toLowerCase();
  if (!/[^\x00-\x7f]/.test(s)) return s;
  return s
    .replace(/[áàäâ]/g, "a")
    .replace(/[éèëê]/g, "e")
    .replace(/[íìïî]/g, "i")
    .replace(/[óòöô]/g, "o")
    .replace(/[úùüû]/g, "u")
    .replace(/ñ/g, "n");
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
  if (!s.includes("&")) return s;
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
    if (!s.includes("&")) break;
  }
  return s;
}

const RE_HTML_TAG = /<[^>]+>/g;
const RE_DIST_NOISE = /precio\s+distribuidor[^.,;\n]*/gi;
const RE_ONLINE_NOISE = /venta\s+en\s+l[ií]nea\s+(no\s+)?permitida/gi;
const RE_WHOLESALER = /\b(syscom|tecnosinergia|ct\s*internacional)\b/gi;

export function stripWholesalerNoise(str) {
  let s = decodeHtmlEntities(str);
  if (s.includes("<")) s = s.replace(RE_HTML_TAG, " ");
  s = s.replace(RE_DIST_NOISE, "").replace(RE_ONLINE_NOISE, "").replace(RE_WHOLESALER, "GASO");
  return s.replace(/\s+/g, " ").trim();
}

const KNOWN_BRAND_RULES = [
  [/INTELLINET/i, "Intellinet"], [/UNIVIEW/i, "Uniview"], [/UNIARCH/i, "Uniarch"], [/\bUNV\b/i, "Uniview"],
  [/HIKVISION/i, "Hikvision"], [/DAHUA/i, "Dahua"], [/EPCOM/i, "Epcom"], [/SAXXON/i, "Saxxon"],
  [/EZVIZ/i, "EZVIZ"], [/IMOU/i, "Imou"], [/TP-?LINK/i, "TP-Link"], [/UBIQUITI/i, "Ubiquiti"],
  [/RUIJIE/i, "Ruijie"], [/MIKROTIK/i, "MikroTik"], [/CISCO/i, "Cisco"], [/GRANDSTREAM/i, "Grandstream"],
  [/AJAX/i, "Ajax"], [/ZKTECO/i, "ZKTeco"], [/SONOFF/i, "SONOFF"], [/\bINTEL\b/i, "Intel"],
  [/\bAMD\b/i, "AMD"], [/KINGSTON/i, "Kingston"], [/ADATA/i, "ADATA"], [/SAMSUNG/i, "Samsung"],
  [/\bLG\b/i, "LG"], [/ASUS/i, "ASUS"], [/GIGABYTE/i, "Gigabyte"], [/\bDELL\b/i, "Dell"],
  [/\bHP\b/i, "HP"], [/LENOVO/i, "Lenovo"], [/EPSON/i, "Epson"], [/BROTHER/i, "Brother"],
  [/CANON/i, "Canon"], [/WESTERN DIGITAL/i, "Western Digital"], [/SEAGATE/i, "Seagate"],
  [/TRIPP\s*LITE/i, "Tripp Lite"], [/\bAPC\b/i, "APC"], [/CYBERPOWER/i, "CyberPower"],
  [/HONEYWELL/i, "Honeywell"], [/FLUKE/i, "Fluke"], [/XZEAL/i, "Xzeal"], [/MANHATTAN/i, "Manhattan"],
  [/STEREN/i, "Steren"], [/ENSON/i, "Enson"]
];
const RE_GENERIC_BRAND = /^(ct|syscom|tecnosinergia|n\/a|generico|genérico)$/i;

export function cleanPublicBrand(rawBrand, desc, sku) {
  const b = String(rawBrand || "").trim();
  if (!b || RE_GENERIC_BRAND.test(b)) {
    const up = `${desc} ${sku}`;
    for (let i = 0; i < KNOWN_BRAND_RULES.length; i++) {
      if (KNOWN_BRAND_RULES[i][0].test(up)) return KNOWN_BRAND_RULES[i][1];
    }
    return "Marca Certificada";
  }
  return b;
}

const RE_CAT_COMP_SKU = /^(MBD|CPUINT|CPUAMD|MEM|GAB|COM|MON|REL)/i;
const RE_CAT_MEM_SKU = /^(MEM|DDU|SSD)/i;
const RE_CAT_COMP_HEAD = /\b(computadora portatil|laptop|notebook|procesador\s+(intel|amd|core|ryzen)|motherboard|tarjeta madre|gabinete\s+(gamer|mini|micro|atx)|desktop)\b/;
const RE_CAT_MEM_HEAD = /\b(memoria ram|disco duro|\bssd\b|nvme|microsd|\bnas\b|purple|skyhawk)\b/;
const RE_CAT_PWR_HEAD = /\b(fuente de poder|no break|\bups\b|regulador|bateria|supresor)\b/;

export function mapPublicCategory(rawCatNorm, descNorm, skuUp) {
  const head = descNorm.slice(0, 72);
  if (RE_CAT_COMP_SKU.test(skuUp) || RE_CAT_COMP_HEAD.test(head)) {
    if (RE_CAT_MEM_SKU.test(skuUp) || RE_CAT_MEM_HEAD.test(head)) return "Almacenamiento y Memorias";
    return "Cómputo, Laptops y Servidores";
  }
  if (RE_CAT_PWR_HEAD.test(head)) return "Energía, UPS y Protección";
  if (RE_CAT_MEM_SKU.test(skuUp) || RE_CAT_MEM_HEAD.test(head)) return "Almacenamiento y Memorias";
  const t = rawCatNorm ? `${rawCatNorm} ${descNorm}` : descNorm;
  if (/\b(camara|cctv|nvr|dvr|videovigilancia|domo|bala|ptz|colorvu|alarma)\b/.test(t)) return "Videovigilancia CCTV";
  if (/\b(wifi|wi-fi|router|switch|access point|antena|fibra|utp|cat6|enlace|conectividad|patch|rack|carril din)\b/.test(t)) return "Redes, Wi-Fi y Enlaces";
  if (/\b(biometrico|checador|control de acceso|chapa|cerradura|domotica|smart|apagador|interfon|videoportero)\b/.test(t)) return "Control de Acceso y Domótica";
  if (/\b(ups|no break|regulador|bateria|energia|inversor|supresor|fuente de poder|poe)\b/.test(t)) return "Energía, UPS y Protección";
  if (/\b(disco duro|ssd|nvme|memoria ram|microsd|nas|almacenamiento|purple|skyhawk)\b/.test(t)) return "Almacenamiento y Memorias";
  if (/\b(impresora|escaner|toner|multifuncional|miniprinter|codigo de barras|punto de venta|pos)\b/.test(t)) return "Impresión y Punto de Venta";
  if (/\b(laptop|computadora|desktop|mini pc|monitor|servidor|procesador|tarjeta madre|gabinete|teclado|mouse|licencia|mochila)\b/.test(t)) return "Cómputo, Laptops y Servidores";
  return "Accesorios y Cableado";
}

const RE_JUNK_PROMO = /\b(poster publicitario|catalogo tecnosin|flyer|folleto|calcomania|cubrebocas|kn95|pegamento|resistol|bota plastica|sin costo por promocion)\b/;
const RE_CHEAP_VALID = /\b(cable|conector|jack|rj45|patch|capuchon|bnc|cople)\b/;

function isStoreJunkItem(descNorm, sellMxn) {
  if (sellMxn < 25) return true;
  if (RE_JUNK_PROMO.test(descNorm)) return true;
  if (sellMxn < 55 && !RE_CHEAP_VALID.test(descNorm)) return true;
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

const RE_CORE_GEAR = /\b(camara|nvr|dvr|switch|access point|router|ups|no break|disco duro|ssd|biometrico|checador|apagador|smart|laptop|servidor|antena|colorvu|procesador|motherboard|tarjeta madre|gabinete|memoria ram)\b/;
const RE_IS_ACC = /\b(cable|conector|tornillo|soporte|bracket|plug|cople|etiqueta|limpiador|mousepad|adaptador|eliminador|garantia extendida)\b/;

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
  if (_catalogInflight) {
    return _catalogInflight;
  }

  _catalogInflight = (async () => {
  const byKey = new Map();
  const addNormalized = (raw) => {
    if (!raw || !raw.sku || !(raw.rawPrice > 0)) return;
    const baseMxn = raw.currency === "USD" ? raw.rawPrice * fxRate : raw.rawPrice;
    const sell = round2(baseMxn / (1 - marginPct / 100));
    if (!(sell > 0)) return;

    const cleanSku = String(raw.sku).trim();
    const skuLow = cleanSku.toLowerCase();
    const key = skuLow.replace(/[^a-z0-9]/g, "");
    if (!key) return;

    const avail = raw.stockPuebla > 0 ? "puebla" : (raw.stockTotal > 0 ? "envio" : "pedido");
    const availRank = avail === "puebla" ? 3 : (avail === "envio" ? 2 : 1);
    const prev = byKey.get(key);
    if (prev && prev._rank > availRank) return;
    if (prev && prev._rank === availRank && prev.priceMxn <= sell) return;

    const cleanDesc = stripWholesalerNoise(raw.desc || cleanSku);
    const descNorm = normSearch(cleanDesc);
    if (isStoreJunkItem(descNorm, sell)) return;

    const skuUp = cleanSku.toUpperCase();
    const rawCatNorm = raw.rawCat ? normSearch(raw.rawCat) : "";
    const cat = mapPublicCategory(rawCatNorm, descNorm, skuUp);
    const brand = cleanPublicBrand(raw.brand, cleanDesc, cleanSku);
    const brandNorm = brand.toLowerCase();
    const headNorm = descNorm.slice(0, 72);
    const isCoreGear = RE_CORE_GEAR.test(descNorm) && sell >= 450;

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
      _skuUp: skuUp,
      _head: headNorm,
      _norm: `${skuLow} ${key} ${brandNorm} ${descNorm}`,
      _normClean: `${key}${brandNorm}${headNorm.replace(/[^a-z0-9]/g, "")}`,
      _isAcc: RE_IS_ACC.test(headNorm)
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
  })();

  try {
    return await _catalogInflight;
  } finally {
    _catalogInflight = null;
  }
}

const STOPWORDS = new Set([
  "para", "con", "una", "uno", "unos", "unas", "del", "las", "los", "que", "como",
  "quiero", "necesito", "busco", "precio", "cuesta", "mejor", "bueno", "algo", "sobre",
  "pero", "mas", "por", "favor", "hola", "tienes", "tienen", "recomienda", "armar",
  "equipo", "equipos", "sistema", "tienda", "gaso", "mxn", "pesos", "cual", "cuales"
]);

export function normalizeTechTypos(str) {
  return normSearch(str || "")
    .replace(/\bwi[\s\-]?fi\b/g, "wifi")
    .replace(/\bwiffi\b/g, "wifi")
    .replace(/\bdiscoduro[a-z]?\b/g, "disco duro")
    .replace(/\bdiscos?duros?\b/g, "disco duro")
    .replace(/\btargeta\b/g, "tarjeta")
    .replace(/\bgab[ei]+n[ae]+t+[ae]?\b/g, "gabinete")
    .replace(/\bprocesdor\b/g, "procesador")
    .replace(/\bcamras?\b/g, "camara")
    .replace(/\bnobreak\b/g, "no break")
    .replace(/\b(ax|ac|be|cat)\s+(\d{1,5})\b/g, "$1$2")
    .replace(/\b(\d+)\s*(gb|tb|mp|ch|w|mbps|gbps|ghz|mhz)\b/gi, "$1$2");
}

export function extractHardwareSpecs(it) {
  const n = normSearch(`${it.sku} ${it.desc}`);
  const head = it._head || normSearch(String(it.desc || "").slice(0, 72));
  const sockM = n.match(/\b(lga\s?1700|lga\s?1200|lga\s?1151|lga\s?1851|am4|am5)\b/i);
  const ramM = n.match(/\b(ddr4|ddr5|d4|d5)\b/i);
  const wattsM = n.match(/\b(400|450|500|550|600|650|700|750|800|850|1000)\s*w\b/i);
  const formM = n.match(/\b(micro\s*atx|m-?atx|mini\s*itx|atx|e-?atx)\b/i);
  const chM = n.match(/\b(4|8|16|32)\s*(ch|canales?)\b/i);
  const isLaptop = /\b(laptop|portatil|notebook|macbook|chromebook)\b/.test(head) || /^(COM|LAP)/i.test(it._skuUp || "");
  const isBareboneOrDesktopPc = /\b(barebone|mini pc|computadora de escritorio|pc gamer|pc desktop|thinkcentre|optiplex|prodesk)\b/.test(head);
  let ramType = "";
  if (ramM) ramType = /5/.test(ramM[1]) ? "DDR5" : "DDR4";
  return {
    socket: sockM ? sockM[1].toUpperCase().replace(/\s+/g, "") : "",
    ramType,
    watts: wattsM ? wattsM[1] + "W" : "",
    formFactor: formM ? formM[1].toUpperCase() : "",
    channels: chM ? chM[1] + "ch" : "",
    psuIncluded: /\b(con fuente|incluye fuente|fuente(\s+de\s+poder)?\s*(\d+\s*w)?\s*incluida|fuente\s+(de\s+poder\s+)?\d+\s*w)\b/.test(n) && !/\bsin fuente\b/.test(n),
    isLaptop,
    isBareboneOrDesktopPc
  };
}

export function searchPublicItemsByQuery(catData, queryText, limit = 16, maxBudget = 0, opts = {}) {
  const qNorm = normalizeTechTypos(queryText || "").replace(/[^a-z0-9\s]/g, " ").trim();
  const tokens = qNorm.split(/\s+/).filter((w) => w.length >= 2 && !STOPWORDS.has(w));
  if (!tokens.length && !opts.requireRe) return [];

  const qClean = qNorm.replace(/[^a-z0-9]/g, "");
  const scored = [];
  for (const it of catData.items) {
    if (maxBudget > 0 && it.priceMxn > maxBudget * 1.15) continue;
    if (opts.minPrice && it.priceMxn < opts.minPrice) continue;
    if (opts.excludeRe && (opts.excludeRe.test(it._norm) || opts.excludeRe.test(it._skuUp || ""))) continue;
    if (opts.excludeHeadRe && opts.excludeHeadRe.test(it._head || "")) continue;
    if (opts.requireRe && !opts.requireRe.test(`${it._skuUp || ""} ${it._norm}`)) continue;

    let hits = 0;
    let s = 0;
    const head = it._head || "";
    for (const tk of tokens) {
      const tkSing = tk.length > 4 && tk.endsWith("s") ? tk.slice(0, -1) : tk;
      const tkC = tk.replace(/[^a-z0-9]/g, "");
      if (it.id === tkC) {
        hits += 2;
        s += 220;
      } else if (head.includes(tk) || (tkSing !== tk && head.includes(tkSing))) {
        hits += 1;
        s += 48;
      } else if (it._norm.includes(tk) || (tkSing !== tk && it._norm.includes(tkSing)) || (tkC && it._normClean.includes(tkC))) {
        hits += 1;
        s += 16;
      }
    }
    if (tokens.length && !hits && !opts.allowZeroToken) continue;
    if (tokens.length && hits >= Math.min(2, tokens.length)) s += 32;
    if (qClean && it.id === qClean) s += 200;
    if (opts.preferSkuRe && opts.preferSkuRe.test(it._skuUp || "")) s += 90;
    if (opts.preferHeadRe && opts.preferHeadRe.test(head)) s += 65;
    if (opts.preferBudget) s -= Math.min(80, Math.round(it.priceMxn / 250));
    s += hits * 12 + it._rank * 8 + (it._core ? 20 : 0) + (it._isAcc ? -18 : 6);
    scored.push({ it, s });
  }
  scored.sort((a, b) => b.s - a.s || a.it.priceMxn - b.it.priceMxn);
  return scored.slice(0, limit).map((x) => x.it);
}

export function detectStoragePreference(normMsg) {
  const q = normalizeTechTypos(normMsg || "");
  const isSsd = /\b(ssd|nvme|m\.2|solido)\b/.test(q);
  const isServer = /\b(servidor|server|hpe|proliant|poweredge|xeon|sas)\b/.test(q);
  let targetGb = 0;
  const mTb = q.match(/\b(1|2|4|6|8)\s*tb\b/);
  const mGb = q.match(/(?:\b(120|128|240|250|256|480|500|512|960)\s*g(?:b)?\b|(?:ssd|nvme|m\.2|disco(?:\s+duro)?|almacenamiento)\s+(?:de\s+)?(120|128|240|250|256|480|500|512|960)\b)/);
  if (mGb) targetGb = parseInt(mGb[1] || mGb[2], 10) || 0;
  else if (mTb) targetGb = (parseInt(mTb[1], 10) || 1) * 1000;

  let queryLadder = ["1tb 1000gb"];
  if (targetGb === 120 || targetGb === 128) queryLadder = ["120gb 120g 128gb 128g", "240gb 240g 256gb"];
  else if (targetGb >= 240 && targetGb <= 256) queryLadder = ["240gb 240g 250gb 256gb", "480gb 480g 500gb 512gb"];
  else if (targetGb >= 480 && targetGb <= 512) queryLadder = ["480gb 480g 500gb 512gb", "1tb 1000gb"];
  else if (targetGb >= 2000) queryLadder = [`${Math.round(targetGb / 1000)}tb`];
  else if (targetGb === 0) queryLadder = isSsd ? ["480gb 500gb 512gb 240gb 240g 1tb"] : ["1tb 500gb 480gb"];

  return {
    isSsd,
    isServer,
    targetGb,
    label: targetGb ? (targetGb >= 1000 ? `${Math.round(targetGb / 1000)}TB` : `${targetGb}GB`) : "",
    queryLadder
  };
}

export function detectSolutionBlueprint(queryText) {
  const q = normalizeTechTypos(queryText || "");
  const mentionsLaptop = /\b(laptop|portatil|notebook|macbook|ultrabook)\b/.test(q);
  const mentionsDesktopParts = /\b(gabinete|tarjeta madre|motherboard|fuente de poder|procesador)\b/.test(q) ||
    (/\b(computadora|pc|cpu)\b/.test(q) && /\b(ram|disco|ssd|nvme|i3|i5|i7|i9|ryzen)\b/.test(q) && !mentionsLaptop);

  if (!mentionsLaptop && mentionsDesktopParts) return "pc_desktop_build";
  if (mentionsLaptop) return "laptop_request";
  if (/\b(camara|cctv|videovigilancia|dvr|nvr|xvr|colorvu)\b/.test(q)) return "cctv_kit";
  if (/\b(wifi|wi-fi|access point|switch|router|red\b|antena|enlace)\b/.test(q)) return "wifi_network";
  if (/\b(checador|biometrico|control de acceso|chapa|cerradura|biotime)\b/.test(q)) return "access_control";
  return "general";
}

export function buildDomainContext(catData, message, cartSummary = []) {
  const normMsg = normalizeTechTypos(message);
  const blueprint = detectSolutionBlueprint(normMsg);
  const isBudgetBuild = /\b(economico|economica|economicos|economicas|barato|barata|basico|basica|ofimatica)\b/.test(normMsg);
  const budgetMatch = normMsg.match(/\$\s*([0-9][0-9,]{2,6})|hasta\s+([0-9][0-9,]{2,6})/);
  const maxBudgetRaw = budgetMatch ? Number(String(budgetMatch[1] || budgetMatch[2]).replace(/,/g, "")) : 0;
  const maxBudget = (maxBudgetRaw >= 300 && maxBudgetRaw <= 500000) ? maxBudgetRaw : 0;
  const storagePref = detectStoragePreference(normMsg);
  const ramSizeReq = /\b32\s*g(?:b)?\b/i.test(normMsg) ? "32gb" : (/\b16\s*g(?:b)?\b/i.test(normMsg) ? "16gb" : (/\b8\s*g(?:b)?\b/i.test(normMsg) ? "8gb" : "16gb"));

  const slotGroups = {};
  const allMap = new Map();
  const pushSlot = (slotName, list) => {
    const clean = [];
    for (const it of list) {
      if (!it) continue;
      clean.push(it);
      if (!allMap.has(it.id)) allMap.set(it.id, it);
    }
    if (clean.length) slotGroups[slotName] = clean;
  };

  if (blueprint === "pc_desktop_build") {
    const cpuTier = /\bi9\b/.test(normMsg) ? "i9" : (/\bi7\b/.test(normMsg) ? "core i7" : (/\bi5\b/.test(normMsg) ? "core i5" : (/\bi3\b/.test(normMsg) ? "core i3" : (/\bryzen\s*7\b/.test(normMsg) ? "ryzen 7" : (/\bryzen\s*5\b/.test(normMsg) ? "ryzen 5" : "procesador")))));
    const isAmd = /\bryzen|amd|am4|am5\b/.test(normMsg);
    const excludeDesktopNonParts = /\b(laptop|portatil|notebook|tableta|tablet|maletin|funda|mochila|docking|rack|switch|router)\b/i;

    pushSlot("CPU_PROCESADOR", searchPublicItemsByQuery(catData, `${cpuTier} procesador`, 6, maxBudget, {
      requireRe: /^(CPUINT|CPUAMD)|\bprocesador\s+(intel|amd|core|ryzen)\b/i,
      excludeHeadRe: /\b(laptop|portatil|mini pc|barebone|computadora|tableta|router|switch)\b/i,
      preferSkuRe: /^(CPUINT|CPUAMD)/i,
      preferBudget: isBudgetBuild,
      allowZeroToken: true
    }));

    const cpuSockets = (slotGroups.CPU_PROCESADOR || []).map((c) => extractHardwareSpecs(c).socket).filter(Boolean);
    const sockHint = isAmd ? "am4 am5 b550 b650" : (cpuSockets[0] || "lga1700 b760 h610");
    pushSlot("TARJETA_MADRE", searchPublicItemsByQuery(catData, `motherboard ${sockHint}`, 6, maxBudget, {
      requireRe: /^MBD|\b(motherboard|tarjeta madre)\b/i,
      excludeHeadRe: /\b(gabinete|laptop|portatil|mini pc|computadora)\b/i,
      preferSkuRe: /^MBD/i,
      preferBudget: isBudgetBuild,
      allowZeroToken: true
    }));

    let ramItems = searchPublicItemsByQuery(catData, `memoria ram ${ramSizeReq} ddr4 ddr5`, 6, maxBudget, {
      requireRe: /^(MEM|DDUMEM)|\bmemoria\s*(ram)?\b.*\b(ddr4|ddr5|udimm|dimm)\b/i,
      excludeHeadRe: /\b(laptop|portatil|computadora|mini pc|tableta|tablet|switch|servidor|thinkcentre|barebone)\b/i,
      excludeRe: /\b(laptop|portatil|notebook|so-?dimm)\b/i,
      preferSkuRe: /^MEM/i,
      preferBudget: isBudgetBuild,
      allowZeroToken: true
    });
    if (!ramItems.length) {
      ramItems = searchPublicItemsByQuery(catData, `memoria ram ddr4 ddr5 16gb 8gb`, 6, maxBudget, {
        requireRe: /^MEM|\bmemoria\s+ram\b/i,
        excludeHeadRe: /\b(laptop|portatil|computadora|mini pc|tableta|tablet|switch|thinkcentre)\b/i,
        preferSkuRe: /^MEM/i,
        preferBudget: isBudgetBuild,
        allowZeroToken: true
      });
    }
    pushSlot("MEMORIA_RAM_ESCRITORIO", ramItems);

    const storList = [];
    const storSeen = new Set();
    const storExclRe = storagePref.isServer
      ? /\b(externo|usb\s*3\.|elements|expansion|passport|canvio|laptop|portatil|notebook|tableta|tablet|maletin|funda|mochila|docking)\b/i
      : /\b(externo|usb\s*3\.|elements|expansion|passport|canvio|laptop|portatil|notebook|tableta|tablet|maletin|funda|mochila|docking|hpe|smart\s*carrier|proliant|poweredge|enterprise)\b/i;
    for (const capQuery of storagePref.queryLadder) {
      const foundStor = searchPublicItemsByQuery(catData, `${storagePref.isSsd ? "ssd" : "ssd disco duro"} ${capQuery}`, 6, maxBudget, {
        requireRe: storagePref.isSsd ? /\b(ssd|solid state|nvme|m\.2|sataiii|sata iii)\b/i : /^(DDU|SSD)|\b(ssd|disco duro|nvme|m\.2)\b/i,
        excludeHeadRe: /\b(externo|usb|laptop|portatil|computadora|nube|servidor virtual|gabinete|adaptador|cable|elements|expansion|passport|canvio|portable|hpe)\b/i,
        excludeRe: storExclRe,
        preferHeadRe: storagePref.isSsd ? /\b(ssd|solid state|nvme)\b/i : null,
        preferBudget: isBudgetBuild,
        minPrice: 400
      });
      for (const st of foundStor) {
        if (!storSeen.has(st.id) && storList.length < 7) {
          storSeen.add(st.id);
          storList.push(st);
        }
      }
      if (storList.length >= 4) break;
    }
    pushSlot("ALMACENAMIENTO_INTERNO", storList);

    pushSlot("GABINETE", searchPublicItemsByQuery(catData, "gabinete atx micro atx", 6, maxBudget, {
      requireRe: /^GAB|\bgabinete\b/i,
      excludeHeadRe: /\b(fuente de poder|maletin|funda|mochila|rack|pared|cctv|ventilador)\b/i,
      excludeRe: /\b(maletin|funda|rack|pared|nvr|cctv)\b/i,
      preferSkuRe: /^GAB/i,
      preferBudget: isBudgetBuild,
      allowZeroToken: true
    }));

    pushSlot("FUENTE_PODER", searchPublicItemsByQuery(catData, "fuente de poder atx 500w 600w", 5, maxBudget, {
      requireRe: /\bfuente\s+de\s+poder\b/i,
      excludeHeadRe: /\b(gabinete|no break|ups|cctv|poe|regulador)\b/i,
      preferBudget: isBudgetBuild,
      allowZeroToken: true
    }));
  } else if (blueprint === "cctv_kit") {
    const ch = (normMsg.match(/\b(4|8|16|32)\s*(canales|ch)\b/) || [])[1] || "4";
    pushSlot("GRABADOR", searchPublicItemsByQuery(catData, `grabador dvr nvr xvr ${ch} canales`, 5, maxBudget, {
      requireRe: /\b(dvr|nvr|xvr)\b/i,
      excludeHeadRe: /\b(camara|disco duro|cable|fuente)\b/i
    }));
    pushSlot("CAMARAS", searchPublicItemsByQuery(catData, normMsg + " camara exterior", 6, maxBudget, {
      requireRe: /\b(camara|bala|domo|turret|colorvu)\b/i,
      excludeHeadRe: /\b(dvr|nvr|xvr|cable|soporte|caja)\b/i
    }));
    pushSlot("DISCO_VIGILANCIA", searchPublicItemsByQuery(catData, "disco duro purple skyhawk 1tb 2tb", 4, maxBudget, {
      requireRe: /\b(purple|skyhawk|vigilancia)\b/i
    }));
    pushSlot("RESPALDO_UPS", searchPublicItemsByQuery(catData, "no break ups 600va 800va", 4, maxBudget, {
      requireRe: /\b(ups|no break)\b/i
    }));
  } else if (blueprint === "wifi_network") {
    pushSlot("ACCESS_POINTS", searchPublicItemsByQuery(catData, "access point wifi ruijie omada unifi", 6, maxBudget, {
      requireRe: /\b(access point|ap\b|punto de acceso|mesh)\b/i
    }));
    pushSlot("SWITCH_POE", searchPublicItemsByQuery(catData, "switch poe 8 puertos", 5, maxBudget, {
      requireRe: /\bswitch\b.*\b(poe|gigabit)\b/i
    }));
    pushSlot("CABLE_RED", searchPublicItemsByQuery(catData, "bobina cable utp cat6", 4, maxBudget, {
      requireRe: /\b(bobina|cable utp|cat6)\b/i
    }));
  } else {
    pushSlot("RESULTADOS_CATALOGO", searchPublicItemsByQuery(catData, normMsg, 14, maxBudget));
  }

  if (cartSummary.length && /carrito|complement|compatibl/.test(normMsg)) {
    cartSummary.slice(0, 3).forEach((cs) => {
      pushSlot("COMPLEMENTO_CARRITO", searchPublicItemsByQuery(catData, `${cs.brand} ${cs.category}`, 5, maxBudget));
    });
  }

  return {
    blueprint,
    maxBudget,
    isBudgetBuild,
    ramSizeReq,
    storagePref,
    slotGroups,
    candidates: Array.from(allMap.values())
  };
}
