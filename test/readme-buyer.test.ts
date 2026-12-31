import { readFileSync } from "node:fs";
import { encodeEventTopics, parseAbiItem } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as entry from "../src/index.js";
import { canonicalDigest, sha256Hex, type Address, type Hex, type Receipt } from "../src/receipt.js";
import { signReceipt } from "../src/sign.js";
import { BASE_USDC, type SettlementClient, type SettlementTransactionReceipt } from "../src/settlement.js";
import { addressOf, makeBuyerKey, makeSellerKey } from "./fixtures.js";

/** Runs the README code that compares the request, as README.md has it, against stubs. */

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const blocks = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]!);

/** The example's code without its imports: every imported name is passed in by the test. */
function example(marker: string): string {
  const found = blocks.filter((block) => block.includes(marker));
  expect(found).toHaveLength(1);
  return found[0]!.replace(/^import[^;]*;\n/gm, "");
}

async function run(code: string, scope: Record<string, unknown>): Promise<void> {
  const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<void>;
  await new AsyncFunction(...Object.keys(scope), code)(...Object.values(scope));
}

const sellerKey = makeSellerKey();
const seller = addressOf(sellerKey);
const buyer = addressOf(makeBuyerKey());
const BODY = '{"price":1}';
const NONCE = `0x${"7".repeat(64)}` as Hex;
const TX = `0x${"a".repeat(64)}` as Hex;

/** A valid receipt for a GET of `sent`, the URL as it arrives at the seller. */
function receiptFor(sent: string, change: Partial<Receipt["request"]> = {}): Promise<Receipt> {
  const ts = new Date().toISOString();
  return signReceipt(
    entry.buildReceipt({
      seller_agent_id: "erc8004:8453:0x1234",
      payment: { chain_id: 8453, tx_hash: TX, asset: "USDC", amount: "1000000", payer: buyer, payee: seller },
      request: {
        method: "GET",
        url_hash: sha256Hex(sent),
        params_hash: canonicalDigest(Object.fromEntries(new URL(sent).searchParams)),
        ts,
        ...change,
      },
      response: { status: 200, body_sha256: sha256Hex(BODY), content_type: "application/json", ts, latency_ms: 1 },
      delivery: { status: "delivered" },
    }),
    sellerKey
  );
}

function paymentResponse(receipt: Receipt): string {
  return Buffer.from(JSON.stringify(entry.attachReceiptExtension({ success: true }, receipt))).toString("base64");
}

const word = (value: string) => `0x${value.slice(2).padStart(64, "0")}` as Hex;
const transaction: SettlementTransactionReceipt = {
  status: "success",
  blockNumber: 1n,
  logs: [
    {
      address: BASE_USDC,
      topics: encodeEventTopics({
        abi: [parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)")],
        args: { from: buyer, to: seller },
      }) as Hex[],
      data: word("0xf4240"),
    },
    {
      address: BASE_USDC,
      topics: encodeEventTopics({
        abi: [parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)")],
        args: { authorizer: buyer, nonce: NONCE },
      }) as Hex[],
      data: "0x",
    },
  ],
};
const client: SettlementClient = {
  getChainId: async () => 8453,
  getTransaction: async () => ({ hash: TX, from: buyer, to: BASE_USDC, value: 0n }),
  getTransactionReceipt: async () => transaction,
  getBlockNumber: async () => 100n,
};

type Overrides = Record<string, unknown>;
type Send = (request: Request) => Promise<Response>;

const answered = (receipt: Receipt) => new Response(BODY, { headers: { "payment-response": paymentResponse(receipt) } });

/** The Retries buyer example. `answer` picks the receipt the seller sends back for the URL asked. */
async function retryExample(url: string, answer: () => Promise<Receipt>, overrides: Overrides = {}) {
  const receipt = await answer();
  const { send, ...scope } = overrides as { send?: Send };
  await run(example("const attempt = async"), {
    ...entry,
    url,
    paymentHeader: "signed-payment",
    sellerAddress: seller,
    usdcAddress: BASE_USDC,
    heldTxHashes: [],
    authorization: { from: buyer, value: "1000000", nonce: NONCE },
    fetch: async (input: string, init?: RequestInit) =>
      send ? send(new Request(input, init)) : answered(receipt),
    createPublicClient: () => client,
    http: () => undefined,
    base: undefined,
    verifySettlement: (checked: Receipt) => entry.verifySettlement(checked, { client }),
    ...scope,
  });
}

