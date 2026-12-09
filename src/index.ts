export {
  DockvantaShopifyError,
  ShopifyConfigError,
  ShopifyApiError,
  DockvantaApiError,
} from './errors.js';

export {
  DEFAULT_DOCKVANTA_BASE_URL,
  MAX_AVAILABILITY_SKUS_PER_REQUEST,
  DOCKVANTA_WEBHOOK_SIGNATURE_HEADER,
  DOCKVANTA_WEBHOOK_TIMESTAMP_HEADER,
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  DockvantaApiClient,
  computeDockvantaWebhookSignature,
  verifyDockvantaWebhookSignature,
  lookupHeader,
  type HeaderMap,
  type DockvantaClientOptions,
  type DockvantaRequestOptions,
  type CreateDockvantaOrderLineRequest,
  type CreateDockvantaOrderRequest,
  type DockvantaSaleOrderDetail,
  type DockvantaAvailabilityItem,
  type DockvantaAvailabilityResponse,
  type DockvantaProduct,
} from './dockvanta-client.js';

export {
  DEFAULT_SHOPIFY_API_VERSION,
  ShopifyAdminClient,
  normalizeShopifyShopDomain,
  type ShopifyAdminClientOptions,
  type ShopifyRequestOptions,
  type ShopifyOrder,
  type ShopifyLineItem,
  type ShopifyAddress,
  type ShopifyFulfillmentOrder,
  type ShopifyFulfillmentInput,
  type ShopifyInventoryQuantityInput,
} from './shopify-client.js';

export {
  SHOPIFY_HMAC_HEADER,
  SHOPIFY_TOPIC_HEADER,
  SHOPIFY_SHOP_DOMAIN_HEADER,
  SHOPIFY_WEBHOOK_ID_HEADER,
  SHOPIFY_GDPR_TOPICS,
  computeShopifyWebhookHmac,
  verifyShopifyWebhookHmac,
  verifyShopifyWebhookHmacDetailed,
  verifyShopifyQueryHmac,
  handleShopifyGdprWebhook,
  type ShopifyGdprTopic,
  type ShopifyCustomersDataRequestPayload,
  type ShopifyCustomersRedactPayload,
  type ShopifyShopRedactPayload,
  type VerifyShopifyWebhookInput,
  type ShopifyWebhookVerificationResult,
  type ShopifyGdprHandlers,
  type GdprWebhookDispatchResult,
} from './webhooks.js';

export {
  mapShopifyOrderToDockvantaOrder,
  buildShopifyInventorySetQuantitiesInput,
  buildShopifyFulfillmentCreateInput,
  type DockvantaOrderProductRef,
  type ShopifyOrderMapperConfig,
  type DockvantaDispatchWebhookPayload,
} from './mappers.js';

export {
  DockvantaShopifyBridge,
  type DockvantaShopifyBridgeOptions,
} from './bridge.js';
