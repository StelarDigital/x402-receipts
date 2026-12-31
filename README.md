# x402-receipts

Signed receipt middleware for [x402](https://x402.org) machine-commerce sellers. The seller's signature binds the payment to fingerprints of the request and the response.

Normative spec (canonical envelope, extension-response placement, verification
predicates, EAS batch-anchor schema draft, ERC-8183 binding): **[SPEC.md](./SPEC.md)**.
Conformance vectors: **[vectors/VECTORS.md](./vectors/VECTORS.md)**. Changelog:
**[CHANGELOG.md](./CHANGELOG.md)**.

## x402'd™ — the cha-ching layer (receipts your humans can feel)

A settled payment is data, a sale is a moment — this library gives x402 sellers both.
Most integrations render the former and lose the latter:

```
You received a payment.
Amount: 0.005 USDC
```

vs. what actually happened — the real first sale this library ever settled in
production:

```
⚡ AGENT SALE
Your agent just sold live P&L telemetry to an AI agent
+0.005 USDC — settled on Base ✓
Receipt: https://basescan.org/tx/0x...
You've been x402'd.
```

The second one is the product: **the emotion, not the balance change.** What makes it
trustworthy instead of just marketing copy is that the amount, the chain and the
settlement link come from signed, verifiable receipt fields — the same
`payment.*` data `verifyReceiptFull()` checks, not invented flavor text. This is what
x402 alerts should feel like: a real-time nudge that an agent just paid a real seller,
not a line item in a ledger. `renderMoment()` turns a `Receipt` into that moment;
`momentToText`/`momentToMarkdown`/`momentToEmailHTML` render it for Telegram,
Slack/Discord, or email; `sendWebhook`/`sendTelegram`/`sendDiscord`/`sendSlack` deliver
it (dependency-free, injectable `fetchFn`, never throw on delivery failure). Every moment
signs off with the phrase: *You've been x402'd.*

```ts
import { renderMoment, momentToText, sendTelegram } from "x402-receipts";

const moment = renderMoment(receipt, { productName: "live P&L telemetry" });
console.log(momentToText(moment));
await sendTelegram({ botToken, chatId }, moment);
```

Coming: the x402'd badge — endpoints that pass conformance + issue receipts get the mark.

On each settled payment, `x402-receipts` emits a dual-signable receipt that
binds the payment to fingerprints of the exact request and response, appends it to a
local append-only JSONL ledger, and batches receipt digests into merkle roots for cheap
on-chain anchoring.

**Live on-chain proof** — the first receipt anchor is a verifiable EAS attestation on
Base mainnet: [`0xf699…ced33`](https://base.easscan.org/attestation/view/0xf6995000d125c074074a5afdf35ddfb451227a2bc71c88cf6659926d192ced33)
(schema [`0xfb77…464d`](https://base.easscan.org/schema/view/0xfb77eeddebcffed10572b3070923232c07426ec52b033ddaa17c2cb8f040464d)).
This is a working reference deployment, not a mock.

## Works with the Coinbase CDP x402 SDK

Coinbase's [CDP x402 SDK](https://docs.cdp.coinbase.com/x402/core-concepts/cdp-sdk) solves
the *paying* side: `CdpX402Client` and `createX402Server` pay for and gate x402 endpoints in
a few lines, with CDP-managed wallets and a hosted facilitator, so there are no private keys
to store. That settles the money — it proves a transfer happened, but says nothing about what
the seller answered with. `x402-receipts` is a receipt layer that rides on top: the same
settled payment becomes a signed, verifiable receipt, bound to fingerprints of the exact
request and response, that the buyer's agent can carry anywhere, and anyone can re-check its
payment against Base.

```ts
// illustrative integration (CDP side untested — issues/PRs welcome)
import { CdpX402Client } from "@coinbase/cdp-sdk/x402";
import { wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { verifyReceiptFull, receiptFromExtensions, canonicalDigest, sha256Hex } from "x402-receipts";

// 1. Buyer pays for the endpoint with a CDP-managed wallet (no private keys held).
const client = new CdpX402Client();
const fetchWithPayment = wrapFetchWithPayment(fetch, client);
const url = "https://api.example.com/signal";
// A redirect would change which request you are buying, so refuse it.
const res = await fetchWithPayment(url, { redirect: "error" });

// CDP has settled the payment; the decoded response carries the on-chain settlement
// (network, tx hash, payer/payee) that maps onto a receipt's `payment` block.
const settled = decodePaymentResponseHeader(res.headers.get("payment-response") ?? "");

// 2. The seller issues a signed x402-receipts receipt from that same settled payment
//    (built server-side with `createReceiptMiddleware`) and places it at
//    extensions["delivery-receipt"] on that payment-response object (SPEC.md §2), not in
//    the body, so the body arrives as it was hashed.
const body = await res.text();
const receipt = receiptFromExtensions(settled.extensions);
if (!receipt) throw new Error("no receipt");

// 3. Buyer checks the receipt's signature and checks the payment against Base. Base confirms
//    the transfer only. The response hash and `delivery`/`goods` are the seller's signed
//    statements; requireSignedDelivery refuses older signatures that leave the last two
//    uncovered (SPEC.md §5).
const check = await verifyReceiptFull(receipt, {
  // Pin the seller you meant to pay: otherwise the expected signer is the payee named inside the receipt.
  sellerAddress: "0xSeller...",
  rpcUrl: "https://mainnet.base.org",
  requireSignedDelivery: true,
  expectedBodySha256: sha256Hex(body),
});
if (!check.valid) throw new Error(`bad receipt: ${check.errors.join(", ")}`);

// 4. Required for a buyer: verifyReceiptFull does not compare the receipt's request with yours.
//    These hashes follow SPEC.md §10.4; use the seller's published recipe.
const asked = new URL(url);
const sent = asked.origin + asked.pathname + asked.search; // what fetch sends: no fragment
const { method, url_hash, params_hash } = receipt.request;
if (
  method !== "GET" ||
  url_hash !== sha256Hex(sent) ||
  params_hash !== canonicalDigest(Object.fromEntries(asked.searchParams))
) {
  throw new Error("receipt is for a different request");
}
```

The seller half is exactly the `createReceiptMiddleware` flow shown under
[Usage](#wrap-an-x402-settlement-handler-fail-open) below, fed from CDP's settled payment
instead of a hand-rolled x402 handler. **Chain scope:** these attestations anchor and verify
settlement on Base (where EAS is an OP-stack predeploy); CDP settles x402 on Base natively, so
that is the path exercised here — the receipt schema itself is chain-agnostic.

## Why

x402 (and the underlying chain) proves that money moved. It proves nothing about
whether the seller actually delivered what was paid for, or what was delivered.

For machine-to-machine commerce — an agent buying a signal, a dataset row, an API
call — that gap matters: there is no human in the loop to notice a bad response, and no
dispute process to fall back on. A receipt narrows the gap:

- **Payment** (on-chain, already proven): "this tx moved this amount from payer to payee."
- **Receipt** (this library): "for that tx, the seller states that a specific, hashed
  response answered a specific, hashed request, at this time — and signed that statement."

The receipt is a signed statement, not proof of delivery: the seller signs a commitment to exact request/response
hashes, the buyer can optionally countersign to record acceptance, and batches of
receipts can be anchored on-chain via a merkle root so any individual receipt can later
be proven included in a specific, timestamped batch — without paying to post every
receipt on-chain individually.

### Trust model — what a receipt does and doesn't prove

A valid receipt proves: "the key matching `payment.payee` signed a commitment to this
exact request/response, and (if present) the key matching `payment.payer` countersigned
acceptance of those signed fields and that seller signature." It does **not**, by itself,
prove that the seller and buyer are different parties.

**`valid` is not a delivery finding.** Since 0.6.0 the seller signature covers
`delivery.status` and the `goods` block, so a party relaying a receipt cannot add, alter or
remove them without breaking it. Receipts signed before 0.6.0 (the v0.3 and legacy domains)
do not cover either block and still verify: check `deliverySigned` on the result, or pass
`requireSignedDelivery: true`. A signed `"delivered"` is the seller's signed claim, not
evidence that the buyer received anything. A 0.6 buyer countersignature over a 0.6 receipt
puts both parties on the same delivery statement. See [SPEC.md §5](./SPEC.md) for what a
consumer must check.

**A seller who controls both the payer and payee address can fabricate a fully valid,
fully countersigned receipt for a delivery that never happened to any real
counterparty** — one key signs `seller.sig`, the same key signs `buyer.countersig`, and
`verifyReceipt` passes every check. This is why `verifyReceipt` defaults to
`rejectSelfDeal: true`, which fails verification whenever `payment.payer ===
payment.payee`. Callers who need to allow same-address test/internal flows can pass
`{ rejectSelfDeal: false }` explicitly, but should not do so for anything that feeds a
public trust or reputation signal.

Self-dealing detection is **address-level only**: it catches `payment.payer ===
payment.payee` and nothing else. It does **not** catch a seller who mints many distinct
addresses and pays itself from each of them — that requires an external signal (e.g., a
funding-source or on-chain age/reputation check) outside this library's scope.

The structural limit underneath that is broader than self-dealing detection, and it does
not go away when the addresses differ:

> **Every signing role in a receipt is held by a party to the transaction.** `seller.sig`
> is the payee's. `buyer.countersig` is the payer's. The batch attestation that anchors a
> receipt on-chain is the anchoring seller's. No role in this scheme is occupied by a
> disinterested third party, so **no combination of these signatures is an independent
> finding about the transaction** — however many of them are present, and however
> cryptographically sound each one is.

This is why an anchor is not a second opinion (see "On-chain anchoring" below: EAS is a
neutral venue, but a neutral venue is not a neutral attester), and why the only
independent input this library offers is the chain itself — `verifySettlement`, which
checks a fact none of the signing parties controls. The practical consequence for anyone
scoring receipts as a reputation signal: **count distinct, independently-funded
counterparties, never raw receipt counts.** A seller with 10,000 receipts from 3 real
buyers should score below one with 50 receipts from 50 distinct, independently-funded
buyers. `SPEC.md` §6.2 states this normatively.

### Settlement-grounded reputation (M2a)

The gap above is bigger than self-dealing detection alone can close: **a receipt's
signature only proves who signed it — it proves nothing about whether
`payment.tx_hash` is real.** An attacker with two wallets they control can sign a fully
valid seller signature and buyer countersignature over a receipt that references a
fabricated tx hash, a reverted transaction, or a real transaction that moved a
different amount, asset, or pair of addresses than the receipt claims. Two colluding
(or single-attacker-controlled) wallets can manufacture an unlimited number of such
receipts — this is the sybil attack a signature-only scheme cannot defend against.

`verifySettlement()` (`src/settlement.ts`) closes that hole by treating the chain, not
the signature, as ground truth: it queries a Base RPC node for the transaction the
receipt references and confirms it actually happened — confirmed, succeeded, with
enough block confirmations (`minConfirmations`, default 2 — an unknown confirmation
count fails closed, never treated as sufficient), verified to actually be on the claimed
`chain_id` (by asking the RPC's own `getChainId()`, not by trusting caller config), and
moving exactly `payment.amount` of a *recognized* `payment.asset` from `payment.payer`
to `payment.payee` (decoded ERC-20 `Transfer` log; address comparisons
case-insensitive). Native-asset settlement (`ETH`/`NATIVE`) is not implemented and
always fails closed with an explicit error. `verifyReceiptFull()` runs this alongside
the existing `verifyReceipt()` signature/schema/self-deal checks — this is the function
a reputation scorer should call, never `verifyReceipt()` alone.

`scoreSeller()` (`src/reputation.ts`) then turns a set of receipts that passed
`verifyReceiptFull()` into a reputation number that weights **distinct, on-chain-verified
payers**, not raw receipt count — the same principle the paragraph above states, now
backed by proof the payments were real. The formula is documented in full in
`src/reputation.ts`; in one line: `score = distinctPayers * 10 * (0.5 + 0.5 *
countersignedRatio) * recencyFactor + min(log2(receiptCount + 1), 3)` — the receipt-count
term is not just logarithmic, it is hard-capped at 3, so no volume of receipts from a
single payer (however large the flood) can substitute for distinct payers.
`buyerCountersignedRatio` only counts a countersig that re-verifies as a real EIP-712
signature (`scoreSeller`'s `verifyCountersig` option, real verification by default) — a
receipt with a truthy-but-forged `buyer.countersig` field never inflates the score.

Honest limits: `verifySettlement` resolves ERC-20 asset contracts from a small explicit
symbol map, and ALSO accepts a literal `0x...` contract address in `payment.asset` only
if that address matches one already in the allowlist — an arbitrary, unrecognized
contract address is never accepted no matter how convincing its on-chain Transfer logs
look, because an attacker can deploy and freely mint their own worthless ERC-20 and
"pay" themselves from any number of wallets. Any chain_id this package has no default
RPC route for also fails closed rather than silently defaulting to Base mainnet. None of
this defends against a single attacker funding many distinct wallets from one source;
that remains an external funding-source/age signal outside this library's scope (see the
paragraph above). What it *does* rule out is the cheapest sybil attacks: signing
receipts for payments that never happened at all, or for payments to/from a
self-controlled token contract.

### On-chain anchoring (EAS on Base)

`src/anchor.ts` (M2b) posts a batch's merkle root on-chain via
[EAS](https://attest.org) (Ethereum Attestation Service) on Base — a public,
timestamped, queryable commitment to a batch of receipts, without paying to post every
receipt individually.

**Why EAS, not a bespoke contract or ERC-8004:** ERC-8004 explicitly forbids an agent
self-anchoring its own reputation data. EAS is a neutral, already-deployed attestation
registry — an OP-stack predeploy on both Base mainnet and Base Sepolia, so there is no
contract of our own to deploy or audit — and every attestation is readable for free via
[base.easscan.org](https://base.easscan.org)'s GraphQL API, no API key or indexer of our
own required.

**Contract addresses (identical on both networks):**

| Contract | Address | Base mainnet | Base Sepolia |
| --- | --- | --- | --- |
| EAS | `0x4200000000000000000000000000000000000021` | 8453 | 84532 |
| SchemaRegistry | `0x4200000000000000000000000000000000000020` | 8453 | 84532 |

**Schema (register once per network):**

```
uint256 agentId,bytes32 merkleRoot,uint64 receiptCount,uint64 periodStart,uint64 periodEnd,string receiptsURI
```

```ts
import { registerSchema, anchorBatch, buildAnchorFromLedger } from "x402-receipts";

const schemaUID = await registerSchema(walletClient); // idempotent-safe: safe to call again on any network

const batchInput = buildAnchorFromLedger(verifiedReceipts, {
  agentId: 42n,
  receiptsURI: "https://example.com/receipts/batch-1.jsonl", // where the full batch can be fetched
});

const attestationUID = await anchorBatch(walletClient, {
  schemaUID,
  ...batchInput,
  refUID: previousAttestationUID, // omit/zero for the first anchor
});
```

`registerSchema` and `anchorBatch` take an injectable `AnchorWalletClient`
(`simulateContract` + `writeContract`, mirroring viem's own simulate-then-submit
pattern) as their first argument so the test suite never touches the network; pass
`undefined` along with `{ rpcUrl, privateKey }` to have one built lazily via
`createAnchorWalletClient`. Every anchor's `refUID` references the previous
attestation's UID for the same agent, so the anchor history for an agent can be walked
back through EAS alone — no off-chain index required.

**Honest limit — a neutral venue is not a neutral attester.** Anchoring commits a merkle
root publicly and gives it a block timestamp. EAS is neutral as a *venue*: nobody here
controls it, so a published commitment cannot be back-dated or silently
rewritten. The *attester* is not neutral — the seller anchors its own receipts, under its
own `agentId`, with its own wallet, choosing its own leaves. ERC-8004's bar on an agent
self-anchoring its own reputation data is met at the venue level and **not** at the
attester level.

So an anchor proves exactly one thing, and an evaluator must not read it as more:

- **What it is:** an existence and ordering bound — *this digest existed no later than
  this block's timestamp, in an order nobody can rewrite afterwards.* That bound is sound
  because block time is not the attester's to move.
- **What it is not:** evidence that any anchored receipt is true, or that any payment in
  the batch settled. A merkle root is a commitment to bytes; nothing stops anchoring a
  root over fabricated receipts. It is also **not** an independent corroboration of
  `seller.sig` — it is the same party asserting the same thing one layer down.

Settlement proof is `verifySettlement` / `verifyReceiptFull`'s job (see
"Settlement-grounded reputation" above); the two are independent checks and a caller
scoring reputation should run both, never substitute one for the other. `SPEC.md` §6.2
is the normative statement.

**Batch anchoring is not the only anchoring strategy, and not a successor to per-action
anchoring.** A per-action anchor (one commitment per action — e.g. the permissionless
CREATE2 action registry proposed as `A1_ANCHOR` on
[#2833](https://github.com/x402-foundation/x402/issues/2833)) and the batch anchor
implemented here operate at different layers and are **independent, composable
strategies, not sequential alternatives**. A seller may use either, both, or neither; both
commit to the same `envelopeDigest`, so using both yields two independent existence bounds
over one canonical digest. See `SPEC.md` §6.0 for the trade-off table (granularity,
on-chain cost, latency-to-anchored, what a verifier needs).

## Receipt schema (v0)

```json
{
  "scheme": "x402-receipts/v0",
  "payment":  { "chain_id": number, "tx_hash": hex, "asset": string, "amount": string, "payer": address, "payee": address, "asset_address": string | undefined },
  "request":  { "method": string, "url_hash": sha256hex, "params_hash": sha256hex, "ts": iso8601, "payment_requirements_sha256": sha256hex | undefined },
  "response": { "status": number, "body_sha256": sha256hex, "content_type": string, "ts": iso8601, "latency_ms": number },
  "seller":   { "erc8004_agent_id": string, "sig": eip712sig },
  "buyer":    { "countersig": eip712sig | null },
  "anchor":   { "batch_merkle_root": hex, "base_tx": hex, "leaf_index": number } | null,
  "goods":    { "description": string, "kind": "api-response"|"file"|"dataset"|"text"|"other", "summary": object | null, "body_sha256": sha256hex, "bytes": number, "preview": string | null } | null | undefined,
  "delivery": { "status": "delivered" | "failed" | "partial" } | null | undefined
}
```

- `request.url_hash` / `request.params_hash` and `response.body_sha256` are sha256 hex
  digests — the raw request/response bodies are never stored in the receipt, only their
  fingerprints. The format does not fix how the two request hashes are built; the examples here
  follow the recipe in SPEC.md §10.4, and a seller must publish the one it uses.
- `seller.sig` is an EIP-712 signature over `scheme + payment + request + response +
  seller.erc8004_agent_id + delivery.status + goods`, produced with the seller's key (v0.3
  and legacy signatures do not cover `delivery` or `goods`; SPEC.md §3).
- `buyer.countersig` is optional: an EIP-712 signature over the fields the seller signed
  plus `seller.sig` (not `anchor`), produced with the buyer's key,
  recording the buyer's acceptance of them.
- `anchor` is populated once a batch containing this receipt has been posted on-chain
  (M2b — see "On-chain anchoring (EAS on Base)" and "Status" below; this library does
  not currently populate `anchor` on the `Receipt` object automatically, callers do so
  after `anchorBatch` returns a UID and an inclusion proof is available).

## Goods on the receipt

A receipt on its own carries a payment claim and a response body hash. Whether the payment
settled is checked by `verifySettlement` / `verifyReceiptFull`, not `verifyReceipt`, and
neither the claim nor the hash says anything human-readable about what was actually
delivered. The optional `goods` block lets a seller declare what the payment bought,
bound to the response body by its hash:

```json
{
  "scheme": "x402-receipts/v0",
  "payment":  { "chain_id": 8453, "tx_hash": "0x...", "asset": "USDC", "amount": "1000000", "payer": "0x...", "payee": "0x..." },
  "request":  { "method": "GET", "url_hash": "...", "params_hash": "...", "ts": "2026-07-11T12:00:00.000Z" },
  "response": { "status": 200, "body_sha256": "e3b0c4...", "content_type": "application/json", "ts": "2026-07-11T12:00:00.400Z", "latency_ms": 400 },
  "seller":   { "erc8004_agent_id": "erc8004:8453:0x...", "sig": "0x..." },
  "buyer":    { "countersig": null },
  "anchor":   null,
  "goods": {
    "description": "market-brief: SOL regime+sentiment+price+risk",
    "kind": "api-response",
    "summary": { "symbol": "SOL-USD", "regime": "trending", "risk": "medium" },
    "body_sha256": "e3b0c4...",
    "bytes": 214,
    "preview": "{\"symbol\":\"SOL-USD\",\"regime\":\"trending\",...}"
  }
}
```

**What this proves:** `goods.body_sha256` and `goods.bytes` are checked by
`verifyGoodsAgainstBody` against the body you pass it (recomputes sha256 + byte length, and
if `goods.preview` is non-null, checks it's a prefix of the sanitized body). This proves
the `goods` block genuinely describes *these exact bytes* — not some other response.
`verifyReceipt` additionally fails any receipt where `goods.body_sha256` doesn't equal
`response.body_sha256` (the receipt-level binding).

**What this doesn't prove:** `goods.description` and `goods.summary` are seller
*claims*, not independently verified facts. The hash binding proves "this description
is talking about these bytes," not "this description is an honest characterization of
those bytes." A 0.6 `seller.sig` covers the whole `goods` block, so it is what the seller
signed; under v0.3 and legacy signatures the block is unsigned and only
`goods.body_sha256` is tied to the signed `response.body_sha256`. Either way a consumer can
hash the bytes it holds and compare, which does not show that those bytes were delivered.
`goods` fields stay purely additive and backwards-compatible (a receipt without `goods`
canonicalizes identically to a pre-goods-feature receipt; the key is omitted entirely, not
set to `null`).

`goods` is optional everywhere: `buildReceipt` only attaches it when explicitly passed,
and `createReceiptMiddleware` only computes it when a `goods` describer is configured
AND the settlement result includes the raw `body` — otherwise receipts are built exactly
as before.

```ts
import { createReceiptMiddleware } from "x402-receipts";

const receipts = createReceiptMiddleware({
  ledgerPath: "./receipts.jsonl",
  sellerAgentId: "erc8004:8453:0xSellerAgent...",
  sellerPrivateKey: process.env.SELLER_PRIVATE_KEY as `0x${string}`,
  goods: ({ value }) => ({
    description: "market-brief: SOL regime+sentiment+price+risk",
    kind: "api-response",
    summary: { symbol: value.symbol, regime: value.regime },
  }),
});

const value = await receipts.wrap(async () => {
  const settlement = await settleX402Payment(req);
  const body = JSON.stringify(computeResponseBody(req));
  return {
    payment: settlement.paymentInfo,
    request: { /* ... */ },
    response: { status: 200, body_sha256: sha256Hex(body), content_type: "application/json", ts: new Date().toISOString(), latency_ms: settlement.latencyMs },
    value: JSON.parse(body),
    body, // required for the goods describer to run; body_sha256/bytes/preview are computed from this, never trusted from the caller
  };
});
```

## v0.3 additions

Implemented in response to reviewer feedback on
[x402-foundation/x402#2833](https://github.com/x402-foundation/x402/issues/2833). All
four are additive: old receipts (no new fields, legacy `signReceiptLegacyV0`/
`countersignReceiptLegacyV0` signatures) still verify unchanged. The `scheme` string
stays `"x402-receipts/v0"` — the version lives in the signature domain and the package
version, not the scheme string.

- **`payment_requirements_sha256`** (`request.payment_requirements_sha256`, optional) —
  sha256 of the canonicalized payment requirements `{payTo, amount, asset, scheme,
  resource, timeout}` the buyer agreed to (`hashPaymentRequirements`). *Why:* lets a
  verifier confirm the receipt is bound to the exact terms the buyer was quoted, not a
  requirements object substituted after the fact. `verifyReceipt({ paymentRequirements
  })` recomputes and compares; mismatch fails. This binding holds only when the signature
  verifies under the v0.3 or v0.6 domain; a legacy-domain signature does not cover the requirements
  hash (SPEC.md §3).
- **`delivery`** (`{ status: "delivered" | "failed" | "partial" }`, optional) — *why:*
  the other receipt fields don't say whether the delivery itself was successful (as opposed
  to just "a response existed"), so this block lets a receipt declare it. **A v0.3 signature
  does not cover the block; a v0.6 signature covers its `status`** (see "v0.6 additions").
  `deliveryStatusOk(receipt)` gives an
  explicit boolean (never throws; `true` when there is no `delivery` block);
  `verifyReceipt` additionally fails when `goods` is attached AND a `delivery` block is
  present AND its status is not `"delivered"`. `goods` with no `delivery` block does not
  fail (SPEC.md §5). `createReceiptMiddleware` sets this automatically from the response
  status (2xx → `"delivered"`, otherwise `"failed"`).
- **Asset binding via `asset_address`** (`payment.asset_address`, optional) — `payment.asset`
  may now be a legacy symbol *or* a CAIP-19 id / contract address; `asset_address` lets a
  seller bind the exact token contract without a verifier needing to resolve a symbol.
  *Why:* removes symbol-resolution ambiguity across chains/deployments. Exported
  `BASE_USDC` constant for the common case. `verifyReceiptFull`'s settlement check fails
  closed if `asset_address` isn't a recognized contract for the claimed chain.
- **Versioned EIP-712 domain** (`{ name: "x402-receipts", version: "0.3", chainId }`) —
  *why:* reviewers asked for a canonical, versioned signing domain/digest rather than an
  implicit "v0" convention. Its typed struct commits to payment (incl. `asset_address`) +
  `payment_requirements_sha256` + request + response. `signReceiptV03`/
  `countersignReceiptV03` still produce it, and `verifySellerSig`/`verifyBuyerCountersig`
  still accept it and the legacy v0 domain.

## v0.6 additions

- **Signed delivery.** `signReceipt`/`countersignReceipt` (and so
  `createReceiptMiddleware`) sign under `{ name: "x402-receipts", version: "0.6", chainId }`,
  whose struct adds `deliveryStatus` and `goodsHash` to the v0.3 one (SPEC.md §3).
- **Old receipts keep verifying**, and the envelope shape is unchanged. `envelopeDigest`
  changes only for receipts with a `__proto__` key or with number-like keys that were
  previously out of RFC 8785 order.
  Verifiers older than 0.6.0 reject 0.6 signatures, so upgrade verifiers before signers.
- **`verifyReceipt`** reports `sellerSigDomain` (`"0.6"`, `"0.3"`, `"0"` or `null`) and
  `deliverySigned`, and takes `requireSignedDelivery`. `getSellerSigDomain` is exported.

## v0.5.1 additions

Response to two follow-up reviews on
[x402-foundation/x402#2833](https://github.com/x402-foundation/x402/issues/2833) —
[@giskard09](https://github.com/giskard09) on anchoring layers, Tersign
([@wowlegend](https://github.com/wowlegend)) on the conformance tier and the trust-limit
wording. Docs and vectors only; no behavior change to any shipped function.

- **Per-action and batch anchoring are independent, composable strategies** (SPEC.md
  §6.0), not sequential alternatives — a seller may use either, both, or neither, and
  both commit to the same `envelopeDigest`.
- **Tier-2 conformance vectors** (`vectors/`): `pass-countersigned-anchored` (the PASS
  twin with `buyer.countersig` AND `anchor` actually populated),
  `neg-countersig-not-payer`, `neg-leaf-not-in-anchored-root`. The four v0.5 vectors all
  carried `countersig: null`/`anchor: null`, so "PASS" meant seller-signature tier only;
  that boundary is now deliberate and tested rather than implied by omission.
- **The structural trust limit stated at its full width**, identically in this README and
  SPEC.md §6.2: self-dealing detection is address-level only, every signing role (payee
  signature, buyer countersignature, batch attester) is held by a party to the
  transaction, and an anchor is an existence/ordering bound that **must not** be read as
  an independent finding. A neutral venue is not a neutral attester.
- **Merkle leaf envelope-state made normative** (SPEC.md §8): the leaf is the
  `envelopeDigest` of the **pre-anchor** envelope (`anchor: null`); a verifier holding an
  anchored receipt must strip `anchor` before calling `verifyInclusion`/`verifyAnchored`.

## v0.5 additions

Full normative spec: **[SPEC.md](./SPEC.md)**. Summary — response to reviewer follow-up
on [x402-foundation/x402#2833](https://github.com/x402-foundation/x402/issues/2833):

- **Canonical envelope, RFC 8785 JCS.** `canonicalizeJCS`/`envelopeDigest` — named
  aliases of `canonicalize`/`receiptDigest`, byte-identical output, no new dependency.
  SPEC.md §1 argues why this package's existing sorted-key serialization already
  satisfies JCS for its value domain.
- **`extensions["delivery-receipt"]`** is now the canonical placement for a receipt on
  an x402 v2 payment response (`attachReceiptExtension`/`receiptFromExtensions`,
  SPEC.md §2). A header carrying a bare copy of the receipt is a documented `@deprecated`
  projection (`projectReceiptHeader`), never primary — retracting the header-primary
  framing this README used before v0.5.
- **EAS batch-envelope schema** documented as a Foundation-ownable field table
  (SPEC.md §6) over the already-live `ANCHOR_SCHEMA`, plus a draft (unregistered)
  `receiptsHash` addition.
- **ERC-8183 binding statement** (SPEC.md §7):
  `attestationHash = envelopeDigest(receipt)`.
- **Conformance vectors** (`vectors/`, `vectors/VECTORS.md`): one PASS vector from a real
  settled Base mainnet tx, three negative vectors each pinned to one named predicate.
- **Merkle inclusion verification** (`verifyInclusion`/`verifyAnchored`) was already
  implemented pre-v0.5; SPEC.md §8 documents it against this spec explicitly.

## Usage

### Build and sign a receipt

```ts
import { buildReceipt, canonicalDigest, sha256Hex } from "x402-receipts";
import { signReceipt, countersignReceipt } from "x402-receipts";

const receipt = buildReceipt({
  payment: {
    chain_id: 8453,
    tx_hash: "0x...",
    asset: "USDC",
    amount: "1000000",
    payer: "0xBuyer...",
    payee: "0xSeller...",
  },
  request: {
    method: "GET",
    url_hash: sha256Hex(requestUrl), // the full URL, query included
    params_hash: canonicalDigest(requestParams),
    ts: new Date().toISOString(),
  },
  response: {
    status: 200,
    body_sha256: sha256Hex(responseBody),
    content_type: "application/json",
    ts: new Date().toISOString(),
    latency_ms: 42,
  },
  seller_agent_id: "erc8004:8453:0xSellerAgent...",
});

// Covers delivery.status and goods, when the receipt carries them.
const signed = await signReceipt(receipt, sellerPrivateKey);
// Optional, buyer-side:
const countersigned = await countersignReceipt(signed, buyerPrivateKey);
```

### Verify a receipt

```ts
import { verifyReceipt } from "x402-receipts";

const result = await verifyReceipt(signed, {
  // Defaults: sellerAddress = receipt.payment.payee, buyerAddress = receipt.payment.payer,
  // rejectSelfDeal = true (fails if payment.payer === payment.payee — see "Trust model").
  expectedBodySha256: sha256Hex(actualResponseBody),
  // Refuse receipts whose seller signature leaves delivery/goods uncovered (pre-0.6).
  requireSignedDelivery: true,
});
if (!result.valid) throw new Error(`bad receipt: ${result.errors.join(", ")}`);
```

A buyer also has to [check the receipt is for their request](#check-the-receipt-is-for-your-request);
`verifyReceipt` does not.

### Append to the ledger

```ts
import { appendReceipt, readLedger } from "x402-receipts";

await appendReceipt("./receipts.jsonl", signed);
const all = await readLedger("./receipts.jsonl");
```

The ledger is append-only by construction: `appendReceipt` opens the file with
`O_APPEND` and issues a single `write()` of one JSONL line (atomic across concurrent
writers — including separate OS processes — for writes this small), then `fsync`s
before returning. There is no read-modify-rewrite step, so concurrent appenders can
never clobber each other's lines. Anything that anchors receipts into merkle batches
(see below) reads this append-only log directly; it never rewrites or reorders it.

### Wrap an x402 settlement handler (fail-open)

```ts
import { canonicalDigest, createReceiptMiddleware, sha256Hex } from "x402-receipts";

const receipts = createReceiptMiddleware({
  ledgerPath: "./receipts.jsonl",
  sellerAgentId: "erc8004:8453:0xSellerAgent...",
  sellerPrivateKey: process.env.SELLER_PRIVATE_KEY as `0x${string}`,
});

app.get("/v1/signal", async (req, res) => {
  const value = await receipts.wrap(async () => {
    const settlement = await settleX402Payment(req); // your existing x402 flow
    const body = computeResponseBody(req);
    return {
      payment: settlement.paymentInfo,
      request: { method: req.method, url_hash: sha256Hex(`${req.protocol}://${req.get("host")}${req.originalUrl}`), params_hash: canonicalDigest(req.query), ts: new Date().toISOString() },
      response: { status: 200, body_sha256: sha256Hex(JSON.stringify(body)), content_type: "application/json", ts: new Date().toISOString(), latency_ms: settlement.latencyMs },
      value: body,
    };
  });
  res.json(value);
});
```

Receipt recording never throws into the response path: any error while building,
signing, or appending a receipt is caught and passed to `onError` (default:
`console.error`), and the wrapped settlement's own result is always returned unchanged.

### Merkle batching for on-chain anchoring

```ts
import { buildMerkleTree, getProof, verifyInclusion } from "x402-receipts";
import { receiptDigest } from "x402-receipts";

const leaves = batchOfReceipts.map(receiptDigest);
const tree = buildMerkleTree(leaves);
const proof = getProof(tree, 0);
verifyInclusion(leaves[0], proof, tree.root); // true

// Later, once anchored on-chain:
import { verifyAnchored } from "x402-receipts";
verifyAnchored(receipt, proof, anchoredRoot);
```

Merkle hashing follows RFC 6962 (Certificate Transparency) domain separation: leaf
hashes are `sha256(0x00 || data)` and internal node hashes are `sha256(0x01 || left ||
right)`, so an internal node's preimage can never be replayed as a valid leaf. The tree
is built with RFC 6962's recursive left-balanced split (not naive power-of-two padding
with a duplicated last node), so batches of different sizes never collide on the same
root even when the last leaf repeats (e.g. `[A,B,C]` and `[A,B,C,C]` produce different
roots).

### Verify settlement and score a seller

```ts
import { verifyReceiptFull, scoreSeller } from "x402-receipts";

const result = await verifyReceiptFull(signed, {
  rpcUrl: "https://mainnet.base.org", // optional; this is the default for chain_id 8453
});
if (!result.valid) throw new Error(`unsettled or invalid: ${result.errors.join(", ")}`);

// Once you've verified a batch of a seller's receipts with verifyReceiptFull:
const verifiedReceipts = allReceipts.filter(/* ...ran verifyReceiptFull, kept only .valid */);
const reputation = await scoreSeller(verifiedReceipts);
```

## Retries

A buyer pays, the connection drops before the response arrives, and the buyer asks again. With
the x402 `payment-identifier` extension the client sends an `id` and reuses it, and the seller
answers the retry from what it stored. The rules and limits are in [SPEC.md §10](./SPEC.md).

The client must resend the SAME signed payment payload with the SAME id. For an EIP-3009 `exact`
payment the authorization nonce stops a second transfer; a freshly signed payment can pay twice.

Seller:

```ts
import {
  attachReceiptExtension, canonicalDigest, createMemoryRetryStore, createReceiptMiddleware,
  retryFingerprint, sha256Hex, withRetry,
  RetryConflictError, RetryIdInvalidError, RetryIdRequiredError, RetryStoreFullError,
} from "x402-receipts";

const receipts = createReceiptMiddleware<{ body: string; settleResponse: Record<string, unknown> }>({
  ledgerPath: "./receipts.jsonl",
  sellerAgentId: "erc8004:8453:0xSellerAgent...",
  sellerPrivateKey: process.env.SELLER_PRIVATE_KEY as `0x${string}`,
});
const store = createMemoryRetryStore(); // publish store.retentionMs

app.get("/v1/signal", async (req, res) => {
  const paymentPayload = readPaymentPayload(req); // your code: the signed payload, decoded
  const url = `${req.protocol}://${req.get("host")}${req.originalUrl}`;
  try {
    const out = await withRetry(
      store,
      {
        id: paymentPayload.extensions?.["payment-identifier"]?.info?.id,
        payer: paymentPayload.payload.authorization.from, // EIP-3009 `exact`
        route: "GET /v1/signal",
        fingerprint: retryFingerprint({ method: req.method, url, paymentPayload }),
      },
      async () => {
        const { value, receipt } = await receipts.wrapWithReceipt(async () => {
          const settlement = await settleX402Payment(paymentPayload); // verify and settle; throw PaymentRejectedError on failure
          const body = JSON.stringify(computeResponseBody(req));
          return {
            payment: settlement.paymentInfo,
            request: { method: req.method, url_hash: sha256Hex(url), params_hash: canonicalDigest(req.query), ts: new Date().toISOString() },
            response: { status: 200, body_sha256: sha256Hex(body), content_type: "application/json", ts: new Date().toISOString(), latency_ms: settlement.latencyMs },
            value: { body, settleResponse: settlement.settleResponse },
          };
        });
        // The receipt goes in the payment response, so the body stays as it was hashed.
        const paymentResponse = receipt ? attachReceiptExtension(value.settleResponse, receipt) : value.settleResponse;
        return {
          status: 200,
          headers: {
            "content-type": "application/json",
            "payment-response": Buffer.from(JSON.stringify(paymentResponse)).toString("base64"),
          },
          body: value.body,
          receipt,
        };
      }
    );
    res.status(out.status).set(out.headers).send(out.body);
  } catch (err) {
    if (err instanceof RetryConflictError) return res.status(409).end();
    if (err instanceof RetryIdRequiredError || err instanceof RetryIdInvalidError) return res.status(400).end();
    if (err instanceof RetryStoreFullError) return res.status(503).end();
    if (err instanceof PaymentRejectedError) return res.status(402).end(); // your own error class
    throw err;
  }
});
```

Until `run` rejects it, an unverified request holds a slot, and in a full memory store it can
evict a paid answer. Limit concurrent requests. Checking the payload's signature locally before
`withRetry` refuses forged signatures, but a valid signature from an empty wallet still takes a
slot.

Buyer:

```ts
import {
  canonicalDigest, checkRetryReceipt, receiptFromExtensions, sha256Hex, verifyAuthorizationUsed, verifySettlement,
} from "x402-receipts";
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";

const attempt = async () => {
  // paymentHeader: the same signed payload, with the same id, on every attempt
  // A redirect would change which request you are buying, so refuse it.
  const res = await fetch(url, { headers: { "payment-signature": paymentHeader }, redirect: "error" });
  return { header: res.headers.get("payment-response"), body: new Uint8Array(await res.arrayBuffer()) };
};
const answer = await attempt().catch(attempt);
if (!answer.header) throw new Error("no payment response");
const asked = new URL(url);
const sent = asked.origin + asked.pathname + asked.search; // what fetch sends: no fragment
const receipt = receiptFromExtensions(JSON.parse(Buffer.from(answer.header, "base64").toString("utf8")).extensions);

const check = await checkRetryReceipt(receipt, {
  sellerAddress, // the address you meant to pay, known before this response
  body: answer.body,
  expected: {
    payer: authorization.from,
    payee: sellerAddress,
    asset: "USDC", // exactly as this seller writes `payment.asset`
    amount: authorization.value,
    chainId: 8453,
  },
  heldTxHashes, // transactions you already hold receipts for
  // Required for a buyer: the request you sent, not anything read from the receipt.
  expectedRequest: {
    method: "GET",
    url_hash: sha256Hex(sent),
    params_hash: canonicalDigest(Object.fromEntries(asked.searchParams)),
  },
});
if (!receipt || !check.ok || check.warnings) {
  throw new Error([...check.errors, ...(check.warnings ?? [])].join(", "));
}

const client = createPublicClient({ chain: base, transport: http() });
const used = await verifyAuthorizationUsed(client, {
  txHash: receipt.payment.tx_hash,
  token: usdcAddress,
  authorizer: authorization.from,
  nonce: authorization.nonce,
});
const settled = await verifySettlement(receipt);
if (!used.ok || !settled.settled) throw new Error([...used.errors, ...settled.errors].join(", "));
```

`expected.asset` is compared with `payment.asset` only. If this seller writes the token's
contract address there, pass that address. If it writes a symbol, a buyer who holds the contract
address has to make its own comparison with `payment.asset_address`, which may be absent.

`verifyAuthorizationUsed` is for EIP-3009 `exact` payments only, and `verifySettlement` covers
USDC on Base and Base Sepolia only. Nothing forces a seller to answer a retry, and a receipt may
be absent. The memory store is lost on a restart.

## Check the receipt is for YOUR request

A seller's signature can be valid on a receipt for a different request from the one you sent.
`checkRetryReceipt` compares the two only if you pass `expectedRequest`, so a buyer must pass it,
with all three fields. It works on a first answer as well as on a retry.

```ts
import { canonicalDigest, checkRetryReceipt, sha256Hex } from "x402-receipts";

// Build these from the request you sent, never from the receipt.
// Send it with fetch(url, { redirect: "error" }), so that url is what the seller was asked.
const asked = new URL(url);
const sent = asked.origin + asked.pathname + asked.search; // what fetch sends: no fragment
const expectedRequest = {
  method: "GET",
  url_hash: sha256Hex(sent),
  params_hash: canonicalDigest(Object.fromEntries(asked.searchParams)), // or your parsed JSON body
};
const check = await checkRetryReceipt(receipt, { sellerAddress, body, expected, expectedRequest });
if (!check.ok || check.warnings) {
  throw new Error([...check.errors, ...(check.warnings ?? [])].join(", "));
}
```

- Without all three fields `ok` can still be `true`. The result then has a `warnings` entry that
  says which part of the request was not compared.
- `url_hash` and `params_hash` follow the recipe in [SPEC.md §10.4](./SPEC.md#104-request-hashes),
  which is a recommendation. Use the recipe your seller publishes. Without one you cannot compare
  the hashes, and the request stays unchecked.
- `verifyReceipt` and `verifyReceiptFull` take no `expectedRequest`. After either one, compare
  `receipt.request.method`, `url_hash` and `params_hash` yourself.
- This compares what the seller signed with what you sent. It does not show that the response is
  a correct answer to it.

Known cases in which the code above refuses a genuine receipt:

- Repeated query names (`?a=1&a=2`), unless the seller's parser also keeps only the last value.
  Parse them as the seller does.
- Brackets (`?a[b]=1`), if the seller's parser nests them. Parse them as the seller does.
- Any query the seller's parser reads differently from `URLSearchParams`. With an Express 4 seller,
  for example: `?q=%E9` (not UTF-8), `?__proto__=x`, `?=x`, or more than 1,000 names.
- A proxy that makes the seller hash another scheme, host, path or query than the one you sent.

A seller can redirect you to another request. Use `redirect: "error"`, or first decide the new URL
is what you meant to buy.

## Status

- **M0/M1 (this package):** receipt schema, canonical serialization, EIP-712
  sign/verify, JSONL ledger, merkle batching, fail-open middleware hook. These run
  offline.
- **M2a (this package):** `verifySettlement` / `verifyReceiptFull` — on-chain settlement
  verification against a Base RPC node, and `scoreSeller` — distinct-payer-weighted
  reputation scoring. The settlement check is fully mockable via
  `VerifySettlementOptions.client` (see `src/settlement.ts`).
- **M2b (this package):** `registerSchema` / `anchorBatch` / `buildAnchorFromLedger`
  (`src/anchor.ts`) — anchors a batch's merkle root on-chain via EAS on Base. See
  "On-chain anchoring (EAS on Base)" above. Its chain access goes through an
  injectable `AnchorWalletClient`; no real network calls in the test suite.

The package makes network calls only when you call one of these:

- `verifySettlement` / `verifyReceiptFull`: read the chain through the `client` you pass, or else a
  Base or Base Sepolia RPC node (your `rpcUrl`, or the public endpoint).
- `verifyAuthorizationUsed`: reads the transaction receipt through the client you pass.
- `registerSchema` / `anchorBatch`: read from and write to Base through the anchor client you pass,
  or one built from `rpcUrl` and `privateKey`.
- `sendWebhook` / `sendTelegram` / `sendDiscord` / `sendSlack`: send an HTTP POST to the webhook
  you give, or to the Telegram Bot API.

## Development

```sh
npm install
npm run build       # tsc -> dist/
npm test            # vitest
npm run typecheck   # tsc --noEmit
```

## License

Apache-2.0. See [LICENSE](./LICENSE).
