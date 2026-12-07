// Textile FX RFQ v2 client for the USDT -> cNGN corridor on Celo.
// Docs: https://fx-docs.textilecredit.com/api/v2/rfq.html
//
// Flow: preview (free, no taker) -> firm request (taker + takerProof when
// keyless) -> approve takerPays -> broadcast transactions.swap -> report hash.
// Attribution: Textile's own includeAttribution stays OFF; the hackathon
// ERC-8021 suffix is appended to the swap calldata by plan.mjs instead.
import { randomBytes } from "node:crypto";
import { ethers } from "ethers";
import {
  CHAIN_ID,
  USDT_ADDRESS,
  CNGN_ADDRESS,
  TEXTILE_API_BASE,
  FIRM_QUOTE_TIMEOUT_MS,
} from "./config.mjs";
import { parseAtomic } from "./amounts.mjs";

export function buildPreviewBody(sellAmountAtomic) {
  return {
    chainId: CHAIN_ID,
    sellToken: USDT_ADDRESS,
    buyToken: CNGN_ADDRESS,
    sellAmount: BigInt(sellAmountAtomic).toString(),
  };
}

export function buildFirmBody(sellAmountAtomic, taker, takerProof) {
  const body = {
    ...buildPreviewBody(sellAmountAtomic),
    taker,
    // Hackathon attribution is appended locally to the swap data; Textile
    // must not add a second suffix (indexers read only the last tag).
    includeAttribution: false,
  };
  if (takerProof) body.takerProof = takerProof;
  return body;
}

// EIP-712 TakerControl proof of control (keyless path). Proves the taker
// wallet is controlled by the caller; moves no funds, approves nothing.
export async function signTakerControl(signer, chainId = CHAIN_ID) {
  const nonce = `0x${randomBytes(32).toString("hex")}`;
  const issuedAt = Date.now();
  const domain = { name: "Textile Taker Control", version: "1", chainId };
  const types = {
    TakerControl: [
      { name: "taker", type: "address" },
      { name: "chainId", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "issuedAt", type: "uint256" },
    ],
  };
  const message = {
    taker: await signer.getAddress(),
    chainId: BigInt(chainId),
    nonce,
    issuedAt: BigInt(issuedAt),
  };
  const signature = await signer.signTypedData(domain, types, message);
  return { nonce, issuedAt, signature };
}

function dataOf(json, what) {
  if (!json || typeof json !== "object" || !json.data || typeof json.data !== "object") {
    throw new Error(`${what} response has no data object`);
  }
  return json.data;
}

export function parsePreviewResponse(json) {
  const data = dataOf(json, "preview");
  if (data.status === "no_quote") {
    throw new Error(`Textile preview returned no_quote (${data.reason ?? "unknown reason"})`);
  }
  if (data.status !== "preview") {
    throw new Error(`unexpected preview status: ${JSON.stringify(data.status)}`);
  }
  return {
    status: "preview",
    sellAmount: parseAtomic(data.sellAmount, "sellAmount"),
    buyAmount: parseAtomic(data.buyAmount, "buyAmount"),
    feeAmount: parseAtomic(data.feeAmount, "feeAmount"),
    takerPays: parseAtomic(data.takerPays, "takerPays"),
    rateRay: data.rateRay ?? null,
    availableSellAmount:
      data.availableSellAmount === undefined
        ? null
        : parseAtomic(data.availableSellAmount, "availableSellAmount"),
  };
}

