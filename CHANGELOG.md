# Changelog

## 0.7.1

Response to an outside report: the README's buyer example did not pass `expectedRequest`, so a
validly signed receipt for a different request passed its checks. Nothing signed changes.

- **Two README buyer examples**, the Coinbase CDP SDK one and the one under "Retries", now compare
  the receipt's request with the request the buyer sent, as `fetch` sends it, and stop if it
  differs. The "Verify a receipt" and "Verify settlement and score a seller" examples do not
  compare the request. Both that compare now fetch with `redirect: "error"`.
- **New README section**, "Check the receipt is for YOUR request", with known cases in which a
  genuine receipt is still refused.
- **`checkRetryReceipt`** adds `warnings` to its result when `expectedRequest` is absent or lacks
  `method`, `url_hash` or `params_hash`. `ok` and `errors` are decided as before. Code that
  compares the whole result object exactly will see the new field in that case.
- **Corrected the README's network statements**, which said the package made no network calls, or
  only one, and now lists the functions that make them.
- **SPEC.md §10.3** states the request comparison and the warning.

## 0.7.0

Retry support for a buyer that paid and lost the response. Nothing signed changes: the signing
domain stays `"0.6"`, and the vector files are byte-identical.

- **Seller:** `withRetry`, `createMemoryRetryStore` (and the `RetryStore` interface),
  `retryFingerprint`, `isValidPaymentIdentifier`, built around the x402 `payment-identifier`
  extension, with `RetryConflictError`, `RetryIdRequiredError`, `RetryIdInvalidError` and
  `RetryStoreFullError`.
- **Middleware:** `wrapWithReceipt` returns `{ value, receipt }`; `wrap` behaves as before.
- **Buyer:** `checkRetryReceipt` and `verifyAuthorizationUsed` (EIP-3009 `exact` payments only).
- **SPEC.md §10** states the client, seller and buyer rules, a recommended `url_hash` /
  `params_hash` recipe, and the limits.
- **README examples** now follow that recipe, and the SDK integration example reads the receipt from
  the payment response so the body is hashed as received.
- **SPEC.md §2's header wording was corrected** to match the x402 v2 HTTP transport; the
  placement rule (`extensions["delivery-receipt"]` is authoritative) is unchanged.

## 0.6.0

The seller signature now covers the delivery declaration and the goods block.

**Upgrade verifiers first:** verifiers older than 0.6.0 reject 0.6 signatures.
`signReceiptV03` and `countersignReceiptV03` keep the previous format.

- **New EIP-712 domain `"0.6"`.** Its struct is the 0.3 one plus `deliveryStatus` and
  `goodsHash` (sha256 of the canonical `goods` block). `signReceipt`, `countersignReceipt`
  and the middleware sign under it. Under it, changing the status or any goods field, or
  adding or removing either block, breaks the seller signature. A signed `"delivered"` is
  still only the seller's claim.
- **Old receipts keep verifying.** 0.3 and legacy v0 signatures are accepted as before; they
  do not cover `delivery` or `goods`.
- **`signReceipt` and `countersignReceipt` now throw** on a delivery block without a non-empty
  string status, on goods that cannot be canonicalized, and on non-string values in signed
  string fields. A seller whose code passes the amount (or another signed string field) as a
  non-string now gets no receipt recorded — the middleware still returns the response and
  calls `onError`.
- **Canonicalizer fix:** an own `__proto__` key was silently left out of the canonical form, and
  so out of every digest. It is now kept and hashed.
- **Key order fix:** number-like keys were written in numeric order (`"2"` before `"10"`).
  They now follow RFC 8785 (`"10"` before `"2"`).
- **The envelope shape is unchanged**: no new receipt field. `envelopeDigest` changes only for
  receipts with a `__proto__` key or with number-like keys that were previously out of RFC 8785
  order. An anchor made before 0.6.0 over such a receipt no longer matches; recompute its leaf
  with the earlier version.
- **Added** `signReceiptV03`, `countersignReceiptV03`, `getSellerSigDomain`, the
  `sellerSigDomain` and `deliverySigned` result fields, and the `requireSignedDelivery`
  verify option (default off).
- **Five new vectors** (`v06-*`); the ten earlier vector files are byte-identical.

## 0.5.3

Wording only — **no code, spec, or vector change.**

