import {
  DockvantaApiClient,
  verifyDockvantaWebhookSignature,
  type DockvantaSaleOrderDetail,
  type HeaderMap,
} from './dockvanta-client.js';
import { ShopifyConfigError } from './errors.js';
import {
  buildShopifyFulfillmentCreateInput,
  buildShopifyInventorySetQuantitiesInput,
  mapShopifyOrderToDockvantaOrder,
  type DockvantaDispatchWebhookPayload,
  type ShopifyOrderMapperConfig,
} from './mappers.js';
import type { ShopifyAdminClient, ShopifyOrder } from './shopify-client.js';

export interface DockvantaShopifyBridgeOptions {
  shopify: ShopifyAdminClient;
  dockvanta: DockvantaApiClient;
  orderConfig: ShopifyOrderMapperConfig;
}

/**
 * Bidirectional sync bridge between Shopify Admin API and DockVanta Public API v1.
 */
export class DockvantaShopifyBridge {
  private readonly shopify: ShopifyAdminClient;
  private readonly dockvanta: DockvantaApiClient;
  private readonly orderConfig: ShopifyOrderMapperConfig;

  constructor(options: DockvantaShopifyBridgeOptions) {
    this.shopify = options.shopify;
    this.dockvanta = options.dockvanta;
    this.orderConfig = options.orderConfig;
  }

  /**
   * Maps a Shopify order and creates it idempotently in DockVanta WMS (`POST /api/v1/orders`).
   */
  async syncOrderToDockvanta(
    order: ShopifyOrder,
    options?: { correlationId?: string; idempotencyKey?: string },
  ): Promise<DockvantaSaleOrderDetail> {
    const payload = mapShopifyOrderToDockvantaOrder(order, this.orderConfig);
    const idempotencyKey =
      options?.idempotencyKey ?? `shopify-order-${this.shopify.shopDomain}-${order.id}`;
    return this.dockvanta.createOrder(payload, {
      idempotencyKey,
      correlationId: options?.correlationId ?? `shopify:${order.id}`,
    });
  }

  /**
   * Pulls SKU availability from DockVanta (`GET /api/v1/availability`) and updates Shopify inventory.
   */
  async syncInventoryToShopify(input: {
    shopifyLocationId: string;
    skuToInventoryItemId: Record<string, string>;
  }): Promise<{ syncedCount: number }> {
    const skus = Object.keys(input.skuToInventoryItemId);
    if (skus.length === 0) {
      return { syncedCount: 0 };
    }
    const availability = await this.dockvanta.getAvailability(skus);
    const quantities = buildShopifyInventorySetQuantitiesInput(
      availability.items,
      input.skuToInventoryItemId,
      input.shopifyLocationId,
    );
    const result = await this.shopify.setInventoryQuantities(quantities);
    return { syncedCount: result.changesCount };
  }

  /**
   * Verifies a signed DockVanta dispatch webhook and creates the corresponding Shopify fulfillment.
   */
  async handleDockvantaDispatchWebhook(input: {
    rawBody: string | Buffer | Uint8Array;
    headers: HeaderMap;
    signingSecret: string;
    shopifyOrderIdResolver?: (payload: DockvantaDispatchWebhookPayload) => string | undefined;
    nowSeconds?: number;
  }): Promise<{ fulfillmentId: string; status: string }> {
    const verified = verifyDockvantaWebhookSignature({
      rawBody: input.rawBody,
      headers: input.headers,
      signingSecret: input.signingSecret,
      nowSeconds: input.nowSeconds,
    });
    if (!verified.valid) {
      throw new ShopifyConfigError(`Invalid DockVanta webhook signature: ${verified.reason}`);
    }

    const bodyText = typeof input.rawBody === 'string'
      ? input.rawBody
      : Buffer.from(input.rawBody).toString('utf8');
    const event = JSON.parse(bodyText) as DockvantaDispatchWebhookPayload;

    const shopifyOrderId =
      input.shopifyOrderIdResolver?.(event) ?? event.externalReference;
    if (!shopifyOrderId) {
      throw new ShopifyConfigError('Unable to resolve Shopify order ID from DockVanta webhook payload.');
    }

    const fulfillmentOrders = await this.shopify.listFulfillmentOrders(shopifyOrderId);
    const fulfillmentInput = buildShopifyFulfillmentCreateInput(event, fulfillmentOrders);
    const created = await this.shopify.createFulfillment(fulfillmentInput);
    return { fulfillmentId: created.id, status: created.status };
  }
}
