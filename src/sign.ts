import { privateKeyToAccount } from "viem/accounts";
import { verifyTypedData } from "viem";
import { canonicalDigest, type Address, type Hex, type Receipt } from "./receipt.js";

/** The EIP-712 domain version a signature verified under. */
export type SigDomain = "0.6" | "0.3" | "0";

const SELLER_TYPES = {
  Receipt: [
    { name: "scheme", type: "string" },
    { name: "sellerAgentId", type: "string" },
    { name: "payment", type: "Payment" },
    { name: "request", type: "Request" },
    { name: "response", type: "Response" },
  ],
  Payment: [
    { name: "chainId", type: "uint256" },
    { name: "txHash", type: "bytes32" },
    { name: "asset", type: "string" },
    { name: "amount", type: "string" },
    { name: "payer", type: "address" },
    { name: "payee", type: "address" },
  ],
  Request: [
    { name: "method", type: "string" },
    { name: "urlHash", type: "bytes32" },
    { name: "paramsHash", type: "bytes32" },
    { name: "ts", type: "string" },
  ],
  Response: [
    { name: "status", type: "uint256" },
    { name: "bodySha256", type: "bytes32" },
    { name: "contentType", type: "string" },
    { name: "ts", type: "string" },
    { name: "latencyMs", type: "uint256" },
  ],
} as const;

const COUNTERSIGN_TYPES = {
  ...SELLER_TYPES,
  CounterSign: [
    { name: "receipt", type: "Receipt" },
    { name: "sellerSig", type: "bytes" },
  ],
};

/** Legacy (v0) EIP-712 domain. Kept unchanged so old receipts still verify. */
function domainFor(chainId: number) {
  return {
    name: "x402-receipts",
    version: "0",
    chainId,
  } as const;
}

/**
 * Versioned (v0.3) EIP-712 domain — the "canonical digest/domain" reviewers asked for
 * on x402-foundation/x402#2833. Kept unchanged so v0.3 receipts still verify; verify
 * tries it after v0.6 and before the legacy v0 domain.
 */
function domainForV03(chainId: number) {
  return {
    name: "x402-receipts",
    version: "0.3",
    chainId,
  } as const;
}

/** v0.6 domain: new signatures use this, and its struct covers `delivery.status` and `goods`. */
function domainForV06(chainId: number) {
  return {
    name: "x402-receipts",
    version: "0.6",
    chainId,
  } as const;
}

/**
 * v0.3 typed struct: adds `paymentRequirementsHash` (a dedicated bytes32 commitment to
 * `hashPaymentRequirements`'s output — the "canonical digest" reviewers asked for) and
 * an extended `PaymentV03` struct carrying `assetAddress` alongside the legacy fields,
 * while reusing the unchanged `Request`/`Response` sub-structs so tx_hash/url_hash/
 * params_hash/body_sha256 keep the exact same format validation as the legacy path.
 * EIP-712 struct nesting hashes each sub-struct (hashStruct) before folding it into the
 * parent digest — this is the "typed digest that commits to payment +
 * payment_requirements_sha256 + request + response hashes" reviewers asked for.
 */
const PAYMENT_V03_FIELDS = [
  { name: "chainId", type: "uint256" },
  { name: "txHash", type: "bytes32" },
  { name: "asset", type: "string" },
  { name: "amount", type: "string" },
  { name: "payer", type: "address" },
  { name: "payee", type: "address" },
  { name: "assetAddress", type: "string" },
] as const;

const V03_TYPES = {
  ReceiptV03: [
    { name: "scheme", type: "string" },
    { name: "sellerAgentId", type: "string" },
    { name: "payment", type: "PaymentV03" },
    { name: "paymentRequirementsHash", type: "bytes32" },
    { name: "request", type: "Request" },
    { name: "response", type: "Response" },
  ],
  PaymentV03: PAYMENT_V03_FIELDS,
  Request: SELLER_TYPES.Request,
  Response: SELLER_TYPES.Response,
} as const;

