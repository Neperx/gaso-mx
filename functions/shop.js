import { resp, clientIp } from "../lib/session.js";
import { loadPublicCatalog, publicDto, normSearch, normalizeTechTypos, round2 } from "../lib/shop-catalog.js";
import {
  CLIENT_TTL_SEC,
  ensureClientAccountTables,
  getClientSession,
  hashClientPin,
  normClientKey,
  normEmail,
  normPhone,
  randomHex,
  signClientSessionToken,
  buildClientCookie
} from "../lib/client-accounts.js";
import settings from "../lib/settings.js";

const orderRateMap = new Map();
const ORDER_WINDOW_MS = 10 * 60 * 1000;
const ORDER_MAX_PER_IP = 10;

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

    const q = normalizeTechTypos(url.searchParams.get("q") || "").trim();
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

      let score = it._rank * 14 + (it._core ? 55 : 0) + (it._isAcc ? -25 : 15) + (it.priceMxn >= 600 && it.priceMxn <= 35000 ? 18 : 0);
      if (tokens.length) {
        let ok = true;
        const head = it._head || "";
        for (const tk of tokens) {
          const tkC = tk.replace(/[^a-z0-9]/g, "");
          if (head.includes(tk)) score += 45;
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
    const phone = normPhone(cust.phone || "").slice(0, 14);
    const email = normEmail(cust.email || "").slice(0, 140);
    const pinReq = String(cust.pin || "").replace(/\D/g, "").slice(0, 6);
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
    const clientSess = await getClientSession(context.request, context.env);
    let vipAccountCharge = false;
    let canonicalName = name.toUpperCase();
    let canonicalKey = normClientKey(canonicalName);
    if (clientSess) {
      try {
        const acc = await db.prepare("SELECT * FROM gaso_client_accounts WHERE id = ?1 AND active = 1").bind(clientSess.accountId).first();
        if (acc) {
          canonicalName = String(acc.client_name || canonicalName).toUpperCase();
          canonicalKey = String(acc.client_key || canonicalKey);
          vipAccountCharge = Number(acc.allow_account_charge) === 1 && !!body.chargeToAccount;
        }
      } catch (e) {}
    }

    const year = new Date().getFullYear();
    const folioCode = `COT-${year}-${String(nextNum).padStart(3, "0")}`;
    const today = new Date().toISOString().slice(0, 10);
    const upperName = canonicalName;
    const prjId = "prj-shop-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 6);

    const projectObj = {
      id: prjId,
      folioNum: nextNum,
      folioCode,
      date: today,
      clientName: upperName,
      clientPhone: phone,
      concept: `Pedido Tienda Virtual (${resolvedItems.length} partida(s) · ${deliveryTxt})` + (appliedPromo ? ` · Cupón ${appliedPromo}` : "") + (vipAccountCharge ? " · ⭐ Cargo a Cuenta VIP" : "") + (notes ? ` · ${notes}` : ""),
      status: vipAccountCharge ? "En ejecución / Por cobrar" : "Cotizado",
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
      clientAccountCharge: vipAccountCharge,
      _u: now
    };

    // Generar Link Único del Portal con NIP automático de 4 dígitos
    const portalToken = randomTokenHex(16);
    const portalPin = String(1000 + (crypto.getRandomValues(new Uint16Array(1))[0] % 9000));
    const pinHash = await sha256Hex(`${portalToken}:${portalPin}`);
    const clientKey = canonicalKey;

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

    // Vincular o insertar cliente en CRM sin duplicar registros existentes
    let existingCliRow = null;
    try {
      const { results: cliRows } = await db.prepare("SELECT id, name, data FROM gaso_clients").all();
      const normP = normPhone(phone);
      for (const r of (cliRows || [])) {
        let c = null;
        try { c = JSON.parse(r.data); } catch (e) {}
        if (!c) continue;
        if (normClientKey(c.name || r.name) === clientKey || (normP && normPhone(c.phone) === normP)) {
          existingCliRow = { rowId: r.id, obj: c };
          break;
        }
      }
    } catch (e) {}

    const cliId = existingCliRow ? existingCliRow.rowId : ("cli-shop-" + now.toString(36));
    const clientObj = existingCliRow
      ? Object.assign({}, existingCliRow.obj, {
          phone: phone || existingCliRow.obj.phone || "",
          email: email || existingCliRow.obj.email || "",
          address: zone || existingCliRow.obj.address || "",
          rfc: rfc || existingCliRow.obj.rfc || "XAXX010101000",
          lastDate: today,
          lastFolio: folioCode,
          _u: Math.max(Number(existingCliRow.obj._u) || 0, now)
        })
      : {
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

    const dbOps = [
      db.prepare(
        "INSERT INTO gaso_projects (id, folio_num, client_name, status, total, paid, balance, data, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, CURRENT_TIMESTAMP)"
      ).bind(prjId, nextNum, upperName, projectObj.status, totalAmount, totalAmount, JSON.stringify(projectObj)),
      existingCliRow
        ? db.prepare("UPDATE gaso_clients SET data = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2").bind(JSON.stringify(clientObj), cliId)
        : db.prepare("INSERT INTO gaso_clients (id, name, data, updated_at) VALUES (?1, ?2, ?3, CURRENT_TIMESTAMP)").bind(cliId, upperName, JSON.stringify(clientObj)),
      db.prepare(
        "INSERT INTO gaso_portal_links (token, client_key, client_name, pin_hash, active, expires_at) VALUES (?1, ?2, ?3, ?4, 1, 0)"
      ).bind(portalToken, clientKey, upperName, pinHash)
    ];

    let createdClientAcc = null;
    let extraHeaders = undefined;
    if (!clientSess && pinReq.length >= 4) {
      try {
        await ensureClientAccountTables(db);
        const dupAcc = await db.prepare("SELECT id FROM gaso_client_accounts WHERE phone = ?1 AND active = 1").bind(phone).first();
        if (!dupAcc) {
          const accId = "ca-" + now.toString(36) + "-" + randomHex(3);
          const accPinHash = await hashClientPin(pinReq);
          const profObj = {
            contact: name,
            phone,
            email,
            address: zone,
            rfc: rfc || "",
            type: isMoral ? "moral" : "fisica",
            regimen: isMoral ? "601" : "626",
            usoCfdi: "G03",
            cpFiscal: ""
          };
          dbOps.push(
            db.prepare(
              `INSERT INTO gaso_client_accounts (id, client_key, client_name, phone, email, pin_hash, active, allow_account_charge, profile_json, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, 0, ?7, CURRENT_TIMESTAMP)`
            ).bind(accId, clientKey, upperName, phone, email, accPinHash, JSON.stringify(profObj))
          );
          createdClientAcc = { id: accId, client_key: clientKey, client_name: upperName };
        }
      } catch (eAcc) {}
    }

    await db.batch(dbOps);

    if (createdClientAcc) {
      const isHttps = new URL(context.request.url).protocol === "https:";
      const tok = await signClientSessionToken(createdClientAcc, context.env.SESSION_SECRET || "");
      extraHeaders = { "Set-Cookie": buildClientCookie(tok, CLIENT_TTL_SEC, isHttps) };
    }

    const hasDirectAccount = !!(clientSess || createdClientAcc);
    return resp(200, {
      ok: true,
      folioCode,
      subtotal,
      ivaAmount,
      resicoAmount,
      totalAmount,
      portalUrl: "/cuenta",
      portalPin: pinReq.length >= 4 ? pinReq : portalPin,
      authenticatedAccount: hasDirectAccount,
      accountCreated: !!createdClientAcc,
      mercadopagoUrl: mpCheckoutUrl,
      itemCount: resolvedItems.length
    }, extraHeaders);
  } catch (e) {
    return resp(500, { ok: false, message: "No se pudo procesar el pedido. Contáctanos por WhatsApp." });
  }
}