- **The README and the package description no longer describe the receipt as proof of
  delivery.** The `delivery` and `goods` blocks are unsigned: neither is covered by
  `seller.sig` or `buyer.countersig` (see SPEC.md §5).
- **Removed an out-of-date line** and its link from the README.

## 0.5.2

Response to a private interoperability report. **Docs and conformance vectors only — no
behavior change to any shipped function**, and the seven earlier vectors are byte-identical
(those files are unmodified).

- **SPEC.md §5 previously did not say that the `delivery` block is outside the signatures.
  It now does.** Neither `delivery` nor `goods` is covered by `seller.sig` or
  `buyer.countersig`, so `valid: true` is neither evidence that delivery succeeded nor
  evidence that the seller declared anything about delivery.
- **SPEC.md §5 goods rule restated** with a case table: the consistency rule fails `verifyReceipt` only when
  `goods` is attached AND a `delivery` declaration is present AND its status is not
  `"delivered"`. `goods` with no declaration is valid. Adds the consumer rule for relying on
  an affirmative delivery claim, and states which delivery condition `verifyReceiptFull`
  inherits.
- **README** brought in line ("Trust model", the `delivery` and `buyer.countersig` notes,
  the quick-start comment).
- **SPEC.md §3** now says what `buyer.countersig` commits to, and that a signature which
  verifies only under the legacy v0 domain does not cover `payment.asset_address` or
  `request.payment_requirements_sha256`. §5 lists what `valid: true` checks and does not
  check, and notes that digests compare only at the same envelope state and that
  `verifyAnchored` takes a root without `0x`.
- **Corrected statements** that claimed more than the code does: an anchor "cannot be
  withdrawn" (the attestation is revocable; SPEC.md §6.2 and README); every alert line
  tracing to a signed field (some text is caller-supplied); a receipt alone proving
  settlement; delivered bytes staying authenticated (only the response hash is signed);
  the payment-requirements binding (v0.3-domain signatures only). The quick-start error
  string now reads `bad receipt`.
- **VECTORS.md** says how to read the earlier vectors' description texts, and that the 502
  response in `valid-declared-failed-no-goods` is synthetic.
- **Three new vectors** (ten in total): `valid-goods-no-declaration`,
  `valid-declared-failed-no-goods`, `valid-delivery-rewritten-after-signing`.

## 0.5.1

Response to two follow-up reviews on
[x402-foundation/x402#2833](https://github.com/x402-foundation/x402/issues/2833).
**Docs and conformance vectors only — no behavior change to any shipped function**, and
the four v0.5 vectors' digests are byte-identical (the generator is deterministic; those
files are unmodified).

