# x402-receipts SPEC — v0.7.1

Normative specification for the receipt envelope, canonicalization, extension-response
placement, verification predicates, and the draft EAS batch-anchor schema. Written in
response to reviewer feedback on
[x402-foundation/x402#2833](https://github.com/x402-foundation/x402/issues/2833).

The keywords **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** are to be
interpreted as in RFC 2119.

## 0. Version delta

This document describes v0.7.1. The table records v0.3 to v0.5; v0.6.0, v0.7.0 and v0.7.1 follow it.

| | v0.3 (`baeffeb`) | v0.4 (`720b74d`–`c34ef8a`) | v0.5 |
|---|---|---|---|
| `payment_requirements_sha256` | added | unchanged | unchanged; canonicalization rules made explicit (§4) |
| `delivery.status` | added | unchanged | unchanged; predicates enumerated explicitly (§5). **v0.5.2:** §5 case table, and the block stated to be outside both signatures (text only; still true of `"0.3"` and legacy signatures) |
| `asset_address` | added | unchanged | unchanged |
| EIP-712 domain | versioned (`"0.3"`) | unchanged | unchanged in v0.5 (`"0.3"`; the domain versions the *signature*, not the schema, see §1). v0.6.0 adds `"0.6"` |
| canonicalization | ad hoc sorted-key JSON (`canonicalize`) | unchanged | formalized as RFC 8785 JCS (§1); `canonicalizeJCS`/`envelopeDigest` named aliases added, byte-identical output |
| receipt delivery to a verifier | undocumented / header examples in README | unchanged | `extensions["delivery-receipt"]` is now the canonical placement; bare header copies demoted to an explicitly documented projection (§2) |
| batch anchoring | EAS `ANCHOR_SCHEMA` implemented, undocumented as a portable spec | unchanged | drafted here as a Foundation-ownable batch-envelope schema (§6) |
| ERC-8183 | not addressed | not addressed | binding statement added (§7) |
| merkle inclusion proof | implemented (`merkle.ts`), untested against the spec thread | unchanged | documented as delivered (§8); no new code needed. **v0.5.1:** leaf envelope-state made normative (§8) and exercised end-to-end by vectors (§9) |
| conformance vectors | none | none | `vectors/` + `VECTORS.md` (§9). **v0.5.1:** tier-2 vectors added — countersigned+anchored PASS twin, non-payer countersig, leaf-absent-from-root. **v0.5.2:** three vectors for the delivery declaration (§5, §9) |
| per-action vs. batch anchoring | not addressed | not addressed | **v0.5.1:** stated as independent, composable strategies (§6.0) |
| attester neutrality | not addressed | not addressed | **v0.5.1:** every signing role is a party to the transaction; an anchor is an existence bound, never an independent finding (§6.2) |

`scheme` stays `"x402-receipts/v0"` in every version to date, including v0.5 — the schema
version lives in the EIP-712 signing domain (`domainForV06` for new signatures; `domainForV03`
and the legacy `domainFor` still verify) and the npm package version,
never in the `scheme` string, so a receipt's shape never has to be sniffed from a
string a verifier must special-case.

**v0.6.0.** A new EIP-712 domain (`"0.6"`) whose seller signature covers `delivery.status`
and the `goods` block (§3, §5). New signatures use it; `"0.3"` and `"0"` signatures still
verify. The envelope shape and `scheme` are unchanged. `envelopeDigest` changes only for
receipts with a `__proto__` key or with number-like keys that were previously out of RFC 8785
order.
Verifiers older than 0.6.0 reject `"0.6"` signatures.

**v0.7.0.** Adds retry support (§10). The signing domain stays `"0.6"` and nothing signed changes.
§2's header wording was corrected to match the x402 v2 HTTP transport; the placement rule
(`extensions["delivery-receipt"]` is authoritative) is unchanged.

**v0.7.1.** `checkRetryReceipt` adds a `warnings` entry when `expectedRequest` is absent or
incomplete (§10.3). Nothing signed changes and `ok` is decided as before.

## 1. Canonical envelope

The **canonical envelope** of a receipt is its full `Receipt` object (`receipt.ts`) —
every field, including `seller.sig`, `buyer.countersig`, and `anchor`. There is no
separate "core" envelope distinct from the signable subset (`receiptCore`, §3) and the
full envelope (`receiptDigest`): `receiptCore` is a *projection* of the envelope used for
building the EIP-712 typed-data message, not a different envelope.

**Canonicalization: RFC 8785 (JCS).** The canonical serialization of any envelope (or any
value derived from one, e.g. `PaymentRequirements`) is produced by `canonicalizeJCS`
(`receipt.ts`), a named alias of the pre-existing `canonicalize`. No third-party JCS
library is used or required. For this package's closed value domain — plain objects,
arrays, strings without lone surrogates (RFC 8785 requires an error for those; this package escapes them), booleans, `null`, and finite numbers (`-0` is written as `0`; everything else:
`undefined`, `NaN`, `±Infinity`, `Date`, `Map`, `Set`, functions, non-plain-prototype
objects — throws, see `sortKeys`) — the output of `canonicalize` **is** an RFC
8785-conformant serialization, because:

1. **Member ordering.** RFC 8785 §3.2.3 requires object members sorted by the UTF-16 code
   unit sequence of their names. JavaScript's default `Array.prototype.sort()` on strings
   performs exactly this comparison; `canonicalize` writes every object's members in this
   order at every nesting depth, number-like names included (`"10"` before `"2"`), rather
   than in `JSON.stringify`'s own property order (verified: `test/jcs.test.ts` "key ordering" cases, including a
   surrogate-pair vs. BMP-character ordering case where code-point order and code-unit
   order would disagree).
