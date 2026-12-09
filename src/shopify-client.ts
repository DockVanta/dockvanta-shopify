import { ShopifyApiError, ShopifyConfigError } from './errors.js';
import { parseRetryAfterMs, sleepWithAbort } from './dockvanta-client.js';

export const DEFAULT_SHOPIFY_API_VERSION = '2025-01';
const MYSHOPIFY_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.myshopify\.com$/;
const API_VERSION_RE = /^\d{4}-\d{2}$/;

export interface ShopifyAdminClientOptions {
  /** Store `.myshopify.com` domain (for example, `acme-goods.myshopify.com`). */
  shopDomain: string;
  /** Shopify Admin API access token (`shpat_...` or custom app token). */
  accessToken: string;
  /** Shopify Admin API version (defaults to `2025-01`). */
  apiVersion?: string;
  /** Maximum retries on HTTP 429 / transient 503 responses. Defaults to `3`. */
  maxRetries?: number;
  initialRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  timeoutMs?: number;
  userAgent?: string;
  fetch?: typeof globalThis.fetch;
}

export interface ShopifyRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export interface ShopifyMoneySet {
  shop_money?: { amount: string; currency_code: string };
}

export interface ShopifyAddress {
  first_name?: string | null;
  last_name?: string | null;
  name?: string | null;
  company?: string | null;
  phone?: string | null;
  address1?: string | null;
  address2?: string | null;
  city?: string | null;
  province?: string | null;
  province_code?: string | null;
  zip?: string | null;
  country?: string | null;
  country_code?: string | null;
}

export interface ShopifyLineItem {
  id: number | string;
  sku?: string | null;
  title: string;
  name?: string;
  quantity: number;
  price: string;
  total_discount?: string;
  variant_id?: number | string | null;
  product_id?: number | string | null;
  requires_shipping?: boolean;
}

export interface ShopifyOrder {
  id: number | string;
  admin_graphql_api_id?: string;
  name: string;
  order_number?: number;
  email?: string | null;
  phone?: string | null;
  note?: string | null;
  tags?: string;
  currency?: string;
  financial_status?: string | null;
  fulfillment_status?: string | null;
  subtotal_price?: string;
  total_shipping_price_set?: ShopifyMoneySet;
  total_discounts?: string;
  total_tax?: string;
  total_price?: string;
  shipping_address?: ShopifyAddress | null;
  billing_address?: ShopifyAddress | null;
  customer?: {
    id?: number | string;
    email?: string | null;
    phone?: string | null;
    first_name?: string | null;
    last_name?: string | null;
  } | null;
  line_items: ShopifyLineItem[];
  shipping_lines?: Array<{ title?: string; code?: string; price?: string }>;
  created_at?: string;
}

export interface ShopifyFulfillmentOrderLineItem {
  id: string;
  remainingQuantity: number;
  sku?: string | null;
}

export interface ShopifyFulfillmentOrder {
  id: string;
  status: string;
  lineItems: ShopifyFulfillmentOrderLineItem[];
}

export interface ShopifyFulfillmentInput {
  trackingInfo?: {
    company?: string;
    number?: string;
    url?: string;
  };
  notifyCustomer?: boolean;
  lineItemsByFulfillmentOrder: Array<{
    fulfillmentOrderId: string;
    fulfillmentOrderLineItems?: Array<{
      id: string;
      quantity: number;
    }>;
  }>;
}

export interface ShopifyInventoryQuantityInput {
  inventoryItemId: string;
  locationId: string;
  quantity: number;
}

/**
 * Validates and normalizes a Shopify `.myshopify.com` hostname to prevent domain spoofing or SSRF.
 */
export function normalizeShopifyShopDomain(shopDomain: string): string {
  const cleaned = shopDomain?.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!cleaned || !MYSHOPIFY_DOMAIN_RE.test(cleaned)) {
    throw new ShopifyConfigError(
      `Invalid Shopify shop domain "${shopDomain}". Expected "<store>.myshopify.com".`,
    );
  }
  return cleaned;
}

/**
 * Shopify Admin API client wrapper supporting GraphQL and REST Admin endpoints.
 */
