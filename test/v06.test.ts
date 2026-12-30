import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { buildReceipt, canonicalizeJCS, envelopeDigest, sha256Hex, type DeliveryInfo, type GoodsInfo, type Hex, type Receipt } from "../src/receipt.js";
import {
  countersignReceipt,
  countersignReceiptLegacyV0,
  countersignReceiptV03,
  getSellerSigDomain,
  signReceipt,
  signReceiptLegacyV0,
  signReceiptV03,
  verifyBuyerCountersig,
  verifySellerSig,
} from "../src/sign.js";
import { verifyReceipt } from "../src/verify.js";
import { verifyReceiptFull } from "../src/settlement.js";
import { addressOf, sampleInput } from "./fixtures.js";

const SELLER_KEY = `0x${"11".repeat(31)}aa` as const;
const BUYER_KEY = `0x${"22".repeat(31)}bb` as const;
const SELLER = addressOf(SELLER_KEY);
const BUYER = addressOf(BUYER_KEY);
const UNSIGNED = "delivery not covered by seller signature";

const input = sampleInput({ payment: { payer: BUYER, payee: SELLER } as any });
const goods: GoodsInfo = {
  description: "d",
  kind: "api-response",
  summary: { symbol: "SOL-USD" },
  body_sha256: input.response.body_sha256,
  bytes: 11,
  preview: '{"ok":true}',
};

function build(g?: GoodsInfo | null, d?: DeliveryInfo | null): Receipt {
  return buildReceipt({ ...input, goods: g, delivery: d });
}

async function both(receipt: Receipt, sign = signReceipt, countersign = countersignReceipt) {
  return countersign(await sign(receipt, SELLER_KEY), BUYER_KEY);
}

describe("v0.6 typed data", () => {
  const field = (name: string, type: string) => ({ name, type });
  const types = {
    ReceiptV06: [
      field("scheme", "string"),
      field("sellerAgentId", "string"),
      field("payment", "PaymentV03"),
      field("paymentRequirementsHash", "bytes32"),
      field("request", "Request"),
      field("response", "Response"),
      field("deliveryStatus", "string"),
      field("goodsHash", "bytes32"),
    ],
    PaymentV03: [
      field("chainId", "uint256"),
      field("txHash", "bytes32"),
      field("asset", "string"),
      field("amount", "string"),
      field("payer", "address"),
      field("payee", "address"),
      field("assetAddress", "string"),
    ],
    Request: [field("method", "string"), field("urlHash", "bytes32"), field("paramsHash", "bytes32"), field("ts", "string")],
    Response: [
      field("status", "uint256"),
      field("bodySha256", "bytes32"),
      field("contentType", "string"),
      field("ts", "string"),
      field("latencyMs", "uint256"),
    ],
  };
  const domain = { name: "x402-receipts", version: "0.6", chainId: 8453 };

  function message(r: Receipt, deliveryStatus: string, goodsHash: string) {
    return {
      scheme: r.scheme,
      sellerAgentId: r.seller.erc8004_agent_id,
      payment: {
        chainId: 8453n,
        txHash: r.payment.tx_hash,
        asset: r.payment.asset,
        amount: r.payment.amount,
        payer: r.payment.payer,
        payee: r.payment.payee,
        assetAddress: "",
      },
      paymentRequirementsHash: `0x${"0".repeat(64)}`,
      request: {
        method: r.request.method,
        urlHash: `0x${r.request.url_hash}`,
        paramsHash: `0x${r.request.params_hash}`,
        ts: r.request.ts,
      },
      response: {
        status: BigInt(r.response.status),
        bodySha256: `0x${r.response.body_sha256}`,
        contentType: r.response.content_type,
        ts: r.response.ts,
        latencyMs: BigInt(r.response.latency_ms),
      },
      deliveryStatus,
      goodsHash,
    };
  }

  const zero = `0x${"0".repeat(64)}`;
  it.each([
    ["both blocks present", build(goods, { status: "partial" }), "partial", `0x${sha256Hex(canonicalizeJCS(goods))}`],
    ["both blocks absent", build(), "", zero],
    ["both blocks null", build(null, null), "", zero],
  ])("%s: signReceipt and countersignReceipt sign exactly the documented struct", async (_, receipt, status, goodsHash) => {
    const msg = message(receipt, status, goodsHash);
    const signed = await both(receipt);
    expect(signed.seller.sig).toBe(
      await privateKeyToAccount(SELLER_KEY).signTypedData({ domain, types, primaryType: "ReceiptV06", message: msg })
    );
    expect(signed.buyer.countersig).toBe(
      await privateKeyToAccount(BUYER_KEY).signTypedData({
        domain,
        types: { ...types, CounterSignV06: [field("receipt", "ReceiptV06"), field("sellerSig", "bytes")] },
        primaryType: "CounterSignV06",
        message: { receipt: msg, sellerSig: signed.seller.sig },
      })
    );
  });

  it("goodsHash of number-like keys is the sha256 of the RFC 8785 string", async () => {
    const hex = "ab".repeat(32);
    const receipt = buildReceipt({
      ...input,
      response: { ...input.response, body_sha256: hex },
      goods: { description: "d", kind: "text", summary: { "2": "two", a: "x", "10": "ten" }, body_sha256: hex, bytes: 1, preview: null },
    });
    const canonical = `{"body_sha256":"${hex}","bytes":1,"description":"d","kind":"text","preview":null,"summary":{"10":"ten","2":"two","a":"x"}}`;
    const goodsHash = `0x${createHash("sha256").update(canonical).digest("hex")}`;

    const signed = await signReceipt(receipt, SELLER_KEY);
    expect(signed.seller.sig).toBe(
      await privateKeyToAccount(SELLER_KEY).signTypedData({ domain, types, primaryType: "ReceiptV06", message: message(receipt, "", goodsHash) })
    );
    expect(await verifyReceipt(signed, { requireSignedDelivery: true })).toMatchObject({ valid: true, deliverySigned: true });
  });

  it("signReceiptV03 and countersignReceiptV03 reproduce the signatures made before 0.6", async () => {
    const vector: Receipt = JSON.parse(
      readFileSync(new URL("../vectors/pass-countersigned-anchored.json", import.meta.url), "utf8")
    ).receipt;
    const unsigned = { ...vector, seller: { ...vector.seller, sig: null }, buyer: { countersig: null } };
    const signed = await signReceiptV03(unsigned, SELLER_KEY);
    expect(signed.seller.sig).toBe(vector.seller.sig);
    expect((await countersignReceiptV03(signed, BUYER_KEY)).buyer.countersig).toBe(vector.buyer.countersig);
  });
});

