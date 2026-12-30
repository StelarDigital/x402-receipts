import { createHash } from "node:crypto";

export type Hex = `0x${string}`;
export type Address = `0x${string}`;

export interface PaymentInfo {
  chain_id: number;
  tx_hash: Hex;
  /**
   * Either a legacy symbol (e.g. "USDC") or a CAIP-19 asset id / raw contract address.
   * Prefer `asset_address` for unambiguous on-chain contract binding (v0.3).
   */
  asset: string;
  amount: string;
  payer: Address;
  payee: Address;
  /**
   * Optional (v0.3): the token's contract address (or CAIP-19 id), bound alongside
   * `asset` so a verifier doesn't have to resolve a symbol to a contract itself. See
   * settlement.ts resolveAssetContract / BASE_USDC.
   */
  asset_address?: string;
}

export interface RequestInfo {
  method: string;
  url_hash: string;
  params_hash: string;
  ts: string;
  /**
   * Optional (v0.3): sha256 of the canonicalized payment requirements the buyer agreed
   * to (see `hashPaymentRequirements`). Lets a verifier confirm the receipt is bound to
   * the exact requirements the buyer was quoted, not a substituted one.
   */
  payment_requirements_sha256?: string;
}

/**
 * The payment requirements a buyer agrees to before paying (v0.3). Canonicalized and
 * hashed via `hashPaymentRequirements` into `request.payment_requirements_sha256`.
 */
export interface PaymentRequirements {
  payTo: string;
  amount: string;
  asset: string;
  scheme: string;
  resource: string;
  timeout: number;
}

/** sha256 of the canonicalized payment requirements object (v0.3). */
export function hashPaymentRequirements(req: PaymentRequirements): string {
  return canonicalDigest(req);
}

export interface ResponseInfo {
  status: number;
  body_sha256: string;
  content_type: string;
  ts: string;
  latency_ms: number;
}

export interface SellerInfo {
  erc8004_agent_id: string;
  sig: Hex | null;
}

export interface BuyerInfo {
  countersig: Hex | null;
}

export interface AnchorInfo {
  batch_merkle_root: Hex;
  base_tx: Hex;
  leaf_index: number;
}

export type GoodsKind = "api-response" | "file" | "dataset" | "text" | "other";

/**
 * Seller-declared description of what was actually delivered, bound to the delivered
 * bytes via body_sha256/bytes (see verifyGoodsAgainstBody in verify.ts). The binding
 * proves "these are the exact bytes the seller is describing" — it does NOT prove the
 * description/summary are truthful; they remain seller claims, same trust level as any
 * signed seller statement. `goods` is not part of receiptCore. A v0.6-domain signature
 * covers the whole block through `goodsHash`; v0.3 and legacy v0 signatures do not cover
 * it, so under those anyone relaying the receipt can add, alter or remove it (verifyReceipt
 * still requires an attached goods.body_sha256 to equal response.body_sha256). See README
 * "Goods on the receipt" for what this does and doesn't prove.
 */
export interface GoodsInfo {
  description: string;
  kind: GoodsKind;
  summary: Record<string, string | number | boolean> | null;
  body_sha256: string;
  bytes: number;
  preview: string | null;
}

export type DeliveryStatus = "delivered" | "failed" | "partial";

/**
 * Optional (v0.3) seller-declared delivery outcome. A v0.6-domain signature covers
 * `status`; v0.3 and legacy v0 signatures do not cover the block. Signed or not, it is the
 * seller's claim — see verify.ts deliveryStatusOk and verifyReceipt's goods+delivery=failed
 * check for what this does and doesn't prove.
 */
export interface DeliveryInfo {
  status: DeliveryStatus;
}

export interface Receipt {
  scheme: "x402-receipts/v0";
  payment: PaymentInfo;
  request: RequestInfo;
  response: ResponseInfo;
  seller: SellerInfo;
  buyer: BuyerInfo;
  anchor: AnchorInfo | null;
  /** Optional goods attestation. Omitted entirely (not even `null`) unless explicitly provided. */
  goods?: GoodsInfo | null;
  /** Optional (v0.3) delivery outcome. Omitted entirely (not even `null`) unless explicitly provided. */
  delivery?: DeliveryInfo | null;
}

export interface BuildReceiptInput {
  payment: PaymentInfo;
  request: RequestInfo;
  response: ResponseInfo;
  seller_agent_id: string;
  goods?: GoodsInfo | null;
  delivery?: DeliveryInfo | null;
}

/**
 * Builds an unsigned receipt (seller.sig, buyer.countersig, anchor all null). The
 * `goods` key is only ever set on the returned object when `input.goods` is not
 * `undefined` — this keeps the canonicalized/digested shape of a goods-less receipt
 * byte-identical to receipts built before goods attestation existed.
 */
