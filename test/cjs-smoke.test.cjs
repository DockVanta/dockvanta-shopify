'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const shopifyPkg = require('../dist/cjs/index.js');

test('CommonJS build exports expected Shopify connector symbols', () => {
  assert.equal(typeof shopifyPkg.ShopifyAdminClient, 'function');
  assert.equal(typeof shopifyPkg.DockvantaShopifyBridge, 'function');
  assert.equal(typeof shopifyPkg.verifyShopifyWebhookHmac, 'function');
  assert.equal(typeof shopifyPkg.handleShopifyGdprWebhook, 'function');
  assert.deepEqual(shopifyPkg.SHOPIFY_GDPR_TOPICS, [
    'customers/data_request',
    'customers/redact',
    'shop/redact',
  ]);
});