describe("v0.6 signature covers delivery.status and goods", () => {
  const changes: [string, Receipt, (r: Receipt) => Receipt][] = [
    ["status failed -> delivered", build(undefined, { status: "failed" }), (r) => ({ ...r, delivery: { status: "delivered" } })],
    ["status delivered -> partial", build(goods, { status: "delivered" }), (r) => ({ ...r, delivery: { status: "partial" } })],
    ["delivery block removed", build(goods, { status: "delivered" }), ({ delivery: _, ...r }) => r],
    ["delivery block added", build(goods), (r) => ({ ...r, delivery: { status: "delivered" } })],
    ...(
      [
        ["description", "other"],
        ["kind", "file"],
        ["summary", { symbol: "BTC-USD" }],
        ["body_sha256", sha256Hex("other")],
        ["bytes", 12],
        ["preview", null],
      ] as [keyof GoodsInfo, unknown][]
    ).map(([key, value]): [string, Receipt, (r: Receipt) => Receipt] => [
      `goods.${key} changed`,
      build(goods, { status: "delivered" }),
      (r) => ({ ...r, goods: { ...goods, [key]: value } as GoodsInfo }),
    ]),
    ["goods removed", build(goods, { status: "delivered" }), ({ goods: _, ...r }) => r],
    ["goods added", build(undefined, { status: "delivered" }), (r) => ({ ...r, goods })],
  ];

  it.each(changes)("%s: seller and buyer signatures fail and valid is false", async (_, receipt, change) => {
    const signed = await both(receipt);
    expect((await verifyReceipt(signed)).valid).toBe(true);

    const changed = change(signed);
    expect(await verifySellerSig(changed, SELLER)).toBe(false);
    expect(await getSellerSigDomain(changed, SELLER)).toBeNull();
    expect(await verifyBuyerCountersig(changed, BUYER)).toBe(false);
    const result = await verifyReceipt(changed);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("seller signature invalid");
    expect(result.deliverySigned).toBe(false);
  });

  it.each([
    ["empty", ""],
    ["missing", undefined],
  ])("an added delivery block with an %s status does not pass as the absent block", async (_, status) => {
    const signed = await signReceipt(build(), SELLER_KEY);
    const changed = { ...signed, delivery: { status } as unknown as DeliveryInfo };
    expect(await verifySellerSig(changed, SELLER)).toBe(false);
    await expect(signReceipt(changed, SELLER_KEY)).rejects.toThrow("delivery.status must be a non-empty string");
  });

  it("a status rewritten to the same bytes as another type fails", async () => {
    const signed = await signReceipt(build(undefined, { status: "delivered" }), SELLER_KEY);
    const bytes = Array.from(Buffer.from("delivered")) as unknown as DeliveryInfo["status"];
    expect(await verifySellerSig({ ...signed, delivery: { status: bytes } }, SELLER)).toBe(false);
  });

  it("the signature is insensitive to goods key order", async () => {
    const signed = await signReceipt(build(goods), SELLER_KEY);
    const reordered = Object.fromEntries(Object.entries(goods).reverse()) as unknown as GoodsInfo;
    expect(await verifySellerSig({ ...signed, goods: reordered }, SELLER)).toBe(true);
  });
});