export function buildReceipt(input: BuildReceiptInput): Receipt {
  const receipt: Receipt = {
    scheme: "x402-receipts/v0",
    payment: { ...input.payment },
    request: { ...input.request },
    response: { ...input.response },
    seller: { erc8004_agent_id: input.seller_agent_id, sig: null },
    buyer: { countersig: null },
    anchor: null,
  };
  if (input.goods !== undefined) {
    receipt.goods =
      input.goods === null
        ? null
        : { ...input.goods, summary: input.goods.summary ? { ...input.goods.summary } : null };
  }
  if (input.delivery !== undefined) {
    receipt.delivery = input.delivery === null ? null : { ...input.delivery };
  }
  return receipt;
}

/**
 * Recursively copies the value into its canonical shape, rejecting values that
 * JSON.stringify would otherwise silently mangle into something else (undefined
 * dropped/nulled, NaN/Infinity turned into `null`), any of which would let two logically
 * different inputs canonicalize to colliding digests. `-0` is written as `0`, as RFC 8785
 * requires.
 */
function sortKeys(value: unknown): unknown {
  if (value === undefined) {
    throw new Error("canonicalize: undefined is not allowed (ambiguous serialization)");
  }
  if (typeof value === "number") {
    if (Number.isNaN(value)) throw new Error("canonicalize: NaN is not allowed");
    if (!Number.isFinite(value)) throw new Error("canonicalize: Infinity is not allowed");
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "function") {
    throw new Error("canonicalize: functions are not allowed (non-serializable)");
  }
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value instanceof Date) {
    throw new Error(
      "canonicalize: Date objects are not allowed (JSON.stringify serializes them " +
        "non-injectively; pass an ISO string field instead)"
    );
  }
  if (value instanceof Map || value instanceof Set) {
    throw new Error(`canonicalize: ${value.constructor.name} is not allowed (non-plain object)`);
  }
  if (value !== null && typeof value === "object") {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new Error("canonicalize: only plain objects and arrays are allowed");
    }
    // No prototype, so an own "__proto__" key is kept and hashed like any other.
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Writes each object's members itself, in UTF-16 code unit order: JSON.stringify would list
 * integer-like keys first, in numeric order, whatever order they were inserted in.
 */
function serialize(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return `[${Array.from(value, (item) => serialize(item) ?? "null").join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const members: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const member = serialize((value as Record<string, unknown>)[key]);
      if (member !== undefined) members.push(`${JSON.stringify(key)}:${member}`);
    }
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Canonical JSON: sorted keys, no whitespace. Stable across field insertion order. */
export function canonicalize(value: unknown): string {
  return serialize(sortKeys(value)) as string;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** sha256 of the canonical JSON of any value, hex-encoded. */
export function canonicalDigest(value: unknown): string {
  return sha256Hex(canonicalize(value));
}

/** The stable core of a receipt used for signing/hashing (excludes sig/countersig/anchor fields). */
export function receiptCore(receipt: Receipt) {
  return {
    scheme: receipt.scheme,
    payment: receipt.payment,
    request: receipt.request,
    response: receipt.response,
    seller_agent_id: receipt.seller.erc8004_agent_id,
  };
}

/** Canonical digest of the full receipt (including signatures/anchor), used as a merkle leaf. */
export function receiptDigest(receipt: Receipt): string {
  return canonicalDigest(receipt);
}

/**
 * v0.5: named alias of `canonicalize` for spec discoverability (x402-foundation/x402#2833
 * "canonical envelope defined via RFC 8785 JCS canonicalization"). For this package's
 * closed value domain — plain objects/arrays, strings, booleans, null, and finite
 * non-NaN/non-Infinity numbers (`-0` is written as `0`), everything else already thrown by
 * `sortKeys` above — `canonicalize` output IS an RFC 8785 JSON Canonicalization Scheme
 * serialization: (1) member-name ordering by UTF-16 code unit is JavaScript's default
 * string sort, and `serialize` writes the members in that order; (2) RFC 8785 mandates the ECMAScript Number::toString algorithm for
 * numbers, which is exactly what `JSON.stringify` already emits; (3) RFC 8785's string
 * encoding is the same mandatory-escape JSON string encoding `JSON.stringify` produces,
 * with no additional (locale/NFC) normalization required or performed. No separate JCS
 * library is used: for this envelope shape one would only reimplement what V8's
 * `JSON.stringify` already guarantees. See SPEC.md "Canonicalization" for the full
 * argument and the edge cases (`sortKeys`) that make this safe.
 */
export const canonicalizeJCS = canonicalize;

/**
 * v0.5: sha256 of the JCS-canonical envelope. Alias of `receiptDigest` — identical
 * function, kept under both names because the spec calls the digest `receiptDigest`
 * (merkle-leaf usage, `verify.ts`/`anchor.ts`) while proposals on #2833 call it
 * `envelopeDigest` (the canonical-envelope digest). Never diverges from `receiptDigest`.
 */
export function envelopeDigest(receipt: Receipt): string {
  return receiptDigest(receipt);
}
