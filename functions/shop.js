import { resp, clientIp } from "../lib/session.js";
import { loadFx } from "../lib/fx.js";
import { CAT_NAMES as CT_CATS } from "../lib/ct-excel.js";
import settings from "../lib/settings.js";

const CACHE_TTL_MS = 5 * 60 * 1000;
let _catalogCache = null;
let _catalogLoadedAt = 0;
let _catalogCacheSig = "";

const orderRateMap = new Map();
const ORDER_WINDOW_MS = 10 * 60 * 1000;
const ORDER_MAX_PER_IP = 10;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normSearch(str) {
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

function decodeHtmlEntities(str) {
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

function stripWholesalerNoise(str) {
  return decodeHtmlEntities(str)
    .replace(/<[^>]+>/g, " ")
    .replace(/precio\s+distribuidor[^.,;\n]*/gi, "")
    .replace(/venta\s+en\s+l[ií]nea\s+(no\s+)?permitida/gi, "")
    .replace(/\b(syscom|tecnosinergia|ct\s*internacional)\b/gi, "GASO")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanPublicBrand(rawBrand, desc, sku) {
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

function mapPublicCategory(rawCat, desc) {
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

async function loadPublicCatalog(db, env) {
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

function publicDto(it) {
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

export async function onRequestGet(context) {
  try {
    const db = context.env.DB;
    if (!db) return resp(500, { ok: false, message: "Catálogo no disponible." });

    const catData = await loadPublicCatalog(db, context.env);
    const url = new URL(context.request.url);

    const promoCheck = String(url.searchParams.get("promo") || "").trim().toUpperCase();
    if (promoCheck) {
      await settings.load(db, false, context.env.SESSION_SECRET || "", context.env);
      const activeCode = String(settings.get("SHOP_PROMO_CODE") || context.env.SHOP_PROMO_CODE || "").trim().toUpperCase();
      const discPct = Math.min(40, Math.max(0, Number(settings.get("SHOP_PROMO_PCT") || context.env.SHOP_PROMO_PCT || 0) || 0));
      const valid = !!(activeCode && discPct > 0 && promoCheck === activeCode);
      return resp(200, { ok: true, valid, code: valid ? activeCode : "", discountPct: valid ? discPct : 0 });
    }

    const detailId = normSearch(url.searchParams.get("detail") || "").replace(/[^a-z0-9]/g, "");
    if (detailId) {
      const target = catData.byId.get(detailId);
      if (!target) return resp(404, { ok: false, message: "Producto no encontrado." });
      const relCat = target.category === "Videovigilancia CCTV"
        ? "Redes, Wi-Fi y Enlaces"
        : (target.category === "Redes, Wi-Fi y Enlaces" ? "Energía, UPS y Protección" : target.category);
      const related = [];
      for (const it of catData.items) {
        if (it.id === target.id) continue;
        if ((it.category === target.category || it.category === relCat) && !it._isAcc && it.priceMxn >= 350) {
          related.push(it);
          if (related.length >= 4) break;
        }
      }
      return resp(200, { ok: true, item: publicDto(target), related: related.map(publicDto) });
    }

    const kitId = (url.searchParams.get("kit") || "").trim();
    if (kitId) {
      const pickSlot = (re, minP, maxP, preferCat) => {
        let best = null, bestScore = -1;
        for (const it of catData.items) {
          if (it.priceMxn < minP || it.priceMxn > maxP) continue;
          if (preferCat && it.category !== preferCat) continue;
          if (!re.test(it._norm)) continue;
          const sc = it._rank * 20 + (it._core ? 25 : 0) - Math.abs(it.priceMxn - (minP + maxP) / 2) / 500;
          if (sc > bestScore) { bestScore = sc; best = it; }
        }
        return best;
      };
      const kits = {
        cctv4: {
          title: "Kit Videovigilancia 4 Cámaras + Grabador + Disco",
          subtitle: "Solución lista para hogar, oficina o comercio pequeño con equipos reales de inventario.",
          specs: [
            { role: "Grabador NVR / XVR 4 canales", re: /\b(xvr|dvr|nvr)\b.*\b4\s*(ch|canales?)\b|\bxvr-?104\b/, min: 900, max: 3500, cat: "Videovigilancia CCTV", qty: 1 },
            { role: "Cámara HD / ColorVu (4 piezas)", re: /\b(camara|bala|domo|turret)\b.*\b(2mp|4mp|1080|color)\b/, min: 450, max: 2200, cat: "Videovigilancia CCTV", qty: 4 },
            { role: "Disco Duro Vigilancia (1TB / 2TB)", re: /\b(purple|skyhawk)\b.*\b(1tb|2tb)\b|\bdisco duro\b.*\b(1tb|2tb)\b/, min: 900, max: 3200, cat: "Almacenamiento y Memorias", qty: 1 },
            { role: "Respaldo Eléctrico No-Break UPS", re: /\b(ups|no break)\b.*\b(500|600|750|800|1000)va\b/, min: 900, max: 2800, cat: "Energía, UPS y Protección", qty: 1 }
          ]
        },
        cctv8: {
          title: "Kit Videovigilancia 8 Cámaras PyME / Bodega",
          subtitle: "Cobertura amplia para negocio o bodega con grabador de 8 canales y almacenamiento dedicado.",
          specs: [
            { role: "Grabador NVR / XVR 8 canales", re: /\b(xvr|dvr|nvr)\b.*\b8\s*(ch|canales?)\b|\bxvr-?108\b/, min: 1400, max: 6500, cat: "Videovigilancia CCTV", qty: 1 },
            { role: "Cámara Profesional Exterior (8 piezas)", re: /\b(camara|bala|domo)\b.*\b(2mp|4mp|5mp|color|ip67)\b/, min: 500, max: 2600, cat: "Videovigilancia CCTV", qty: 8 },
            { role: "Disco Duro Vigilancia (2TB / 4TB)", re: /\b(purple|skyhawk)\b.*\b(2tb|4tb)\b/, min: 1300, max: 4800, cat: "Almacenamiento y Memorias", qty: 1 },
            { role: "No-Break UPS Respaldo", re: /\b(ups|no break)\b.*\b(800|1000|1200|1500)va\b/, min: 1200, max: 4200, cat: "Energía, UPS y Protección", qty: 1 }
          ]
        },
        wifi: {
          title: "Kit Red Wi-Fi Empresarial Sin Zonas Muertas",
          subtitle: "Cobertura estable para oficinas, locales o residencias grandes con Switch PoE y Access Points.",
          specs: [
            { role: "Switch PoE 8 Puertos", re: /\bswitch\b.*\bpoe\b.*\b8\b/, min: 950, max: 4800, cat: "Redes, Wi-Fi y Enlaces", qty: 1 },
            { role: "Access Point Wi-Fi Cloud / Empresarial (2 piezas)", re: /\baccess point\b|\bap\b.*\b(wifi|wi-fi|cloud|unifi|omada|ruijie)\b/, min: 1100, max: 4800, cat: "Redes, Wi-Fi y Enlaces", qty: 2 },
            { role: "Bobina Cable UTP Cat6", re: /\bbobina\b.*\bcat6\b|\butp\b.*\b305\b/, min: 1200, max: 5200, cat: "Redes, Wi-Fi y Enlaces", qty: 1 }
          ]
        },
        biometrico: {
          title: "Kit Control de Asistencia y Respaldo para Oficina",
          subtitle: "Terminal biométrica en red para control de personal más respaldo de energía.",
          specs: [
            { role: "Terminal Biométrica / Checador ZKTeco", re: /\b(zkteco|biometrico|checador|biotime)\b/, min: 1600, max: 9500, cat: "Control de Acceso y Domótica", qty: 1 },
            { role: "Switch Red 5/8 Puertos", re: /\bswitch\b.*\b(5|8)\s*puertos\b/, min: 250, max: 1400, cat: "Redes, Wi-Fi y Enlaces", qty: 1 },
            { role: "No-Break UPS Protección", re: /\b(ups|no break)\b/, min: 850, max: 2600, cat: "Energía, UPS y Protección", qty: 1 }
          ]
        }
      };
      const cfg = kits[kitId] || kits.cctv4;
      const slots = [];
      for (const sp of cfg.specs) {
        let found = pickSlot(sp.re, sp.min, sp.max, sp.cat);
        if (!found) found = pickSlot(sp.re, Math.round(sp.min * 0.5), sp.max * 2, null);
        if (found) slots.push({ role: sp.role, qty: sp.qty, item: publicDto(found) });
      }
      return resp(200, { ok: true, kit: { id: kitId, title: cfg.title, subtitle: cfg.subtitle, slots } });
    }

    const q = normSearch(url.searchParams.get("q") || "").trim();
    const cat = (url.searchParams.get("cat") || "ALL").trim();
    const brand = (url.searchParams.get("brand") || "ALL").trim();
    const avail = (url.searchParams.get("avail") || "all").trim();
    const sort = (url.searchParams.get("sort") || "relevance").trim();
    const minPrice = Math.max(0, Number(url.searchParams.get("minPrice") || 0) || 0);
    const maxPrice = Math.max(0, Number(url.searchParams.get("maxPrice") || 0) || 0);
    const idsParam = (url.searchParams.get("ids") || "").trim();
    const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
    const pageSize = 24;

    if (idsParam) {
      const idSet = idsParam.split(",").map(x => normSearch(x).replace(/[^a-z0-9]/g, "")).filter(Boolean).slice(0, 50);
      const items = idSet.map(id => catData.byId.get(id)).filter(Boolean).map(publicDto);
      return resp(200, { ok: true, total: items.length, totalCatalog: catData.items.length, page: 1, totalPages: 1, categories: catData.categories, topBrands: catData.topBrands, items });
    }

    const tokens = q.split(/\s+/).filter(Boolean);
    const qClean = q.replace(/[^a-z0-9]/g, "");

    const matched = [];
    for (const it of catData.items) {
      if (cat !== "ALL" && it.category !== cat) continue;
      if (brand !== "ALL" && it.brand.toLowerCase() !== brand.toLowerCase()) continue;
      if (avail === "puebla" && it.avail !== "puebla") continue;
      if (avail === "fast" && it.avail === "pedido") continue;
      if (minPrice > 0 && it.priceMxn < minPrice) continue;
      if (maxPrice > 0 && it.priceMxn > maxPrice) continue;

      let score = it._rank * 14 + (it._core ? 65 : 0) + (it._isAcc ? -25 : 15) + (it.priceMxn >= 600 && it.priceMxn <= 35000 ? 18 : 0);
      if (tokens.length) {
        let ok = true;
        for (const tk of tokens) {
          const tkC = tk.replace(/[^a-z0-9]/g, "");
          if (!it._norm.includes(tk) && (!tkC || !it._normClean.includes(tkC))) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        if (qClean && it.id === qClean) score += 200;
        else if (qClean && it.id.startsWith(qClean)) score += 90;
        if (normSearch(it.brand) === q) score += 50;
      }
      matched.push({ it, score });
    }

    matched.sort((a, b) => {
      if (sort === "price_asc") return a.it.priceMxn - b.it.priceMxn;
      if (sort === "price_desc") return b.it.priceMxn - a.it.priceMxn;
      if (sort === "puebla") return b.it._rank - a.it._rank || b.score - a.score;
      return b.score - a.score || a.it.priceMxn - b.it.priceMxn;
    });

    const total = matched.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * pageSize;
    const slice = matched.slice(start, start + pageSize).map((x) => publicDto(x.it));

    return new Response(
      JSON.stringify({
        ok: true,
        total,
        totalCatalog: catData.items.length,
        page: safePage,
        totalPages,
        categories: catData.categories,
        topBrands: catData.topBrands,
        items: slice
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=120"
        }
      }
    );
  } catch (e) {
    return resp(500, { ok: false, message: "Error al consultar catálogo de tienda." });
  }
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(str)));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomTokenHex(bytesLen = 16) {
  const b = crypto.getRandomValues(new Uint8Array(bytesLen));
  return Array.from(b).map((x) => x.toString(16).padStart(2, "0")).join("");
}

export async function onRequestPost(context) {
  try {
    const db = context.env.DB;
    if (!db) return resp(500, { ok: false, message: "Servicio de pedidos no disponible." });

    let body = {};
    try {
      body = await context.request.json();
    } catch (e) {
      return resp(400, { ok: false, message: "Solicitud inválida." });
    }

    if (String(body.botField || "").trim()) {
      return resp(200, { ok: true, folioCode: "COT-WEB-OK" });
    }

    const headers = {};
    context.request.headers.forEach((v, k) => { headers[k] = v; });
    const reqIp = clientIp({ headers });
    const now = Date.now();
    const rec = orderRateMap.get(reqIp);
    if (rec && rec.resetAt > now && rec.count >= ORDER_MAX_PER_IP) {
      return resp(429, { ok: false, message: "Demasiados pedidos recientes desde tu conexión. Escríbenos por WhatsApp." });
    }
    orderRateMap.set(reqIp, {
      count: (rec && rec.resetAt > now ? rec.count : 0) + 1,
      resetAt: rec && rec.resetAt > now ? rec.resetAt : now + ORDER_WINDOW_MS
    });

    const cust = body.customer && typeof body.customer === "object" ? body.customer : {};
    const name = String(cust.name || "").trim().slice(0, 140);
    const phone = String(cust.phone || "").replace(/\D/g, "").slice(0, 14);
    const email = String(cust.email || "").trim().slice(0, 140);
    const zone = String(cust.zone || "").trim().slice(0, 180);
    const wantsInvoice = !!cust.wantsInvoice;
    const wantsInstall = !!cust.wantsInstall;
    const deliveryMode = String(cust.deliveryMode || (wantsInstall ? "install" : "pickup")).trim().slice(0, 30);
    const rfc = String(cust.rfc || "").toUpperCase().replace(/[^A-ZÑ&0-9]/g, "").slice(0, 13);
    const notes = String(cust.notes || "").trim().slice(0, 350);
    const promoCodeReq = String(body.promoCode || "").trim().toUpperCase().slice(0, 24);
    const reqItems = Array.isArray(body.items) ? body.items.slice(0, 40) : [];

    if (name.length < 3 || phone.length < 10) {
      return resp(400, { ok: false, message: "Ingresa tu nombre completo y teléfono de 10 dígitos." });
    }
    if (!reqItems.length) {
      return resp(400, { ok: false, message: "Tu carrito está vacío." });
    }

    const catData = await loadPublicCatalog(db, context.env);
    const resolvedItems = [];
    let subtotal = 0;

    for (const ri of reqItems) {
      if (!ri || !ri.id) continue;
      const qty = Math.max(1, Math.min(999, parseInt(ri.qty, 10) || 1));
      const found = catData.byId.get(String(ri.id).toLowerCase());
      if (!found) continue;
      const lineTotal = round2(found.priceMxn * qty);
      subtotal = round2(subtotal + lineTotal);
      resolvedItems.push({
        title: `${found.sku} · ${found.brand}`,
        desc: found.desc,
        qty,
        unit: "Pza",
        unitPrice: found.priceMxn
      });
    }

    if (!resolvedItems.length) {
      return resp(400, { ok: false, message: "No se pudieron validar los artículos del carrito." });
    }

    let appliedPromo = "";
    let discountAmount = 0;
    if (promoCodeReq) {
      try {
        await settings.load(db, false, context.env.SESSION_SECRET || "", context.env);
        const activeCode = String(settings.get("SHOP_PROMO_CODE") || context.env.SHOP_PROMO_CODE || "").trim().toUpperCase();
        const discPct = Math.min(40, Math.max(0, Number(settings.get("SHOP_PROMO_PCT") || context.env.SHOP_PROMO_PCT || 0) || 0));
        if (activeCode && discPct > 0 && promoCodeReq === activeCode) {
          discountAmount = round2(subtotal * (discPct / 100));
          if (discountAmount > 0) {
            appliedPromo = `${activeCode} (-${discPct}%)`;
            subtotal = Math.max(0, round2(subtotal - discountAmount));
            resolvedItems.push({
              title: `Descuento Promocional ${activeCode}`,
              desc: `Bonificación del ${discPct}% aplicada en Tienda Virtual.`,
              qty: 1,
              unit: "Desc.",
              unitPrice: -discountAmount
            });
          }
        }
      } catch (e) {}
    }

    if (wantsInstall || deliveryMode === "install") {
      resolvedItems.push({
        title: "Servicio de Instalación / Puesta a Punto",
        desc: "Mano de obra y material de canalización por confirmar tras levantamiento técnico.",
        qty: 1,
        unit: "Serv.",
        unitPrice: 0
      });
    }

    const deliveryLabels = { pickup: "Entrega / Recoger en Puebla", shipping: "Envío por paquetería", install: "Visita + Instalación en sitio" };
    const deliveryTxt = deliveryLabels[deliveryMode] || "Entrega Puebla";

    const isMoral = wantsInvoice && rfc.length === 12;
    const ivaAmount = wantsInvoice ? round2(subtotal * 0.16) : 0;
    const resicoAmount = isMoral ? round2(subtotal * 0.0125) : 0;
    const totalAmount = round2(subtotal + ivaAmount - resicoAmount);

    await db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS gaso_projects (
        id TEXT PRIMARY KEY,
        folio_num INTEGER NOT NULL,
        client_name TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Cotizado',
        total REAL NOT NULL DEFAULT 0,
        paid REAL NOT NULL DEFAULT 0,
        balance REAL NOT NULL DEFAULT 0,
        data TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`),
      db.prepare(`CREATE TABLE IF NOT EXISTS gaso_clients (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        data TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`),
      db.prepare(`CREATE TABLE IF NOT EXISTS gaso_portal_links (
        token TEXT PRIMARY KEY,
        client_key TEXT NOT NULL,
        client_name TEXT NOT NULL,
        pin_hash TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        expires_at INTEGER NOT NULL DEFAULT 0
      )`)
    ]);

    const maxRow = await db.prepare("SELECT COALESCE(MAX(folio_num), 350) AS maxF FROM gaso_projects").first();
    const seqRow = await db.prepare("SELECT COALESCE(MAX(seq), 0) AS maxS FROM gaso_folio_seq").first().catch(() => null);
    const nextNum = Math.max(Number(maxRow?.maxF) || 350, Number(seqRow?.maxS) || 0) + 1;
    const year = new Date().getFullYear();
    const folioCode = `COT-${year}-${String(nextNum).padStart(3, "0")}`;
    const today = new Date().toISOString().slice(0, 10);
    const upperName = name.toUpperCase();
    const prjId = "prj-shop-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 6);
    const cliId = "cli-shop-" + now.toString(36);

    const projectObj = {
      id: prjId,
      folioNum: nextNum,
      folioCode,
      date: today,
      clientName: upperName,
      clientPhone: phone,
      concept: `Pedido Tienda Virtual (${resolvedItems.length} partida(s) · ${deliveryTxt})` + (appliedPromo ? ` · Cupón ${appliedPromo}` : "") + (notes ? ` · ${notes}` : ""),
      status: "Cotizado",
      useIva: wantsInvoice,
      useResico: isMoral,
      prevBalanceAmount: 0,
      subtotalAmount: subtotal,
      ivaAmount,
      resicoAmount,
      totalAmount,
      paidAmount: 0,
      balanceAmount: totalAmount,
      mercadopagoUrl: "",
      items: resolvedItems,
      payments: [],
      expenses: [],
      tasks: [],
      source: "Tienda Virtual",
      _u: now
    };

    // Generar Link Único del Portal con NIP automático de 4 dígitos
    const portalToken = randomTokenHex(16);
    const portalPin = String(1000 + (crypto.getRandomValues(new Uint16Array(1))[0] % 9000));
    const pinHash = await sha256Hex(`${portalToken}:${portalPin}`);
    const clientKey = upperName.toLowerCase().replace(/\s+/g, " ").trim();

    // Link opcional de Mercado Pago cuando es compra directa sin cotización de instalación pendiente
    let mpCheckoutUrl = "";
    if (!wantsInstall && totalAmount > 0) {
      try {
        await settings.load(db, false, context.env.SESSION_SECRET || "", context.env);
        const mpToken = settings.get("MP_ACCESS_TOKEN") || context.env.MP_ACCESS_TOKEN || "";
        if (mpToken) {
          const ctl = new AbortController();
          const tmr = setTimeout(() => ctl.abort(), 5000);
          const mpRes = await fetch("https://api.mercadopago.com/checkout/preferences", {
            method: "POST",
            headers: { "Authorization": `Bearer ${mpToken}`, "Content-Type": "application/json" },
            signal: ctl.signal,
            body: JSON.stringify({
              items: [{
                id: folioCode,
                title: `Pedido ${folioCode} - GASO Ingeniería`,
                quantity: 1,
                currency_id: "MXN",
                unit_price: totalAmount
              }],
              payer: { name: name.slice(0, 50), email: email && email.includes("@") ? email : "contacto@gaso.mx" },
              external_reference: folioCode,
              statement_descriptor: "GASO ING",
              back_urls: {
                success: `https://gaso-mx.pages.dev/cuenta?t=${portalToken}`,
                failure: `https://gaso-mx.pages.dev/cuenta?t=${portalToken}`,
                pending: `https://gaso-mx.pages.dev/cuenta?t=${portalToken}`
              },
              auto_return: "approved",
              notification_url: "https://gaso-mx.pages.dev/webhook-mp"
            })
          });
          clearTimeout(tmr);
          const mpData = await mpRes.json();
          if (mpRes.ok && (mpData.init_point || mpData.sandbox_init_point)) {
            mpCheckoutUrl = !mpToken.startsWith("TEST-") && mpData.init_point ? mpData.init_point : (mpData.init_point || mpData.sandbox_init_point);
            projectObj.mercadopagoUrl = mpCheckoutUrl;
          }
        }
      } catch (eMp) {}
    }

    const clientObj = {
      id: cliId,
      name: upperName,
      type: isMoral ? "moral" : "fisica",
      rfc: rfc || "XAXX010101000",
      contact: name,
      phone,
      email,
      address: zone,
      cpFiscal: "",
      regimen: isMoral ? "601" : "626",
      usoCfdi: "G03",
      lastDate: today,
      lastFolio: folioCode,
      totalQuoted: totalAmount,
      totalWon: 0,
      quotesCount: 1,
      source: "Sitio web",
      notes: `Pedido Tienda ${folioCode}` + (notes ? ` · ${notes}` : ""),
      _u: now
    };

    await db.batch([
      db.prepare(
        "INSERT INTO gaso_projects (id, folio_num, client_name, status, total, paid, balance, data, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, CURRENT_TIMESTAMP)"
      ).bind(prjId, nextNum, upperName, "Cotizado", totalAmount, totalAmount, JSON.stringify(projectObj)),
      db.prepare(
        "INSERT INTO gaso_clients (id, name, data, updated_at) VALUES (?1, ?2, ?3, CURRENT_TIMESTAMP)"
      ).bind(cliId, upperName, JSON.stringify(clientObj)),
      db.prepare(
        "INSERT INTO gaso_portal_links (token, client_key, client_name, pin_hash, active, expires_at) VALUES (?1, ?2, ?3, ?4, 1, 0)"
      ).bind(portalToken, clientKey, upperName, pinHash)
    ]);

    return resp(200, {
      ok: true,
      folioCode,
      subtotal,
      ivaAmount,
      resicoAmount,
      totalAmount,
      portalUrl: `/cuenta?t=${portalToken}`,
      portalPin,
      mercadopagoUrl: mpCheckoutUrl,
      itemCount: resolvedItems.length
    });
  } catch (e) {
    return resp(500, { ok: false, message: "No se pudo procesar el pedido. Contáctanos por WhatsApp." });
  }
}
