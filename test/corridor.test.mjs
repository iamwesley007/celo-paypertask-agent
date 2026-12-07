// Corridor extension tests: quote parsing, tag appending, amount math,
// and dry-run safety. No network, no keys, no broadcasts.
// Run: npm run test:corridor
import { test } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";

import {
  parseUsdt,
  parseCngn,
  formatUsdt,
  formatCngn,
  parseAtomic,
  slippageFloor,
  effectiveRateCngnPerUsdt,
} from "../scripts/corridor/amounts.mjs";
import {
  buildPreviewBody,
  buildFirmBody,
  parsePreviewResponse,
  parseFirmQuoteResponse,
  signTakerControl,
  requestPreview,
  requestFirmQuote,
} from "../scripts/corridor/textile.mjs";
import {
  appendAttributionTag,
  hasAttributionTag,
  buildApprovalTxs,
  buildSwapTx,
  buildPayoutTx,
  buildPlanFromFirmQuote,
  buildIndicativePlanFromPreview,
  validateWorkerAddress,
} from "../scripts/corridor/plan.mjs";
import {
  parseArgs,
  assertLiveGuards,
  checkJobForCorridorPayout,
  MAX_LINKED_JOB_CELO_BOUNTY,
} from "../scripts/corridor-agent.mjs";
import { decodeTag, ATTRIBUTION_SUFFIX } from "../scripts/attribution.mjs";
import { USDT_ADDRESS, CNGN_ADDRESS, DEMO_WORKER_PLACEHOLDER } from "../scripts/corridor/config.mjs";

const AGENT = "0x8fD6d6FCBf95c0f4042a3B8DDC352937950D5CD3";
const WORKER = "0x561022406387B6f6903B87088910d96230F012E1";
const REACTOR = "0x00000000000000000000000000000000000000AA";

// Fixture shaped like the live preview observed 2026-11-26:
// 5 USDT -> 7195.343682 cNGN, fee 0.000999 USDT.
const PREVIEW_JSON = {
  data: {
    status: "preview",
    sellAmount: "5000000",
    buyAmount: "7195343682",
    feeAmount: "999",
    takerPays: "5000000",
    rateRay: "694755000029476006897428",
    availableSellAmount: "46724925402",
    routing: { preferenceApplied: false },
  },
};

function firmJson(overrides = {}) {
  const quote = {
    sellAmount: "5000000",
    buyAmount: "7195343682",
    feeAmount: "999",
    takerPays: "5000000",
    rateRay: "694755000029476006897428",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    orderDeadline: new Date(Date.now() + 60_000).toISOString(),
    reactor: REACTOR,
    taker: AGENT,
    encodedOrder: "0x1234",
    signature: "0xabcd",
    orders: [],
    ...(overrides.quote ?? {}),
  };
  return {
    data: {
      rfqId: "rfq_test",
      claimToken: "rfqc_test",
      status: "quoted",
      quote,
      transactions: {
        approval: { to: USDT_ADDRESS, data: "0x095ea7b3", value: "0", chainId: 42220 },
        swap: { to: REACTOR, data: "0xdeadbeef", value: "0", chainId: 42220 },
        ...(overrides.transactions ?? {}),
      },
      ...(overrides.data ?? {}),
    },
  };
}

const EXPECT = { taker: AGENT, sellAmountCap: 5_000_000n, minBuyAmount: 7_000_000_000n };

// ---------- amount math ----------

test("parse/format round-trips USDT and cNGN amounts", () => {
  assert.equal(parseUsdt("5"), 5_000_000n);
  assert.equal(parseUsdt("5.25"), 5_250_000n);
  assert.equal(parseUsdt("0.000001"), 1n);
  assert.equal(parseCngn("7195.343682"), 7_195_343_682n);
  assert.equal(formatUsdt(5_000_000n), "5");
  assert.equal(formatUsdt(999n), "0.000999");
  assert.equal(formatCngn(7_195_343_682n), "7195.343682");
  assert.equal(formatCngn(7_195_000_000n), "7195");
});

