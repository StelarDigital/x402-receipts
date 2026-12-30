import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildReceipt, envelopeDigest, hashPaymentRequirements, sha256Hex, type DeliveryInfo, type GoodsInfo, type Receipt } from "../src/receipt.js";
import { deliveryStatusOk, verifyAnchored, verifyGoodsAgainstBody, verifyReceipt } from "../src/verify.js";
import { verifyInclusion, type MerkleProofStep } from "../src/merkle.js";
import { countersignReceiptLegacyV0, countersignReceiptV03, signReceipt, signReceiptLegacyV0, signReceiptV03, verifyBuyerCountersig, verifySellerSig } from "../src/sign.js";
import { verifyReceiptFull, verifySettlement, type SettlementClient, type SettlementTransaction, type SettlementTransactionReceipt } from "../src/settlement.js";

const VECTORS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "vectors");

interface VectorFixture {
  id: string;
  description: string;
  predicate: string;
  vectorSellerAddress: `0x${string}`;
  vectorBuyerAddress: `0x${string}`;
  /** Present only on `neg-countersig-not-payer`: the key that actually countersigned. */
  vectorImpostorAddress?: `0x${string}`;
  /** Present only on anchored vectors: envelopeDigest of the receipt in its PRE-ANCHOR state. */
  anchoredLeaf?: string;
  /** Present only on `neg-leaf-not-in-anchored-root`: the leaf actually at `anchor.leaf_index`. */
  decoyLeaf?: string;
  merkleProof?: MerkleProofStep[];
  batchLeaves?: string[];
  /** Present only on `valid-goods-no-declaration`: the synthetic response body. */
  body?: string;
  /** Present on vectors altered after signing: the digest before the change. */
  originalEnvelopeDigest?: string;
  mockOnChain: {
    status: "success" | "reverted";
    blockNumber: number;
    currentBlock: number;
    transferLog: { contract: string; from: string; to: string; value: string } | null;
  };
  receipt: Receipt;
}

const DIGESTS: Record<string, string> = {
  "pass-settled-delivered": "b287e7addc8f0a06754a39f13a88fdd7e14b8b856a799288ba5ba0c7b526d991",
  "neg-funded-not-delivered": "4fb1ec3149cc40cb503752418a71258f4f55d7a29478075a9f06f9bd36650e33",
  "neg-delivered-not-settled": "cef6d26c5eef38bb403942ec5cc95bed6a22976bda19e2a0fec746a23f2d1db7",
  "neg-settled-to-expected-solver-mismatch": "20646a53e788ca9a51fca1ec52e84fb4525bef210b2c177da71b55ff9beaa7e9",
  "pass-countersigned-anchored": "d9a835dfba19cb6da87f390a85ade40202f1281d9a2a2179ab2f0fc3841770bb",
  "neg-countersig-not-payer": "05264696dd2c53536b2b1d70ec03fcd9bf539984ba49127d5a4c67964bd73155",
  "neg-leaf-not-in-anchored-root": "e420aac6cbffef025e463af9c7bd10538dd01c5044aa2b80b7897ea48566e806",
  "valid-goods-no-declaration": "0044b9f22cb23e6070c39b2a215d17de6c06c8e273824b5f9207191bc0f4290c",
  "valid-declared-failed-no-goods": "b57517b76ae9507db3dd13ac699d9370efbc440f3ebcfc65d3718c2b22d2fd12",
  "valid-delivery-rewritten-after-signing": "6b5cdf092b79b99e849ebd96b909f6143adab83ca14e91eab92cc48e73277d31",
  "v06-signed-delivered": "1624132530f794311bc0d3555b009e1bc2e7bb5f881d71fdbff06ea2824f6cdc",
  "v06-signed-failed-no-goods": "94074b5b22ec2b292fb23b9a0cec52f5ba51aacb3bd36e47ec7244cca1a60553",
  "v06-neg-status-rewritten": "33f7d25440dfd5878256d5ae1c03123158e5b2454a3f7b1676671ff31f3da658",
  "v06-neg-delivery-stripped": "7df958331faad039a37c97c5094a6c9f49d3d724c4abc147367f3069c1703bcb",
  "v06-neg-goods-swapped": "5ed43cf14274970fcd335579b36597e737e958988121527d61f2e2364e1423af",
};