describe("domain reporting and requireSignedDelivery", () => {
  const receipt = build(goods, { status: "delivered" });

  it.each([
    ["0.6", signReceipt, countersignReceipt, true],
    ["0.3", signReceiptV03, countersignReceiptV03, false],
    ["0", signReceiptLegacyV0, countersignReceiptLegacyV0, false],
  ] as const)("domain %s", async (domain, sign, countersign, covered) => {
    const signed = await both(receipt, sign, countersign);
    expect(await getSellerSigDomain(signed, SELLER)).toBe(domain);
    expect(await verifyBuyerCountersig(signed, BUYER)).toBe(true);

    const off = await verifyReceipt(signed);
    expect(off).toEqual({ valid: true, errors: [], sellerSigDomain: domain, deliverySigned: covered });

    const on = await verifyReceipt(signed, { requireSignedDelivery: true });
    expect(on.valid).toBe(covered);
    expect(on.errors).toEqual(covered ? [] : [UNSIGNED]);

    const full = await verifyReceiptFull(signed, {
      requireSignedDelivery: true,
      client: {
        getChainId: async () => 8453,
        getTransaction: async () => {
          throw new Error("no chain in this test");
        },
        getTransactionReceipt: async () => {
          throw new Error("no chain in this test");
        },
        getBlockNumber: async () => 1n,
      },
    });
    expect(full.sellerSigDomain).toBe(domain);
    expect(full.deliverySigned).toBe(covered);
    expect(full.errors.includes(UNSIGNED)).toBe(!covered);
  });

  it("an unsigned receipt reports no domain and fails the requirement", async () => {
    const result = await verifyReceipt(receipt, { requireSignedDelivery: true });
    expect(result).toEqual({ valid: false, errors: ["missing seller signature", UNSIGNED], sellerSigDomain: null, deliverySigned: false });
    expect(await getSellerSigDomain(receipt, SELLER)).toBeNull();
  });

  it("the wrong signer reports no domain", async () => {
    expect(await getSellerSigDomain(await signReceipt(receipt, SELLER_KEY), BUYER)).toBeNull();
  });

  it("a buyer on 0.6 countersigning a 0.3 receipt does not make delivery seller-signed", async () => {
    const signed = await countersignReceipt(await signReceiptV03(receipt, SELLER_KEY), BUYER_KEY);
    expect(await verifyReceipt(signed)).toMatchObject({ valid: true, sellerSigDomain: "0.3", deliverySigned: false });
    expect(await verifyBuyerCountersig({ ...signed, delivery: { status: "failed" } }, BUYER)).toBe(false);
  });

  it.each([
    ["goods the canonicalizer rejects", { ...receipt, goods: { ...goods, summary: { n: Number.NaN } } }],
    ["a delivery block with no status", { ...receipt, delivery: {} as DeliveryInfo }],
  ])("%s: a 0.3 receipt still verifies", async (_, odd) => {
    const signed = await countersignReceiptV03(await signReceiptV03(odd, SELLER_KEY), BUYER_KEY);
    expect(await getSellerSigDomain(signed, SELLER)).toBe("0.3");
    expect(await verifyBuyerCountersig(signed, BUYER)).toBe(true);
  });
});

