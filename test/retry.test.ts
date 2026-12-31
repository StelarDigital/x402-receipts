import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem, type PublicClient } from "viem";
import * as entry from "../src/index.js";
import { createReceiptMiddleware } from "../src/middleware.js";
import { canonicalDigest, sha256Hex, type Address, type Hex, type Receipt } from "../src/receipt.js";
import { countersignReceipt, signReceipt, signReceiptV03 } from "../src/sign.js";
import { verifyReceipt } from "../src/verify.js";
import { readLedger } from "../src/ledger.js";
import { BASE_USDC, type SettlementTransactionReceipt } from "../src/settlement.js";
import {
  RetryConflictError,
  RetryIdInvalidError,
  RetryIdRequiredError,
  RetryStoreFullError,
  createMemoryRetryStore,
  isValidPaymentIdentifier,
  retryFingerprint,
  withRetry,
  type RetryResult,
} from "../src/retry.js";
import { checkRetryReceipt, verifyAuthorizationUsed, type CheckRetryReceiptOptions } from "../src/retry-verify.js";
import { addressOf, makeBuyerKey, makeSellerKey, sampleInput, sampleReceipt } from "./fixtures.js";

const ID = "pay_0123456789abcdef";
const KEY = { id: ID, payer: "0xAbC0000000000000000000000000000000000001", route: "GET /signal" };
const REQUEST = { ...KEY, fingerprint: "f1" };

function answer(body: string | Uint8Array = '{"ok":true}', receipt: Receipt | null = null): RetryResult {
  return { status: 200, headers: { "content-type": "application/json" }, body, receipt };
}

function counted(result: () => RetryResult = () => answer()) {
  const state = { calls: 0 };
  const run = async () => {
    state.calls++;
    return result();
  };
  return { state, run };
}

/** A run that stays in flight until the test finishes or fails it. */
function held() {
  let finish!: (result: RetryResult) => void;
  let fail!: (error: unknown) => void;
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const state = { calls: 0 };
  const run = () => {
    state.calls++;
    started();
    return new Promise<RetryResult>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
  };
  return { state, run, running, finish: (r: RetryResult) => finish(r), fail: (e: unknown) => fail(e) };
}

describe("replay", () => {
  it("calls run once across sequential calls and returns the same bytes and receipt", async () => {
    const receipt = await signReceipt(sampleReceipt(), makeSellerKey());
    const store = createMemoryRetryStore();
    const { state, run } = counted(() => answer(new Uint8Array([0, 255, 7]), receipt));

    const first = await withRetry(store, REQUEST, run);
    const second = await withRetry(store, REQUEST, run);
    const third = await withRetry(store, REQUEST, run);

    expect(state.calls).toBe(1);
    expect([first.replayed, second.replayed, third.replayed]).toEqual([false, true, true]);
    for (const out of [first, second, third]) {
      expect(out.body).toEqual(new Uint8Array([0, 255, 7]));
      expect(out.status).toBe(200);
      expect(out.headers).toEqual({ "content-type": "application/json" });
      expect(out.receipt).toEqual(receipt);
      expect(out.receipt!.seller.sig).toBe(receipt.seller.sig);
    }
  });

  it("calls run once across concurrent calls", async () => {
    const store = createMemoryRetryStore();
    const slow = held();
    const calls = Array.from({ length: 5 }, () => withRetry(store, REQUEST, slow.run));
    await slow.running;
    slow.finish(answer("one"));
    const results = await Promise.all(calls);

    expect(slow.state.calls).toBe(1);
    expect(results.map((r) => r.body)).toEqual(["one", "one", "one", "one", "one"]);
    expect(results.map((r) => r.replayed)).toEqual([false, true, true, true, true]);
  });

  it("treats the payer case-insensitively", async () => {
    const store = createMemoryRetryStore();
    const { state, run } = counted();
    await withRetry(store, REQUEST, run);
    const again = await withRetry(store, { ...REQUEST, payer: KEY.payer.toLowerCase() }, run);
    expect(again.replayed).toBe(true);
    expect(state.calls).toBe(1);
  });
});