const COUNTERSIGN_V03_TYPES = {
  ...V03_TYPES,
  CounterSignV03: [
    { name: "receipt", type: "ReceiptV03" },
    { name: "sellerSig", type: "bytes" },
  ],
};

const V06_TYPES = {
  ReceiptV06: [
    ...V03_TYPES.ReceiptV03,
    { name: "deliveryStatus", type: "string" },
    { name: "goodsHash", type: "bytes32" },
  ],
  PaymentV03: PAYMENT_V03_FIELDS,
  Request: SELLER_TYPES.Request,
  Response: SELLER_TYPES.Response,
} as const;

const COUNTERSIGN_V06_TYPES = {
  ...V06_TYPES,
  CounterSignV06: [
    { name: "receipt", type: "ReceiptV06" },
    { name: "sellerSig", type: "bytes" },
  ],
};

const ZERO_BYTES32: Hex = `0x${"0".repeat(64)}`;

function toBytes32(hexDigest: string): Hex {
  const clean = hexDigest.startsWith("0x") ? hexDigest.slice(2) : hexDigest;
  if (clean.length !== 64) {
    throw new Error(`expected 32-byte hex digest, got ${clean.length / 2} bytes`);
  }
  return `0x${clean}` as Hex;
}

function paymentMessage(payment: Receipt["payment"]) {
  return {
    chainId: BigInt(payment.chain_id),
    txHash: payment.tx_hash,
    asset: payment.asset,
    amount: payment.amount,
    payer: payment.payer,
    payee: payment.payee,
  };
}

function requestMessage(request: Receipt["request"]) {
  return {
    method: request.method,
    urlHash: toBytes32(request.url_hash),
    paramsHash: toBytes32(request.params_hash),
    ts: request.ts,
  };
}

function responseMessage(response: Receipt["response"]) {
  return {
    status: BigInt(response.status),
    bodySha256: toBytes32(response.body_sha256),
    contentType: response.content_type,
    ts: response.ts,
    latencyMs: BigInt(response.latency_ms),
  };
}

function sellerMessage(receipt: Receipt) {
  return {
    scheme: receipt.scheme,
    sellerAgentId: receipt.seller.erc8004_agent_id,
    payment: paymentMessage(receipt.payment),
    request: requestMessage(receipt.request),
    response: responseMessage(receipt.response),
  };
}

function v03Message(receipt: Receipt) {
  return {
    scheme: receipt.scheme,
    sellerAgentId: receipt.seller.erc8004_agent_id,
    payment: {
      ...paymentMessage(receipt.payment),
      assetAddress: receipt.payment.asset_address ?? "",
    },
    paymentRequirementsHash: receipt.request.payment_requirements_sha256
      ? toBytes32(receipt.request.payment_requirements_sha256)
      : ZERO_BYTES32,
    request: requestMessage(receipt.request),
    response: responseMessage(receipt.response),
  };
}

/** viem encodes a non-string in a `string` field as raw bytes, which can match the signed string. */
function requireStrings(fields: Record<string, unknown>) {
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== "string") {
      throw new Error(`v0.6 signing requires ${name} to be a string, got ${value === null ? "null" : typeof value}`);
    }
  }
}

function v06Message(receipt: Receipt) {
  const { payment, request, response, delivery, goods } = receipt;
  requireStrings({
    scheme: receipt.scheme,
    "seller.erc8004_agent_id": receipt.seller.erc8004_agent_id,
    "payment.asset": payment.asset,
    "payment.amount": payment.amount,
    ...(payment.asset_address === undefined ? {} : { "payment.asset_address": payment.asset_address }),
    "request.method": request.method,
    "request.ts": request.ts,
    "response.content_type": response.content_type,
    "response.ts": response.ts,
  });
  let deliveryStatus = "";
  if (delivery !== undefined && delivery !== null) {
    // "" encodes "no delivery block", and a non-string can encode to the same bytes as a string.
    const status: unknown = delivery.status;
    if (typeof status !== "string" || status === "") {
      throw new Error("delivery.status must be a non-empty string");
    }
    deliveryStatus = status;
  }
  return {
    ...v03Message(receipt),
    deliveryStatus,
    goodsHash: goods === undefined || goods === null ? ZERO_BYTES32 : toBytes32(canonicalDigest(goods)),
  };
}

