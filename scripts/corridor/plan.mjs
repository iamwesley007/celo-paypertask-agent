// Pure transaction-plan builders for the corridor payout.
// Nothing in this module signs or broadcasts; it only encodes calldata.
//
// Attribution (ERC-8021): the swap and the cNGN payout carry the PayPerTask
// suffix (own code + Loops-assigned tag celo_06dad60c3e09) so the hackathon
// indexer credits them. The ERC-20 approval stays plain approve calldata,
// per the Textile docs ("The approval is plain approve calldata, no tag").
import { ethers } from "ethers";
import { ATTRIBUTION_SUFFIX, tagData, decodeTag } from "../attribution.mjs";
import { CHAIN_ID, USDT_ADDRESS, CNGN_ADDRESS, DEMO_WORKER_PLACEHOLDER } from "./config.mjs";

const ERC20 = new ethers.Interface([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);

// Append the attribution suffix unless it is already the trailing bytes.
export function appendAttributionTag(data) {
  const base = data && data !== "0x" ? data : "0x";
  if (base.toLowerCase().endsWith(ATTRIBUTION_SUFFIX.slice(2).toLowerCase())) return base;
  return tagData(base);
}

export function hasAttributionTag(data) {
  const decoded = decodeTag(data);
  return !!decoded && decoded.codes.includes("celo_06dad60c3e09");
}

export function validateWorkerAddress(worker, { agentAddress, allowPlaceholder = false } = {}) {
  if (!ethers.isAddress(worker)) throw new Error(`worker is not a valid address: ${JSON.stringify(worker)}`);
  if (worker === ethers.ZeroAddress) throw new Error("worker must not be the zero address");
  if (!allowPlaceholder && worker.toLowerCase() === DEMO_WORKER_PLACEHOLDER.toLowerCase()) {
    throw new Error("worker is the dry-run demo placeholder; pass a real external worker address");
  }
  // Track rule: the local-stablecoin payment must reach a recipient outside
  // the team. The agent wallet paying itself would not qualify.
  if (agentAddress && worker.toLowerCase() === agentAddress.toLowerCase()) {
    throw new Error("worker must be outside the team (it equals the agent wallet)");
  }
  return ethers.getAddress(worker);
}

// Approval plan for exactly takerPays to the reactor.
// USDT-style tokens reject approve(nonzero -> nonzero), so a partial
// standing allowance is reset to zero first. A sufficient allowance skips
// the approval entirely (the firm quote TTL is ~60s; don't waste it).
export function buildApprovalTxs({ reactor, takerPays, currentAllowance }) {
  const required = BigInt(takerPays);
  const allowance = BigInt(currentAllowance ?? 0n);
  if (allowance >= required) return { skipped: true, txs: [] };
  const txs = [];
  if (allowance > 0n) {
    txs.push({
      to: USDT_ADDRESS,
      data: ERC20.encodeFunctionData("approve", [reactor, 0n]),
      value: 0n,
      chainId: CHAIN_ID,
      label: "approve-reset",
    });
  }
  txs.push({
    to: USDT_ADDRESS,
    data: ERC20.encodeFunctionData("approve", [reactor, required]),
    value: 0n,
    chainId: CHAIN_ID,
    label: "approve",
  });
  return { skipped: false, txs };
}

export function buildSwapTx(firmQuote) {
  return {
    to: firmQuote.transactions.swap.to,
    data: appendAttributionTag(firmQuote.transactions.swap.data),
    value: 0n,
    chainId: CHAIN_ID,
    label: "swap",
  };
}

export function buildPayoutTx({ worker, buyAmount }) {
  const amount = BigInt(buyAmount);
  if (amount <= 0n) throw new Error("payout amount must be positive");
  return {
    to: CNGN_ADDRESS,
    data: appendAttributionTag(ERC20.encodeFunctionData("transfer", [worker, amount])),
    value: 0n,
    chainId: CHAIN_ID,
    label: "payout",
  };
}

// Full executable plan from a validated firm quote.
export function buildPlanFromFirmQuote(firmQuote, { worker, agentAddress, currentAllowance }) {
  const checkedWorker = validateWorkerAddress(worker, { agentAddress });
  const approval = buildApprovalTxs({
    reactor: firmQuote.reactor,
    takerPays: firmQuote.takerPays,
    currentAllowance,
  });
  const swap = buildSwapTx(firmQuote);
  const payout = buildPayoutTx({ worker: checkedWorker, buyAmount: firmQuote.buyAmount });
  return {
    indicative: false,
    worker: checkedWorker,
    approval,
    swap,
    payout,
    amounts: {
      sellAmount: firmQuote.sellAmount,
      takerPays: firmQuote.takerPays,
      feeAmount: firmQuote.feeAmount,
      buyAmount: firmQuote.buyAmount,
    },
    expiresAt: firmQuote.expiresAt,
    expiresAtMs: firmQuote.expiresAtMs,
  };
}

// Indicative plan from a preview (dry-run). A preview carries no reactor or
// swap calldata, so approval/swap are described by amount only; the payout
// transfer is fully encoded from the preview buyAmount.
export function buildIndicativePlanFromPreview(preview, { worker, agentAddress }) {
  const checkedWorker = validateWorkerAddress(worker, { agentAddress, allowPlaceholder: true });
  return {
    indicative: true,
    worker: checkedWorker,
    approval: { skipped: false, amount: preview.takerPays, spender: null, txs: [] },
    swap: null,
    payout: buildPayoutTx({ worker: checkedWorker, buyAmount: preview.buyAmount }),
    amounts: {
      sellAmount: preview.sellAmount,
      takerPays: preview.takerPays,
      feeAmount: preview.feeAmount,
      buyAmount: preview.buyAmount,
    },
    notes: [
      "Preview only: no firm quote was requested, nothing was signed.",
      "Approval spender (reactor) and swap calldata exist only on a firm quote.",
      "Firm buyAmount can differ from the preview; live mode enforces a slippage floor.",
    ],
  };
}