describe("conflict and fingerprint", () => {
  it("throws RetryConflictError without calling run, completed or in flight", async () => {
    const store = createMemoryRetryStore();
    const slow = held();
    const first = withRetry(store, REQUEST, slow.run);
    await slow.running;
    const other = counted();
    await expect(withRetry(store, { ...REQUEST, fingerprint: "f2" }, other.run)).rejects.toBeInstanceOf(
      RetryConflictError
    );
    slow.finish(answer());
    await first;
    await expect(withRetry(store, { ...REQUEST, fingerprint: "f2" }, other.run)).rejects.toBeInstanceOf(
      RetryConflictError
    );
    expect(other.state.calls).toBe(0);
  });

  it("changes with method, query, body and payment payload, not with key order or method case", () => {
    const base = {
      method: "POST",
      url: "https://api.example.com/v1/signal?symbol=BTC",
      body: '{"a":1}',
      paymentPayload: { x402Version: 2, payload: { signature: "0x01" } },
    };
    const fp = retryFingerprint(base);
    expect(fp).toBe(
      canonicalDigest({
        method: "POST",
        url: base.url,
        body_sha256: sha256Hex(base.body),
        payment_payload_sha256: canonicalDigest(base.paymentPayload),
      })
    );
    expect(retryFingerprint({ ...base, method: "post" })).toBe(fp);
    expect(retryFingerprint({ ...base, body: new TextEncoder().encode(base.body) })).toBe(fp);
    expect(
      retryFingerprint({ ...base, paymentPayload: { payload: { signature: "0x01" }, x402Version: 2 } })
    ).toBe(fp);
    for (const changed of [
      { method: "PUT" },
      { url: "https://api.example.com/v1/signal?symbol=ETH" },
      { body: '{"a":2}' },
      { body: undefined },
      { paymentPayload: { x402Version: 2, payload: { signature: "0x02" } } },
      { paymentPayload: "eyJ4NDAyVmVyc2lvbiI6Mn0=" },
    ]) {
      expect(retryFingerprint({ ...base, ...changed })).not.toBe(fp);
    }
  });
});

describe("scoping", () => {
  it("never returns the stored answer under another payer or route", async () => {
    const store = createMemoryRetryStore();
    await withRetry(store, REQUEST, counted(() => answer("first")).run);
    for (const change of [{ payer: "0x0000000000000000000000000000000000000002" }, { route: "GET /other" }]) {
      const next = counted(() => answer("second"));
      const out = await withRetry(store, { ...REQUEST, ...change }, next.run);
      expect(out).toMatchObject({ body: "second", replayed: false });
      expect(next.state.calls).toBe(1);
    }
  });
});

describe("failure", () => {
  it("releases the key when run throws, so a later retry runs again", async () => {
    const store = createMemoryRetryStore();
    const boom = new Error("settle failed");
    await expect(withRetry(store, REQUEST, async () => Promise.reject(boom))).rejects.toBe(boom);
    const next = counted();
    const out = await withRetry(store, REQUEST, next.run);
    expect(out.replayed).toBe(false);
    expect(next.state.calls).toBe(1);
  });

  it("gives callers waiting on a failed run the same error without running again", async () => {
    const store = createMemoryRetryStore();
    const slow = held();
    const first = withRetry(store, REQUEST, slow.run);
    const second = withRetry(store, REQUEST, slow.run);
    const both = Promise.allSettled([first, second]);
    await slow.running;
    const boom = new Error("settle failed");
    slow.fail(boom);
    expect(await both).toEqual([
      { status: "rejected", reason: boom },
      { status: "rejected", reason: boom },
    ]);
    expect(slow.state.calls).toBe(1);
  });

  it("releases the key when the result cannot be stored", async () => {
    const store = createMemoryRetryStore();
    const bad = { status: 200, body: { not: "bytes" }, receipt: null } as unknown as RetryResult;
    await expect(withRetry(store, REQUEST, async () => bad)).rejects.toBeInstanceOf(TypeError);
    expect((await withRetry(store, REQUEST, counted().run)).replayed).toBe(false);
  });

  it("never evicts an in-flight entry and fails closed when all entries are in flight", async () => {
    const store = createMemoryRetryStore({ maxEntries: 2 });
    const a = held();
    const b = held();
    const first = withRetry(store, { ...REQUEST, route: "a" }, a.run);
    const second = withRetry(store, { ...REQUEST, route: "b" }, b.run);
    await Promise.all([a.running, b.running]);

    const c = counted();
    await expect(withRetry(store, { ...REQUEST, route: "c" }, c.run)).rejects.toBeInstanceOf(RetryStoreFullError);
    expect(c.state.calls).toBe(0);

    // Keys already held are still answered when the store is full.
    const joined = withRetry(store, { ...REQUEST, route: "a" }, c.run);
    a.finish(answer("a"));
    b.finish(answer("b"));
    expect((await joined).body).toBe("a");
    await Promise.all([first, second]);
    expect(c.state.calls).toBe(0);
  });
});