/** The receipt as it existed when it was batched: the anchor block cannot commit to a root computed over a digest that already contains that root (SPEC.md §8). */
function preAnchor(receipt: Receipt): Receipt {
  return { ...receipt, anchor: null };
}

function loadVector(id: string): VectorFixture {
  return JSON.parse(readFileSync(join(VECTORS_DIR, `${id}.json`), "utf8"));
}

function mockClientFor(vector: VectorFixture): SettlementClient {
  const tx: SettlementTransaction = {
    hash: vector.receipt.payment.tx_hash,
    from: vector.receipt.payment.payer,
    to: vector.mockOnChain.transferLog?.contract as `0x${string}` | undefined ?? null,
    value: 0n,
  };
  const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const logs = vector.mockOnChain.transferLog
    ? [
        {
          address: vector.mockOnChain.transferLog.contract as `0x${string}`,
          topics: [
            TRANSFER_TOPIC,
            (`0x${"0".repeat(24)}${vector.mockOnChain.transferLog.from.slice(2).toLowerCase()}`) as `0x${string}`,
            (`0x${"0".repeat(24)}${vector.mockOnChain.transferLog.to.slice(2).toLowerCase()}`) as `0x${string}`,
          ],
          data: (`0x${BigInt(vector.mockOnChain.transferLog.value).toString(16).padStart(64, "0")}`) as `0x${string}`,
        },
      ]
    : [];
  const receipt: SettlementTransactionReceipt = {
    status: vector.mockOnChain.status,
    logs,
    blockNumber: BigInt(vector.mockOnChain.blockNumber),
  };
  return {
    getChainId: async () => vector.receipt.payment.chain_id,
    getTransaction: async () => tx,
    getTransactionReceipt: async () => receipt,
    getBlockNumber: async () => BigInt(vector.mockOnChain.currentBlock),
  };
}

describe("v0.5 conformance vectors: digest stability", () => {
  const ids = readdirSync(VECTORS_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""));

  it("every vector file in vectors/ has a pinned expected digest in this test", () => {
    expect(ids.sort()).toEqual(Object.keys(DIGESTS).sort());
  });

  for (const id of Object.keys(DIGESTS)) {
    it(`${id}: envelopeDigest(receipt) matches VECTORS.md's recorded digest`, () => {
      const vector = loadVector(id);
      expect(envelopeDigest(vector.receipt)).toBe(DIGESTS[id]);
    });
  }
});