describe("a __proto__ key is part of the canonical form", () => {
  const inject = (receipt: Receipt, anchor: string): Receipt =>
    JSON.parse(JSON.stringify(receipt).replace(anchor, `${anchor}"__proto__":{"refund":"none"},`));

  it("canonicalizeJCS keeps it", () => {
    expect(canonicalizeJCS(JSON.parse('{"b":1,"__proto__":{"a":2}}'))).toBe('{"__proto__":{"a":2},"b":1}');
  });

  it.each(['"goods":{', '"summary":{', '"delivery":{', '"payment":{'])("added after %s changes envelopeDigest", async (anchor) => {
    const signed = await signReceipt(build(goods, { status: "delivered" }), SELLER_KEY);
    const changed = inject(signed, anchor);
    expect(envelopeDigest(changed)).not.toBe(envelopeDigest(signed));
  });

  it.each(['"goods":{', '"summary":{'])("added after %s makes the v0.6 seller signature fail", async (anchor) => {
    const signed = await both(build(goods, { status: "delivered" }));
    const changed = inject(signed, anchor);
    expect(await verifySellerSig(changed, SELLER)).toBe(false);
    expect(await verifyBuyerCountersig(changed, BUYER)).toBe(false);
    expect(await verifyReceipt(changed)).toMatchObject({ valid: false, deliverySigned: false });
  });
});