describe("identifier rules", () => {
  it("enforces the format", async () => {
    for (const ok of ["a".repeat(16), "Z9_-".repeat(32), ID]) expect(isValidPaymentIdentifier(ok)).toBe(true);
    for (const bad of ["a".repeat(15), "a".repeat(129), `${ID}!`, `${ID}\n`, "", 12345678901234567, undefined]) {
      expect(isValidPaymentIdentifier(bad)).toBe(false);
    }
    const next = counted();
    for (const id of ["short", ""]) {
      await expect(withRetry(createMemoryRetryStore(), { ...REQUEST, id }, next.run)).rejects.toBeInstanceOf(
        RetryIdInvalidError
      );
    }
    expect(next.state.calls).toBe(0);
  });

  it("requires an id when asked", async () => {
    const next = counted();
    await expect(
      withRetry(createMemoryRetryStore(), { ...REQUEST, id: undefined, required: true }, next.run)
    ).rejects.toBeInstanceOf(RetryIdRequiredError);
    expect(next.state.calls).toBe(0);
  });

  it("runs without storing when there is no id and none is required", async () => {
    const store = createMemoryRetryStore();
    const reserve = store.reserve.bind(store);
    let reserved = 0;
    store.reserve = (...args) => {
      reserved++;
      return reserve(...args);
    };
    const next = counted();
    for (let i = 0; i < 2; i++) {
      expect((await withRetry(store, { ...REQUEST, id: undefined }, next.run)).replayed).toBe(false);
    }
    expect(next.state.calls).toBe(2);
    expect(reserved).toBe(0);
  });
});

