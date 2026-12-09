import { createHmac, timingSafeEqual } from 'node:crypto';
import { DockvantaApiError, ShopifyConfigError } from './errors.js';

export const DEFAULT_DOCKVANTA_BASE_URL = 'https://api.dockvanta.com';
export const MAX_AVAILABILITY_SKUS_PER_REQUEST = 50;
export const DOCKVANTA_WEBHOOK_SIGNATURE_HEADER = 'x-dockvanta-signature';
export const DOCKVANTA_WEBHOOK_TIMESTAMP_HEADER = 'x-dockvanta-timestamp';
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

export type HeaderMap =
  | Headers
  | Record<string, string | string[] | undefined>;

export interface DockvantaClientOptions {
  apiKey: string;
  baseUrl?: string;
  authScheme?: 'apiKey' | 'bearer';
  maxRetries?: number;
  initialRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface DockvantaRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  idempotencyKey?: string;
  correlationId?: string;
  headers?: Record<string, string>;
}

export interface CreateDockvantaOrderLineRequest {
  productId: string;
  productUomId: string;
  orderedQuantity: number;
  notes?: string;
  unitPrice?: number;
  lineDiscountAmount?: number;
  lineRevenueAmount?: number;
  [key: string]: unknown;
}

export interface CreateDockvantaOrderRequest {
  customerId: string;
  warehouseId: string;
  orderNumber: string;
  requiredShipDate?: string;
  reference?: string;
  notes?: string;
  recipientName?: string;
  recipientCompany?: string;
  recipientPhone?: string;
  recipientEmail?: string;
  status?: string;
  shipToAddressLine1?: string;
  shipToAddressLine2?: string;
  shipToCity?: string;
  shipToStateOrProvince?: string;
  shipToPostalCode?: string;
  shipToCountryCode?: string;
  fulfillmentMethod?: string;
  customerPoNumber?: string;
  isRush?: boolean;
  rushReason?: string;
  salesChannelType?: string;
  paymentMethodCode?: string;
  itemsSubtotalAmount?: number;
  shippingChargedAmount?: number;
  discountAmount?: number;
  taxAmount?: number;
  orderTotalAmount?: number;
  orderTags?: string[];
  lines?: CreateDockvantaOrderLineRequest[];
}

export interface DockvantaSaleOrderDetail {
  id: string;
  orderNumber: string;
  status: string;
  customerId: string;
  warehouseId: string;
  [key: string]: unknown;
}

export interface DockvantaAvailabilityItem {
  sku: string;
  known: boolean;
  available_qty: number;
  uom?: string | null;
  on_hand_qty?: number | null;
  allocated_qty?: number | null;
}

export interface DockvantaAvailabilityResponse {
  items: DockvantaAvailabilityItem[];
  as_of: string;
}

export interface DockvantaProduct {
  id: string;
  sku: string;
  name: string;
  status: string;
  [key: string]: unknown;
}

