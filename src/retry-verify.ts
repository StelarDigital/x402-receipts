import { decodeEventLog, parseAbiItem } from "viem";
import { sha256Hex, type Address, type Hex, type Receipt } from "./receipt.js";
import type { SettlementClient } from "./settlement.js";
import { sameAddress, verifyReceipt } from "./verify.js";

/** Buyer-side checks for an answer received on a retry (SPEC.md §10). */

export interface CheckRetryReceiptOptions {
  /** The address the buyer meant to pay. There is no default. */
  sellerAddress: Address;
  /** The answer as the seller hashed it, before any receipt was attached to it. */
  body: string | Uint8Array;
  /** The buyer's own payment terms. `asset` is compared with `payment.asset`. */
  expected: { payer: Address; payee: Address; asset: string; amount: string; chainId: number };
  /** Default true: a signed "delivered" declaration and a 2xx `response.status`. */
  requireDelivered?: boolean;
  /** Transaction hashes the buyer already holds receipts for. */
  heldTxHashes?: Iterable<string>;
  /**
   * The request you sent, hashed with the seller's published recipe (SPEC.md §10.4). A buyer
   * needs all three fields: what is left out is not compared.
   */
  expectedRequest?: { method?: string; url_hash?: string; params_hash?: string };
}

export interface RetryCheckResult {
  ok: boolean;
  errors: string[];
  /**
   * Set by `checkRetryReceipt` when `expectedRequest` is absent or incomplete. It does not
   * change `ok`, so treat it as a failure when you need the receipt to be for your request.
   */
  warnings?: string[];
}

/** Lower case without `0x`, so a respelled hex value compares equal. */
function hex(value: string): string {
  return value.toLowerCase().replace(/^0x/, "");
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sameAsset(a: string, b: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Offline. It does not look at the chain: see `verifySettlement` and
 * `verifyAuthorizationUsed` for that.
 */
export async function checkRetryReceipt(
  receipt: Receipt | null | undefined,
  options: CheckRetryReceiptOptions
): Promise<RetryCheckResult> {
  const unchecked = (["method", "url_hash", "params_hash"] as const).filter(
    (field) => options?.expectedRequest?.[field] === undefined
  );
  const finish = (errors: string[]): RetryCheckResult => {
    const result: RetryCheckResult = { ok: errors.length === 0, errors };
    if (unchecked.length > 0) {
      result.warnings = [`request binding unchecked: expectedRequest did not give ${unchecked.join(", ")}`];
    }
    return result;
  };
  if (!receipt) return finish(["no receipt to check"]);
  // verifyReceipt would otherwise default to the payee named inside the receipt.
  if (!options.sellerAddress) return finish(["sellerAddress is required"]);

  const errors: string[] = [];
  try {
    const requireDelivered = options.requireDelivered ?? true;
    const verified = await verifyReceipt(receipt, {
      sellerAddress: options.sellerAddress,
      requireSignedDelivery: requireDelivered,
    });
    errors.push(...verified.errors);

    const { payment, request, response } = receipt;
    if (hex(sha256Hex(options.body)) !== hex(response.body_sha256)) {
      errors.push("body does not match response.body_sha256");
    }

    const { expected } = options;
    if (!sameAddress(payment.payer, expected.payer)) errors.push("payment.payer is not the expected payer");
    if (!sameAddress(payment.payee, expected.payee)) errors.push("payment.payee is not the expected payee");
    if (!sameAsset(payment.asset, expected.asset)) errors.push("payment.asset is not the expected asset");
    if (payment.amount !== expected.amount) errors.push("payment.amount is not the expected amount");
    if (payment.chain_id !== expected.chainId) errors.push("payment.chain_id is not the expected chain");

    if (requireDelivered) {
      if (receipt.delivery?.status !== "delivered") errors.push('delivery.status is not "delivered"');
      const status = Number(response.status);
      if (!(status >= 200 && status <= 299)) errors.push("response.status is not 2xx");
    }

    const txHash = hex(payment.tx_hash);
    // A lone string is one hash, not a list of its characters.
    const heldTxHashes = options.heldTxHashes ?? [];
    for (const held of typeof heldTxHashes === "string" ? [heldTxHashes] : heldTxHashes) {
      if (hex(held.trim()) === txHash) {
        errors.push("payment.tx_hash is already held");
        break;
      }
    }

    const want = options.expectedRequest;
    if (want?.method !== undefined && request.method.toUpperCase() !== want.method.toUpperCase()) {
      errors.push("request.method is not the expected method");
    }
    if (want?.url_hash !== undefined && hex(request.url_hash) !== hex(want.url_hash)) {
      errors.push("request.url_hash is not the expected hash");
    }
    if (want?.params_hash !== undefined && hex(request.params_hash) !== hex(want.params_hash)) {
      errors.push("request.params_hash is not the expected hash");
    }
  } catch (err) {
    errors.push(`receipt check threw: ${message(err)}`);
  }
  return finish(errors);
}

const AUTHORIZATION_USED = parseAbiItem(
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"
);

/**
 * For EIP-3009 `exact` payments only: did this transaction succeed and did `token` record
 * that `authorizer`'s authorization with `nonce` was used in it? It does not check the
 * chain id, the confirmations or the transferred amount (`verifySettlement` does).
 * A viem public client can be passed as `client`.
 */
export async function verifyAuthorizationUsed(
  client: Pick<SettlementClient, "getTransactionReceipt">,
  authorization: { txHash: Hex; token: Address; authorizer: Address; nonce: Hex }
): Promise<RetryCheckResult> {
  const { txHash, token, authorizer, nonce } = authorization;
  const errors: string[] = [];
  try {
    const transaction = await client.getTransactionReceipt({ hash: txHash });
    if (transaction.status !== "success") {
      errors.push(`transaction did not succeed on-chain (status: ${transaction.status})`);
    }
    const used = transaction.logs.some((log) => {
      if (!sameAddress(log.address, token)) return false;
      try {
        const { args } = decodeEventLog({
          abi: [AUTHORIZATION_USED],
          data: log.data,
          topics: log.topics as [Hex, ...Hex[]],
        });
        return sameAddress(args.authorizer, authorizer) && hex(args.nonce) === hex(nonce);
      } catch {
        return false; // another event on the token contract
      }
    });
    if (!used) errors.push("no AuthorizationUsed log from the token for this authorizer and nonce");
  } catch (err) {
    errors.push(`transaction not found or not readable: ${message(err)}`);
  }
  return { ok: errors.length === 0, errors };
}