describe("retention and copies", () => {
  it("defaults to 24 hours and exposes the value", () => {
    expect(createMemoryRetryStore().retentionMs).toBe(86_400_000);
    expect(createMemoryRetryStore({ retentionMs: 5 }).retentionMs).toBe(5);
  });

  it("expires a completed entry at retentionMs, counted from completion", async () => {
    let clock = 0;
    const store = createMemoryRetryStore({ retentionMs: 1000, now: () => clock });
    const slow = held();
    const first = withRetry(store, REQUEST, slow.run);
    await slow.running;
    clock = 5000;
    slow.finish(answer());
    await first;

    const next = counted();
    clock = 5999;
    expect((await withRetry(store, REQUEST, next.run)).replayed).toBe(true);
    clock = 6000;
    expect((await withRetry(store, { ...REQUEST, fingerprint: "f2" }, next.run)).replayed).toBe(false);
    expect(next.state.calls).toBe(1);
  });

  it("evicts the oldest completed entry, by completion, when full", async () => {
    const store = createMemoryRetryStore({ maxEntries: 2 });
    const a = held();
    const first = withRetry(store, { ...REQUEST, route: "a" }, a.run);
    await a.running;
    await withRetry(store, { ...REQUEST, route: "b" }, counted().run);
    a.finish(answer());
    await first;

    await withRetry(store, { ...REQUEST, route: "c" }, counted().run); // b completed first
    const probe = counted();
    expect((await withRetry(store, { ...REQUEST, route: "a" }, probe.run)).replayed).toBe(true);
    expect((await withRetry(store, { ...REQUEST, route: "c" }, probe.run)).replayed).toBe(true);
    expect((await withRetry(store, { ...REQUEST, route: "b" }, probe.run)).replayed).toBe(false);
  });

  it("keeps a Buffer body a Buffer", async () => {
    const store = createMemoryRetryStore();
    const run = async () => answer(Buffer.from("bytes"));
    await withRetry(store, REQUEST, run);
    const replay = await withRetry(store, REQUEST, run);
    expect(Buffer.isBuffer(replay.body)).toBe(true);
    expect(replay.body).toEqual(Buffer.from("bytes"));
  });

  it("returns copies, so changing what was returned or passed in does not change a replay", async () => {
    const receipt = await signReceipt(sampleReceipt(), makeSellerKey());
    const original = structuredClone(receipt);
    const bytes = new Uint8Array([1, 2, 3]);
    const headers = { "set-cookie": ["a"] };
    const store = createMemoryRetryStore();
    const run = async () => ({ status: 200, headers, body: bytes, receipt });

    const spoil = (out: RetryResult) => {
      (out.body as Uint8Array)[0] = 99;
      out.headers!["set-cookie"] = ["changed"];
      out.receipt!.payment.amount = "0";
      out.receipt!.seller.sig = null;
    };
    spoil(await withRetry(store, REQUEST, run));
    spoil({ status: 200, headers, body: bytes, receipt });
    spoil(await withRetry(store, REQUEST, run));
    const last = await withRetry(store, REQUEST, run);
    expect(last.body).toEqual(new Uint8Array([1, 2, 3]));
    expect(last.headers).toEqual({ "set-cookie": ["a"] });
    expect(last.receipt).toEqual(original);
  });
});

const sellerKey = makeSellerKey();
const buyerKey = makeBuyerKey();
const seller = addressOf(sellerKey);
const buyer = addressOf(buyerKey);
const BODY = '{"ok":true}';

function input(overrides: Parameters<typeof sampleInput>[0] = {}) {
  return {
    ...sampleInput({ ...overrides, payment: { ...sampleInput().payment, payer: buyer, payee: seller, ...overrides.payment } }),
    delivery: overrides.delivery === undefined ? { status: "delivered" as const } : overrides.delivery,
  };
}

async function signed(overrides: Parameters<typeof sampleInput>[0] = {}, key: Hex = sellerKey) {
  return signReceipt(entry.buildReceipt(input(overrides)), key);
}

function options(extra: Partial<CheckRetryReceiptOptions> = {}): CheckRetryReceiptOptions {
  return {
    sellerAddress: seller,
    body: BODY,
    expected: { payer: buyer, payee: seller, asset: "USDC", amount: "1000000", chainId: 8453 },
    ...extra,
  };
}

async function errorsFor(receipt: Receipt | null, extra: Partial<CheckRetryReceiptOptions> = {}) {
  const result = await checkRetryReceipt(receipt, options(extra));
  expect(result.ok).toBe(result.errors.length === 0);
  return result.errors;
}