describe("v0.5 conformance vectors: predicates", () => {
  it("PASS pass-settled-delivered: seller signature verifies (via vectorSellerAddress) AND settlement matches", async () => {
    const vector = loadVector("pass-settled-delivered");
    const receiptResult = await verifyReceipt(vector.receipt, { sellerAddress: vector.vectorSellerAddress });
    expect(receiptResult.valid).toBe(true);
    expect(receiptResult.errors).toEqual([]);

    const client = mockClientFor(vector);
    const settlement = await verifySettlement(vector.receipt, { client });
    expect(settlement.settled).toBe(true);
    expect(settlement.errors).toEqual([]);

    expect(deliveryStatusOk(vector.receipt)).toBe(true);
  });

  it("NEG neg-funded-not-delivered: fails the delivery predicate even though settlement is real", async () => {
    const vector = loadVector("neg-funded-not-delivered");

    expect(deliveryStatusOk(vector.receipt)).toBe(false);

    const receiptResult = await verifyReceipt(vector.receipt, { sellerAddress: vector.vectorSellerAddress });
    expect(receiptResult.valid).toBe(false);
    expect(receiptResult.errors.some((e) => e.includes('delivery.status is "failed"'))).toBe(true);

    // Settlement truth is independently real/unaffected — this vector isolates the
    // delivery predicate, not the settlement predicate.
    const client = mockClientFor(vector);
    const settlement = await verifySettlement(vector.receipt, { client });
    expect(settlement.settled).toBe(true);
  });

  it("NEG neg-delivered-not-settled: fails the settlement predicate even though delivery claims success", async () => {
    const vector = loadVector("neg-delivered-not-settled");

    expect(deliveryStatusOk(vector.receipt)).toBe(true); // the (false) claim itself is well-formed

    const client = mockClientFor(vector);
    const settlement = await verifySettlement(vector.receipt, { client });
    expect(settlement.settled).toBe(false);
    expect(settlement.errors.some((e) => e.includes("did not succeed on-chain"))).toBe(true);
  });

  it("NEG neg-settled-to-expected-solver-mismatch: fails the settlement predicate on transfer-recipient mismatch", async () => {
    const vector = loadVector("neg-settled-to-expected-solver-mismatch");

    const client = mockClientFor(vector);
    const settlement = await verifySettlement(vector.receipt, { client });
    expect(settlement.settled).toBe(false);
    expect(settlement.errors.some((e) => e.includes("none match the receipt"))).toBe(true);
  });
});