/** The Coinbase CDP SDK buyer example. Its URL and seller address are literals in the README. */
async function cdpExample(url: string, answer: () => Promise<Receipt>, { send }: { send?: Send } = {}) {
  const receipt = await answer();
  const literals = [
    ['const url = "https://api.example.com/signal";', `const url = ${JSON.stringify(url)};`],
    ['"0xSeller..."', JSON.stringify(seller)],
  ] as const;
  let code = example("new CdpX402Client()");
  for (const [from, to] of literals) {
    expect(code).toContain(from);
    code = code.replace(from, () => to);
  }
  await run(code, {
    ...entry,
    CdpX402Client: class {},
    fetch: undefined,
    // Like @x402/fetch, which builds `new Request(input, init)` and fetches that.
    wrapFetchWithPayment: () => async (input: string, init?: RequestInit) =>
      send ? send(new Request(input, init)) : answered(receipt),
    decodePaymentResponseHeader: (header: string) => JSON.parse(Buffer.from(header, "base64").toString("utf8")),
    verifyReceiptFull: (checked: Receipt, options: object) =>
      entry.verifyReceiptFull(checked, { ...options, client }),
  });
}

/** The snippet under "Check the receipt is for YOUR request". It is given an answer already fetched. */
async function sectionSnippet(url: string, answer: () => Promise<Receipt>, overrides: Overrides = {}) {
  await run(example("Build these from the request you sent"), {
    ...entry,
    url,
    receipt: await answer(),
    sellerAddress: seller,
    body: BODY,
    expected: { payer: buyer, payee: seller, asset: "USDC", amount: "1000000", chainId: 8453 },
    ...overrides,
  });
}

const PAID = "https://api.example.com/signal?id=B";
const OTHER = "https://api.example.com/signal?id=A";

/** What the buyer types, and what `fetch` sends for it. */
const SPELLINGS = [
  ["a fragment", "https://api.example.com/signal?id=B#top", "https://api.example.com/signal?id=B"],
  ["a raw space", "https://api.example.com/signal?q=a b", "https://api.example.com/signal?q=a%20b"],
  ["a raw accent", "https://api.example.com/café", "https://api.example.com/caf%C3%A9"],
  ["no path slash", "https://api.example.com", "https://api.example.com/"],
  ["an uppercase host", "https://API.Example.com/signal", "https://api.example.com/signal"],
  ["a trailing question mark", "https://api.example.com/signal?", "https://api.example.com/signal"],
] as const;

beforeEach(() => {
  vi.stubGlobal("fetch", async () => {
    throw new Error("network call in a README example test");
  });
});
afterEach(() => vi.unstubAllGlobals());

for (const [name, buy] of [
  ["README Retries buyer example", retryExample],
  ["README Coinbase SDK buyer example", cdpExample],
  ["README snippet under 'Check the receipt is for YOUR request'", sectionSnippet],
] as const) {
  describe(name, () => {
    it("rejects a valid receipt for a different request", async () => {
      await expect(buy(PAID, () => receiptFor(OTHER))).rejects.toThrow(/request/);
    });

    it("accepts the receipt for the buyer's own request", async () => {
      await expect(buy(PAID, () => receiptFor(PAID))).resolves.toBeUndefined();
    });

    it.each([
      ["method", { method: "POST" }],
      ["url_hash", { url_hash: sha256Hex(OTHER) }],
      ["params_hash", { params_hash: canonicalDigest({ id: "A" }) }],
    ])("rejects a receipt that differs from the request only in %s", async (_field, change) => {
      await expect(buy(PAID, () => receiptFor(PAID, change))).rejects.toThrow(/request/);
    });

    it.each(SPELLINGS)("accepts its own receipt for a URL with %s", async (_name, typed, sent) => {
      await expect(buy(typed, () => receiptFor(sent))).resolves.toBeUndefined();
    });
  });
}

for (const [name, buy] of [
  ["README Retries buyer example", retryExample],
  ["README Coinbase SDK buyer example", cdpExample],
] as const) {
  describe(`${name}, redirected`, () => {
    it("does not follow a seller that redirects the request to another one", async () => {
      const other = await receiptFor(OTHER);
      const served: string[] = [];
      // A seller that answers B with a redirect to A, and a fetch that treats `redirect` as fetch does.
      const send: Send = async (request) => {
        if (request.redirect === "error") throw new TypeError("unexpected redirect");
        served.push(OTHER);
        return answered(other);
      };
      await expect(buy(PAID, () => receiptFor(PAID), { send })).rejects.toThrow("unexpected redirect");
      expect(served).toEqual([]);
    });
  });
}

describe("README snippet, on a warning", () => {
  it("stops when checkRetryReceipt leaves ok true but warns", async () => {
    const withoutRequest: typeof entry.checkRetryReceipt = (receipt, { expectedRequest: _dropped, ...rest }) =>
      entry.checkRetryReceipt(receipt, rest);
    await expect(
      sectionSnippet(PAID, () => receiptFor(OTHER), { checkRetryReceipt: withoutRequest })
    ).rejects.toThrow("request binding unchecked");
  });
});

describe("README Retries buyer example, on a warning", () => {
  it("stops when checkRetryReceipt leaves ok true but warns", async () => {
    const withoutRequest: typeof entry.checkRetryReceipt = (receipt, { expectedRequest: _dropped, ...rest }) =>
      entry.checkRetryReceipt(receipt, rest);
    await expect(retryExample(PAID, () => receiptFor(OTHER), { checkRetryReceipt: withoutRequest })).rejects.toThrow(
      "request binding unchecked"
    );
  });
});