describe("checkRetryReceipt", () => {
  it("passes an honest receipt, with respelled addresses and hashes", async () => {
    const receipt = await signed();
    expect(await errorsFor(receipt)).toEqual([]);
    expect(
      await errorsFor(receipt, {
        sellerAddress: seller.toLowerCase() as Address,
        body: new TextEncoder().encode(BODY),
        expected: { ...options().expected, payer: buyer.toLowerCase() as Address },
        heldTxHashes: [`0x${"b".repeat(64)}`],
        expectedRequest: {
          method: "get",
          url_hash: `0x${receipt.request.url_hash.toUpperCase()}`,
          params_hash: receipt.request.params_hash,
        },
      })
    ).toEqual([]);
    const respelled = await signed({ response: { ...input().response, body_sha256: `0x${sha256Hex(BODY).toUpperCase()}` } });
    expect(await errorsFor(respelled)).toEqual([]);
  });

  it("fails a stranger's receipt that names the same transaction, payee and all", async () => {
    const strangerKey = makeSellerKey();
    const asSeller = await signed({}, strangerKey);
    expect(await errorsFor(asSeller)).toContain("seller signature invalid");
    const asPayee = await signed({ payment: { ...input().payment, payee: addressOf(strangerKey) } }, strangerKey);
    const errors = await errorsFor(asPayee);
    expect(errors).toContain("seller signature invalid");
    expect(errors).toContain("payment.payee is not the expected payee");
  });

  it("never defaults the signer", async () => {
    const receipt = await signed();
    expect(await errorsFor(receipt, { sellerAddress: undefined as unknown as Address })).toEqual([
      "sellerAddress is required",
    ]);
  });

  it("fails failed, absent and unsigned delivery, unless requireDelivered is false", async () => {
    const failed = await signed({ delivery: { status: "failed" }, response: { ...input().response, status: 500 } });
    expect(await errorsFor(failed)).toEqual(['delivery.status is not "delivered"', "response.status is not 2xx"]);
    const absent = await signed({ delivery: null });
    expect(await errorsFor(absent)).toEqual(['delivery.status is not "delivered"']);
    const unsigned = await signReceiptV03(entry.buildReceipt(input()), sellerKey);
    expect(await errorsFor(unsigned)).toEqual(["delivery not covered by seller signature"]);
    for (const receipt of [failed, absent, unsigned]) {
      expect(await errorsFor(receipt, { requireDelivered: false })).toEqual([]);
    }
  });

  it("fails a body that was not the one hashed", async () => {
    expect(await errorsFor(await signed(), { body: `${BODY} ` })).toEqual(["body does not match response.body_sha256"]);
  });

  it("fails each payment term mismatch with its own error", async () => {
    const receipt = await signed();
    const other = "0x0000000000000000000000000000000000000002" as Address;
    for (const [change, error] of [
      [{ payer: other }, "payment.payer is not the expected payer"],
      [{ payee: other }, "payment.payee is not the expected payee"],
      [{ asset: "DAI" }, "payment.asset is not the expected asset"],
      [{ amount: "1000000.0" }, "payment.amount is not the expected amount"],
      [{ chainId: 84532 }, "payment.chain_id is not the expected chain"],
    ] as const) {
      expect(await errorsFor(receipt, { expected: { ...options().expected, ...change } })).toEqual([error]);
    }
  });

  it("fails a transaction already held, however it is spelled", async () => {
    const receipt = await signed();
    for (const held of [receipt.payment.tx_hash, `0X${"A".repeat(64)}`, "a".repeat(64)]) {
      expect(await errorsFor(receipt, { heldTxHashes: new Set([held]) })).toEqual(["payment.tx_hash is already held"]);
    }
  });

  it("fails a held transaction given as one string or with stray spaces", async () => {
    const receipt = await signed();
    const txHash = receipt.payment.tx_hash;
    for (const heldTxHashes of [txHash, ` ${"A".repeat(64)}\n`, [`  ${txHash} `], new Set([`\t0X${"A".repeat(64)}`])]) {
      expect(await errorsFor(receipt, { heldTxHashes })).toEqual(["payment.tx_hash is already held"]);
    }
    expect(await errorsFor(receipt, { heldTxHashes: `0x${"b".repeat(64)}` })).toEqual([]);
  });

  it("fails each expected request mismatch", async () => {
    const receipt = await signed();
    for (const [expectedRequest, error] of [
      [{ method: "POST" }, "request.method is not the expected method"],
      [{ url_hash: "0".repeat(64) }, "request.url_hash is not the expected hash"],
      [{ params_hash: "0".repeat(64) }, "request.params_hash is not the expected hash"],
    ] as const) {
      expect(await errorsFor(receipt, { expectedRequest })).toEqual([error]);
    }
  });

  const requestFor = (url: string) => ({
    method: "GET",
    url_hash: sha256Hex(url),
    params_hash: canonicalDigest(Object.fromEntries(new URL(url).searchParams)),
  });
  const URL_A = "https://api.example.com/v1/signal?id=A";
  const URL_B = "https://api.example.com/v1/signal?id=B";
  const signedFor = (url: string) => signed({ request: { ...input().request, ...requestFor(url) } });

  it("fails a validly signed receipt for another request than the one the buyer sent", async () => {
    const receipt = await signedFor(URL_B);
    expect((await verifyReceipt(receipt, { sellerAddress: seller })).valid).toBe(true);
    expect(await checkRetryReceipt(receipt, options({ expectedRequest: requestFor(URL_A) }))).toEqual({
      ok: false,
      errors: ["request.url_hash is not the expected hash", "request.params_hash is not the expected hash"],
    });
  });

  it("passes the receipt for the buyer's own request, with no warning", async () => {
    const receipt = await signedFor(URL_A);
    expect(await checkRetryReceipt(receipt, options({ expectedRequest: requestFor(URL_A) }))).toStrictEqual({
      ok: true,
      errors: [],
    });
  });

  it("warns, without failing, when expectedRequest is omitted or incomplete", async () => {
    const receipt = await signedFor(URL_B);
    const warning = (fields: string) => [`request binding unchecked: expectedRequest did not give ${fields}`];
    for (const expectedRequest of [undefined, {}]) {
      expect(await checkRetryReceipt(receipt, options({ expectedRequest }))).toStrictEqual({
        ok: true,
        errors: [],
        warnings: warning("method, url_hash, params_hash"),
      });
    }
    expect((await checkRetryReceipt(receipt, options({ expectedRequest: { method: "GET" } }))).warnings).toEqual(
      warning("url_hash, params_hash")
    );
    const { method: _method, ...hashes } = requestFor(URL_B);
    expect((await checkRetryReceipt(receipt, options({ expectedRequest: hashes }))).warnings).toEqual(warning("method"));
  });

  it("warns on the no-receipt return", async () => {
    expect(await checkRetryReceipt(null, options())).toStrictEqual({
      ok: false,
      errors: ["no receipt to check"],
      warnings: ["request binding unchecked: expectedRequest did not give method, url_hash, params_hash"],
    });
  });

  it("returns the 0.7.0 result plus the warning when called with no receipt and no options", async () => {
    const call = checkRetryReceipt as (receipt: Receipt | null | undefined) => ReturnType<typeof checkRetryReceipt>;
    for (const receipt of [null, undefined]) {
      expect(await call(receipt)).toStrictEqual({
        ok: false,
        errors: ["no receipt to check"],
        warnings: ["request binding unchecked: expectedRequest did not give method, url_hash, params_hash"],
      });
    }
  });

  it("warns on the no-sellerAddress return", async () => {
    const missing = options({ sellerAddress: undefined as unknown as Address });
    expect(await checkRetryReceipt(await signed(), missing)).toStrictEqual({
      ok: false,
      errors: ["sellerAddress is required"],
      warnings: ["request binding unchecked: expectedRequest did not give method, url_hash, params_hash"],
    });
  });

  it("fails a tampered signature, a self-deal, no receipt and a malformed one, without throwing", async () => {
    const receipt = await signed();
    const sig = receipt.seller.sig!;
    const tampered = { ...receipt, seller: { ...receipt.seller, sig: `${sig.slice(0, 10)}${sig[10] === "1" ? "2" : "1"}${sig.slice(11)}` as Hex } };
    expect(await errorsFor(tampered)).toContain("seller signature invalid");
    const self = await signed({ payment: { ...input().payment, payer: seller } });
    expect(await errorsFor(self, { expected: { ...options().expected, payer: seller } })).toEqual([
      "self-dealing: payer==payee",
    ]);
    expect(await errorsFor(null)).toEqual(["no receipt to check"]);
    expect((await errorsFor({ ...receipt, payment: undefined } as unknown as Receipt)).length).toBeGreaterThan(0);
    expect((await errorsFor({ ...receipt, payment: { ...receipt.payment, payer: 1 } } as unknown as Receipt)).length).toBeGreaterThan(0);
  });
});