/** Seller signs the receipt (payment + payment_requirements_sha256 + request + response + delivery status + goods), producing seller.sig under the v0.6 domain. */
export async function signReceipt(receipt: Receipt, privateKey: Hex): Promise<Receipt> {
  const account = privateKeyToAccount(privateKey);
  const sig = await account.signTypedData({
    domain: domainForV06(receipt.payment.chain_id),
    types: V06_TYPES,
    primaryType: "ReceiptV06",
    message: v06Message(receipt),
  });
  return {
    ...receipt,
    seller: { ...receipt.seller, sig },
  };
}

/** Signs under the v0.3 domain, which does not cover `delivery` or `goods`; new integrations should use `signReceipt`. */
export async function signReceiptV03(receipt: Receipt, privateKey: Hex): Promise<Receipt> {
  const account = privateKeyToAccount(privateKey);
  const sig = await account.signTypedData({
    domain: domainForV03(receipt.payment.chain_id),
    types: V03_TYPES,
    primaryType: "ReceiptV03",
    message: v03Message(receipt),
  });
  return {
    ...receipt,
    seller: { ...receipt.seller, sig },
  };
}

/**
 * Signs under the legacy (v0) EIP-712 domain instead of v0.6. Exists so callers/tests
 * can exercise the legacy-signature fallback path in `verifySellerSig`; new integrations
 * should use `signReceipt`, which signs v0.6.
 */
export async function signReceiptLegacyV0(receipt: Receipt, privateKey: Hex): Promise<Receipt> {
  const account = privateKeyToAccount(privateKey);
  const sig = await account.signTypedData({
    domain: domainFor(receipt.payment.chain_id),
    types: SELLER_TYPES,
    primaryType: "Receipt",
    message: sellerMessage(receipt),
  });
  return {
    ...receipt,
    seller: { ...receipt.seller, sig },
  };
}

/**
 * Countersigns under the legacy (v0) EIP-712 domain instead of v0.6. Exists so
 * callers/tests can exercise the legacy-countersignature fallback path in
 * `verifyBuyerCountersig`; new integrations should use `countersignReceipt`.
 */
export async function countersignReceiptLegacyV0(receipt: Receipt, privateKey: Hex): Promise<Receipt> {
  if (!receipt.seller.sig) {
    throw new Error("cannot countersign a receipt with no seller signature");
  }
  const account = privateKeyToAccount(privateKey);
  const countersig = await account.signTypedData({
    domain: domainFor(receipt.payment.chain_id),
    types: COUNTERSIGN_TYPES,
    primaryType: "CounterSign",
    message: {
      receipt: sellerMessage(receipt),
      sellerSig: receipt.seller.sig,
    },
  });
  return {
    ...receipt,
    buyer: { countersig },
  };
}

/** Buyer countersigns the seller-signed receipt (binds buyer's acceptance to the exact seller sig) under the v0.6 domain. */
export async function countersignReceipt(receipt: Receipt, privateKey: Hex): Promise<Receipt> {
  if (!receipt.seller.sig) {
    throw new Error("cannot countersign a receipt with no seller signature");
  }
  const account = privateKeyToAccount(privateKey);
  const countersig = await account.signTypedData({
    domain: domainForV06(receipt.payment.chain_id),
    types: COUNTERSIGN_V06_TYPES,
    primaryType: "CounterSignV06",
    message: {
      receipt: v06Message(receipt),
      sellerSig: receipt.seller.sig,
    },
  });
  return {
    ...receipt,
    buyer: { countersig },
  };
}