describe("v0.6 requires JSON strings in signed string fields", () => {
  const full = buildReceipt({
    ...input,
    payment: { ...input.payment, amount: "5000", asset_address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
    delivery: { status: "delivered" },
  });
  /** The array of a string's UTF-8 bytes, which viem encodes exactly like the string. */
  const bytesOf = (value: string) => Array.from(Buffer.from(value));

  it("a number carrying the same bytes as the signed amount fails", async () => {
    const signed = await both(full);
    const changed = { ...signed, payment: { ...signed.payment, amount: 892350512 as unknown as string } };
    expect(await verifySellerSig(changed, SELLER)).toBe(false);
    expect(await verifyBuyerCountersig(changed, BUYER)).toBe(false);
    expect((await verifyReceipt(changed)).errors).toContain("seller signature invalid");
    await expect(signReceipt(changed, SELLER_KEY)).rejects.toThrow(
      "v0.6 signing requires payment.amount to be a string, got number"
    );
  });

  it.each([
    ["scheme", (r: any) => (r.scheme = bytesOf(r.scheme))],
    ["seller.erc8004_agent_id", (r: any) => (r.seller.erc8004_agent_id = bytesOf(r.seller.erc8004_agent_id))],
    ["payment.asset", (r: any) => (r.payment.asset = bytesOf(r.payment.asset))],
    ["payment.amount", (r: any) => (r.payment.amount = bytesOf(r.payment.amount))],
    ["payment.asset_address", (r: any) => (r.payment.asset_address = bytesOf(r.payment.asset_address))],
    ["request.method", (r: any) => (r.request.method = bytesOf(r.request.method))],
    ["request.ts", (r: any) => (r.request.ts = bytesOf(r.request.ts))],
    ["response.content_type", (r: any) => (r.response.content_type = bytesOf(r.response.content_type))],
    ["response.ts", (r: any) => (r.response.ts = bytesOf(r.response.ts))],
  ])("%s as another type fails to verify and to sign", async (name, change) => {
    const signed = await both(full);
    expect(await verifySellerSig(signed, SELLER)).toBe(true);
    const changed = structuredClone(signed);
    change(changed);
    expect(await verifySellerSig(changed, SELLER)).toBe(false);
    expect(await verifyBuyerCountersig(changed, BUYER)).toBe(false);
    const message = `v0.6 signing requires ${name} to be a string`;
    await expect(signReceipt(changed, SELLER_KEY)).rejects.toThrow(message);
    await expect(countersignReceipt(changed, BUYER_KEY)).rejects.toThrow(message);
  });

  it("a null asset_address added to a receipt signed without one fails", async () => {
    const signed = await signReceipt(build(), SELLER_KEY);
    const changed = { ...signed, payment: { ...signed.payment, asset_address: null as unknown as string } };
    expect(await verifySellerSig(changed, SELLER)).toBe(false);
  });

  it("v0.3 behaviour is unchanged", async () => {
    const signed = await signReceiptV03(full, SELLER_KEY);
    const changed = { ...signed, payment: { ...signed.payment, amount: 892350512 as unknown as string } };
    expect(await getSellerSigDomain(changed, SELLER)).toBe("0.3");
  });
});

describe("canonical key order is RFC 8785 (UTF-16 code units)", () => {
  it('writes "10" before "2" at top level and nested', () => {
    expect(canonicalizeJCS({ "2": "b", "10": "a" })).toBe('{"10":"a","2":"b"}');
    expect(canonicalizeJCS({ z: [{ "2": 1, "10": { "2": 2, "10": 3 } }] })).toBe('{"z":[{"10":{"10":3,"2":2},"2":1}]}');
  });

  it.each([
    ['{"2":0,"10":0,"1":0}', '{"1":0,"10":0,"2":0}'],
    ['{"a":0,"2":0,"A":0,"10":0}', '{"10":0,"2":0,"A":0,"a":0}'],
    ['{"é":0,"a":0,"A":0,"1":0}', '{"1":0,"A":0,"a":0,"é":0}'],
    ['{"1":0,"":0,"a":0}', '{"":0,"1":0,"a":0}'],
    ['{"a":0,"__proto__":0,"A":0,"2":0}', '{"2":0,"A":0,"__proto__":0,"a":0}'],
    ['{"__proto__":{"2":0,"10":0},"10":0}', '{"10":0,"__proto__":{"10":0,"2":0}}'],
    ['{"100":0,"20":0,"3":0,"0":0}', '{"0":0,"100":0,"20":0,"3":0}'],
    ['{"4294967295":0,"4294967294":0,"-1":0,"01":0,"1.5":0}', '{"-1":0,"01":0,"1.5":0,"4294967294":0,"4294967295":0}'],
    ['{"\\uffff":0,"\\ud800\\udc00":0,"9":0}', '{"9":0,"\ud800\udc00":0,"\uffff":0}'],
  ])("%s", (source, expected) => {
    expect(canonicalizeJCS(JSON.parse(source))).toBe(expected);
  });
});

describe("serialization is otherwise unchanged", () => {
  /** Test-only frozen copy of canonicalize as it was before the key order fix. */
  function frozenSortKeys(value: unknown): unknown {
    if (typeof value === "number") return Object.is(value, -0) ? 0 : value;
    if (Array.isArray(value)) return value.map(frozenSortKeys);
    if (value !== null && typeof value === "object") {
      const sorted: Record<string, unknown> = Object.create(null);
      for (const key of Object.keys(value).sort()) sorted[key] = frozenSortKeys((value as Record<string, unknown>)[key]);
      return sorted;
    }
    return value;
  }
  const frozen = (value: unknown) => JSON.stringify(frozenSortKeys(value));

  let seed = 8785;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const pick = <T>(list: T[]) => list[random(list.length)]!;
  const keys = ["", "a", "A", "b", "_", "é", "__proto__", "constructor", "toString", "-1", "01", "1.5", " 1", "a\nb", '"', "\\\\", "\ud800", "\uffff", "😀"];
  const scalars = [null, true, false, 0, -0, 1, -1.5, 1e21, 1e-7, 2 ** 53, "", "x", "10", '"\\\\', "\u0000\u001f\u2028", "\ud800", "😀"];

  function randomValue(depth: number): unknown {
    const shape = depth > 3 ? 0 : random(3);
    if (shape === 0) return pick<unknown>(scalars);
    if (shape === 1) return Array.from({ length: random(5) }, () => randomValue(depth + 1));
    return randomObject(depth);
  }
  function randomObject(depth: number): object {
    return Object.fromEntries(Array.from({ length: random(7) }, () => [pick(keys), randomValue(depth + 1)]));
  }

  it("matches the previous output for 2,000 seeded objects without integer-like keys", () => {
    for (let i = 0; i < 2000; i++) {
      const value = randomObject(0);
      expect(canonicalizeJCS(value)).toBe(frozen(value));
    }
  });

  it("treats array holes and symbol values as before", () => {
    for (const value of [[1, , 2], { a: [Symbol("s")], b: Symbol("s"), c: 1 }]) {
      expect(canonicalizeJCS(value)).toBe(frozen(value));
    }
  });
});