export function lookupHeader(headers: HeaderMap | undefined, name: string): string | undefined {
  if (!headers) {
    return undefined;
  }
  if (typeof (headers as Headers).get === 'function') {
    const val = (headers as Headers).get(name);
    return val === null ? undefined : val;
  }
  const target = name.toLowerCase();
  const record = headers as Record<string, string | string[] | undefined>;
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === target) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number = Date.now()): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : Math.max(0, parsed - nowMs);
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
  }
  if (ms <= 0) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function computeDockvantaWebhookSignature(
  signingSecret: string,
  timestamp: string | number,
  rawBody: string | Buffer | Uint8Array,
): string {
  const secret = signingSecret.trim();
  const ts = String(timestamp).trim();
  if (!secret || !ts) {
    throw new ShopifyConfigError('signingSecret and timestamp are required.');
  }
  const bodyUtf8 = typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8');
  const digest = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${ts}.${bodyUtf8}`, 'utf8')
    .digest('hex');
  return `v1=${digest}`;
}

export function verifyDockvantaWebhookSignature(input: {
  rawBody: string | Buffer | Uint8Array;
  signingSecret: string;
  headers?: HeaderMap;
  timestamp?: string;
  signature?: string;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): { valid: true; timestamp: number } | { valid: false; reason: string } {
  const secret = input.signingSecret?.trim();
  if (!secret) {
    return { valid: false, reason: 'missing_secret' };
  }
  const rawTimestamp = (input.timestamp ?? lookupHeader(input.headers, DOCKVANTA_WEBHOOK_TIMESTAMP_HEADER))?.trim();
  if (!rawTimestamp) {
    return { valid: false, reason: 'missing_timestamp' };
  }
  const rawSignature = (input.signature ?? lookupHeader(input.headers, DOCKVANTA_WEBHOOK_SIGNATURE_HEADER))?.trim();
  if (!rawSignature) {
    return { valid: false, reason: 'missing_signature' };
  }
  if (!/^-?\d+$/.test(rawTimestamp)) {
    return { valid: false, reason: 'invalid_timestamp' };
  }
  const parsedTimestamp = Number(rawTimestamp);
  const tolerance = input.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(parsedTimestamp) || !Number.isFinite(tolerance) || tolerance < 0 || Math.abs(nowSeconds - parsedTimestamp) > tolerance) {
    return { valid: false, reason: 'timestamp_out_of_window' };
  }
  if (!rawSignature.startsWith('v1=')) {
    return { valid: false, reason: 'invalid_scheme' };
  }
  const expected = computeDockvantaWebhookSignature(secret, rawTimestamp, input.rawBody);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(rawSignature, 'utf8');
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    return { valid: false, reason: 'signature_mismatch' };
  }
  return { valid: true, timestamp: parsedTimestamp };
}

/**
 * Lightweight DockVanta Public API v1 client for commerce connector bridges.
 */
export class DockvantaApiClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly authScheme: 'apiKey' | 'bearer';
  private readonly maxRetries: number;
  private readonly initialRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly timeoutMs?: number;
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(options: DockvantaClientOptions) {
    const apiKey = options?.apiKey?.trim();
    if (!apiKey) {
      throw new ShopifyConfigError('DockvantaApiClient requires a non-empty apiKey.');
    }
    const rawBaseUrl = (options.baseUrl ?? DEFAULT_DOCKVANTA_BASE_URL).trim();
    let parsed: URL;
    try {
      parsed = new URL(rawBaseUrl);
    } catch {
      throw new ShopifyConfigError(`Invalid DockVanta baseUrl: "${rawBaseUrl}".`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new ShopifyConfigError(`Unsupported DockVanta baseUrl protocol "${parsed.protocol}".`);
    }

    this.apiKey = apiKey;
    this.baseUrl = rawBaseUrl.replace(/\/+$/, '');
    this.authScheme = options.authScheme ?? 'apiKey';
    this.maxRetries = options.maxRetries ?? 3;
    this.initialRetryDelayMs = options.initialRetryDelayMs ?? 500;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000;
    this.timeoutMs = options.timeoutMs;
    this.fetchFn = options.fetch ?? globalThis.fetch;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options?: DockvantaRequestOptions,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': '@dockvanta/shopify/0.1.0',
      ...(options?.headers ?? {}),
    };
    if (this.authScheme === 'bearer') {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    } else {
      headers['X-Dockvanta-Api-Key'] = this.apiKey;
    }
    if (options?.idempotencyKey) {
      headers['X-Dockvanta-Idempotency-Key'] = options.idempotencyKey;
    }
    if (options?.correlationId) {
      headers['X-Dockvanta-Correlation-Id'] = options.correlationId;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const url = `${this.baseUrl}${path}`;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
      const timer = timeoutMs && timeoutMs > 0
        ? setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs)
        : undefined;
      const onCallerAbort = () => controller.abort(options?.signal?.reason);
      options?.signal?.addEventListener('abort', onCallerAbort, { once: true });

      try {
        const res = await this.fetchFn(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });

        if (res.status === 429 && attempt < this.maxRetries) {
          const retryMs = parseRetryAfterMs(res.headers.get('retry-after')) ??
            Math.min(this.maxRetryDelayMs, this.initialRetryDelayMs * 2 ** attempt);
          await sleepWithAbort(retryMs, options?.signal);
          continue;
        }

        const text = await res.text();
        const parsedBody = text ? (JSON.parse(text) as unknown) : undefined;

        if (!res.ok) {
          const errObj = parsedBody && typeof parsedBody === 'object' ? (parsedBody as Record<string, unknown>) : undefined;
          throw new DockvantaApiError(
            (typeof errObj?.['message'] === 'string' && errObj['message']) ||
              `DockVanta API ${method} ${path} failed with HTTP ${res.status}`,
            {
              status: res.status,
              statusText: res.statusText,
              code: typeof errObj?.['code'] === 'string' ? errObj['code'] : undefined,
              requestId: res.headers.get('x-request-id') ?? undefined,
              body: parsedBody,
            },
          );
        }

        return parsedBody as T;
      } finally {
        if (timer) clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onCallerAbort);
      }
    }

    throw new DockvantaApiError(`DockVanta API ${method} ${path} exhausted retries`, {
      status: 429,
      statusText: 'Too Many Requests',
    });
  }

  async createOrder(
    input: CreateDockvantaOrderRequest,
    options?: DockvantaRequestOptions,
  ): Promise<DockvantaSaleOrderDetail> {
    return this.request<DockvantaSaleOrderDetail>('POST', '/api/v1/orders', input, options);
  }

  async getAvailability(
    skus: string[],
    options?: DockvantaRequestOptions,
  ): Promise<DockvantaAvailabilityResponse> {
    const normalized = Array.from(new Set(skus.map((s) => s.trim()).filter(Boolean)));
    if (normalized.length === 0) {
      return { items: [], as_of: new Date().toISOString() };
    }

    const items: DockvantaAvailabilityItem[] = [];
    let asOf = '';
    for (let i = 0; i < normalized.length; i += MAX_AVAILABILITY_SKUS_PER_REQUEST) {
      const chunk = normalized.slice(i, i + MAX_AVAILABILITY_SKUS_PER_REQUEST);
      const qs = new URLSearchParams({ skus: chunk.join(',') }).toString();
      const page = await this.request<DockvantaAvailabilityResponse>(
        'GET',
        `/api/v1/availability?${qs}`,
        undefined,
        options,
      );
      if (Array.isArray(page.items)) {
        items.push(...page.items);
      }
      if (page.as_of) {
        asOf = page.as_of;
      }
    }
    return { items, as_of: asOf || new Date().toISOString() };
  }

  async listProducts(
    params?: { search?: string; status?: string; limit?: number; page?: number },
    options?: DockvantaRequestOptions,
  ): Promise<DockvantaProduct[]> {
    const search = new URLSearchParams();
    if (params?.search) search.set('search', params.search);
    if (params?.status) search.set('status', params.status);
    if (params?.limit !== undefined) search.set('limit', String(params.limit));
    if (params?.page !== undefined) search.set('page', String(params.page));
    const qs = search.toString();
    return this.request<DockvantaProduct[]>(
      'GET',
      `/api/v1/products${qs ? `?${qs}` : ''}`,
      undefined,
      options,
    );
  }
}
