import type {
  CreateDockvantaOrderLineRequest,
  CreateDockvantaOrderRequest,
  DockvantaAvailabilityItem,
} from './dockvanta-client.js';
import type {
  ShopifyFulfillmentInput,
  ShopifyFulfillmentOrder,
  ShopifyInventoryQuantityInput,
  ShopifyOrder,
} from './shopify-client.js';
import { ShopifyConfigError } from './errors.js';

export interface DockvantaOrderProductRef {
  productId: string;
  productUomId: string;
}

export interface ShopifyOrderMapperConfig {
  customerId: string;
  warehouseId: string;
  /** Maps Shopify line item SKU -> DockVanta `{ productId, productUomId }`. */
  skuMap: Record<string, DockvantaOrderProductRef>;
  /** Optional fallback status when creating orders in DockVanta (e.g. `'released'`). */
  defaultStatus?: string;
}

export interface DockvantaDispatchWebhookPayload {
  eventType?: string;
  saleOrderId?: string;
  orderNumber?: string;
  externalReference?: string;
  trackingNumber?: string;
  carrierName?: string;
  trackingUrl?: string;
  notifyCustomer?: boolean;
  lines?: Array<{
    sku: string;
    quantity: number;
  }>;
}

function toNumberOrUndefined(raw: string | undefined | null): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeRecipientName(order: ShopifyOrder): string | undefined {
  const addr = order.shipping_address ?? order.billing_address;
  if (addr?.name?.trim()) return addr.name.trim();
  const full = [addr?.first_name, addr?.last_name].filter(Boolean).join(' ').trim();
  if (full) return full;
  const custFull = [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(' ').trim();
  return custFull || undefined;
}

/**
 * Maps a Shopify Admin Order object to a DockVanta Public API v1 `POST /api/v1/orders` payload.
 */
export function mapShopifyOrderToDockvantaOrder(
  order: ShopifyOrder,
  config: ShopifyOrderMapperConfig,
): CreateDockvantaOrderRequest {
  const customerId = config.customerId?.trim();
  const warehouseId = config.warehouseId?.trim();
  if (!customerId || !warehouseId) {
    throw new ShopifyConfigError('customerId and warehouseId are required to map Shopify orders.');
  }

  const lines: CreateDockvantaOrderLineRequest[] = [];
  for (const item of order.line_items ?? []) {
    const sku = item.sku?.trim();
    if (!sku) {
      throw new ShopifyConfigError(`Shopify line item ${item.id} ("${item.title}") is missing a SKU.`);
    }
    const ref = config.skuMap[sku];
    if (!ref) {
      throw new ShopifyConfigError(`No DockVanta product mapping found for Shopify SKU "${sku}".`);
    }
    const unitPrice = toNumberOrUndefined(item.price);
    const lineDiscount = toNumberOrUndefined(item.total_discount) ?? 0;
    const lineRevenue = unitPrice !== undefined
      ? Math.max(0, Number((unitPrice * item.quantity - lineDiscount).toFixed(2)))
      : undefined;

    lines.push({
      productId: ref.productId,
      productUomId: ref.productUomId,
      orderedQuantity: item.quantity,
      unitPrice,
      lineDiscountAmount: lineDiscount > 0 ? lineDiscount : undefined,
      lineRevenueAmount: lineRevenue,
      notes: item.title,
    });
  }

  const addr = order.shipping_address ?? order.billing_address;
  const tags = (order.tags ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const isRush = tags.some((t) => t.toLowerCase() === 'rush' || t.toLowerCase() === 'expedite');

  return {
    customerId,
    warehouseId,
    orderNumber: order.name,
    reference: String(order.id),
    notes: order.note ?? undefined,
    recipientName: normalizeRecipientName(order),
    recipientCompany: addr?.company ?? undefined,
    recipientPhone: addr?.phone ?? order.phone ?? order.customer?.phone ?? undefined,
    recipientEmail: order.email ?? order.customer?.email ?? undefined,
    status: config.defaultStatus,
    shipToAddressLine1: addr?.address1 ?? undefined,
    shipToAddressLine2: addr?.address2 ?? undefined,
    shipToCity: addr?.city ?? undefined,
    shipToStateOrProvince: addr?.province_code ?? addr?.province ?? undefined,
    shipToPostalCode: addr?.zip ?? undefined,
    shipToCountryCode: addr?.country_code ?? undefined,
    fulfillmentMethod: 'parcel',
    isRush: isRush || undefined,
    rushReason: isRush ? 'Tagged rush in Shopify' : undefined,
    salesChannelType: 'shopify',
    itemsSubtotalAmount: toNumberOrUndefined(order.subtotal_price),
    shippingChargedAmount: toNumberOrUndefined(order.total_shipping_price_set?.shop_money?.amount),
    discountAmount: toNumberOrUndefined(order.total_discounts),
    taxAmount: toNumberOrUndefined(order.total_tax),
    orderTotalAmount: toNumberOrUndefined(order.total_price),
    orderTags: tags.length > 0 ? tags : undefined,
    lines,
  };
}

/**
 * Builds Shopify `inventorySetQuantities` entries from DockVanta availability results.
 */
export function buildShopifyInventorySetQuantitiesInput(
  availabilityItems: DockvantaAvailabilityItem[],
  skuToInventoryItemId: Record<string, string>,
  shopifyLocationId: string,
): ShopifyInventoryQuantityInput[] {
  const locationId = shopifyLocationId?.trim();
  if (!locationId) {
    throw new ShopifyConfigError('shopifyLocationId must be a non-empty Shopify Location GID.');
  }

  const quantities: ShopifyInventoryQuantityInput[] = [];
  for (const item of availabilityItems) {
    if (!item.known) continue;
    const inventoryItemId = skuToInventoryItemId[item.sku];
    if (!inventoryItemId) continue;
    const safeQty = Math.max(0, Math.floor(Number(item.available_qty) || 0));
    quantities.push({
      inventoryItemId,
      locationId,
      quantity: safeQty,
    });
  }
  return quantities;
}

/**
 * Maps a DockVanta dispatch/shipment webhook event and Shopify FulfillmentOrders into
 * a Shopify `fulfillmentCreate` mutation payload.
 */
export function buildShopifyFulfillmentCreateInput(
  event: DockvantaDispatchWebhookPayload,
  fulfillmentOrders: ShopifyFulfillmentOrder[],
): ShopifyFulfillmentInput {
  const openOrders = fulfillmentOrders.filter(
    (fo) => fo.status !== 'CLOSED' && fo.status !== 'CANCELLED' && fo.lineItems.some((li) => li.remainingQuantity > 0),
  );
  if (openOrders.length === 0) {
    throw new ShopifyConfigError('No open Shopify fulfillment orders with remaining quantities found.');
  }

  const requestedBySku = new Map<string, number>();
  if (Array.isArray(event.lines) && event.lines.length > 0) {
    for (const l of event.lines) {
      if (l.sku && l.quantity > 0) {
        requestedBySku.set(l.sku, (requestedBySku.get(l.sku) ?? 0) + l.quantity);
      }
    }
  }

  const lineItemsByFulfillmentOrder: ShopifyFulfillmentInput['lineItemsByFulfillmentOrder'] = [];
  for (const fo of openOrders) {
    const matchedLines: Array<{ id: string; quantity: number }> = [];
    for (const li of fo.lineItems) {
      if (li.remainingQuantity <= 0) continue;
      if (requestedBySku.size === 0) {
        matchedLines.push({ id: li.id, quantity: li.remainingQuantity });
      } else if (li.sku && requestedBySku.has(li.sku)) {
        const want = requestedBySku.get(li.sku) ?? 0;
        const take = Math.min(want, li.remainingQuantity);
        if (take > 0) {
          matchedLines.push({ id: li.id, quantity: take });
          requestedBySku.set(li.sku, want - take);
        }
      }
    }
    if (matchedLines.length > 0) {
      lineItemsByFulfillmentOrder.push({
        fulfillmentOrderId: fo.id,
        fulfillmentOrderLineItems: matchedLines,
      });
    }
  }

  if (lineItemsByFulfillmentOrder.length === 0) {
    throw new ShopifyConfigError('No matching Shopify fulfillment order line items to fulfill.');
  }

  return {
    notifyCustomer: event.notifyCustomer ?? true,
    trackingInfo: event.trackingNumber || event.carrierName || event.trackingUrl
      ? {
          company: event.carrierName,
          number: event.trackingNumber,
          url: event.trackingUrl,
        }
      : undefined,
    lineItemsByFulfillmentOrder,
  };
}
