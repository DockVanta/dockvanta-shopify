import { createHmac, timingSafeEqual } from 'node:crypto';
import { ShopifyConfigError } from './errors.js';
import { lookupHeader, type HeaderMap } from './dockvanta-client.js';

export const SHOPIFY_HMAC_HEADER = 'x-shopify-hmac-sha256';
export const SHOPIFY_TOPIC_HEADER = 'x-shopify-topic';
export const SHOPIFY_SHOP_DOMAIN_HEADER = 'x-shopify-shop-domain';
export const SHOPIFY_WEBHOOK_ID_HEADER = 'x-shopify-webhook-id';

export const SHOPIFY_GDPR_TOPICS = [
  'customers/data_request',
  'customers/redact',
  'shop/redact',
] as const;

export type ShopifyGdprTopic = (typeof SHOPIFY_GDPR_TOPICS)[number];

export interface ShopifyCustomersDataRequestPayload {
  shop_id: number;
  shop_domain: string;
  orders_requested?: number[];
  customer: {
    id: number;
    email?: string;
    phone?: string;
  };
  data_request?: {
    id: number;
  };
}

export interface ShopifyCustomersRedactPayload {
  shop_id: number;
  shop_domain: string;
  customer: {
    id: number;
    email?: string;
    phone?: string;
  };
  orders_to_redact?: number[];
}

export interface ShopifyShopRedactPayload {
  shop_id: number;
  shop_domain: string;
}

export interface VerifyShopifyWebhookInput {
  rawBody: string | Buffer | Uint8Array;
  secret: string;
  headers?: HeaderMap;
  hmacHeader?: string;
}

export type ShopifyWebhookVerificationResult =
  | { valid: true }
  | { valid: false; reason: 'missing_secret' | 'missing_hmac' | 'hmac_mismatch' };

/**
 * Computes the base64-encoded `X-Shopify-Hmac-Sha256` signature for a raw webhook body.
 */
export function computeShopifyWebhookHmac(
  secret: string,
  rawBody: string | Buffer | Uint8Array,
): string {
  const trimmed = secret.trim();
  if (!trimmed) {
    throw new ShopifyConfigError('Shopify webhook secret must be a non-empty string.');
  }
  const bodyBuf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.from(rawBody);
  return createHmac('sha256', Buffer.from(trimmed, 'utf8')).update(bodyBuf).digest('base64');
}

/**
 * Strictly verifies an incoming Shopify webhook using constant-time HMAC-SHA256 comparison.
 */
export function verifyShopifyWebhookHmacDetailed(
  input: VerifyShopifyWebhookInput,
): ShopifyWebhookVerificationResult {
  const secret = input.secret?.trim();
  if (!secret) {
    return { valid: false, reason: 'missing_secret' };
  }

  const provided = (input.hmacHeader ?? lookupHeader(input.headers, SHOPIFY_HMAC_HEADER))?.trim();
  if (!provided) {
    return { valid: false, reason: 'missing_hmac' };
  }

  const expected = computeShopifyWebhookHmac(secret, input.rawBody);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(provided, 'utf8');

  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    return { valid: false, reason: 'hmac_mismatch' };
  }

  return { valid: true };
}

export function verifyShopifyWebhookHmac(input: VerifyShopifyWebhookInput): boolean {
  return verifyShopifyWebhookHmacDetailed(input).valid;
}

/**
 * Verifies Shopify OAuth / embedded app query parameter HMAC signatures (`hmac=...`).
 */
export function verifyShopifyQueryHmac(
  query: URLSearchParams | Record<string, string | string[] | undefined>,
  secret: string,
): boolean {
  const trimmedSecret = secret?.trim();
  if (!trimmedSecret) {
    return false;
  }

  const entries: Array<[string, string]> = [];
  let providedHmac = '';

  if (query instanceof URLSearchParams) {
    for (const [k, v] of query.entries()) {
      if (k === 'hmac') {
        providedHmac = v;
      } else if (k !== 'signature') {
        entries.push([k, v]);
      }
    }
  } else {
    for (const [k, v] of Object.entries(query)) {
      const val = Array.isArray(v) ? v[0] : v;
      if (val === undefined) continue;
      if (k === 'hmac') {
        providedHmac = val;
      } else if (k !== 'signature') {
        entries.push([k, val]);
      }
    }
  }

  if (!providedHmac) {
    return false;
  }

  entries.sort(([a], [b]) => a.localeCompare(b));
  const message = entries.map(([k, v]) => `${k}=${v}`).join('&');
  const expectedHex = createHmac('sha256', Buffer.from(trimmedSecret, 'utf8'))
    .update(message, 'utf8')
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const actualBuf = Buffer.from(providedHmac.trim().toLowerCase(), 'utf8');
  return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
}

export interface ShopifyGdprHandlers {
  onCustomersDataRequest?: (
    payload: ShopifyCustomersDataRequestPayload,
    context: { shopDomain?: string; webhookId?: string },
  ) => Promise<void> | void;
  onCustomersRedact?: (
    payload: ShopifyCustomersRedactPayload,
    context: { shopDomain?: string; webhookId?: string },
  ) => Promise<void> | void;
  onShopRedact?: (
    payload: ShopifyShopRedactPayload,
    context: { shopDomain?: string; webhookId?: string },
  ) => Promise<void> | void;
}

export interface GdprWebhookDispatchResult {
  ok: boolean;
  status: number;
  topic?: ShopifyGdprTopic;
  shopDomain?: string;
  webhookId?: string;
  error?: string;
}

/**
 * Verifies HMAC and dispatches mandatory Shopify GDPR compliance webhooks:
 * `customers/data_request`, `customers/redact`, and `shop/redact`.
 */
export async function handleShopifyGdprWebhook(input: {
  rawBody: string | Buffer | Uint8Array;
  headers: HeaderMap;
  secret: string;
  handlers: ShopifyGdprHandlers;
}): Promise<GdprWebhookDispatchResult> {
  const sig = verifyShopifyWebhookHmacDetailed({
    rawBody: input.rawBody,
    headers: input.headers,
    secret: input.secret,
  });
  if (!sig.valid) {
    return { ok: false, status: 401, error: sig.reason };
  }

  const rawTopic = lookupHeader(input.headers, SHOPIFY_TOPIC_HEADER)?.trim();
  if (!rawTopic || !SHOPIFY_GDPR_TOPICS.includes(rawTopic as ShopifyGdprTopic)) {
    return { ok: false, status: 400, error: 'unsupported_gdpr_topic' };
  }

  const shopDomain = lookupHeader(input.headers, SHOPIFY_SHOP_DOMAIN_HEADER)?.trim();
  const webhookId = lookupHeader(input.headers, SHOPIFY_WEBHOOK_ID_HEADER)?.trim();
  const bodyStr = typeof input.rawBody === 'string'
    ? input.rawBody
    : Buffer.from(input.rawBody).toString('utf8');

  let payload: unknown;
  try {
    payload = JSON.parse(bodyStr);
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' };
  }

  const topic = rawTopic as ShopifyGdprTopic;
  const ctx = { shopDomain, webhookId };

  if (topic === 'customers/data_request') {
    await input.handlers.onCustomersDataRequest?.(payload as ShopifyCustomersDataRequestPayload, ctx);
  } else if (topic === 'customers/redact') {
    await input.handlers.onCustomersRedact?.(payload as ShopifyCustomersRedactPayload, ctx);
  } else if (topic === 'shop/redact') {
    await input.handlers.onShopRedact?.(payload as ShopifyShopRedactPayload, ctx);
  }

  return { ok: true, status: 200, topic, shopDomain, webhookId };
}