const EVENT = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
const NONCE = `0x${"cd".repeat(32)}` as Hex;
const TX = `0x${"a".repeat(64)}` as Hex;

function usedLog(token: Address = BASE_USDC, authorizer: Address = buyer, nonce: Hex = NONCE) {
  return { address: token, topics: encodeEventTopics({ abi: [EVENT], args: { authorizer, nonce } }) as Hex[], data: "0x" as Hex };
}

const transferLog = {
  address: BASE_USDC,
  topics: encodeEventTopics({
    abi: [parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)")],
    args: { from: buyer, to: seller },
  }) as Hex[],
  data: encodeAbiParameters([{ type: "uint256" }], [1000000n]),
};

function chain(logs: SettlementTransactionReceipt["logs"], status: "success" | "reverted" = "success") {
  return {
    async getTransactionReceipt({ hash }: { hash: Hex }) {
      if (hash !== TX) throw new Error("not found");
      return { status, logs, blockNumber: 1n };
    },
  };
}

const authorization = { txHash: TX, token: BASE_USDC, authorizer: buyer, nonce: NONCE };

describe("verifyAuthorizationUsed", () => {
  it("passes for the token, authorizer and nonce, among other logs", async () => {
    const result = await verifyAuthorizationUsed(chain([transferLog, usedLog()]), {
      ...authorization,
      token: BASE_USDC.toLowerCase() as Address,
      nonce: `0x${"CD".repeat(32)}`,
    });
    expect(result).toEqual({ ok: true, errors: [] });
  });

  it("fails for a wrong nonce, authorizer or contract, and with no such log", async () => {
    const none = ["no AuthorizationUsed log from the token for this authorizer and nonce"];
    for (const logs of [
      [usedLog(BASE_USDC, buyer, `0x${"ef".repeat(32)}`)],
      [usedLog(BASE_USDC, seller)],
      [usedLog(seller)],
      [transferLog],
      [],
    ]) {
      expect((await verifyAuthorizationUsed(chain(logs), authorization)).errors).toEqual(none);
    }
  });

  it("fails for a reverted or missing transaction", async () => {
    const reverted = await verifyAuthorizationUsed(chain([usedLog()], "reverted"), authorization);
    expect(reverted).toEqual({ ok: false, errors: ["transaction did not succeed on-chain (status: reverted)"] });
    const missing = await verifyAuthorizationUsed(chain([usedLog()]), { ...authorization, txHash: `0x${"b".repeat(64)}` });
    expect(missing).toEqual({ ok: false, errors: ["transaction not found or not readable: not found"] });
    const empty = { getTransactionReceipt: async () => undefined as never };
    expect((await verifyAuthorizationUsed(empty, authorization)).ok).toBe(false);
  });

  it("accepts a viem public client by type", () => {
    const fits = (client: PublicClient): Parameters<typeof verifyAuthorizationUsed>[0] => client;
    expect(typeof fits).toBe("function");
  });
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function ledger() {
  const dir = await mkdtemp(join(tmpdir(), "x402-receipts-retry-test-"));
  dirs.push(dir);
  return join(dir, "ledger.jsonl");
}

describe("wrapWithReceipt", () => {
  const settled = () => {
    const { payment, request, response } = input();
    return { payment, request, response, value: 7 };
  };

  it("returns the value and the receipt it recorded", async () => {
    const ledgerPath = await ledger();
    const mw = createReceiptMiddleware<number>({ ledgerPath, sellerAgentId: "a", sellerPrivateKey: sellerKey });
    const { value, receipt } = await mw.wrapWithReceipt(async () => settled());
    expect(value).toBe(7);
    expect(await readLedger(ledgerPath)).toEqual([receipt]);
    expect((await verifyReceipt(receipt!, { requireSignedDelivery: true })).valid).toBe(true);
  });

  it("returns a null receipt, and still the value, when recording fails", async () => {
    const ledgerPath = await ledger();
    let errors = 0;
    const mw = createReceiptMiddleware<number>({
      ledgerPath: join(ledgerPath, "..", "."),
      sellerAgentId: "a",
      sellerPrivateKey: sellerKey,
      onError: () => {
        errors++;
      },
    });
    expect(await mw.wrapWithReceipt(async () => settled())).toEqual({ value: 7, receipt: null });
    expect(errors).toBe(1);
  });

  it("passes a settlement error through", async () => {
    const mw = createReceiptMiddleware<number>({ ledgerPath: await ledger(), sellerAgentId: "a" });
    const boom = new Error("no funds");
    await expect(mw.wrapWithReceipt(async () => Promise.reject(boom))).rejects.toBe(boom);
  });
});

describe("dropped connection, end to end", () => {
  it("answers the retry with the same bytes after one settlement, and the buyer can check it", async () => {
    const ledgerPath = await ledger();
    const receipts = createReceiptMiddleware<{ body: string }>({ ledgerPath, sellerAgentId: "a", sellerPrivateKey: sellerKey });
    const store = createMemoryRetryStore();
    const url = "https://api.example.com/v1/signal?symbol=BTC-USD";
    const paymentPayload = {
      x402Version: 2,
      payload: { signature: "0x01", authorization: { from: buyer, nonce: NONCE } },
      extensions: { "payment-identifier": { info: { required: false, id: ID } } },
    };
    let settlements = 0;

    const serve = (received: typeof paymentPayload) =>
      withRetry(
        store,
        {
          id: received.extensions["payment-identifier"].info.id,
          payer: received.payload.authorization.from,
          route: "GET /v1/signal",
          fingerprint: retryFingerprint({ method: "GET", url, paymentPayload: received }),
        },
        async () => {
          const { value, receipt } = await receipts.wrapWithReceipt(async () => {
            settlements++;
            const body = JSON.stringify({ price: settlements });
            const { payment, request, response } = input();
            return {
              payment,
              request: { ...request, url_hash: sha256Hex(url), params_hash: canonicalDigest({ symbol: "BTC-USD" }) },
              response: { ...response, body_sha256: sha256Hex(body) },
              value: { body },
            };
          });
          const header = Buffer.from(
            JSON.stringify(entry.attachReceiptExtension({ success: true }, receipt!))
          ).toString("base64");
          return { status: 200, headers: { "payment-response": header }, body: value.body, receipt };
        }
      );

    const lost = await serve(structuredClone(paymentPayload)); // the buyer never sees this
    const retried = await serve(structuredClone(paymentPayload));

    expect(settlements).toBe(1);
    expect(retried.replayed).toBe(true);
    expect(retried.body).toBe(lost.body);
    expect(retried.headers).toEqual(lost.headers);
    expect(await readLedger(ledgerPath)).toHaveLength(1);

    const decoded = JSON.parse(Buffer.from(retried.headers!["payment-response"] as string, "base64").toString("utf8"));
    const receipt = entry.receiptFromExtensions(decoded.extensions)!;
    expect(
      await checkRetryReceipt(
        receipt,
        options({
          body: retried.body,
          expectedRequest: { method: "GET", url_hash: sha256Hex(url), params_hash: canonicalDigest({ symbol: "BTC-USD" }) },
        })
      )
    ).toEqual({ ok: true, errors: [] });
    expect((await verifyAuthorizationUsed(chain([usedLog()]), authorization)).ok).toBe(true);

    const countersigned = await countersignReceipt(receipt, buyerKey);
    expect(
      await verifyReceipt(countersigned, { sellerAddress: seller, requireCountersig: true })
    ).toMatchObject({ valid: true, errors: [] });
  });
});

describe("package entry", () => {
  it("exports the retry functions", () => {
    for (const name of [
      "isValidPaymentIdentifier",
      "retryFingerprint",
      "createMemoryRetryStore",
      "withRetry",
      "checkRetryReceipt",
      "verifyAuthorizationUsed",
      "RetryConflictError",
      "RetryIdRequiredError",
      "RetryIdInvalidError",
      "RetryStoreFullError",
    ]) {
      expect(entry).toHaveProperty(name);
    }
  });
});