describe("v0.5.1 conformance vectors: countersignature + anchor-inclusion tier", () => {
  it("PASS pass-countersigned-anchored: countersig verifies, settlement matches, AND the leaf is provably in the anchored root", async () => {
    const vector = loadVector("pass-countersigned-anchored");
    const receipt = vector.receipt;

    // Tier 2 is actually populated — this is what the four original vectors never exercised.
    expect(receipt.buyer.countersig).not.toBeNull();
    expect(receipt.anchor).not.toBeNull();

    const receiptResult = await verifyReceipt(receipt, {
      sellerAddress: vector.vectorSellerAddress,
      buyerAddress: vector.vectorBuyerAddress,
      requireCountersig: true,
    });
    expect(receiptResult.errors).toEqual([]);
    expect(receiptResult.valid).toBe(true);

    // Vector-key convention (same as seller.sig, see VECTORS.md): the countersigning key
    // is a labeled vector-only key, not the real payer's key, so the DEFAULT
    // buyerAddress (payment.payer) must NOT verify. Stated as an assertion rather than
    // left implicit.
    const defaultBuyer = await verifyReceipt(receipt, { sellerAddress: vector.vectorSellerAddress });
    expect(defaultBuyer.valid).toBe(false);
    expect(defaultBuyer.errors).toContain("buyer countersignature invalid");

    const settlement = await verifySettlement(receipt, { client: mockClientFor(vector) });
    expect(settlement.settled).toBe(true);
    expect(settlement.errors).toEqual([]);

    // The leaf is the PRE-ANCHOR envelope digest, recomputed here rather than trusted.
    const leaf = envelopeDigest(preAnchor(receipt));
    expect(leaf).toBe(vector.anchoredLeaf);
    expect(vector.batchLeaves![receipt.anchor!.leaf_index]).toBe(leaf);

    const root = receipt.anchor!.batch_merkle_root.slice(2);
    expect(verifyInclusion(leaf, vector.merkleProof!, root)).toBe(true);
    expect(verifyAnchored(preAnchor(receipt), vector.merkleProof!, root)).toBe(true);
  });

  it("NEG neg-countersig-not-payer: a real EIP-712 countersignature from a non-payer key fails closed against both the expected buyer and the default payer", async () => {
    const vector = loadVector("neg-countersig-not-payer");
    const receipt = vector.receipt;
    expect(receipt.buyer.countersig).not.toBeNull();

    // Isolation: the seller signature itself is untouched and still valid, so the only
    // thing this vector fails on is the countersignature's signer.
    expect(await verifySellerSig(receipt, vector.vectorSellerAddress)).toBe(true);

    const asExpectedBuyer = await verifyReceipt(receipt, {
      sellerAddress: vector.vectorSellerAddress,
      buyerAddress: vector.vectorBuyerAddress,
    });
    expect(asExpectedBuyer.valid).toBe(false);
    expect(asExpectedBuyer.errors).toContain("buyer countersignature invalid");

    const asPayer = await verifyReceipt(receipt, { sellerAddress: vector.vectorSellerAddress });
    expect(asPayer.valid).toBe(false);
    expect(asPayer.errors).toContain("buyer countersignature invalid");

    // And it is not a forged blob: it verifies for the key that actually produced it —
    // which is precisely why "a countersig is present" can never stand in for
    // "the payer accepted".
    const asImpostor = await verifyReceipt(receipt, {
      sellerAddress: vector.vectorSellerAddress,
      buyerAddress: vector.vectorImpostorAddress!,
    });
    expect(asImpostor.valid).toBe(true);
  });

  it("NEG neg-leaf-not-in-anchored-root: an otherwise-valid receipt whose leaf is absent from the anchored batch fails the inclusion predicate", async () => {
    const vector = loadVector("neg-leaf-not-in-anchored-root");
    const receipt = vector.receipt;
    const root = receipt.anchor!.batch_merkle_root.slice(2);

    // Isolation: signature + countersignature + settlement all pass. Only inclusion fails.
    const receiptResult = await verifyReceipt(receipt, {
      sellerAddress: vector.vectorSellerAddress,
      buyerAddress: vector.vectorBuyerAddress,
      requireCountersig: true,
    });
    expect(receiptResult.valid).toBe(true);
    const settlement = await verifySettlement(receipt, { client: mockClientFor(vector) });
    expect(settlement.settled).toBe(true);

    const leaf = envelopeDigest(preAnchor(receipt));
    expect(leaf).toBe(vector.anchoredLeaf);
    expect(vector.batchLeaves).not.toContain(leaf);

    expect(verifyInclusion(leaf, vector.merkleProof!, root)).toBe(false);
    expect(verifyAnchored(preAnchor(receipt), vector.merkleProof!, root)).toBe(false);

    // The proof is genuine — it verifies for the leaf actually at that index — so the
    // failure is the receipt's absence from the batch, not a malformed proof.
    expect(verifyInclusion(vector.decoyLeaf!, vector.merkleProof!, root)).toBe(true);
    expect(vector.batchLeaves![receipt.anchor!.leaf_index]).toBe(vector.decoyLeaf);
  });
});