**[@giskard09](https://github.com/giskard09)** — pointed out that §6's batch anchoring
(merkle root over many receipts, via EAS) and per-action anchoring (`A1_ANCHOR`'s
permissionless CREATE2 registry, one action at a time) are different layers, and that
reading them as sequential alternatives would lead a future implementer to pick one
assuming it was the only option. Changed:

- **SPEC.md §6.0 (new)** states normatively that the two are **independent, composable
  strategies, not sequential alternatives**: a seller MAY use either, both, or neither;
  neither supersedes the other; an implementer MUST NOT read either as the only option.
  Both commit to the same `envelopeDigest`, so using both yields two independent existence
  bounds over one canonical digest. Includes a trade-off table (granularity, on-chain
  cost, latency-to-anchored, inclusion evidence, what a verifier needs).
- **README "On-chain anchoring"** carries the same statement, so the point is not
  spec-only.

**Tersign ([@wowlegend](https://github.com/wowlegend))** — two findings.

*(1) All four vectors carried `buyer.countersig: null` and `anchor: null`, so "PASS" meant
seller-signature-only while `countersignReceipt`/`verifyInclusion` shipped unexercised at
the vector level.* Changed — three new vectors, all produced by running the library's own
signing/merkle code (`scripts/gen-vectors.mjs`, deterministic), wired into
`test/vectors.test.ts`:

- **`pass-countersigned-anchored`** — the PASS twin with `buyer.countersig` AND `anchor`
  actually populated. Passes `verifyReceipt({ requireCountersig: true })`,
  `verifySettlement`, and `verifyInclusion`/`verifyAnchored` against a real
  `buildMerkleTree`/`getProof` root and proof over real envelope digests.
  (`anchor.base_tx` is labeled SYNTHETIC — no on-chain attestation was posted to build a
  fixture; the root, leaf and proof are not.)
- **`neg-countersig-not-payer`** — a real, well-formed countersignature from a key that is
  not `payment.payer`; fails closed against both the expected buyer address and the
  default, while `seller.sig` stays valid.
- **`neg-leaf-not-in-anchored-root`** — signed, countersigned and settled, but its leaf is
  absent from the batch its `anchor` names; the supplied proof is a genuine proof for the
  leaf that does occupy that index, isolating the inclusion predicate from proof
  malformation.
- **SPEC.md §8** additionally makes the leaf's envelope state normative: the leaf is the
  digest of the **pre-anchor** envelope (`anchor: null`), because a leaf computed over an
  envelope already containing the derived root would be self-referential. Verifiers must
  strip `anchor` before calling `verifyInclusion`/`verifyAnchored`.

*(2) The README stated a limit SPEC.md did not, and the structural version of that limit
is broader than the README's "same-address case".* Changed — the full-width statement now
appears in both, identically:

- **SPEC.md §6.2 (new)** and **README "Trust model"**: self-dealing detection is
  **address-level only**; **every signing role — payee signature, buyer countersignature,
  batch attester — is held by a party to the transaction**, so no combination of them is
  an independent finding. EAS is a neutral **venue** but the seller is not a neutral
  **attester**; ERC-8004's self-anchoring bar is met at the venue level and not at the
  attester level. An evaluator MAY rely on an anchor for an **existence/ordering bound
  only** (sound because block time is not the attester's to move) and MUST NOT read it as
  an attestation of the anchored receipts' truth, nor as corroboration of `seller.sig`.

## 0.5.0

Response to reviewer follow-up on
[x402-foundation/x402#2833](https://github.com/x402-foundation/x402/issues/2833),
addressing the two outstanding v0.3 promises plus three new asks. See `SPEC.md` for the
full normative spec.

- **Canonical envelope, formalized as RFC 8785 JCS.** `canonicalizeJCS` /
  `envelopeDigest` — named aliases of the existing `canonicalize` / `receiptDigest` —
  document why this package's sorted-key JSON serialization already satisfies RFC 8785
  for its closed value domain. No digest changes, no new dependency; `SPEC.md` §1.
- **`extensions["delivery-receipt"]` extension-response placement** (item 1).
  `attachReceiptExtension` / `receiptFromExtensions` (new `src/extension.ts`). Any header
  carrying the same receipt is demoted to a documented, `@deprecated`-marked projection
  (`projectReceiptHeader`) — never primary. `SPEC.md` §2.
- **EAS batch-envelope schema drafted as Foundation-ownable** (item 4). `SPEC.md` §6
  documents the already-live `ANCHOR_SCHEMA` (`agentId`, `merkleRoot`, `receiptCount`,
  `periodStart`/`periodEnd`, `receiptsURI`, `refUID`) as a field table, plus a draft
  (unregistered) `receiptsHash` addition for a future schema version.
- **ERC-8183 binding statement** (item 5). `SPEC.md` §7:
  `attestationHash = envelopeDigest(receipt)`, which transitively commits to settlement
  proof (`tx_hash`), request/response hashes, and the payee (seller) EIP-712 signature.
- **JCS-pinned conformance vectors** (07-23 second): `vectors/` + `VECTORS.md` — one PASS
  vector built from a real settled Base mainnet USDC transaction (independently
  re-confirmed against a public RPC), and three negative vectors
  (`neg-funded-not-delivered`, `neg-delivered-not-settled`,
  `neg-settled-to-expected-solver-mismatch`), each pinned to one named fail-closed
  predicate. `scripts/gen-vectors.mjs` regenerates them deterministically.
- **Merkle inclusion verification** — already implemented (`verifyInclusion`,
  `merkle.ts`/`verify.ts`) since the batch-anchoring work; no new code, documented as
  delivered in `SPEC.md` §8.
- 207 tests passing (was 178 at v0.4.2); 29 new tests across JCS edge cases, extension
  placement, and the four conformance vectors.

## 0.4.2 and earlier

See git log (`6b604ad` and prior). Notable: v0.4.0/v0.4.1 (notify/"x402'd" human-readable
receipt layer), v0.3.0 (`payment_requirements_sha256`, `delivery.status`, `asset_address`,
versioned EIP-712 domain — the first response to #2833), v0.2.0 (goods attestation).