/** Countersigns under the v0.3 domain, which does not cover `delivery` or `goods`; new integrations should use `countersignReceipt`. */
export async function countersignReceiptV03(receipt: Receipt, privateKey: Hex): Promise<Receipt> {
  if (!receipt.seller.sig) {
    throw new Error("cannot countersign a receipt with no seller signature");
  }
  const account = privateKeyToAccount(privateKey);
  const countersig = await account.signTypedData({
    domain: domainForV03(receipt.payment.chain_id),
    types: COUNTERSIGN_V03_TYPES,
    primaryType: "CounterSignV03",
    message: {
      receipt: v03Message(receipt),
      sellerSig: receipt.seller.sig,
    },
  });
  return {
    ...receipt,
    buyer: { countersig },
  };
}

/** A receipt the v0.6 struct cannot encode was not signed under it, so the older domains still get their turn. */
async function verifiesAsV06(check: () => Promise<boolean>): Promise<boolean> {
  try {
    return await check();
  } catch {
    return false;
  }
}

/** The domain seller.sig verifies under for `sellerAddress` (v0.6, then v0.3, then legacy v0), or null. */
export async function getSellerSigDomain(receipt: Receipt, sellerAddress: Address): Promise<SigDomain | null> {
  const signature = receipt.seller.sig;
  if (!signature) return null;

  const v06Ok = await verifiesAsV06(() =>
    verifyTypedData({
      address: sellerAddress,
      domain: domainForV06(receipt.payment.chain_id),
      types: V06_TYPES,
      primaryType: "ReceiptV06",
      message: v06Message(receipt),
      signature,
    })
  );
  if (v06Ok) return "0.6";

  const v03Ok = await verifyTypedData({
    address: sellerAddress,
    domain: domainForV03(receipt.payment.chain_id),
    types: V03_TYPES,
    primaryType: "ReceiptV03",
    message: v03Message(receipt),
    signature,
  });
  if (v03Ok) return "0.3";

  const v0Ok = await verifyTypedData({
    address: sellerAddress,
    domain: domainFor(receipt.payment.chain_id),
    types: SELLER_TYPES,
    primaryType: "Receipt",
    message: sellerMessage(receipt),
    signature,
  });
  return v0Ok ? "0" : null;
}

/** Verifies seller.sig under any of the three domains; see `getSellerSigDomain` for which one. */
export async function verifySellerSig(receipt: Receipt, sellerAddress: Address): Promise<boolean> {
  return (await getSellerSigDomain(receipt, sellerAddress)) !== null;
}

/** Verifies buyer.countersig: tries the v0.6 domain, then v0.3, then the legacy v0 domain. */
export async function verifyBuyerCountersig(receipt: Receipt, buyerAddress: Address): Promise<boolean> {
  const signature = receipt.buyer.countersig;
  const sellerSig = receipt.seller.sig;
  if (!signature || !sellerSig) return false;

  const v06Ok = await verifiesAsV06(() =>
    verifyTypedData({
      address: buyerAddress,
      domain: domainForV06(receipt.payment.chain_id),
      types: COUNTERSIGN_V06_TYPES,
      primaryType: "CounterSignV06",
      message: {
        receipt: v06Message(receipt),
        sellerSig,
      },
      signature,
    })
  );
  if (v06Ok) return true;

  const v03Ok = await verifyTypedData({
    address: buyerAddress,
    domain: domainForV03(receipt.payment.chain_id),
    types: COUNTERSIGN_V03_TYPES,
    primaryType: "CounterSignV03",
    message: {
      receipt: v03Message(receipt),
      sellerSig,
    },
    signature,
  });
  if (v03Ok) return true;

  return verifyTypedData({
    address: buyerAddress,
    domain: domainFor(receipt.payment.chain_id),
    types: COUNTERSIGN_TYPES,
    primaryType: "CounterSign",
    message: {
      receipt: sellerMessage(receipt),
      sellerSig,
    },
    signature,
  });
}