describe("v0.5.2 conformance vectors: delivery declaration (SPEC.md §5)", () => {
  async function run(vector: VectorFixture) {
    const sellerAddress = vector.vectorSellerAddress;
    const client = mockClientFor(vector);
    return {
      receiptResult: await verifyReceipt(vector.receipt, { sellerAddress }),
      settlement: await verifySettlement(vector.receipt, { client }),
      full: await verifyReceiptFull(vector.receipt, { sellerAddress, client }),
    };
  }

  it("valid-goods-no-declaration: goods with no delivery key is valid and makes no delivery claim", async () => {
    const vector = loadVector("valid-goods-no-declaration");
    expect(vector.receipt.goods).toBeTruthy();
    expect(vector.receipt).not.toHaveProperty("delivery");
    expect(verifyGoodsAgainstBody(vector.body!, vector.receipt.goods!).ok).toBe(true);

    const { receiptResult, settlement, full } = await run(vector);
    expect(receiptResult.errors).toEqual([]);
    expect(receiptResult.valid).toBe(true);
    expect(deliveryStatusOk(vector.receipt)).toBe(true);
    expect(settlement.settled).toBe(true);
    expect(full.valid).toBe(true);
  });

  it("valid-declared-failed-no-goods: valid is true while the receipt declares a failed delivery", async () => {
    const vector = loadVector("valid-declared-failed-no-goods");
    expect(vector.receipt).not.toHaveProperty("goods");
    expect(vector.receipt.delivery).toEqual({ status: "failed" });

    const { receiptResult, full } = await run(vector);
    expect(receiptResult.errors).toEqual([]);
    expect(receiptResult.valid).toBe(true);
    expect(deliveryStatusOk(vector.receipt)).toBe(false);
    expect(full.valid).toBe(true);
  });

  it("valid-delivery-rewritten-after-signing: the signature still passes; only the digest changes", async () => {
    const vector = loadVector("valid-delivery-rewritten-after-signing");
    const original = loadVector("valid-declared-failed-no-goods").receipt;
    expect(vector.receipt).toEqual({ ...original, delivery: { status: "delivered" } });
    expect(vector.originalEnvelopeDigest).toBe(envelopeDigest(original));

    expect(await verifySellerSig(vector.receipt, vector.vectorSellerAddress)).toBe(true);
    const { receiptResult, full } = await run(vector);
    expect(receiptResult.valid).toBe(true);
    expect(deliveryStatusOk(vector.receipt)).toBe(true);
    expect(full.valid).toBe(true);
    expect(envelopeDigest(vector.receipt)).not.toBe(vector.originalEnvelopeDigest);
  });
});

describe("v0.6 conformance vectors: signed delivery (SPEC.md §3, §5)", () => {
  async function verify(vector: VectorFixture, requireSignedDelivery = false) {
    return verifyReceipt(vector.receipt, { sellerAddress: vector.vectorSellerAddress, requireSignedDelivery });
  }

  it.each([
    ["v06-signed-delivered", true],
    ["v06-signed-failed-no-goods", false],
  ])("%s: valid, delivery covered by the seller signature, deliveryStatusOk %s", async (id, statusOk) => {
    const vector = loadVector(id);
    const result = await verify(vector, true);
    expect(result).toEqual({ valid: true, errors: [], sellerSigDomain: "0.6", deliverySigned: true });
    expect(deliveryStatusOk(vector.receipt)).toBe(statusOk);
    if (vector.body) expect(verifyGoodsAgainstBody(vector.body, vector.receipt.goods!).ok).toBe(true);
    const full = await verifyReceiptFull(vector.receipt, { sellerAddress: vector.vectorSellerAddress, client: mockClientFor(vector) });
    expect(full.valid).toBe(true);
  });

  it.each([
    ["v06-neg-status-rewritten", "v06-signed-failed-no-goods"],
    ["v06-neg-delivery-stripped", "v06-signed-failed-no-goods"],
    ["v06-neg-goods-swapped", "v06-signed-delivered"],
  ])("%s: the seller signature fails", async (id, originalId) => {
    const vector = loadVector(id);
    const original = loadVector(originalId).receipt;
    expect(vector.receipt.seller.sig).toBe(original.seller.sig);
    expect(vector.originalEnvelopeDigest).toBe(envelopeDigest(original));
    expect(await verifySellerSig(vector.receipt, vector.vectorSellerAddress)).toBe(false);
    const result = await verify(vector);
    expect(result.errors).toEqual(["seller signature invalid"]);
    expect(result.valid).toBe(false);
    expect(result.deliverySigned).toBe(false);
  });

  it("valid-delivery-rewritten-after-signing (v0.3): still valid, not deliverySigned, rejected when signed delivery is required", async () => {
    const vector = loadVector("valid-delivery-rewritten-after-signing");
    expect(await verify(vector)).toEqual({ valid: true, errors: [], sellerSigDomain: "0.3", deliverySigned: false });
    const required = await verify(vector, true);
    expect(required.valid).toBe(false);
    expect(required.errors).toEqual(["delivery not covered by seller signature"]);
  });
});

