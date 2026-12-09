/** Base error class for `@dockvanta/shopify`. */
export class DockvantaShopifyError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Raised when configuration or input arguments are invalid. */
export class ShopifyConfigError extends DockvantaShopifyError {}

/** Raised when Shopify Admin API returns an HTTP error or GraphQL error payload. */
export class ShopifyApiError extends DockvantaShopifyError {
  readonly status: number;
  readonly statusText: string;
  readonly requestId?: string;
  readonly body?: unknown;

  constructor(
    message: string,
    init: {
      status: number;
      statusText: string;
      requestId?: string;
      body?: unknown;
    },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.status = init.status;
    this.statusText = init.statusText;
    this.requestId = init.requestId;
    this.body = init.body;
  }
}

/** Raised when the DockVanta Public API v1 returns a non-2xx response. */
export class DockvantaApiError extends DockvantaShopifyError {
  readonly status: number;
  readonly statusText: string;
  readonly code?: string;
  readonly requestId?: string;
  readonly body?: unknown;

  constructor(
    message: string,
    init: {
      status: number;
      statusText: string;
      code?: string;
      requestId?: string;
      body?: unknown;
    },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.status = init.status;
    this.statusText = init.statusText;
    this.code = init.code;
    this.requestId = init.requestId;
    this.body = init.body;
  }
}