2. **Number serialization.** RFC 8785 §3.2.2.3 mandates the ECMAScript
   `Number::toString` algorithm. `JSON.stringify` already emits exactly this
   representation for every finite number (integers never carry a trailing `.0` or
   exponent below `1e21`; `1e2` and `100` serialize identically; see `test/jcs.test.ts`
   "number forms").
3. **String encoding.** RFC 8785 assumes the standard JSON string encoding (mandatory
   escapes for `"`, `\`, and control characters `< 0x20`; no additional escaping
   required); this is what `JSON.stringify` produces. Distinct Unicode *literal* vs.
   `\uXXXX`-*escaped* source for the same character canonicalize identically, because
   both parse to the same string value before serialization (`test/jcs.test.ts`
   "unicode" cases).
4. **No Unicode normalization.** Neither RFC 8785 nor this package normalizes strings
   (NFC/NFD/etc.) — two Unicode-equivalent-but-differently-composed strings are treated
   as **distinct** values and canonicalize to distinct JSON text
   (`test/jcs.test.ts` "NFC/NFD").

`sortKeys` writes `-0` as `0`, as RFC 8785 does. Its rejection of `NaN`, `±Infinity`, `Date`, `Map`/`Set`, and `undefined`
is a *stricter* subset than generic RFC 8785 (which must define behavior for every
IEEE-754 double an arbitrary JSON producer might emit) — this package's envelope schema
never needs those values, so rejecting them outright removes a whole class of
non-injective-serialization bugs (e.g. `NaN` turning into `null`, `undefined` being silently
dropped by `JSON.stringify`) rather than requiring a canonicalization rule for them.

**receiptDigest / envelopeDigest.** `receiptDigest(receipt) === envelopeDigest(receipt) ===
sha256hex(canonicalizeJCS(receipt))`. Both names resolve to the same function; `receiptDigest`
is the pre-existing name used as the merkle leaf value (`merkle.ts`, `anchor.ts`);
`envelopeDigest` is added because the #2833 thread and this document call it "the
canonical envelope digest." They MUST NOT be allowed to diverge — `envelopeDigest` is
defined in terms of `receiptDigest`, not reimplemented.

**hashPaymentRequirements** (`request.payment_requirements_sha256`, v0.3, unchanged in
v0.5) uses the same canonicalization: `hashPaymentRequirements(req) ===
sha256hex(canonicalizeJCS(req))`. A `PaymentRequirements` object canonicalizes and
digests identically regardless of key insertion order (`test/v03.test.ts`).

## 2. Extension-response placement

**Canonical placement (v0.5, item 1 on #2833).** A seller MUST make the receipt
available at `extensions["delivery-receipt"]` on the x402 v2 payment-response object.
`attachReceiptExtension(response, receipt)` (`extension.ts`) produces this placement
non-destructively (existing `extensions` entries from other extensions are preserved).
`receiptFromExtensions(extensions)` reads it back, returning `null` (never throwing) if
absent or malformed.

The key is `"delivery-receipt"` — **lowercase**, hyphenated, matching the x402 v2
extension-registry naming convention. `DELIVERY_RECEIPT_EXTENSION_KEY` is the single
source of truth for this string; no other spelling (`deliveryReceipt`, `Delivery-Receipt`,
etc.) is valid.

**Where that object travels.** The x402 v2 HTTP transport carries the payment-response object, base64-encoded, in the `PAYMENT-RESPONSE` header. A receipt at `extensions["delivery-receipt"]` inside that object is the canonical placement.

**A bare receipt in a header is a projection, never primary.** Pre-v0.5 README examples read the receipt JSON from an `x402-receipt` header of its own. That is retracted: a header MAY carry a bare copy, via the `@deprecated` `projectReceiptHeader(receipt)`, which MUST be byte-identical JSON to the extension value, only as a fallback for when the payment-response object cannot be read. A verifier:
- MUST treat `extensions["delivery-receipt"]` as authoritative whenever the payment-response object is available.
- MUST NOT treat a bare header copy as verified on its own if that object is also available and the two disagree; that disagreement MUST fail verification.
- MAY use the bare copy as the sole source only when that object is unavailable.

## 3. Signing

`seller.sig` and `buyer.countersig` are EIP-712 signatures. New signatures
(`signReceipt`, `countersignReceipt`) use the v0.6 domain.

**v0.6 domain:** `{ name: "x402-receipts", version: "0.6", chainId: payment.chain_id }`
(no `verifyingContract`, no `salt`).

**v0.6 types** (`primaryType` `ReceiptV06` for `seller.sig`, `CounterSignV06` for
`buyer.countersig`):

```
ReceiptV06(string scheme,string sellerAgentId,PaymentV03 payment,bytes32 paymentRequirementsHash,Request request,Response response,string deliveryStatus,bytes32 goodsHash)
PaymentV03(uint256 chainId,bytes32 txHash,string asset,string amount,address payer,address payee,string assetAddress)
Request(string method,bytes32 urlHash,bytes32 paramsHash,string ts)
Response(uint256 status,bytes32 bodySha256,string contentType,string ts,uint256 latencyMs)
CounterSignV06(ReceiptV06 receipt,bytes sellerSig)
```

- `sellerAgentId` is `seller.erc8004_agent_id`. The other fields of `PaymentV03`, `Request`
  and `Response` are the camel-case forms of the envelope fields. An absent `assetAddress`
  is `""`; an absent `paymentRequirementsHash` is 32 zero bytes.
- `deliveryStatus` is `delivery.status` when the `delivery` block is present, else `""`. A
  present block whose `status` is not a non-empty string cannot be signed, and does not
  verify, under v0.6. Only `status` is covered: any other key in `delivery` is not.
- `goodsHash` is the sha256 of `canonicalizeJCS(goods)` (§1) when the `goods` block is
  present, else 32 zero bytes.
- "Present" means the key exists and its value is not `null` (§5). A missing key and `null`
  therefore sign identically.
- `response.status` and `response.latency_ms` are signed by value; their JSON type is not fixed. `payment.chain_id` MUST be a JSON number; a string is left out of the signing domain.
- v0.6 requires `scheme`, `seller.erc8004_agent_id`, `payment.asset`, `payment.amount`,
  `payment.asset_address` (when the key is present), `request.method`, `request.ts`,
  `response.content_type`, `response.ts` and `delivery.status` (when the block is present) to
  be JSON strings, and rejects the receipt otherwise, both when signing and when verifying.

**What each domain covers.**

| domain | struct | covers |
|---|---|---|
| `"0.6"` | `ReceiptV06` | `scheme`, `sellerAgentId`, `payment` (incl. `asset_address`), `payment_requirements_sha256`, `request`, `response`, `delivery.status`, `goods` |
| `"0.3"` | `ReceiptV03` | the same without `delivery.status` and `goods` |
| `"0"` (legacy) | `Receipt` | `scheme`, `sellerAgentId`, `payment` without `asset_address`, `request` without `payment_requirements_sha256`, `response` |

0.3 and legacy signatures do not fix the JSON type of string fields; check types before use.

No domain covers `buyer` or `anchor`. `verifySellerSig`, `verifyBuyerCountersig` and
`getSellerSigDomain` (which returns `"0.6"`, `"0.3"`, `"0"` or `null`) try `"0.6"`, then
`"0.3"`, then `"0"`. `buyer.countersig` commits to the fields of the struct of the domain it
was signed under, plus `seller.sig`. When a signature verifies only under the legacy domain,
`payment.asset_address` and `request.payment_requirements_sha256` are not covered by it and
can be added or changed without invalidating it.

`signReceiptV03`/`countersignReceiptV03` and
`signReceiptLegacyV0`/`countersignReceiptLegacyV0` produce the older signatures.

## 4. `payment_requirements_sha256` canonicalization rules

- Computed over exactly `{ payTo, amount, asset, scheme, resource, timeout }`
  (`PaymentRequirements`, `receipt.ts`) — no other fields are included or permitted in
  the hashed object.
- Canonicalization is `canonicalizeJCS` (§1): the hash is insensitive to key order but
  sensitive to every value, including whitespace-insensitive string content changes and
  numeric-vs-string type of `amount`/`timeout` (a `PaymentRequirements.amount` typed as
  `string` and a same-valued number are NOT the same hash input — the field is typed
  `string` precisely to remove that ambiguity).
- `verifyReceipt({ paymentRequirements })` recomputes `hashPaymentRequirements` from the
  caller-supplied requirements and compares byte-for-byte against
  `request.payment_requirements_sha256`; a mismatch is a `valid: false` error. Absent on
  either side (no stored hash, or no `paymentRequirements` option), the check is skipped
  — additive, backward compatible with pre-v0.3 receipts.

## 5. Predicates (settlement truth vs. delivery truth)

Two independent questions, checked by two independent functions, and this document
enumerates every fail-closed condition normatively:

**Delivery declaration** (the "delivery truth" of this section's title) — "what does this
receipt, as presented, declare about delivery?" (`verifyReceipt`, `deliveryStatusOk`,
`verify.ts`). Neither function finds that a delivery happened. Whether `delivery` and `goods`
are signed depends on the signing domain (see "Which signatures cover the two blocks" below).

A block is **absent** when its key is missing from the receipt or its value is JSON `null`
(`Receipt` types both blocks as optional and nullable, and the reference verifier treats the
two spellings alike). They are still different envelopes with different `envelopeDigest`s
(§1). A `delivery` block that is present **declares** its `status`; a `goods` block that is
present is **attached**.

- `delivery` absent → no claim made either way; `deliveryStatusOk` returns `true`
  (legacy/no-claim, not "verified delivered").
- `delivery` present and `delivery.status === "delivered"` → `deliveryStatusOk` returns
  `true`.
- `delivery` present and `delivery.status ∈ {"failed", "partial"}` → `deliveryStatusOk`
  returns `false`.
- Goods/declaration consistency: `goods` attached AND a `delivery` declaration present AND
  its `status` not `"delivered"` → `verifyReceipt` MUST return `valid: false` (a goods claim
  paired with a declared non-delivery is a self-contradiction in the receipt).
- Goods binding: `goods` attached AND `goods.body_sha256 !== response.body_sha256` →
  `verifyReceipt` MUST return `valid: false`.

The complete set of cases. The last column is the consistency rule alone, with every other
check passing:

| `goods` | `delivery` | `deliveryStatusOk` returns | consistency rule fails `verifyReceipt` |
|---|---|---|---|
| absent | absent | `true` | no |
| absent | `"delivered"` | `true` | no |
| absent | `"failed"` | `false` | no |
| absent | `"partial"` | `false` | no |
| attached | absent | `true` | no |
| attached | `"delivered"` | `true` | no |
| attached | `"failed"` | `false` | **yes** |
| attached | `"partial"` | `false` | **yes** |

**`goods` attached with no `delivery` declaration is valid.** A verifier MUST NOT fail it
under the consistency rule. It makes no claim either way: `delivery` is an additive field
(v0.3), and a receipt that carries `goods` without it, including one issued before the field
existed, states nothing for the rule to contradict. A `goods` block does not imply
`"delivered"`: it binds the receipt to specific response bytes and asserts no delivery
status (vector `valid-goods-no-declaration`).

**What `valid: true` means.** The receipt passed the checks `verifyReceipt` ran: scheme and
required blocks present; payer and payee differ (unless the caller disables that check);
`seller.sig` verifies for the expected signer over the fields its domain covers (§3);
`buyer.countersig`, if present, verifies for the expected buyer; neither goods rule above
failed; and no caller-supplied check (including `requireSignedDelivery`) failed. It does not mean the receipt is consistent in
any other respect: `verifyReceipt` does not compare `delivery` with `response.status`, and
does not check `goods.bytes`, `goods.preview` or `anchor`. It is **not** evidence that
delivery succeeded. `valid: true` with
`deliveryStatusOk: false` is a legitimate outcome: a receipt that declares a failed
delivery and has no `goods` attached (vector `valid-declared-failed-no-goods`).

**Which signatures cover the two blocks.** Under a v0.6 `seller.sig`, `delivery.status` and
the whole `goods` block are covered by it, and by `buyer.countersig` through it (the
countersignature commits to `seller.sig`). Changing the status, changing any `goods` field,
or adding or removing either block makes the seller signature fail. `verifyReceipt` then
returns `deliverySigned: true` only if that signature verified.

Under a v0.3 or legacy v0 `seller.sig`, neither block is covered by `seller.sig` or by a
countersignature of the same domain. So `valid: true` is then neither evidence that delivery
succeeded nor evidence that the seller declared anything about delivery. A party relaying the
receipt can add, alter or remove either block without invalidating a signature. The
consistency rule checks only that those two blocks, as presented, do not contradict each
other: removing the `delivery` block sidesteps it, and so does rewriting its `status` to
`"delivered"` (vector `valid-delivery-rewritten-after-signing`). A buyer may countersign such
a receipt under v0.6; that covers the two blocks as the buyer saw them and does not make them
the seller's statement (`deliverySigned` stays `false`).

**A signed "delivered" is the seller's signed claim, not evidence that the buyer received
anything.** A v0.6 buyer countersignature over a v0.6 seller signature puts both parties on
the same delivery statement; both are still parties to the transaction (§6.2).

What every domain holds: `seller.sig` covers `response.body_sha256`, and `verifyReceipt`
requires an attached `goods.body_sha256` to equal it, so a `goods` block cannot point the
receipt at different response bytes and still pass. Whether the bytes a consumer holds are
those bytes is checked separately (`expectedBodySha256`, `verifyGoodsAgainstBody`).
`goods.description` and `goods.summary` remain seller claims, signed or not.

**Consumer rule.** To rely on an affirmative delivery claim by the seller, a consumer:

- MUST check that `valid` is `true`, and that `delivery` is present with `status`
  `"delivered"`. `valid` alone is not enough, and neither is `deliveryStatusOk` alone, which
  returns `true` on an absent declaration.
- MUST rely on the declaration as signed by the seller only when `deliverySigned` is `true`
  (or `requireSignedDelivery: true` is set), with `sellerAddress` the seller's own address.
  A `delivery` declaration MUST NOT be treated as the seller's claim on the strength of a
  v0.3 or legacy v0 `seller.sig`, or of any `buyer.countersig`.
- When `deliverySigned` is `false`, MUST obtain the receipt, or its `envelopeDigest`, from a
  source it trusts for that purpose, for example directly from the seller over an
  authenticated channel; holding a digest, it MUST check that the presented receipt matches
  it, at the same envelope state.

`envelopeDigest` covers the full envelope, `delivery` and `goods` included (§1), so a change
to either block after a trusted digest was taken is detectable. The digest has to be of the
same envelope state: one taken before the buyer countersigned, or before the `anchor` block
was added, does not match afterwards (compare like with like, as §8 does with
`anchor: null`). A batch anchor (§6) can
supply such a digest as a merkle leaf: recompute the leaf with `anchor: null` (§8) and check
inclusion against a root read from the on-chain attestation itself, not from the receipt's
`anchor` block, which is unsigned. Pass that root to `verifyAnchored` as bare hex,
without the `0x` prefix. `verifyAnchored` takes the root as given and checks
neither where it came from nor who attested it. A match shows only the existence bound of
§6.2: a receipt with these exact fields, both blocks included, existed no later than that
block. It does not show that the declaration is true, that this was the only version, or
that the seller wrote it unless the consumer has itself established that the seller made
that attestation. Even a declaration obtained from the seller is a claim by a party to the
transaction, not an independent finding (§6.2).

**Settlement truth** — "did the claimed payment actually happen on-chain, to the claimed
parties, for the claimed amount and asset?" (`verifySettlement`, `settlement.ts`). ALL of
the following fail closed (`settled: false`):

- Unrecognized `chain_id` (no default RPC route and no injected client).
- The RPC's own `eth_chainId` disagrees with `payment.chain_id` (never trusts a
  caller-configured chain id).
- The transaction is not found, or its receipt is not found.
- The transaction's on-chain `status !== "success"` (reverted).
- Confirmations cannot be determined (`getBlockNumber` throws) — unknown confirmations
  are never treated as sufficient.
- Confirmations `< minConfirmations` (default 2).
- `payment.asset_address` is present but does not resolve to a recognized contract for
  the claimed chain (allowlist-only; an arbitrary `0x...` address is never accepted on
  the theory that "it's an address" is not evidence of a non-freely-mintable asset).
- `payment.asset` is a native-asset symbol (`ETH`/`NATIVE`) — native settlement is not
  supported (fails closed rather than silently skipping the check).
- `payment.asset` does not resolve to a recognized ERC-20 contract for the claimed chain.
- No `Transfer` log for the resolved contract exists in the transaction's receipt.
- No `Transfer` log's `(from, to, value)` exactly matches
  `(payment.payer, payment.payee, payment.amount)` (address comparison
  case-insensitive per `sameAddress`; amount comparison is exact string equality of the
  decimal value) — **this is the predicate that fails
  `neg-settled-to-expected-solver-mismatch`** (§9): funds moved, but not to the receipt's
  claimed payee.

`verifyReceiptFull.valid` is `true` **only** when both the receipt check (`verifyReceipt`)
AND the settlement check (`verifySettlement`) pass. Of the `delivery` declaration,
`verifyReceipt` checks exactly one condition, the contradiction above: `goods` attached, a
declaration present, and its `status` not `"delivered"`. `verifyReceiptFull` adds settlement
and no further delivery gate; neither function calls `deliveryStatusOk`. Neither predicate is
a substitute for the other: a receipt can be well-formed, correctly signed, and declare
`delivery.status: "delivered"` while its settlement never happened
(`neg-delivered-not-settled`), and a payment can have genuinely settled while the receipt
declares the delivery failed (`neg-funded-not-delivered`, which has `goods` attached and so
also fails `verifyReceipt`; `valid-declared-failed-no-goods`, which has none and passes
both).

## 6. EAS batch-envelope schema (draft, Foundation-ownable)

### 6.0 Per-action and batch anchoring are independent, composable strategies

This section specifies **batch** anchoring: a merkle root over many receipts'
`receiptDigest`/`envelopeDigest` leaves, committed in one EAS attestation. A **per-action**
anchor — one commitment per action, e.g. the permissionless CREATE2 action registry
proposed as `A1_ANCHOR` on #2833 — commits a single action at a time, at a different layer.

The two are **independent and composable, not sequential alternatives, and neither
supersedes the other.** A seller **MAY** use per-action anchoring only, batch anchoring
only, both, or neither; nothing in this document **SHOULD** be read as requiring a seller
to graduate from one to the other, and an implementer **MUST NOT** read either as the only
available option. Where both are used, they commit to the same value — the receipt's
`envelopeDigest` (§1) is the per-action anchor's committed digest *and* the batch's merkle
leaf — so a receipt anchored both ways carries two independent existence bounds over one
canonical digest, and a verifier **MAY** accept either.

They differ in what they cost and what they buy, which is why the choice is a deployment
decision rather than a spec-level one:

| | per-action anchor (e.g. `A1_ANCHOR`) | batch anchor (§6, this document) |
|---|---|---|
| granularity | one action | one root over N receipts |
| on-chain cost | per action | amortized across the batch |
| latency to anchored state | immediate, at delivery time | deferred to the batch's close |
| inclusion evidence | the anchor itself names the action | merkle inclusion proof (§8) |
| verifier needs | the anchoring transaction | the anchoring attestation + a proof + the leaf |

### 6.1 The schema

This package anchors batches of receipts to Base via EAS (Ethereum Attestation Service)
rather than a bespoke contract or ERC-8004 self-anchoring (ERC-8004 explicitly forbids an
agent self-anchoring its own reputation data; EAS is a neutral, already-deployed OP-stack
predeploy). `ANCHOR_SCHEMA` (`anchor.ts`, already registered and live on Base mainnet —
see README "On-chain anchoring") is:

```
uint256 agentId,bytes32 merkleRoot,uint64 receiptCount,uint64 periodStart,uint64 periodEnd,string receiptsURI
```

| field | type | meaning |
|---|---|---|
| `agentId` | `uint256` | the anchoring seller's ERC-8004 agent id |
| `merkleRoot` | `bytes32` | RFC-6962 merkle root (`merkle.ts`) over `receiptDigest`/`envelopeDigest` leaves — the vendor payload schema (the full `Receipt` envelope, §1) lives entirely *under* the leaves; the anchor itself commits only to the root |
| `receiptCount` | `uint64` | number of leaves in this batch |
| `periodStart` / `periodEnd` | `uint64` | unix seconds, min/max `response.ts` across the batch |
| `receiptsURI` | `string` | where the full batch (not just the root) can be fetched to verify against |
| *(EAS request-level, not schema data)* `refUID` | `bytes32` | chains this anchor to the agent's previous anchor via EAS's native `refUID` field — walkable without an off-chain index |

**Proposed v0.5 draft addition (not yet registered — registering it would mint a new,
distinct `schemaUID`, changing the on-chain schema is itself a deployment decision out of
scope for this PR):** a `receiptsHash` (`bytes32`, sha256 of the byte-exact blob at
`receiptsURI`) field alongside `receiptsURI`, closing the gap where `receiptsURI` today
names a location but does not itself commit to the bytes found there — `merkleRoot`
already commits to every individual receipt's content, but nothing currently commits to
"the blob at this URI is the same blob whose leaves built this root" other than
recomputing the merkle tree from the fetched blob. This is a **draft proposal**, not
shipped in this release: `ANCHOR_SCHEMA` above remains the schema this package actually
anchors against.

**Why this is Foundation-ownable, not vendor-specific:** every leaf is a generic
`envelopeDigest` — a vendor's `goods`/`delivery`/domain-specific payload lives entirely
inside the leaf's `Receipt` object, never in the anchor schema itself. Any x402 seller
using any vendor payload schema can anchor batches under this same 6(+1)-field envelope;
the Foundation (or any neutral registry) can own and standardize this schema without
needing to standardize what any individual vendor puts inside a receipt.

### 6.2 A neutral venue is not a neutral attester

EAS is a neutral **venue**: it is a public predeploy that neither this package nor any
seller controls, so a commitment made there cannot later be back-dated or silently
rewritten. That property is about the venue, and it is the only property the
venue provides.

The **attester** is not neutral. Under §6.1 the seller anchors batches of its own receipts
under its own `agentId`, with its own wallet, and chooses which leaves go in. This holds
for every signing role in the scheme, and the general statement is broader than any
single-address check:

> **Every signing role in a receipt is held by a party to the transaction.** `seller.sig`
> is the payee's. `buyer.countersig` is the payer's. The batch attestation is the
> anchoring seller's. No role in this specification is occupied by a disinterested third
> party, and no combination of these signatures constitutes an independent finding about
> the transaction.

Consequently, an evaluator:

- **MUST NOT** treat an anchor as an attestation *that the anchored receipts are true.*
  A merkle root commits to bytes; it says nothing about whether those bytes describe
  anything that happened. A seller can anchor a batch of entirely fabricated receipts and
  the anchor will be as valid as any other.
- **MUST NOT** count an anchor as an independent corroborating signal alongside the
  seller's signature. It is the same party asserting the same thing at a second layer.
- **MAY** rely on an anchor for exactly one thing: an **existence and ordering bound** —
  *this digest existed no later than this block's timestamp, and is committed in an order
  that cannot be rewritten after the fact.* That bound is sound precisely because block
  time is not the attester's to move: a seller cannot back-date a receipt into an earlier
  anchor, nor remove a leaf from a root already published.
- **MUST** obtain any independent finding from a source outside the receipt's signing
  roles — for settlement truth, the chain itself (§5, `verifySettlement`); for
  counterparty independence, an external funding-source/age signal this package does not
  provide.

ERC-8004's bar on an agent self-anchoring its own reputation data is satisfied at the
venue level (the registry is not ours) and **not** at the attester level (the data is
ours, about us). §6.1's citation of that rule justifies the choice of EAS over a bespoke
contract; it does not, and is not claimed to, make the seller a neutral attester.

## 7. ERC-8183 binding statement

Where an implementation binds an ERC-8183 attestation to an x402 settlement:
`attestationHash` (the ERC-8183 attestation's committed hash) MUST equal
`receiptDigest`/`envelopeDigest` computed over the receipt's canonicalized envelope (§1)
— i.e. the same sha256-over-JCS digest already used as the merkle leaf (§6) and produced
by signing (§3). Because the envelope's `payment` block includes `tx_hash` (settlement
proof) and the `request`/`response` blocks include `url_hash`/`params_hash`/`body_sha256`
(request/response hashes), and `seller.sig` is an EIP-712 signature over
`payment`+`payment_requirements_sha256`+`request`+`response` (and, under v0.6,
`delivery.status`+`goods`; §3, the "payee sig" ERC-8183 asks for), `attestationHash = envelopeDigest(receipt)` transitively commits to all four
things ERC-8183 binding requires in one value: settlement proof, request hash, response
hash, and payee signature — without ERC-8183 needing to model any of them itself. An
ERC-8183 consumer that has `attestationHash` and later obtains the full `Receipt` can
verify the binding with a single equality check (`attestationHash ===
envelopeDigest(receipt)`) before running `verifyReceipt`/`verifySettlement` against it.

## 8. Merkle inclusion verification

**Already implemented, no new code required for v0.5.** `verifyInclusion(leafData,
proof, expectedRoot)` (`merkle.ts`) lets a single receipt verify against a committed
batch anchor's root without refetching every other receipt in the batch: it recomputes
`hashLeaf(leafData)` (RFC-6962 `sha256(0x00 || data)`, domain-separated from internal
nodes so an internal node's preimage can never be replayed as a leaf) and folds the
sibling-path `proof` upward with `hashNode` (`sha256(0x01 || left || right)`), checking
the result equals `expectedRoot`. `getProof(tree, leafIndex)` produces that sibling path
for any leaf in a tree built by `buildMerkleTree`. `verifyAnchored(receipt, proof,
expectedRoot)` (`verify.ts`) is the receipt-level convenience wrapper:
`leaf = receiptDigest(receipt)` (the same digest as §1/§6), then `verifyInclusion`.
Already exercised for even/odd leaf counts, tampered proofs, wrong roots, and
forged-leaf/forged-proof substitution attempts (`test/merkle.test.ts`), and as of v0.5.1
end-to-end at the vector level against a populated `anchor` block, in both the included
and the absent-leaf case (§9).

**Which envelope state is the leaf (normative).** The merkle leaf for a receipt is
`envelopeDigest` computed over that receipt in its **pre-anchor state** — every field as
signed and (if applicable) countersigned, with `anchor: null`. This is forced, not
stylistic: `anchor.batch_merkle_root` is derived from the leaves, so a leaf computed over
an envelope that already contained the anchor block would be self-referential and
underivable. A verifier holding a receipt with a populated `anchor` therefore **MUST**
recompute the leaf over the envelope with `anchor` set to `null` before calling
`verifyInclusion`/`verifyAnchored`; passing the anchored envelope directly yields a
different digest and fails inclusion. `verifyAnchored` takes the receipt as given and does
not strip `anchor` itself — the caller owns that step
(`test/vectors.test.ts`'s `preAnchor` helper is the reference two-liner).

## 9. Conformance vectors

`vectors/` + `vectors/VECTORS.md`: fifteen vectors across two trust tiers: two PASS vectors;
five negative vectors, each pinned to the single named predicate it must fail on; three
`valid-` vectors (v0.5.2) that pin what `valid: true` does not establish; and five `v06-`
vectors (v0.6.0). The first ten are signed under v0.3.

**Tier 1 — seller signature + settlement + delivery (v0.5).** One PASS vector
(settlement truth holds and the receipt declares `"delivered"`, built from a real settled
Base mainnet USDC transaction independently re-confirmed against a public RPC) and three
negatives
(`neg-funded-not-delivered`, `neg-delivered-not-settled`,
`neg-settled-to-expected-solver-mismatch`), each pinned to a §5 predicate.

**Delivery declaration (v0.5.2, §5).** Three vectors that pass both `verifyReceipt` and
`verifyReceiptFull`: `valid-goods-no-declaration` (`goods` attached, no `delivery`
block), `valid-declared-failed-no-goods` (declares `"failed"`, no `goods`), and
`valid-delivery-rewritten-after-signing` (the second one's `delivery` rewritten to
`"delivered"` under the same `seller.sig`, with a different `envelopeDigest`).

**Signed delivery (v0.6.0, §3, §5).** `v06-signed-delivered` and
`v06-signed-failed-no-goods` are valid with `deliverySigned: true`;
`v06-neg-status-rewritten`, `v06-neg-delivery-stripped` and `v06-neg-goods-swapped` are
altered after signing and fail the seller signature.

**Tier 2 — buyer countersignature + anchor inclusion (v0.5.1).** Every tier-1 vector
carries `buyer.countersig: null` and `anchor: null`, so a tier-1 PASS asserts the
seller-signature tier and nothing above it. Tier 2 makes that boundary deliberate rather
than an omission: `pass-countersigned-anchored` is the tier-1 PASS twin with
`buyer.countersig` and `anchor` actually populated (real `countersignReceiptV03` output; real
`buildMerkleTree`/`getProof` root and proof over real envelope digests — the anchor's
`base_tx` is synthetic and labeled as such, since posting an EAS attestation is a funded
on-chain write, and per §6.2 the anchor is an existence bound either way).
`neg-countersig-not-payer` carries a real, well-formed countersignature produced by a key
that is not `payment.payer` — it must fail closed against the expected buyer address and
against the default. `neg-leaf-not-in-anchored-root` is signed, countersigned and settled,
but its leaf is absent from the batch its `anchor` names, while the supplied proof is a
genuine proof for the leaf that does occupy that index — isolating the inclusion predicate
(§8) from proof malformation.

Every vector's `envelopeDigest` is
recorded in `VECTORS.md`'s digest table and re-asserted by `test/vectors.test.ts` on
every test run — a canonicalization regression fails that suite even if every predicate
still happens to evaluate correctly.

## 10. Retries

A buyer pays, the payment settles, the connection drops before the buyer has the response, and
the buyer asks again. This section uses the x402 `payment-identifier` extension: the client
sends an `id` and reuses it on retries. For one payer and route, the same `id` with the same
request gets the stored response and the same `id` with a different request is a 409. The same
`id` on another route or from another payer is processed as a new request, not a 409.
`required: true` with no `id` is a 400. An `id` is 16 to 128 letters, digits, hyphens or underscores. Nothing in this section is signed.

### 10.1 Client rule

On a retry, resend the SAME signed payment payload with the SAME `id`. For an EIP-3009 `exact`
payment the authorization nonce stops a second transfer; a freshly signed payment can pay twice.
A client library that signs a new payment for every request does not follow this rule by itself.

### 10.2 Seller rule

Reserve the id before settling, scoped to payer and route, with a fingerprint that includes query
and body. Store the exact response and receipt, and publish how long you keep them, which should
be well beyond the authorization's expiry. On a retry the seller returns the stored bytes, receipt
included, without calling the receipt middleware again.

`withRetry(store, { id, payer, route, fingerprint, required }, run)` does this, where `run`
settles the payment, builds the response and returns `{ status, headers, body, receipt }`:

- The key is `{ id, payer, route }`; `payer` is compared case-insensitively. The same `id` on
  another route or from another payer is a new key: it is processed as a new request, not a 409.
- `retryFingerprint` is `sha256hex(canonicalizeJCS({ method, url, body_sha256,
  payment_payload_sha256 }))`: the method upper-cased, the full URL with its query, the sha256 of
  the request body (of the empty string when there is none), and
  `sha256hex(canonicalizeJCS(paymentPayload))`. Pass the payment payload in one form every time:
  the decoded object and its encoded string give different fingerprints.
- A new key is reserved before `run` is called, and what `run` returns is stored.
- The same key and fingerprint returns the stored status, headers, body bytes and receipt with
  `replayed: true`, without calling `run`. While the first call is still running, later calls wait
  for it; if it fails, they get the same error.
- The same key with a different fingerprint throws `RetryConflictError` without calling `run`.
- If `run` throws, the key is released and a later retry runs again. A returned result is stored
  whatever its status, so `run` should throw for anything a retry should do again.
- Without an `id`, `run` is called and nothing is stored, unless `required` is set
  (`RetryIdRequiredError`). A malformed `id` throws `RetryIdInvalidError`.
- `createMemoryRetryStore` keeps a completed entry for `retentionMs` (default 24 hours) from
  completion and holds at most `maxEntries` (default 10,000). When full it evicts the oldest
  completed entry, never one in flight; when every entry is in flight it throws
  `RetryStoreFullError` and `run` is not called. A seller can implement `RetryStore` over its own
  database; `reserve` has to be atomic. If a store's `complete` rejects, `withRetry` passes the
  error on and does not call `release`.

This package does not verify the payment before reserving. `run` must verify it, and throw if it
is not good. A facilitator may reject an authorization that has already been used, so call
`withRetry` before asking one to verify. The fingerprint covers the signed payload, so knowing the
`id` alone does not fetch a stored response. It is not authentication: an EIP-3009 authorization
and its signature can be read from the settling transaction, so use a random `id`.

**Where the receipt goes.** The seller takes `response.body_sha256` over the body before any
receipt is attached, and the buyer needs those same bytes. A receipt placed at
`extensions["delivery-receipt"]` on the payment-response object that is sent in the
`PAYMENT-RESPONSE` header leaves the body as hashed. A seller that puts the receipt inside the
body has to publish how a buyer recovers the hashed bytes. `wrapWithReceipt` returns the receipt
the middleware recorded.

### 10.3 Buyer rule

The buyer resends the same signed payload, then checks the seller's known address, status and
delivery, the body hash as taken before the receipt was attached, its own payment terms, that
the receipt's `method`, `url_hash` and `params_hash` are those of the request it sent, and that
the transaction used its own authorization. Request hashes can be compared only if the seller
publishes how it builds them; otherwise the request is unchecked.

- `checkRetryReceipt(receipt, options)` is offline. It runs `verifyReceipt` with the required
  `sellerAddress`; compares the body hash and the expected `payer`, `payee`, `asset` (with
  `payment.asset`, not `asset_address`), `amount` and `chainId`; unless `requireDelivered` is
  `false`, requires a signed `"delivered"` and a 2xx `response.status`; rejects a `tx_hash` listed
  in `heldTxHashes`; and compares the fields of `expectedRequest` that are given. When any of
  `method`, `url_hash` or `params_hash` is not given, the result has a `warnings` entry naming
  them; `ok` does not change. A buyer SHOULD give all three and treat that warning as a failure.
  It does not look at the chain.
- `verifyAuthorizationUsed(client, { txHash, token, authorizer, nonce })` requires a successful
  transaction with an `AuthorizationUsed(authorizer, nonce)` log emitted by `token`. It applies to
  EIP-3009 `exact` payments only. It does not check the chain id, the confirmations or the amount
  transferred; `verifySettlement` does. Take `txHash` from the receipt and the other three from the
  buyer's own signed authorization.

### 10.4 Request hashes

The receipt format does not fix how `url_hash` and `params_hash` are built, so a seller must
publish its own recipe. The recommended one:

- `url_hash`: sha256hex of the full URL the client requested (scheme, host, path and query string
  as sent, no fragment). A server behind a proxy has to rebuild that URL.
- `params_hash`: `sha256hex(canonicalizeJCS(params))`, the exported `canonicalDigest`. `params` is
  the parsed JSON request body when there is one, otherwise the query parameters as an object, and
  `{}` when there are none. How repeated names or brackets in a query become an object depends on
  the parser, so publish that too.

### 10.5 Two receipts for one transaction

If two receipts verify for the same seller address and name the same transaction, that
transaction holds only one matching transfer, and their request hashes or `response.body_sha256`
differ as bytes, the seller signed two different answers for one payment. That shows two signed
statements, not bad faith.

### 10.6 Limits

- Nothing forces a seller to answer a retry.
- `verifySettlement` cannot tell two equal payments by one buyer apart, and covers USDC on Base
  and Base Sepolia only.
- The `AuthorizationUsed` check is for EIP-3009 `exact` payments. Other payment methods (Permit2,
  ERC-7710, `upto`) need their own check, and none is shipped.
- The memory store is lost on a restart and is not shared between processes.
- A crash between settlement and storing leaves a paid request with no stored answer. So does a
  `run` that throws after settling: the key is released and the retry calls `run` again.
- After `retentionMs` a retry is processed as new. A full memory store evicts completed entries
  sooner, and a retry of an evicted one is also processed as new.
- `maxEntries` bounds the number of stored answers, not their size.
- A receipt may be absent (receipts are fail-open); the replay then carries none, and
  `checkRetryReceipt` does not pass.
- Until `run` rejects it, an unverified request holds a slot, and in a full memory store it can
  evict a paid answer. Limit concurrent requests. Checking the payload's signature locally before
  `withRetry` refuses forged signatures, but a valid signature from an empty wallet still takes a
  slot.
- `run` must finish: until it does, every retry of that key waits. That includes a `run` that
  calls `withRetry` with its own key.