describe("SPEC.md §5: goods x delivery cases", () => {
  const SELLER = loadVector("pass-settled-delivered").vectorSellerAddress;
  const SELLER_KEY = `0x${"11".repeat(31)}aa` as const;
  const BUYER_KEY = `0x${"22".repeat(31)}bb` as const;
  const base = loadVector("pass-settled-delivered").receipt;
  const goods: GoodsInfo = {
    description: "d",
    kind: "api-response",
    summary: null,
    body_sha256: base.response.body_sha256,
    bytes: 1,
    preview: null,
  };

  function build(g?: GoodsInfo | null, d?: DeliveryInfo | null): Receipt {
    return buildReceipt({
      payment: base.payment,
      request: base.request,
      response: base.response,
      seller_agent_id: base.seller.erc8004_agent_id,
      goods: g,
      delivery: d,
    });
  }

  const cases: [boolean, DeliveryInfo["status"] | null, boolean, boolean][] = [
    // goods attached, declared status, deliveryStatusOk, verifyReceipt valid
    [false, null, true, true],
    [false, "delivered", true, true],
    [false, "failed", false, true],
    [false, "partial", false, true],
    [true, null, true, true],
    [true, "delivered", true, true],
    [true, "failed", false, false],
    [true, "partial", false, false],
  ];

  it.each(cases)("goods attached=%s, status=%s", async (attached, status, statusOk, valid) => {
    // "absent" is a missing key or null: both spellings of each absent block are run.
    const goodsSpellings = attached ? [goods] : [undefined, null];
    const deliverySpellings = status === null ? [undefined, null] : [{ status }];
    for (const g of goodsSpellings) {
      for (const d of deliverySpellings) {
        const receipt = await signReceipt(build(g, d), SELLER_KEY);
        expect(deliveryStatusOk(receipt)).toBe(statusOk);
        expect((await verifyReceipt(receipt, { sellerAddress: SELLER })).valid).toBe(valid);
      }
    }
  });

  it("a missing key and null are different envelopes", () => {
    expect(envelopeDigest(build(undefined, null))).not.toBe(envelopeDigest(build()));
    expect(envelopeDigest(build(null))).not.toBe(envelopeDigest(build()));
  });

  it("goods bound to other response bytes fails", async () => {
    const receipt = await signReceipt(build({ ...goods, body_sha256: sha256Hex("other") }), SELLER_KEY);
    expect((await verifyReceipt(receipt, { sellerAddress: SELLER })).valid).toBe(false);
  });

  it.each([
    ["v0.3", signReceiptV03, countersignReceiptV03],
    ["legacy v0", signReceiptLegacyV0, countersignReceiptLegacyV0],
  ])("%s: adding, altering or removing delivery/goods invalidates neither signature", async (_, sign, countersign) => {
    const signed = await countersign(await sign(build(goods, { status: "failed" }), SELLER_KEY), BUYER_KEY);
    const buyer = loadVector("pass-settled-delivered").vectorBuyerAddress;
    const { delivery: _d, ...noDelivery } = signed;
    const { goods: _g, ...noGoods } = signed;
    const bare = await countersign(await sign(build(), SELLER_KEY), BUYER_KEY);

    const changed: Receipt[] = [
      { ...signed, delivery: { status: "delivered" } },
      noDelivery,
      noGoods,
      { ...signed, goods: { ...goods, description: "altered", summary: { a: 1 } } },
      { ...bare, delivery: { status: "delivered" } },
      { ...bare, goods },
    ];
    for (const receipt of changed) {
      expect(await verifySellerSig(receipt, SELLER)).toBe(true);
      expect(await verifyBuyerCountersig(receipt, buyer)).toBe(true);
    }

    // Removing the declaration sidesteps the consistency rule.
    const opts = { sellerAddress: SELLER, buyerAddress: buyer };
    expect((await verifyReceipt(signed, opts)).valid).toBe(false);
    expect((await verifyReceipt(noDelivery, opts)).valid).toBe(true);
  });
});

