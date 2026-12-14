import express from "express";
import { MercadoPagoConfig, Payment, Preference } from "mercadopago";
import cors from "cors";
import crypto from "node:crypto";
import { extractWebhookDataId, validateWebhookSignature } from './webhook-signature.js';

const accessToken = process.env.MP_ACCESS_TOKEN;
if (!accessToken) throw new Error("Falta configurar MP_ACCESS_TOKEN en Render.");
const paymentMode = String(process.env.PAYMENT_MODE || "production").trim().toLowerCase();
if (!['production', 'test'].includes(paymentMode)) throw new Error('PAYMENT_MODE debe ser "production" o "test".');
const webhookDiagnostics = paymentMode === 'test'
  && String(process.env.WEBHOOK_DIAGNOSTICS || '').trim().toLowerCase() === 'true';
const publicBaseUrl = String(process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
// Dirección de la tienda que el comprador ve. Se mantiene separada de
// PUBLIC_BASE_URL, que identifica a este servidor de pagos y Webhooks.
const storefrontBaseUrl = String(process.env.STOREFRONT_BASE_URL || '').replace(/\/$/, '');
if (paymentMode === 'test' && !publicBaseUrl) throw new Error('Falta configurar PUBLIC_BASE_URL en Render para PAYMENT_MODE=test.');
const trustedOrigins = new Set([
  'https://junkymoldystore.github.io',
  'https://junky-moldy-cms.junkymoldy.workers.dev',
  'https://junky-moldy-web-preview.junkymoldy.workers.dev',
  ...String(process.env.ALLOWED_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean),
]);
// Solo para el circuito de prueba: conserva el pedido durante el checkout de
// prueba para poder registrar el resultado sin depender de la API de pagos.
const testOrders = new Map();

function isLocalPreviewOrigin(origin) {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:') return false;
    const host = url.hostname;
    if (host === 'localhost' || host === '127.0.0.1') return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) || /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    const private172 = host.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
    return Boolean(private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31);
  } catch {
    return false;
  }
}

