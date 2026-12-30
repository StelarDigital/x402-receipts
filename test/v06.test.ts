import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { buildReceipt, canonicalizeJCS, sha256Hex, type DeliveryInfo, type GoodsInfo, type Hex, type Receipt } from "../src/receipt.js";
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
