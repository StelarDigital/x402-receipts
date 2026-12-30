import type { Receipt } from "./receipt.js";

/**
 * v0.5: the extension key this package uses under the x402 v2 payment-response
 * `extensions` object (x402-foundation/x402#2833 item 1). Lowercase, hyphenated, matching
 * the x402 v2 extension-registry naming convention (cf. other registered extension keys).
 */
export const DELIVERY_RECEIPT_EXTENSION_KEY = "delivery-receipt" as const;

export interface ExtensionsCarrier {
  extensions?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Canonical placement (v0.5): attaches `receipt` at `extensions["delivery-receipt"]` on
 * an x402 v2 payment response object. This is the ONLY placement a verifier is required
 * to read from — see `projectReceiptHeader` below for why a header carrying a bare
 * copy of the receipt is a projection, never a substitute for this.
 *
 * Non-destructive: any existing `extensions` entries (from other extensions) on
 * `response` are preserved; only the `delivery-receipt` key is set/overwritten.
 */
export function attachReceiptExtension<T extends ExtensionsCarrier>(response: T, receipt: Receipt): T {
  return {
    ...response,
    extensions: {
      ...response.extensions,
      [DELIVERY_RECEIPT_EXTENSION_KEY]: receipt,
    },
  };
}

/**
 * Reads the receipt back out of `extensions["delivery-receipt"]`. Returns `null` if
 * absent or if the value there isn't a plain object — never throws on a malformed or
 * missing extension, so a caller doesn't need a try/catch to probe for the receipt's
 * presence.
 */
export function receiptFromExtensions(extensions: Record<string, unknown> | undefined | null): Receipt | null {
  const value = extensions?.[DELIVERY_RECEIPT_EXTENSION_KEY];
  if (value === undefined || value === null || typeof value !== "object") return null;
  return value as Receipt;
}

/**
 * @deprecated A bare receipt in a header of its own is a PROJECTION of the canonical
 * `extensions["delivery-receipt"]` placement (`attachReceiptExtension`), never primary.
 * The x402 v2 HTTP transport carries the payment-response object, `extensions` included,
 * base64-encoded in the `PAYMENT-RESPONSE` header; that is the canonical placement, not a
 * projection. Pre-v0.5 README examples read the receipt JSON from an `x402-receipt` header;
 * a header MAY still carry this byte-identical copy, only as a fallback for when the
 * payment-response object cannot be read. A verifier that can read that object and takes
 * the bare copy without cross-checking it is not doing v0.5-conformant verification
 * (SPEC.md §2).
 */
export function projectReceiptHeader(receipt: Receipt): string {
  return JSON.stringify(receipt);
}