test("amount parser rejects bad input", () => {
  assert.throws(() => parseUsdt(""), /invalid amount/);
  assert.throws(() => parseUsdt("-5"), /invalid amount/);
  assert.throws(() => parseUsdt("1e3"), /invalid amount/);
  assert.throws(() => parseUsdt("0.0000001"), /more than 6 decimal/);
  assert.throws(() => parseAtomic("12.5", "x"), /not an atomic amount/);
  assert.throws(() => parseAtomic(12, "x"), /not an atomic amount/);
});

test("slippage floor and effective rate", () => {
  // 1% below 7195.343682 cNGN, deduction rounded up.
  assert.equal(slippageFloor(7_195_343_682n, 100), 7_123_390_245n);
  assert.equal(slippageFloor(1_000_000n, 0), 1_000_000n);
  assert.equal(effectiveRateCngnPerUsdt(7_195_343_682n, 5_000_000n), "1439.0687");
  assert.throws(() => slippageFloor(1n, 10_001), /out of range/);
});

// ---------- quote parsing ----------

test("preview body targets the Celo USDT->cNGN corridor", () => {
  const body = buildPreviewBody(5_000_000n);
  assert.equal(body.chainId, 42220);
  assert.equal(body.sellToken, USDT_ADDRESS);
  assert.equal(body.buyToken, CNGN_ADDRESS);
  assert.equal(body.sellAmount, "5000000");
  assert.equal(body.taker, undefined);
});

test("firm body keeps Textile attribution off and carries taker", () => {
  const body = buildFirmBody(5_000_000n, AGENT, undefined);
  assert.equal(body.taker, AGENT);
  assert.equal(body.includeAttribution, false);
  assert.equal(body.takerProof, undefined);
});

test("preview parsing converts amounts to BigInt", () => {
  const p = parsePreviewResponse(PREVIEW_JSON);
  assert.equal(p.sellAmount, 5_000_000n);
  assert.equal(p.buyAmount, 7_195_343_682n);
  assert.equal(p.feeAmount, 999n);
  assert.equal(p.takerPays, 5_000_000n);
  assert.equal(p.availableSellAmount, 46_724_925_402n);
});

test("preview no_quote throws with the reason", () => {
  assert.throws(
    () => parsePreviewResponse({ data: { status: "no_quote", reason: "no_makers_online" } }),
    /no_quote \(no_makers_online\)/
  );
});

test("firm quote parsing accepts a valid quote", () => {
  const q = parseFirmQuoteResponse(firmJson(), EXPECT);
  assert.equal(q.rfqId, "rfq_test");
  assert.equal(q.takerPays, 5_000_000n);
  assert.equal(q.buyAmount, 7_195_343_682n);
  assert.equal(q.reactor, REACTOR);
  assert.equal(q.transactions.swap.data, "0xdeadbeef");
});

test("firm quote validation rejects unsafe quotes", () => {
  assert.throws(
    () => parseFirmQuoteResponse(firmJson({ quote: { takerPays: "5000001" } }), EXPECT),
    /exceeds the bounty cap/
  );
  assert.throws(
    () => parseFirmQuoteResponse(firmJson({ quote: { buyAmount: "6999999999" } }), EXPECT),
    /below the slippage floor/
  );
  assert.throws(
    () => parseFirmQuoteResponse(firmJson({ quote: { taker: WORKER } }), EXPECT),
    /does not match expected taker/
  );
  assert.throws(
    () =>
      parseFirmQuoteResponse(
        firmJson({ transactions: { swap: { to: REACTOR, data: "0xdeadbeef", value: "1", chainId: 42220 } } }),
        EXPECT
      ),
    /must be 0/
  );
  assert.throws(
    () =>
      parseFirmQuoteResponse(
        firmJson({ quote: { expiresAt: new Date(Date.now() - 1000).toISOString() } }),
        EXPECT
      ),
    /already expired/
  );
  assert.throws(
    () => parseFirmQuoteResponse({ data: { status: "no_quote", reason: "no_valid_quote" } }, EXPECT),
    /no_quote \(no_valid_quote\)/
  );
});

