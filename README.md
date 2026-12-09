# @dockvanta/shopify

Official open-source TypeScript and Node.js Shopify connector (**DockVanta Connect**) for the [DockVanta](https://dockvanta.com/) Warehouse Management System Public API v1.

- **Integration Guide:** [https://dockvanta.com/integrations/shopify/](https://dockvanta.com/integrations/shopify/)
- **Developer API Docs:** [https://dockvanta.com/developers/](https://dockvanta.com/developers/)

## Features

- **Zero runtime dependencies** — built natively on Node 18+ `fetch` and `node:crypto`
- **Shopify Admin API client wrapper** — GraphQL & REST Admin endpoints with strict `.myshopify.com` domain validation and `429 Retry-After` backoff
- **Strict HMAC-SHA256 webhook verifier** — constant-time `X-Shopify-Hmac-Sha256` verification and OAuth/App Proxy query HMAC verification
- **Mandatory GDPR compliance handlers** — fail-closed dispatcher for `customers/data_request`, `customers/redact`, and `shop/redact`
- **Ready-to-customize `shopify.app.toml` template** — preconfigured scopes, webhook subscriptions, and GDPR compliance topics
- **Bidirectional DockVanta Public API v1 sync bridge** — idempotent Shopify order intake (`POST /api/v1/orders`), SKU availability sync (`GET /api/v1/availability` with automatic `>50` SKU chunking), and signed DockVanta dispatch webhook -> Shopify fulfillment creation

## Installation

```bash
npm install @dockvanta/shopify
```

Requires **Node.js 18+**.

## Quick Start

```ts
import {
  DockvantaApiClient,
  DockvantaShopifyBridge,
  ShopifyAdminClient,
  handleShopifyGdprWebhook,
} from '@dockvanta/shopify';

const shopify = new ShopifyAdminClient({
  shopDomain: 'acme-goods.myshopify.com',
  accessToken: process.env.SHOPIFY_ADMIN_TOKEN!,
  apiVersion: '2025-01',
});

const dockvanta = new DockvantaApiClient({
  apiKey: process.env.DOCKVANTA_API_KEY!,
  // baseUrl: 'https://api.dockvanta.com',
});

const bridge = new DockvantaShopifyBridge({
  shopify,
  dockvanta,
  orderConfig: {
    customerId: process.env.DOCKVANTA_CUSTOMER_ID!,
    warehouseId: process.env.DOCKVANTA_WAREHOUSE_ID!,
    skuMap: {
      'SKU-100': { productId: 'prod_uuid', productUomId: 'uom_uuid' },
    },
  },
});

// Sync a Shopify order to DockVanta WMS
const order = await shopify.getOrder('5512345678');
const wmsOrder = await bridge.syncOrderToDockvanta(order);
console.log(`Synced order ${wmsOrder.orderNumber}`);

// Sync DockVanta stock availability back to Shopify
await bridge.syncInventoryToShopify({
  shopifyLocationId: 'gid://shopify/Location/123456789',
  skuToInventoryItemId: {
    'SKU-100': 'gid://shopify/InventoryItem/987654321',
  },
});
```

## GDPR Compliance Webhooks

Shopify requires every public app to verify `X-Shopify-Hmac-Sha256` on the raw request body and handle `customers/data_request`, `customers/redact`, and `shop/redact`:

```ts
const result = await handleShopifyGdprWebhook({
  rawBody: req.rawBody, // raw UTF-8 string or Buffe
  headers: req.headers,
  secret: process.env.SHOPIFY_API_SECRET!,
  handlers: {
    onCustomersDataRequest: async (payload, ctx) => {
      // Export any stored customer records for payload.shop_domain
    },
    onCustomersRedact: async (payload, ctx) => {
      // Erase customer PII for payload.customer.id
    },
    onShopRedact: async (payload, ctx) => {
      // Purge store data 48h after uninstall
    },
  },
});
```

## `shopify.app.toml` Template

See [`shopify.app.toml`](./shopify.app.toml) for a ready-to-use Shopify CLI configuration template pre-wired with **DockVanta Connect** scopes, order webhooks, and compliance topics.

## Development & Testing

```bash
npm install
npm run typecheck
npm test
```

## Support

- Shopify Integration Guide: [https://dockvanta.com/integrations/shopify/](https://dockvanta.com/integrations/shopify/)
- DockVanta API Reference: [https://dockvanta.com/developers/](https://dockvanta.com/developers/)
- Website: [https://dockvanta.com/](https://dockvanta.com/)
- Support Email: [support@dockvanta.com](mailto:support@dockvanta.com)

## License

MIT © [DockVanta](https://dockvanta.com/)
