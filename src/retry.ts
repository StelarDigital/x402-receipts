import { canonicalDigest, sha256Hex, type Receipt } from "./receipt.js";

/** Retry support (SPEC.md §10). Nothing here is signed or changes what is signed. */

export interface RetryKey {
  id: string;
  /** Compared case-insensitively. */
  payer: string;
  route: string;
}

export interface RetryResult {
  status: number;
  headers?: Record<string, string | string[]>;
  body: string | Uint8Array;
  receipt: Receipt | null;
}

export type RetryOutcome = RetryResult & { replayed: boolean };

/**
 * What `reserve` found. `reserved: true` means the caller now owns the key and must call
 * `complete` or `release`. `reserved: false` means the key was already there: `result`
 * resolves with what the owner stored, or rejects if the owner released the key.
 */
export type RetryReservation =
  | { reserved: true; complete(result: RetryResult): Promise<void>; release(error: unknown): Promise<void> }
  | { reserved: false; fingerprint: string; result: Promise<RetryResult> };

/** Implement over your own database to keep answers across restarts. `reserve` must be atomic. */
export interface RetryStore {
  readonly retentionMs: number;
  reserve(key: RetryKey, fingerprint: string): Promise<RetryReservation>;
}

export interface MemoryRetryStoreOptions {
  /** How long a completed answer is kept, counted from completion. Default 24 hours. */
  retentionMs?: number;
  /** Default 10,000. */
  maxEntries?: number;
  now?: () => number;
}

export interface RetryRequest {
  id?: string | null;
  payer: string;
  route: string;
  fingerprint: string;
  required?: boolean;
}

export class RetryConflictError extends Error {
  override name = "RetryConflictError";
  constructor() {
    super("payment identifier was already used for a different request (409)");
  }
}

export class RetryIdRequiredError extends Error {
  override name = "RetryIdRequiredError";
  constructor() {
    super("a payment identifier is required (400)");
  }
}

export class RetryIdInvalidError extends Error {
  override name = "RetryIdInvalidError";
  constructor() {
    super("payment identifier must be 16 to 128 letters, digits, hyphens or underscores");
  }
}

export class RetryStoreFullError extends Error {
  override name = "RetryStoreFullError";
  constructor() {
    super("retry store is full of requests still in flight");
  }
}

/** The `id` format of the x402 `payment-identifier` extension. */
export function isValidPaymentIdentifier(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(id);
}

/** Hex sha256 binding an id to one request and one signed payment payload. An absent body hashes as empty. */
export function retryFingerprint(input: {
  method: string;
  url: string;
  body?: string | Uint8Array;
  paymentPayload: unknown;
}): string {
  return canonicalDigest({
    method: input.method.toUpperCase(),
    url: input.url,
    body_sha256: sha256Hex(input.body ?? ""),
    payment_payload_sha256: canonicalDigest(input.paymentPayload),
  });
}

function copyResult(result: RetryResult): RetryResult {
  const { status, headers, body, receipt } = result;
  if (typeof body !== "string" && !(body instanceof Uint8Array)) {
    throw new TypeError("retry result body must be a string or a Uint8Array");
  }
  return {
    status,
    ...(headers === undefined ? {} : { headers: structuredClone(headers) }),
    // A Buffer stays a Buffer: some servers would send a plain Uint8Array as JSON.
    body: typeof body === "string" ? body : Buffer.isBuffer(body) ? Buffer.from(body) : new Uint8Array(body),
    receipt: structuredClone(receipt),
  };
}

interface MemoryEntry {
  fingerprint: string;
  result: Promise<RetryResult>;
  completedAt: number | null;
}

/** In-process store: it is lost on restart and is not shared between processes. */
export function createMemoryRetryStore(options: MemoryRetryStoreOptions = {}): RetryStore {
  const retentionMs = options.retentionMs ?? 24 * 60 * 60 * 1000;
  const maxEntries = options.maxEntries ?? 10_000;
  const now = options.now ?? Date.now;
  // A completed entry is re-inserted, so completed entries iterate oldest first.
  const entries = new Map<string, MemoryEntry>();

  const expired = (entry: MemoryEntry) => entry.completedAt !== null && now() - entry.completedAt >= retentionMs;

  function makeRoom() {
    for (const [key, entry] of entries) if (expired(entry)) entries.delete(key);
    if (entries.size < maxEntries) return;
    for (const [key, entry] of entries) {
      if (entry.completedAt !== null) {
        entries.delete(key);
        return;
      }
    }
    throw new RetryStoreFullError();
  }

  return {
    retentionMs,
    async reserve({ id, payer, route }, fingerprint) {
      const key = JSON.stringify([id, payer.toLowerCase(), route]);
      const found = entries.get(key);
      if (found && !expired(found)) {
        return { reserved: false, fingerprint: found.fingerprint, result: found.result };
      }
      entries.delete(key);
      if (entries.size >= maxEntries) makeRoom();

      let resolve!: (result: RetryResult) => void;
      let reject!: (error: unknown) => void;
      const result = new Promise<RetryResult>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      // A failure with nobody waiting must not become an unhandled rejection.
      result.catch(() => {});
      const entry: MemoryEntry = { fingerprint, result, completedAt: null };
      entries.set(key, entry);

      const release = async (error: unknown) => {
        entries.delete(key);
        reject(error);
      };
      return {
        reserved: true,
        release,
        async complete(value) {
          let stored: RetryResult;
          try {
            stored = copyResult(value);
          } catch (err) {
            await release(err);
            throw err;
          }
          entry.completedAt = now();
          entries.delete(key);
          entries.set(key, entry);
          resolve(stored);
        },
      };
    },
  };
}

/**
 * Runs `run` once per `{ id, payer, route }` and answers later calls with what it returned.
 * `run` settles the payment and builds the response. Throw from it for anything a retry
 * should do again: a returned result is stored whatever its status.
 */
export async function withRetry(
  store: RetryStore,
  request: RetryRequest,
  run: () => Promise<RetryResult>
): Promise<RetryOutcome> {
  const { id, payer, route, fingerprint } = request;
  if (id === undefined || id === null) {
    if (request.required) throw new RetryIdRequiredError();
    return { ...(await run()), replayed: false };
  }
  if (!isValidPaymentIdentifier(id)) throw new RetryIdInvalidError();

  const slot = await store.reserve({ id, payer, route }, fingerprint);
  if (!slot.reserved) {
    if (slot.fingerprint !== fingerprint) {
      slot.result.catch(() => {});
      throw new RetryConflictError();
    }
    return { ...copyResult(await slot.result), replayed: true };
  }

  let result: RetryResult;
  try {
    result = await run();
  } catch (err) {
    await slot.release(err).catch(() => {});
    throw err;
  }
  // If storing fails the error propagates; releasing here is the store's decision.
  await slot.complete(result);
  return { ...copyResult(result), replayed: false };
}