export class ShopifyAdminClient {
  readonly shopDomain: string;
  readonly apiVersion: string;
  private readonly accessToken: string;
  private readonly maxRetries: number;
  private readonly initialRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly timeoutMs?: number;
  private readonly userAgent: string;
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(options: ShopifyAdminClientOptions) {
    if (!options || typeof options !== 'object') {
      throw new ShopifyConfigError('ShopifyAdminClient options object is required.');
    }
    this.shopDomain = normalizeShopifyShopDomain(options.shopDomain);

    const accessToken = options.accessToken?.trim();
    if (!accessToken) {
      throw new ShopifyConfigError('ShopifyAdminClient requires a non-empty accessToken.');
    }
    this.accessToken = accessToken;

    const apiVersion = (options.apiVersion ?? DEFAULT_SHOPIFY_API_VERSION).trim();
    if (!API_VERSION_RE.test(apiVersion)) {
      throw new ShopifyConfigError(`Invalid Shopify apiVersion "${apiVersion}". Expected YYYY-MM.`);
    }
    this.apiVersion = apiVersion;
    this.maxRetries = options.maxRetries ?? 3;
    this.initialRetryDelayMs = options.initialRetryDelayMs ?? 500;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000;
    this.timeoutMs = options.timeoutMs;
    this.userAgent = options.userAgent ?? '@dockvanta/shopify/0.1.0';
    this.fetchFn = options.fetch ?? globalThis.fetch;
  }

  private get adminBaseUrl(): string {
    return `https://${this.shopDomain}/admin/api/${this.apiVersion}`;
  }