const app = express();
app.use(cors({
  origin(origin, callback) {
    if (!origin || trustedOrigins.has(origin) || isLocalPreviewOrigin(origin)) return callback(null, true);
    return callback(new Error('Origen no permitido'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type'],
}));
app.use(express.json({ limit: '100kb' }));

// Esta credencial vive únicamente en las variables de entorno de Render.
// El SDK oficial moderno no guarda configuración global: cada cliente recibe
// la credencial al crearse, evitando que se mezcle entre entornos.
const mercadoPagoClient = new MercadoPagoConfig({ accessToken });
const preferences = new Preference(mercadoPagoClient);
const payments = new Payment(mercadoPagoClient);

function publicResultUrl(state, orderId) {
  if (!storefrontBaseUrl) return '';
  const url = new URL(`${storefrontBaseUrl}/resultado-pago.html`);
  url.searchParams.set('estado', state);
  if (orderId) url.searchParams.set('pedido', orderId);
  return url.toString();
}

app.get('/resultado-prueba', async (req, res) => {
  if (paymentMode !== 'test') return res.sendStatus(404);
  const requestedState = String(req.query.estado || 'pending');
  const state = ['approved', 'rejected', 'pending'].includes(requestedState)
    ? requestedState
    : 'pending';
  const paymentId = req.query.payment_id || req.query.collection_id;
  const testOrderId = String(req.query.pedido || '');
  if (state === 'approved' && paymentId) {
    try {
      const preparedOrder = testOrders.get(testOrderId);
      if (preparedOrder) {
        await postOrderToCms({ ...preparedOrder, payment_id: String(paymentId), payment_status: 'approved' });
        testOrders.delete(testOrderId);
        console.log('Pago de prueba sincronizado desde retorno', { paymentId: String(paymentId), testOrderId });
      } else {
        const payment = await payments.get({ id: String(paymentId) });
        await syncOrderToCms(payment);
        console.log('Pago de prueba sincronizado desde retorno', { paymentId: String(paymentId) });
      }
    } catch (error) {
      console.error('Error sincronizando pago de prueba desde retorno:', error.message);
    }
  }
  // En pruebas, Mercado Pago debe volver primero a este servidor: es el
  // respaldo cuando un webhook de prueba no confirma el pago. Sólo después
  // de sincronizar se redirige a la pantalla pública que ve el comprador.
  const publicUrl = publicResultUrl(state, testOrderId);
  if (publicUrl) return res.redirect(302, publicUrl);
  res.type('html').send(`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Resultado de prueba</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#11130e;color:#f1e7b1;font:18px Georgia,serif"><main style="max-width:520px;padding:32px;border:1px solid #b99a45;background:#181a13;text-align:center"><p style="color:#d8bd54;letter-spacing:.12em">JUNKY MOLDY · PRUEBA</p><h1>Pago de prueba: ${state}</h1><p>${state === 'approved' && paymentId ? 'Se intentó sincronizar este pago de prueba con el CMS. Revisá Pedidos.' : 'No se realizó ningún cobro real ni se creó un pedido de venta.'}</p></main></body></html>`);
});

function webhookIsValid(req) {
  const signature = req.get("x-signature");
  const requestId = req.get("x-request-id") || "";
  const paymentId = extractWebhookDataId(req);
  // El ajuste se limita al servicio de pruebas. Producción conserva la
  // normalización previa hasta validar su integración por separado.
  const signedPaymentId = paymentMode === 'test' ? paymentId : paymentId.toLowerCase();
  const secret = String(process.env.MP_WEBHOOK_SECRET || "").trim();
  const result = validateWebhookSignature({ signature, requestId, dataId: signedPaymentId, secret });
  return {
    ...result,
    hasRequestId: Boolean(requestId),
    hasPaymentId: Boolean(paymentId),
    // Huella corta e irreversible, sólo para comprobar que Render cargó la
    // misma clave que figura en Mercado Pago. Nunca se registra la clave.
    secretFingerprint: secret
      ? crypto.createHash('sha256').update(secret).digest('hex').slice(0, 12)
      : '',
  };
}

function paymentStatus(status) {
  if (status === "approved") return "approved";
  if (status === "rejected") return "rejected";
  if (status === "cancelled") return "cancelled";
  if (status === "refunded" || status === "charged_back") return "refunded";
  return "pending";
}

function inventoryLinesFromCart(cart) {
  const quantities = new Map();
  for (const item of cart) {
    const parts = String(item?.item_id || '').split(':');
    const variantId = parts.length === 2 ? parts[1].trim() : '';
    const quantity = Number(item?.cantidad);
    if (!variantId || !Number.isSafeInteger(quantity) || quantity < 1) {
      throw new Error('El carrito contiene un producto sin una variante válida');
    }
    quantities.set(variantId, (quantities.get(variantId) || 0) + quantity);
  }
  return [...quantities].map(([variant_id, quantity]) => ({ variant_id, quantity }));
}

function inventoryLinesFromMetadata(metadata) {
  const value = metadata?.line_items;
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try { return JSON.parse(value); } catch { return []; }
}

function checkoutError(message) {
  const error = new Error(message);
  error.isCheckoutError = true;
  return error;
}

function cmsCatalogUrl() {
  const syncUrl = String(process.env.CMS_SYNC_URL || '').trim();
  if (syncUrl) {
    const url = new URL(syncUrl);
    url.pathname = '/api/integrations/catalog';
    url.search = '';
    return url.toString();
  }
  const configured = String(process.env.CMS_CATALOG_URL || '').trim();
  if (configured) return configured;
  throw checkoutError('La tienda no está lista para validar el catálogo.');
}

function cmsCatalogRequestOptions() {
  const syncSecret = String(process.env.CMS_SYNC_SECRET || '').trim();
  if (!syncSecret) throw checkoutError('La tienda no está lista para validar precios y stock.');
  return {
    headers: { 'x-render-sync-secret': syncSecret },
    signal: AbortSignal.timeout(10_000),
  };
}

function cmsDiscountCodeUrl() {
  const url = new URL(cmsCatalogUrl());
  url.pathname = '/api/public/discount-codes/validate';
  url.search = '';
  return url.toString();
}

async function authoritativeDiscountCode(value) {
  const code = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!code) return { valid: false, code: '', percentage: 0, categories: [] };
  try {
    const response = await fetch(cmsDiscountCodeUrl(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    if (!response.ok) throw new Error(`CMS respondió ${response.status}`);
    const result = await response.json();
    if (!result.valid) throw checkoutError(result.message || 'El código de descuento no es válido.');
    return result;
  } catch (error) {
    if (error.isCheckoutError) throw error;
    console.error('No se pudo validar el código de descuento:', error.message);
    throw checkoutError('No fue posible validar el código de descuento. Intentá nuevamente.');
  }
}

// El navegador sólo propone variantes y cantidades. Precios, disponibilidad y
// descuento se reconstruyen desde el CMS antes de pedir el cobro a Mercado Pago.
async function authoritativeCheckoutItems(cart, requestedDiscountCode = '') {
  const inventoryLines = inventoryLinesFromCart(cart);
  let catalog;
  let coupon;
  try {
    const [response, validatedCoupon] = await Promise.all([fetch(cmsCatalogUrl(), cmsCatalogRequestOptions()), authoritativeDiscountCode(requestedDiscountCode)]);
    if (!response.ok) throw new Error(`CMS respondió ${response.status}`);
    catalog = await response.json();
    coupon = validatedCoupon;
  } catch (error) {
    if (error.isCheckoutError) throw error;
    console.error('No se pudo consultar el catálogo al iniciar checkout:', error.message);
    throw checkoutError('No fue posible validar precios y stock. Intentá nuevamente.');
  }

  const variants = new Map();
  for (const product of catalog.products || []) {
    for (const variant of product.variants || []) {
      variants.set(String(variant.id), { product, variant });
    }
  }
  const discount = catalog.global_discount || {};
  const percentage = Math.round(Number(discount.percentage || 0));
  const discountIsActive = Boolean(discount.active) && percentage >= 1 && percentage <= 90;
  const discountCategories = new Set(Array.isArray(discount.categories) ? discount.categories : []);
  const couponCategories = new Set(Array.isArray(coupon.categories) ? coupon.categories : []);
  let couponDiscountCents = 0;

  const items = inventoryLines.map(({ variant_id, quantity }) => {
    const entry = variants.get(String(variant_id));
    if (!entry || Number(entry.variant.active) === 0) throw checkoutError('Uno de los productos ya no está disponible.');
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > Number(entry.variant.stock || 0)) {
      throw checkoutError(`No hay stock suficiente para ${entry.product.name}.`);
    }
    const basePriceCents = Math.round(Number(entry.variant.price_cents || 0));
    if (!Number.isSafeInteger(basePriceCents) || basePriceCents < 0) throw checkoutError('Uno de los productos tiene un precio inválido.');
    const hasGlobalDiscount = discountIsActive && discountCategories.has(entry.product.category_slug);
    const globallyDiscountedCents = Math.round(basePriceCents * (hasGlobalDiscount ? (100 - percentage) / 100 : 1));
    const hasCouponDiscount = coupon.valid && couponCategories.has(entry.product.category_slug);
    const unitPriceCents = Math.round(globallyDiscountedCents * (hasCouponDiscount ? (100 - Number(coupon.percentage)) / 100 : 1));
    if (hasCouponDiscount) couponDiscountCents += (globallyDiscountedCents - unitPriceCents) * quantity;
    const variantName = String(entry.variant.name || '').trim();
    const suffix = variantName && !['único', 'unico'].includes(variantName.toLowerCase()) ? ` · ${variantName}` : '';
    return {
      title: `${entry.product.name}${suffix}`,
      unit_price: unitPriceCents / 100,
      quantity,
      currency_id: 'UYU',
    };
  });
  if (coupon.valid && couponDiscountCents === 0) throw checkoutError('Este código se aplica únicamente a plantas y tu carrito no contiene plantas elegibles.');

  return {
    inventoryLines,
    items,
    totalCents: items.reduce((sum, item) => sum + Math.round(item.unit_price * 100) * item.quantity, 0),
    discountCode: coupon.valid ? coupon.code : '',
    discountPercentage: coupon.valid ? Number(coupon.percentage) : 0,
    discountCents: couponDiscountCents,
  };
}

async function syncOrderToCms(payment) {
  const metadata = payment.metadata || {};
  return postOrderToCms({
    payment_id: String(payment.id),
    reference: metadata.pedido_id || `MP-${payment.id}`,
    payment_status: paymentStatus(payment.status),
    total_cents: Math.round(Number(payment.transaction_amount || 0) * 100),
    customer_name: metadata.nombre || payment.payer?.first_name || "Cliente Mercado Pago",
    // Se prioriza el email ingresado en el checkout. Mercado Pago puede no
    // devolver el email del pagador en todos los flujos, especialmente en prueba.
    customer_email: metadata.email || payment.payer?.email || "",
    customer_phone: metadata.telefono || "",
    shipping_address: { address: metadata.direccion || "", city: metadata.ciudad || "" },
    delivery_type: String(metadata.entrega || "").toLowerCase().includes("env") ? "shipping" : "pickup",
    notes: metadata.notas || "",
    line_items: inventoryLinesFromMetadata(metadata),
    discount_code: metadata.discount_code || '',
    discount_percentage: Number(metadata.discount_percentage || 0),
    discount_cents: Number(metadata.discount_cents || 0),
  });
}

async function postOrderToCms(payload) {
  const syncUrl = process.env.CMS_SYNC_URL;
  const syncSecret = process.env.CMS_SYNC_SECRET;
  if (!syncUrl || !syncSecret) throw new Error("Faltan CMS_SYNC_URL o CMS_SYNC_SECRET en Render.");
  const response = await fetch(syncUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "x-render-sync-secret": syncSecret },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`CMS respondió ${response.status}`);
  const result = await response.json().catch(() => ({}));
  if ((result.created || result.became_approved) && payload.payment_status === 'approved') await notifyApprovedOrder(payload);
  return result;
}

function orderNotificationText(payload) {
  const testLabel = String(payload.reference || '').startsWith('TEST-') ? '[PRUEBA] ' : '';
  const amount = new Intl.NumberFormat('es-UY', { style: 'currency', currency: 'UYU' }).format((Number(payload.total_cents) || 0) / 100);
  const address = [payload.shipping_address?.address, payload.shipping_address?.city].filter(Boolean).join(', ');
  const details = [payload.customer_phone ? `Teléfono: ${payload.customer_phone}` : '', payload.customer_email ? `Email: ${payload.customer_email}` : '', address ? `Dirección: ${address}` : '', payload.notes ? `Notas: ${payload.notes}` : ''].filter(Boolean).join('\n');
  return `${testLabel}Pago aprobado\nPedido: ${payload.reference}\nImporte: ${amount}\nEntrega: ${payload.delivery_type === 'shipping' ? 'Envio' : 'Retiro'}\nCliente: ${payload.customer_name || 'Sin nombre'}${details ? `\n${details}` : ''}\nRevisa el CMS para ver el detalle.`;
}

async function notifyApprovedOrder(payload) {
  const text = orderNotificationText(payload);
  const tasks = [];
  const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
  const telegramChatId = process.env.TELEGRAM_CHAT_ID;
  if (telegramToken && telegramChatId) tasks.push(
    fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: telegramChatId, text }),
    }).then((response) => { if (!response.ok) throw new Error(`Telegram failed with ${response.status}`); }),
  );
  const resendKey = process.env.RESEND_API_KEY;
  const notificationEmail = process.env.ORDER_NOTIFICATION_EMAIL;
  const resendFrom = process.env.RESEND_FROM_EMAIL;
  if (resendKey && notificationEmail && resendFrom) tasks.push(
    fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { authorization: `Bearer ${resendKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: resendFrom, to: [notificationEmail], subject: `${String(payload.reference || '').startsWith('TEST-') ? '[PRUEBA] ' : ''}Nuevo pago aprobado`, text }),
    }).then((response) => { if (!response.ok) throw new Error(`Email failed with ${response.status}`); }),
  );
  if (!tasks.length) return;
  const results = await Promise.allSettled(tasks);
  for (const result of results) if (result.status === 'rejected') console.error('No se pudo enviar una notificacion:', result.reason.message);
}

app.post("/crear-preferencia", async (req, res) => {
  try {
    const { carrito, cliente = {}, entrega, codigo_descuento = '' } = req.body;
    const pedidoId = `${paymentMode === 'test' ? 'TEST-' : ''}JM-${Date.now()}`;
    const isShipping = String(entrega || '').trim().toLowerCase().includes('env');
    // Nunca conservar datos de envío cuando la persona eligió retiro.
    if (!isShipping) {
      cliente.direccion = '';
      cliente.ciudad = '';
      cliente.notas = '';
    }
    // Diagnóstico temporal y seguro: confirma la llegada de los campos sin
    // registrar nombres, teléfonos, direcciones ni ningún otro dato privado.
    console.info('Checkout recibido', {
      pedidoId,
      delivery_type: entrega || '',
      has_address: Boolean(String(cliente.direccion || '').trim()),
      has_city: Boolean(String(cliente.ciudad || '').trim()),
      has_notes: Boolean(String(cliente.notas || '').trim()),
    });

    if (!Array.isArray(carrito) || carrito.length === 0) {
      return res.status(400).json({ error: "Carrito vacío" });
    }

    const { inventoryLines, items, totalCents, discountCode, discountPercentage, discountCents } = await authoritativeCheckoutItems(carrito, codigo_descuento);

    const preference = {
      items,
      payer: {
        name: cliente.nombre,
        phone: { area_code: "598", number: Number(cliente.telefono) },
        address: { street_name: cliente.direccion, city_name: cliente.ciudad },
      },
      metadata: {
        pedido_id: pedidoId,
        payment_mode: paymentMode,
        entrega,
        nombre: cliente.nombre || "",
        telefono: cliente.telefono || "",
        email: cliente.email || "",
        direccion: cliente.direccion || "",
        ciudad: cliente.ciudad || "",
        notas: cliente.notas || "",
        // El pago conserva únicamente IDs de variantes y cantidades. El CMS
        // valida la disponibilidad y descuenta el stock recién al aprobarse.
        line_items: JSON.stringify(inventoryLines),
        discount_code: discountCode,
        discount_percentage: String(discountPercentage),
        discount_cents: String(discountCents),
      },
      external_reference: pedidoId,
      back_urls: paymentMode === 'test' && publicBaseUrl ? {
        // El retorno de prueba pasa primero por este servidor para confirmar
        // el pago y descontar inventario; luego redirige a la tienda pública.
        success: `${publicBaseUrl}/resultado-prueba?estado=approved&pedido=${encodeURIComponent(pedidoId)}`,
        failure: `${publicBaseUrl}/resultado-prueba?estado=rejected&pedido=${encodeURIComponent(pedidoId)}`,
        pending: `${publicBaseUrl}/resultado-prueba?estado=pending&pedido=${encodeURIComponent(pedidoId)}`,
      } : storefrontBaseUrl ? {
        success: `${storefrontBaseUrl}/resultado-pago.html?estado=approved&pedido=${encodeURIComponent(pedidoId)}`,
        failure: `${storefrontBaseUrl}/resultado-pago.html?estado=rejected&pedido=${encodeURIComponent(pedidoId)}`,
        pending: `${storefrontBaseUrl}/resultado-pago.html?estado=pending&pedido=${encodeURIComponent(pedidoId)}`,
      } : {
        success: "https://junkymoldystore.github.io/junky-moldy-server/exito.html",
        failure: "https://junkymoldystore.github.io/junky-moldy-server/error.html",
        pending: "https://junkymoldystore.github.io/junky-moldy-server/pendiente.html",
      },
      auto_return: "approved",
    };

    // Las preferencias de prueba usan la configuración global de Webhooks de
    // la aplicación "Junky Moldy Pruebas". Forzar notification_url aquí hacía
    // que Checkout Pro usara un circuito de firma diferente al que valida la
    // aplicación. Producción no cambia.

    if (paymentMode === 'test') {
      const checkoutOrder = {
        payment_id: `pending:${pedidoId}`,
        reference: pedidoId,
        payment_status: 'pending',
        total_cents: totalCents,
        customer_name: cliente.nombre || 'Cliente de prueba',
        customer_email: cliente.email || '',
        customer_phone: cliente.telefono || '',
        shipping_address: { address: cliente.direccion || '', city: cliente.ciudad || '' },
        delivery_type: String(entrega || '').toLowerCase().includes('env') ? 'shipping' : 'pickup',
        notes: cliente.notas || '',
        line_items: inventoryLines,
        discount_code: discountCode,
        discount_percentage: discountPercentage,
        discount_cents: discountCents,
      };
      // Persistir antes de redirigir a Mercado Pago evita perder datos del
      // formulario si Render se reinicia o el webhook llega con datos parciales.
      const pendingSync = await postOrderToCms(checkoutOrder);
      console.info('Pedido de prueba pendiente guardado en CMS', {
        pedidoId,
        created: Boolean(pendingSync.created),
        updated: Boolean(pendingSync.updated),
        has_address: Boolean(checkoutOrder.shipping_address.address),
        has_city: Boolean(checkoutOrder.shipping_address.city),
      });
      testOrders.set(pedidoId, checkoutOrder);
    }

    const response = await preferences.create({ body: preference });
    if (paymentMode === 'production') await fetch("https://script.google.com/macros/s/AKfycbybJlWQkfmxTq4hGcTOj9-zDwJDFN8vJ6DDdcrFa4xtgaFUB69MXqYoYVMQS1VVxNlhzg/exec", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pedido_id: pedidoId,
        cliente: cliente.nombre || "",
        telefono: cliente.telefono || "",
        direccion: cliente.direccion || "",
        ciudad: cliente.ciudad || "",
        entrega: entrega || "",
        notas: cliente.notas || "",
        productos: items.map((item) => `${item.title} x${item.quantity}`).join(", "),
        total: totalCents / 100,
        pago_id: "",
        estado: "Pendiente",
      }),
    });

    res.json({ init_point: response.init_point, payment_mode: paymentMode });
  } catch (error) {
    console.error("Error creando preferencia:", error.message);
    res.status(error.isCheckoutError ? 400 : 500).json({ error: error.isCheckoutError ? error.message : "Error creando preferencia" });
  }
});

app.post("/webhook", async (req, res) => {
  const type = String(req.body?.type || req.query.type || req.query.topic || '').toLowerCase();
  // Mercado Pago puede enviar comprobaciones sin datos de pago. Se ignoran sin
  // responder error, pero un pago real siempre debe pasar la firma HMAC.
  if (type !== 'payment') return res.sendStatus(200);
  const paymentId = extractWebhookDataId(req);
  if (!paymentId) {
    console.info('Webhook de comprobación ignorado', { type, hasSignature: Boolean(req.get('x-signature')) });
    return res.sendStatus(200);
  }
  // El simulador oficial de Mercado Pago usa siempre el pago ficticio 123456
  // y puede enviarlo sin x-signature. No representa una venta ni consulta la
  // API de pagos: sólo confirma que la URL acepta POST. Se responde antes de
  // validar la firma para no convertir ese chequeo inocuo en un 401. Todo pago
  // real continúa requiriendo firma válida inmediatamente después.
  if (paymentId === '123456') {
    console.info('Simulación de webhook confirmada', { paymentId });
    return res.sendStatus(200);
  }
  const verification = webhookIsValid(req);
  if (!verification.valid) {
    if (webhookDiagnostics) {
      console.warn('Diagnóstico temporal de firma inválida', {
        xSignature: req.get('x-signature') || '',
        xRequestId: req.get('x-request-id') || '',
        originalUrl: req.originalUrl,
        dataId: req.query['data.id'] || '',
        manifest: verification.manifest || '',
        liveMode: req.body?.live_mode === true,
        secretFingerprint: verification.secretFingerprint,
      });
    }
    console.warn('Webhook rechazado', {
      reason: verification.reason,
      hasSignature: Boolean(req.get('x-signature')),
      hasRequestId: verification.hasRequestId,
      hasPaymentId: verification.hasPaymentId,
      hasTimestamp: verification.hasTimestamp,
      type,
    });
    return res.sendStatus(401);
  }
  try {
    console.log('Webhook de pago recibido', { paymentId: String(paymentId) });
    const payment = await payments.get({ id: String(paymentId) });
    await syncOrderToCms(payment);
    console.log('Pago sincronizado desde webhook', { paymentId: String(paymentId) });
    return res.sendStatus(200);
  } catch (error) {
    console.error("Error sincronizando pago:", error.message);
    return res.sendStatus(500);
  }
});

app.use((error, req, res, next) => {
  if (error?.type === 'entity.too.large') return res.status(413).json({ error: 'Solicitud demasiado grande' });
  if (error?.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido' });
  if (error?.message === 'Origen no permitido') return res.status(403).json({ error: 'Origen no permitido' });
  console.error('Error no controlado:', error?.message);
  return res.status(500).json({ error: 'Error interno' });
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log("Servidor listo en puerto", port));
