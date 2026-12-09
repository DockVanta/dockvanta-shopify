import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import {
  DockvantaApiClient,
  DockvantaShopifyBridge,
  ShopifyAdminClient,
  ShopifyConfigError,
  buildShopifyFulfillmentCreateInput,
  buildShopifyInventorySetQuantitiesInput,
  computeDockvantaWebhookSignature,
  computeShopifyWebhookHmac,
  handleShopifyGdprWebhook,
  mapShopifyOrderToDockvantaOrder,
  normalizeShopifyShopDomain,
  verifyShopifyQueryHmac,
  verifyShopifyWebhookHmac,
  verifyShopifyWebhookHmacDetailed,
} from '../dist/esm/index.js';

function jsonResponse(body, init = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type') && body !== undefined) {
    headers.set('content-type', 'application/json');
  }
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status: init.status ?? 200,
    statusText: init.statusText ?? 'OK',
    headers,
  });
}

test('normalizeShopifyShopDomain enforces .myshopify.com and prevents SSRF', () => {
  assert.equal(normalizeShopifyShopDomain('https://Acme-Goods.myshopify.com/'), 'acme-goods.myshopify.com');
  assert.throws(() => normalizeShopifyShopDomain('evil.com'), ShopifyConfigError);
  assert.throws(() => normalizeShopifyShopDomain('acme.myshopify.com:8080/x'), ShopifyConfigError);
  assert.throws(() => normalizeShopifyShopDomain(''), ShopifyConfigError);
});

test('ShopifyAdminClient executes GraphQL and REST calls with retry on 429', async () => {
  let calls = 0;
  const mockFetch = async (url, init) => {
    calls += 1;
    assert.equal(new Headers(init.headers).get('x-shopify-access-token'), 'shpat_test_123');
    if (calls === 1) {
      return jsonResponse({ error: 'throttled' }, { status: 429, headers: { 'retry-after': '0' } });
    }
    if (url.endsWith('/orders/42.json')) {
      return jsonResponse({ order: { id: 42, name: '#1042', line_items: [] } });
    }
    return jsonResponse({ data: { shop: { name: 'Acme' } } });
  };

  const client = new ShopifyAdminClient({
    shopDomain: 'acme.myshopify.com',
    accessToken: 'shpat_test_123',
    initialRetryDelayMs: 0,
    fetch: mockFetch,
  });

  const order = await client.getOrder(42);
  assert.equal(order.name, '#1042');
  assert.equal(calls, 2);

  const gql = await client.graphql('{ shop { name } }');
  assert.equal(gql.shop.name, 'Acme');
});

test('strict HMAC-SHA256 webhook verification and query HMAC verification', () => {
  const secret = 'shpss_super_secret';
  const rawBody = '{"id":1001,"name":"#1001"}';
  const validHmac = computeShopifyWebhookHmac(secret, rawBody);

  assert.equal(
    verifyShopifyWebhookHmac({
      rawBody,
      secret,
      headers: { 'X-Shopify-Hmac-Sha256': validHmac },
    }),
    true,
  );

  const tampered = verifyShopifyWebhookHmacDetailed({
    rawBody: '{"id":1001,"name":"#1002"}',
    secret,
    headers: { 'x-shopify-hmac-sha256': validHmac },
  });
  assert.deepEqual(tampered, { valid: false, reason: 'hmac_mismatch' });

  const missing = verifyShopifyWebhookHmacDetailed({ rawBody, secret, headers: {} });
  assert.deepEqual(missing, { valid: false, reason: 'missing_hmac' });

  const params = new URLSearchParams({
    shop: 'acme.myshopify.com',
    timestamp: '1700000000',
    code: 'auth_code_1',
  });
  const msg = 'code=auth_code_1&shop=acme.myshopify.com&timestamp=1700000000';
  params.set('hmac', createHmac('sha256', secret).update(msg).digest('hex'));
  assert.equal(verifyShopifyQueryHmac(params, secret), true);
  params.set('shop', 'other.myshopify.com');
  assert.equal(verifyShopifyQueryHmac(params, secret), false);
});