// Validate a firm quote before any transaction is built from it.
// expectations: { taker, sellAmountCap, minBuyAmount, nowMs }
export function parseFirmQuoteResponse(json, expectations) {
  const data = dataOf(json, "firm quote");
  if (data.status === "no_quote") {
    const extra = data.availableSellAmount
      ? `; availableSellAmount=${data.availableSellAmount}`
      : "";
    throw new Error(`Textile returned no_quote (${data.reason ?? "unknown reason"})${extra}`);
  }
  if (data.status !== "quoted") {
    throw new Error(`unexpected firm quote status: ${JSON.stringify(data.status)}`);
  }
  const quote = data.quote;
  const transactions = data.transactions;
  if (!quote || !transactions || !transactions.swap || !transactions.approval) {
    throw new Error("firm quote is missing quote/transactions");
  }
  if (!data.rfqId || !data.claimToken) {
    throw new Error("firm quote is missing rfqId/claimToken");
  }

  const sellAmount = parseAtomic(quote.sellAmount, "quote.sellAmount");
  const buyAmount = parseAtomic(quote.buyAmount, "quote.buyAmount");
  const feeAmount = parseAtomic(quote.feeAmount, "quote.feeAmount");
  const takerPays = parseAtomic(quote.takerPays, "quote.takerPays");

  const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  if (!eq(quote.taker, expectations.taker)) {
    throw new Error(`quote taker ${quote.taker} does not match expected taker ${expectations.taker}`);
  }
  if (takerPays <= 0n) throw new Error("quote takerPays must be positive");
  if (takerPays > BigInt(expectations.sellAmountCap)) {
    throw new Error(`quote takerPays ${takerPays} exceeds the bounty cap ${expectations.sellAmountCap}`);
  }
  if (feeAmount > takerPays) throw new Error("quote feeAmount exceeds takerPays");
  if (buyAmount < BigInt(expectations.minBuyAmount)) {
    throw new Error(
      `quote buyAmount ${buyAmount} is below the slippage floor ${expectations.minBuyAmount}`
    );
  }
  if (!ethers.isAddress(quote.reactor)) throw new Error("quote reactor is not an address");
  if (!eq(transactions.swap.to, quote.reactor)) {
    throw new Error("transactions.swap.to does not match quote.reactor");
  }
  if (!eq(transactions.approval.to, USDT_ADDRESS)) {
    throw new Error("transactions.approval.to is not the USDT sell token");
  }
  if (Number(transactions.swap.chainId) !== CHAIN_ID || Number(transactions.approval.chainId) !== CHAIN_ID) {
    throw new Error("quote transactions are not on Celo mainnet (42220)");
  }
  if (String(transactions.swap.value) !== "0") {
    throw new Error("transactions.swap.value must be 0 (fee is taken in the sell token)");
  }
  if (typeof transactions.swap.data !== "string" || !transactions.swap.data.startsWith("0x")) {
    throw new Error("transactions.swap.data is missing");
  }

  const expiresAtMs = Date.parse(quote.expiresAt);
  if (!Number.isFinite(expiresAtMs)) throw new Error("quote expiresAt is not a valid timestamp");
  const nowMs = expectations.nowMs ?? Date.now();
  if (nowMs >= expiresAtMs) throw new Error("firm quote has already expired; request a new one");

  return {
    rfqId: data.rfqId,
    claimToken: data.claimToken, // authorizes submit/cancel/status; never persisted to the repo
    status: "quoted",
    sellAmount,
    buyAmount,
    feeAmount,
    takerPays,
    rateRay: quote.rateRay ?? null,
    reactor: quote.reactor,
    taker: quote.taker,
    expiresAt: quote.expiresAt,
    expiresAtMs,
    orderDeadline: quote.orderDeadline ?? null,
    transactions: {
      approval: transactions.approval,
      swap: transactions.swap,
    },
    orders: Array.isArray(quote.orders) ? quote.orders : [],
  };
}

async function postJson(fetchImpl, path, body, { headers = {}, timeoutMs } = {}) {
  const res = await fetchImpl(`${TEXTILE_API_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { res, json };
}

export async function requestPreview(fetchImpl, sellAmountAtomic) {
  const { res, json } = await postJson(fetchImpl, "/rfq/preview", buildPreviewBody(sellAmountAtomic));
  if (!res.ok) throw new Error(`Textile preview failed: HTTP ${res.status} ${JSON.stringify(json)}`);
  return parsePreviewResponse(json);
}

// Firm quote, keyless path: send unsigned first; on 401
// proof_of_control_required, sign TakerControl once and retry.
export async function requestFirmQuote(fetchImpl, signer, sellAmountAtomic, expectations) {
  const taker = await signer.getAddress();
  const send = (proof) =>
    postJson(fetchImpl, "/rfq/request", buildFirmBody(sellAmountAtomic, taker, proof), {
      timeoutMs: FIRM_QUOTE_TIMEOUT_MS,
    });

  let { res, json } = await send(undefined);
  if (res.status === 401 && json?.error?.details?.reason === "proof_of_control_required") {
    const proof = await signTakerControl(signer, CHAIN_ID);
    ({ res, json } = await send(proof));
  }
  if (!res.ok) throw new Error(`Textile firm quote failed: HTTP ${res.status} ${JSON.stringify(json)}`);
  return parseFirmQuoteResponse(json, { ...expectations, taker });
}

// Report the broadcast swap hash (courtesy; settlement reconciles onchain).
export async function submitTxHash(fetchImpl, rfqId, txHash, claimToken) {
  const { res, json } = await postJson(
    fetchImpl,
    `/rfq/${encodeURIComponent(rfqId)}/submit`,
    { txHash },
    { headers: { "X-Rfq-Claim": claimToken } }
  );
  if (!res.ok) throw new Error(`Textile submit failed: HTTP ${res.status} ${JSON.stringify(json)}`);
  return json?.data ?? null;
}