describe("SPEC.md §3/§5: what a signature and valid: true leave unchecked", () => {
  const SELLER_KEY = `0x${"11".repeat(31)}aa` as const;
  const BUYER_KEY = `0x${"22".repeat(31)}bb` as const;
  const vector = loadVector("pass-settled-delivered");
  const opts = { sellerAddress: vector.vectorSellerAddress, buyerAddress: vector.vectorBuyerAddress };
  const requirements = { payTo: "p", amount: "1", asset: "a", scheme: "exact", resource: "r", timeout: 1 };

  function unbound(): Receipt {
    const { asset_address: _a, ...payment } = vector.receipt.payment;
    const { payment_requirements_sha256: _p, ...request } = vector.receipt.request;
    return { ...vector.receipt, payment, request, seller: { ...vector.receipt.seller, sig: null } };
  }

  function addBindings(receipt: Receipt): Receipt {
    return {
      ...receipt,
      payment: { ...receipt.payment, asset_address: "0x000000000000000000000000000000000000dEaD" },
      request: { ...receipt.request, payment_requirements_sha256: hashPaymentRequirements(requirements) },
    };
  }

  it("legacy v0 signatures do not cover asset_address or payment_requirements_sha256", async () => {
    const signed = await countersignReceiptLegacyV0(await signReceiptLegacyV0(unbound(), SELLER_KEY), BUYER_KEY);
    const changed = addBindings(signed);
    expect(await verifySellerSig(changed, opts.sellerAddress)).toBe(true);
    expect(await verifyBuyerCountersig(changed, opts.buyerAddress)).toBe(true);
    expect((await verifyReceipt(changed, { ...opts, paymentRequirements: requirements })).valid).toBe(true);
  });

  it("v0.3 signatures cover both", async () => {
    const signed = await countersignReceiptV03(await signReceiptV03(unbound(), SELLER_KEY), BUYER_KEY);
    const both = addBindings(signed);
    const assetOnly = { ...signed, payment: both.payment };
    const requirementsOnly = { ...signed, request: both.request };
    for (const changed of [assetOnly, requirementsOnly]) {
      expect(await verifySellerSig(changed, opts.sellerAddress)).toBe(false);
      expect(await verifyBuyerCountersig(changed, opts.buyerAddress)).toBe(false);
    }
  });

  it("valid is true with delivered on a 502, wrong goods.bytes/preview and an arbitrary anchor", async () => {
    const signed = await signReceiptV03(
      { ...unbound(), response: { ...vector.receipt.response, status: 502 } },
      SELLER_KEY
    );
    const receipt: Receipt = {
      ...signed,
      delivery: { status: "delivered" },
      goods: { description: "d", kind: "text", summary: null, body_sha256: signed.response.body_sha256, bytes: -1, preview: "not the body" },
      anchor: { batch_merkle_root: "0x00", base_tx: "0x00", leaf_index: 99 },
    };
    expect((await verifyReceipt(receipt, opts)).valid).toBe(true);
  });

  it("a digest matches only the same envelope state, and verifyAnchored takes a root without 0x", async () => {
    const anchored = loadVector("pass-countersigned-anchored");
    const receipt = anchored.receipt;
    const root = receipt.anchor!.batch_merkle_root;
    expect(envelopeDigest(receipt)).not.toBe(anchored.anchoredLeaf);
    expect(envelopeDigest({ ...preAnchor(receipt), buyer: { countersig: null } })).not.toBe(anchored.anchoredLeaf);
    expect(verifyAnchored(preAnchor(receipt), anchored.merkleProof!, root.slice(2))).toBe(true);
    expect(verifyAnchored(preAnchor(receipt), anchored.merkleProof!, root)).toBe(false);
  });
});