test('GDPR compliance webhook handler verifies HMAC first and dispatches all 3 topics', async () => {
  const secret = 'gdpr_secret_123';
  const seen = [];

  for (const [topic, payload] of [
    ['customers/data_request', { shop_id: 1, shop_domain: 'acme.myshopify.com', customer: { id: 11 } }],
    ['customers/redact', { shop_id: 1, shop_domain: 'acme.myshopify.com', customer: { id: 12 } }],
    ['shop/redact', { shop_id: 1, shop_domain: 'acme.myshopify.com' }],
  ]) {
    const rawBody = JSON.stringify(payload);
    const hmac = computeShopifyWebhookHmac(secret, rawBody);
    const res = await handleShopifyGdprWebhook({
      rawBody,
      secret,
      headers: {
        'X-Shopify-Hmac-Sha256': hmac,
        'X-Shopify-Topic': topic,
        'X-Shopify-Shop-Domain': 'acme.myshopify.com',
        'X-Shopify-Webhook-Id': `wh-${topic}`,
      },
      handlers: {
        onCustomersDataRequest: (p) => { seen.push(['data_request', p.customer.id]); },
        onCustomersRedact: (p) => { seen.push(['customers_redact', p.customer.id]); },
        onShopRedact: (p) => { seen.push(['shop_redact', p.shop_id]); },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.topic, topic);
  }

  assert.deepEqual(seen, [
    ['data_request', 11],
    ['customers_redact', 12],
    ['shop_redact', 1],
  ]);

  const rejected = await handleShopifyGdprWebhook({
    rawBody: '{"shop_id":1}',
    secret,
    headers: { 'X-Shopify-Hmac-Sha256': 'bad_sig', 'X-Shopify-Topic': 'shop/redact' },
    handlers: {},
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 401);
});

test('DockvantaShopifyBridge syncs orders, inventory (>50 SKU chunking), and dispatches', async () => {
  const dockvantaCalls = [];
  const shopifyCalls = [];

  const dockvanta = new DockvantaApiClient({
    apiKey: 'dvk_test_key',
    fetch: async (url, init) => {
      const u = new URL(url);
      dockvantaCalls.push({
        method: init.method,
        pathname: u.pathname,
        search: u.search,
        headers: Object.fromEntries(new Headers(init.headers).entries()),
        body: init.body ? JSON.parse(init.body) : undefined,
      });
      if (u.pathname === '/api/v1/orders') {
        return jsonResponse({ id: 'so_1', orderNumber: '#1001', status: 'released', customerId: 'c1', warehouseId: 'w1' }, { status: 201 });
      }
      if (u.pathname === '/api/v1/availability') {
        const skus = (u.searchParams.get('skus') ?? '').split(',').filter(Boolean);
        return jsonResponse({
          items: skus.map((sku, idx) => ({ sku, known: true, available_qty: idx + 5 })),
          as_of: '2026-12-09T17:00:00Z',
        });
      }
      return jsonResponse({}, { status: 404 });
    },
  });

  const shopify = new ShopifyAdminClient({
    shopDomain: 'acme.myshopify.com',
    accessToken: 'shpat_test',
    fetch: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      shopifyCalls.push({ url, body });
      if (body?.query?.includes('OrderFulfillmentOrders')) {
        return jsonResponse({
          data: {
            order: {
              fulfillmentOrders: {
                nodes: [
                  {
                    id: 'gid://shopify/FulfillmentOrder/900',
                    status: 'OPEN',
                    lineItems: {
                      nodes: [{ id: 'gid://shopify/FulfillmentOrderLineItem/1', remainingQuantity: 2, sku: 'STEAK-1' }],
                    },
                  },
                ],
              },
            },
          },
        });
      }
      if (body?.query?.includes('FulfillmentCreate')) {
        return jsonResponse({
          data: { fulfillmentCreate: { fulfillment: { id: 'gid://shopify/Fulfillment/777', status: 'SUCCESS' }, userErrors: [] } },
        });
      }
      if (body?.query?.includes('SetAvailableQuantities')) {
        return jsonResponse({
          data: {
            inventorySetQuantities: {
              inventoryAdjustmentGroup: { changes: body.variables.input.quantities.map(() => ({ name: 'available', delta: 1 })) },
              userErrors: [],
            },
          },
        });
      }
      return jsonResponse({ data: {} });
    },
  });

  const bridge = new DockvantaShopifyBridge({
    shopify,
    dockvanta,
    orderConfig: {
      customerId: 'cust_1',
      warehouseId: 'wh_1',
      defaultStatus: 'released',
      skuMap: {
        'STEAK-1': { productId: 'prod_1', productUomId: 'uom_ea' },
      },
    },
  });

  const shopifyOrder = {
    id: 5001,
    name: '#1001',
    email: 'buyer@example.com',
    tags: 'VIP, rush',
    subtotal_price: '40.00',
    total_shipping_price_set: { shop_money: { amount: '9.99', currency_code: 'USD' } },
    total_discounts: '5.00',
    total_tax: '3.20',
    total_price: '48.19',
    shipping_address: {
      first_name: 'Jane',
      last_name: 'Doe',
      address1: '100 Main St',
      city: 'Chicago',
      province_code: 'IL',
      zip: '60601',
      country_code: 'US',
    },
    line_items: [{ id: 1, sku: 'STEAK-1', title: 'Ribeye Steak', quantity: 2, price: '20.00', total_discount: '5.00' }],
  };

  const mapped = mapShopifyOrderToDockvantaOrder(shopifyOrder, {
    customerId: 'cust_1',
    warehouseId: 'wh_1',
    skuMap: { 'STEAK-1': { productId: 'prod_1', productUomId: 'uom_ea' } },
  });
  assert.equal(mapped.salesChannelType, 'shopify');
  assert.equal(mapped.isRush, true);
  assert.equal(mapped.lines?.[0]?.lineRevenueAmount, 35);

  const created = await bridge.syncOrderToDockvanta(shopifyOrder);
  assert.equal(created.id, 'so_1');
  assert.equal(dockvantaCalls[0].headers['x-dockvanta-idempotency-key'], 'shopify-order-acme.myshopify.com-5001');

  // 55 SKUs -> should trigger 2 chunked availability requests (50 + 5)
  const skuMap = Object.fromEntries(
    Array.from({ length: 55 }, (_, i) => [`SKU-${i + 1}`, `gid://shopify/InventoryItem/${i + 1}`]),
  );
  const invRes = await bridge.syncInventoryToShopify({
    shopifyLocationId: 'gid://shopify/Location/1',
    skuToInventoryItemId: skuMap,
  });
  assert.equal(invRes.syncedCount, 55);
  assert.equal(dockvantaCalls.filter((c) => c.pathname === '/api/v1/availability').length, 2);

  // Dispatch webhook -> Shopify fulfillmentCreate
  const webhookSecret = 'dv_wh_secret';
  const rawWebhook = JSON.stringify({
    eventType: 'order.dispatched',
    externalReference: '5001',
    trackingNumber: '1Z999AA10123456784',
    carrierName: 'UPS',
    lines: [{ sku: 'STEAK-1', quantity: 2 }],
  });
  const ts = 1765299600;
  const sig = computeDockvantaWebhookSignature(webhookSecret, ts, rawWebhook);

  const fulfillmentRes = await bridge.handleDockvantaDispatchWebhook({
    rawBody: rawWebhook,
    signingSecret: webhookSecret,
    nowSeconds: ts + 10,
    headers: {
      'x-dockvanta-timestamp': String(ts),
      'x-dockvanta-signature': sig,
    },
  });
  assert.equal(fulfillmentRes.fulfillmentId, 'gid://shopify/Fulfillment/777');
  assert.equal(fulfillmentRes.status, 'SUCCESS');
  assert.equal(shopifyCalls.length, 3);

  // Verify direct mapper helpers
  const invInputs = buildShopifyInventorySetQuantitiesInput(
    [{ sku: 'STEAK-1', known: true, available_qty: -3 }],
    { 'STEAK-1': 'gid://shopify/InventoryItem/99' },
    'gid://shopify/Location/1',
  );
  assert.equal(invInputs[0].quantity, 0);

  const foInput = buildShopifyFulfillmentCreateInput(
    { trackingNumber: 'TRK-1', carrierName: 'FedEx' },
    [{ id: 'gid://shopify/FulfillmentOrder/1', status: 'OPEN', lineItems: [{ id: 'li-1', remainingQuantity: 3, sku: 'A' }] }],
  );
  assert.equal(foInput.trackingInfo?.number, 'TRK-1');
});