// ---------- taker proof ----------

test("takerProof signature recovers to the taker wallet", async () => {
  const wallet = ethers.Wallet.createRandom();
  const proof = await signTakerControl(wallet, 42220);
  assert.match(proof.nonce, /^0x[0-9a-f]{64}$/);
  const recovered = ethers.verifyTypedData(
    { name: "Textile Taker Control", version: "1", chainId: 42220 },
    {
      TakerControl: [
        { name: "taker", type: "address" },
        { name: "chainId", type: "uint256" },
        { name: "nonce", type: "bytes32" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    {
      taker: wallet.address,
      chainId: 42220n,
      nonce: proof.nonce,
      issuedAt: BigInt(proof.issuedAt),
    },
    proof.signature
  );
  assert.equal(recovered, wallet.address);
});

// ---------- tag appending ----------

test("attribution tag appends once and decodes to both codes", () => {
  const tagged = appendAttributionTag("0xdeadbeef");
  assert.ok(tagged.toLowerCase().endsWith(ATTRIBUTION_SUFFIX.slice(2).toLowerCase()));
  assert.equal(appendAttributionTag(tagged), tagged); // idempotent
  const decoded = decodeTag(tagged);
  assert.deepEqual(decoded.codes, ["celo_321f7b9760c9", "celo_06dad60c3e09"]);
  assert.equal(hasAttributionTag(tagged), true);
  assert.equal(hasAttributionTag("0xdeadbeef"), false);
});

test("swap tx carries the tag; approval stays plain and exact", () => {
  const q = parseFirmQuoteResponse(firmJson(), EXPECT);
  const swap = buildSwapTx(q);
  assert.equal(swap.to, REACTOR);
  assert.equal(swap.value, 0n);
  assert.equal(hasAttributionTag(swap.data), true);
  assert.ok(swap.data.startsWith("0xdeadbeef"));

  const { txs, skipped } = buildApprovalTxs({
    reactor: REACTOR,
    takerPays: q.takerPays,
    currentAllowance: 0n,
  });
  assert.equal(skipped, false);
  assert.equal(txs.length, 1);
  assert.equal(txs[0].to, USDT_ADDRESS);
  const iface = new ethers.Interface(["function approve(address,uint256)"]);
  const [spender, amount] = iface.decodeFunctionData("approve", txs[0].data);
  assert.equal(spender, REACTOR);
  assert.equal(amount, 5_000_000n);
});

test("approval resets a partial allowance and skips when sufficient", () => {
  const partial = buildApprovalTxs({ reactor: REACTOR, takerPays: 5_000_000n, currentAllowance: 1n });
  assert.equal(partial.txs.length, 2);
  assert.equal(partial.txs[0].label, "approve-reset");
  const sufficient = buildApprovalTxs({
    reactor: REACTOR,
    takerPays: 5_000_000n,
    currentAllowance: 5_000_000n,
  });
  assert.equal(sufficient.skipped, true);
  assert.equal(sufficient.txs.length, 0);
});

test("payout tx is a tagged cNGN transfer of the buy amount", () => {
  const payout = buildPayoutTx({ worker: WORKER, buyAmount: 7_195_343_682n });
  assert.equal(payout.to, CNGN_ADDRESS);
  assert.equal(hasAttributionTag(payout.data), true);
  const iface = new ethers.Interface(["function transfer(address,uint256)"]);
  const [to, amount] = iface.decodeFunctionData("transfer", payout.data.slice(0, 10 + 64 * 2));
  assert.equal(to, WORKER);
  assert.equal(amount, 7_195_343_682n);
});

// ---------- plan + worker guards ----------

test("firm plan wires approval, swap, and payout together", () => {
  const q = parseFirmQuoteResponse(firmJson(), EXPECT);
  const plan = buildPlanFromFirmQuote(q, { worker: WORKER, agentAddress: AGENT, currentAllowance: 0n });
  assert.equal(plan.indicative, false);
  assert.equal(plan.amounts.buyAmount, 7_195_343_682n);
  assert.equal(plan.payout.label, "payout");
  assert.equal(plan.swap.label, "swap");
});

test("worker guards enforce an external recipient", () => {
  assert.equal(validateWorkerAddress(WORKER, { agentAddress: AGENT }), WORKER);
  assert.throws(() => validateWorkerAddress(AGENT, { agentAddress: AGENT }), /outside the team/);
  assert.throws(() => validateWorkerAddress(ethers.ZeroAddress, {}), /zero address/);
  assert.throws(() => validateWorkerAddress(DEMO_WORKER_PLACEHOLDER, {}), /demo placeholder/);
  assert.equal(
    validateWorkerAddress(DEMO_WORKER_PLACEHOLDER, { allowPlaceholder: true }),
    DEMO_WORKER_PLACEHOLDER
  );
});

// ---------- dry-run safety ----------

test("live mode needs both flags", () => {
  assert.equal(assertLiveGuards(parseArgs([])), false);
  assert.throws(() => assertLiveGuards(parseArgs(["--live"])), /BOTH --live and --confirm-live/);
  assert.equal(assertLiveGuards(parseArgs(["--live", "--confirm-live"])), true);
  assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
});

test("dry-run path calls preview only, never the firm endpoint", async () => {
  const calls = [];
  const mockFetch = async (url) => {
    calls.push(String(url));
    return { ok: true, status: 200, json: async () => PREVIEW_JSON };
  };
  const preview = await requestPreview(mockFetch, 5_000_000n);
  const plan = buildIndicativePlanFromPreview(preview, {
    worker: DEMO_WORKER_PLACEHOLDER,
    agentAddress: AGENT,
  });
  assert.deepEqual(calls, ["https://api.textilecredit.com/v2/rfq/preview"]);
  assert.equal(plan.indicative, true);
  assert.equal(plan.swap, null);
  assert.equal(hasAttributionTag(plan.payout.data), true);
});

test("firm request signs a proof only after a 401 asks for one", async () => {
  const wallet = ethers.Wallet.createRandom();
  const bodies = [];
  const mockFetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) {
      return {
        ok: false,
        status: 401,
        json: async () => ({ error: { details: { reason: "proof_of_control_required" } } }),
      };
    }
    const json = firmJson({ quote: { taker: wallet.address } });
    return { ok: true, status: 200, json: async () => json };
  };
  const q = await requestFirmQuote(mockFetch, wallet, 5_000_000n, {
    sellAmountCap: 5_000_000n,
    minBuyAmount: 7_000_000_000n,
  });
  assert.equal(q.status, "quoted");
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].takerProof, undefined);
  assert.ok(bodies[1].takerProof.signature.startsWith("0x"));
  assert.equal(bodies[1].includeAttribution, false);
});

// ---------- linked-job guard ----------

function stubJobContract(job) {
  return { getJob: async () => job };
}

test("linked job must be ResultSubmitted with a dust CELO bounty", async () => {
  const dust = {
    agent: AGENT,
    worker: WORKER,
    bounty: ethers.parseEther("0.001"),
    description: "record job",
    result: "done",
    status: 1n,
  };
  const ok = await checkJobForCorridorPayout(null, 3, WORKER, stubJobContract(dust));
  assert.equal(ok.status, "ResultSubmitted");
  assert.equal(ok.celoBounty, "0.001");
  assert.equal(MAX_LINKED_JOB_CELO_BOUNTY, ethers.parseEther("0.01"));

  await assert.rejects(
    checkJobForCorridorPayout(null, 3, WORKER, stubJobContract({ ...dust, bounty: ethers.parseEther("0.05") })),
    /dust CELO bounty/
  );
  await assert.rejects(
    checkJobForCorridorPayout(null, 3, WORKER, stubJobContract({ ...dust, status: 2n })),
    /already Paid/
  );
  await assert.rejects(
    checkJobForCorridorPayout(null, 3, AGENT, stubJobContract(dust)),
    /worker is/
  );
});