  async rest<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    options?: ShopifyRequestOptions,
  ): Promise<T> {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const url = `${this.adminBaseUrl}${cleanPath}`;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
      const timer = timeoutMs && timeoutMs > 0
        ? setTimeout(() => controller.abort(new Error(`Shopify request timed out after ${timeoutMs}ms`)), timeoutMs)
        : undefined;
      const onCallerAbort = () => controller.abort(options?.signal?.reason);
      options?.signal?.addEventListener('abort', onCallerAbort, { once: true });

      try {
        const res = await this.fetchFn(url, {
          method,
          headers: {
            Accept: 'application/json',
            'X-Shopify-Access-Token': this.accessToken,
            'User-Agent': this.userAgent,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...(options?.headers ?? {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });

        if ((res.status === 429 || res.status === 503) && attempt < this.maxRetries) {
          const retryMs = parseRetryAfterMs(res.headers.get('retry-after')) ??
            Math.min(this.maxRetryDelayMs, this.initialRetryDelayMs * 2 ** attempt);
          await sleepWithAbort(retryMs, options?.signal);
          continue;
        }

        const text = await res.text();
        const parsed = text ? (JSON.parse(text) as unknown) : undefined;
        if (!res.ok) {
          throw new ShopifyApiError(
            `Shopify Admin API ${method} ${cleanPath} failed with HTTP ${res.status}`,
            {
              status: res.status,
              statusText: res.statusText,
              requestId: res.headers.get('x-request-id') ?? undefined,
              body: parsed,
            },
          );
        }

        return parsed as T;
      } finally {
        if (timer) clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onCallerAbort);
      }
    }

    throw new ShopifyApiError(`Shopify Admin API ${method} ${cleanPath} exhausted retries`, {
      status: 429,
      statusText: 'Too Many Requests',
    });
  }

  async graphql<T>(
    query: string,
    variables?: Record<string, unknown>,
    options?: ShopifyRequestOptions,
  ): Promise<T> {
    const payload = await this.rest<{ data?: T; errors?: unknown[] }>(
      'POST',
      '/graphql.json',
      { query, variables: variables ?? {} },
      options,
    );
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      throw new ShopifyApiError('Shopify GraphQL request returned errors.', {
        status: 200,
        statusText: 'GraphQL Error',
        body: payload.errors,
      });
    }
    return payload.data as T;
  }

  async getShop(options?: ShopifyRequestOptions): Promise<{ shop: { id: number; name: string; myshopify_domain: string } }> {
    return this.rest('GET', '/shop.json', undefined, options);
  }

  async getOrder(orderId: string | number, options?: ShopifyRequestOptions): Promise<ShopifyOrder> {
    const res = await this.rest<{ order: ShopifyOrder }>('GET', `/orders/${encodeURIComponent(String(orderId))}.json`, undefined, options);
    return res.order;
  }

  async listOrders(
    params?: { status?: string; fulfillment_status?: string; limit?: number; since_id?: string | number },
    options?: ShopifyRequestOptions,
  ): Promise<ShopifyOrder[]> {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.fulfillment_status) qs.set('fulfillment_status', params.fulfillment_status);
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    if (params?.since_id !== undefined) qs.set('since_id', String(params.since_id));
    const query = qs.toString();
    const res = await this.rest<{ orders: ShopifyOrder[] }>('GET', `/orders.json${query ? `?${query}` : ''}`, undefined, options);
    return res.orders;
  }

  async listFulfillmentOrders(
    orderGid: string,
    options?: ShopifyRequestOptions,
  ): Promise<ShopifyFulfillmentOrder[]> {
    const gid = orderGid.startsWith('gid://') ? orderGid : `gid://shopify/Order/${orderGid}`;
    const data = await this.graphql<{
      order?: {
        fulfillmentOrders?: {
          nodes?: Array<{
            id: string;
            status: string;
            lineItems?: {
              nodes?: Array<{
                id: string;
                remainingQuantity: number;
                sku?: string | null;
              }>;
            };
          }>;
        };
      };
    }>(
      `query OrderFulfillmentOrders($id: ID!) {
        order(id: $id) {
          fulfillmentOrders(first: 20) {
            nodes {
              id
              status
              lineItems(first: 100) {
                nodes {
                  id
                  remainingQuantity
                  sku
                }
              }
            }
          }
        }
      }`,
      { id: gid },
      options,
    );

    const nodes = data.order?.fulfillmentOrders?.nodes ?? [];
    return nodes.map((fo) => ({
      id: fo.id,
      status: fo.status,
      lineItems: fo.lineItems?.nodes ?? [],
    }));
  }

  async createFulfillment(
    input: ShopifyFulfillmentInput,
    options?: ShopifyRequestOptions,
  ): Promise<{ id: string; status: string }> {
    const data = await this.graphql<{
      fulfillmentCreate?: {
        fulfillment?: { id: string; status: string } | null;
        userErrors?: Array<{ field?: string[]; message: string }>;
      };
    }>(
      `mutation FulfillmentCreate($fulfillment: FulfillmentInput!) {
        fulfillmentCreate(fulfillment: $fulfillment) {
          fulfillment {
            id
            status
          }
          userErrors {
            field
            message
          }
        }
      }`,
      { fulfillment: input },
      options,
    );

    const userErrors = data.fulfillmentCreate?.userErrors ?? [];
    if (userErrors.length > 0) {
      throw new ShopifyApiError(
        `Shopify fulfillmentCreate failed: ${userErrors.map((e) => e.message).join('; ')}`,
        { status: 422, statusText: 'Unprocessable Entity', body: userErrors },
      );
    }
    if (!data.fulfillmentCreate?.fulfillment) {
      throw new ShopifyApiError('Shopify fulfillmentCreate returned no fulfillment.', {
        status: 500,
        statusText: 'Empty Response',
      });
    }
    return data.fulfillmentCreate.fulfillment;
  }

  async setInventoryQuantities(
    quantities: ShopifyInventoryQuantityInput[],
    options?: ShopifyRequestOptions,
  ): Promise<{ changesCount: number }> {
    if (quantities.length === 0) {
      return { changesCount: 0 };
    }
    const data = await this.graphql<{
      inventorySetQuantities?: {
        inventoryAdjustmentGroup?: { changes?: Array<{ name: string; delta: number }> } | null;
        userErrors?: Array<{ field?: string[]; message: string }>;
      };
    }>(
      `mutation SetAvailableQuantities($input: InventorySetQuantitiesInput!) {
        inventorySetQuantities(input: $input) {
          inventoryAdjustmentGroup {
            changes {
              name
              delta
            }
          }
          userErrors {
            field
            message
          }
        }
      }`,
      {
        input: {
          reason: 'correction',
          name: 'available',
          ignoreCompareQuantity: true,
          quantities,
        },
      },
      options,
    );

    const userErrors = data.inventorySetQuantities?.userErrors ?? [];
    if (userErrors.length > 0) {
      throw new ShopifyApiError(
        `Shopify inventorySetQuantities failed: ${userErrors.map((e) => e.message).join('; ')}`,
        { status: 422, statusText: 'Unprocessable Entity', body: userErrors },
      );
    }
    return {
      changesCount: data.inventorySetQuantities?.inventoryAdjustmentGroup?.changes?.length ?? quantities.length,
    };
  }
}
