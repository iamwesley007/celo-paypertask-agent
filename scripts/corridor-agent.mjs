// PayPerTask Stablecoin Corridors agent: USDT bounty -> cNGN payout.
//
//   node scripts/corridor-agent.mjs --amount-usdt 5 --worker 0x...   (dry-run)
//   node scripts/corridor-agent.mjs --amount-usdt 5 --worker 0x... \
//        --job-id 3 --live --confirm-live                            (live)
//
// DRY-RUN IS THE DEFAULT and is structurally safe: it never reads the
// deployer key, never creates a signer, never requests a firm quote, and
// never broadcasts. It fetches a Textile preview, builds the indicative
// plan, and reads balances/allowance read-only so the funding gap is exact.
//
// LIVE mode requires BOTH --live and --confirm-live. It loads deployer.key
// (mode 600, never printed), checks the optional PayPerTask job is in
// ResultSubmitted state for this worker, requests a firm quote, approves
// exactly takerPays, broadcasts the tagged swap, verifies the cNGN delta,
// pays the worker in cNGN, reports the hash to Textile, and writes a run
// record (no claim token, no keys) under runs/.
import { ethers } from "ethers";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  CHAIN_ID,
  RPC_URL,
  EXPLORER,
  USDT_ADDRESS,
  CNGN_ADDRESS,
  DEFAULT_BOUNTY_USDT,
  DEFAULT_MAX_SLIPPAGE_BPS,
  DEMO_WORKER_PLACEHOLDER,
} from "./corridor/config.mjs";
import {
  parseUsdt,
  formatUsdt,
  formatCngn,
  slippageFloor,
  effectiveRateCngnPerUsdt,
  assertPositiveBounty,
} from "./corridor/amounts.mjs";
import { requestPreview, requestFirmQuote, submitTxHash } from "./corridor/textile.mjs";
import {
  buildIndicativePlanFromPreview,
  buildPlanFromFirmQuote,
  validateWorkerAddress,
} from "./corridor/plan.mjs";
import { ATTRIBUTION_CODES, decodeTag, callTagged } from "./attribution.mjs";

// With --job-id, the PayPerTask job is the onchain job record and the
// corridor pays the real bounty in cNGN. To prevent double-paying a material
// CELO bounty, the linked job's locked CELO must be dust (record only);
// after the cNGN payout the agent releases that dust via approveAndPay,
// closing the job as Paid.
export const MAX_LINKED_JOB_CELO_BOUNTY = ethers.parseEther("0.01");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
];

export function parseArgs(argv) {
  const args = {
    amountUsdt: DEFAULT_BOUNTY_USDT,
    worker: DEMO_WORKER_PLACEHOLDER,
    jobId: null,
    maxSlippageBps: DEFAULT_MAX_SLIPPAGE_BPS,
    live: false,
    confirmLive: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--amount-usdt") args.amountUsdt = argv[++i];
    else if (a === "--worker") args.worker = argv[++i];
    else if (a === "--job-id") args.jobId = Number(argv[++i]);
    else if (a === "--max-slippage-bps") args.maxSlippageBps = Number(argv[++i]);
    else if (a === "--live") args.live = true;
    else if (a === "--confirm-live") args.confirmLive = true;
    else if (a === "--dry-run") args.live = false;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (args.jobId !== null && (!Number.isInteger(args.jobId) || args.jobId < 0)) {
    throw new Error(`invalid --job-id: ${args.jobId}`);
  }
  if (!Number.isInteger(args.maxSlippageBps) || args.maxSlippageBps < 0 || args.maxSlippageBps > 10_000) {
    throw new Error(`invalid --max-slippage-bps: ${args.maxSlippageBps}`);
  }
  return args;
}

// Live broadcast needs both flags; a lone --live is treated as a mistake.
export function assertLiveGuards(args) {
  if (args.live && !args.confirmLive) {
    throw new Error("live mode requires BOTH --live and --confirm-live; refusing to broadcast");
  }
  return args.live && args.confirmLive;
}

function loadDeployment() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/celo.json"), "utf8"));
}

function loadPayPerTask(providerOrSigner) {
  const deployment = loadDeployment();
  const artifact = JSON.parse(
    fs.readFileSync(path.join(ROOT, "artifacts/contracts/PayPerTask.sol/PayPerTask.json"), "utf8")
  );
  return new ethers.Contract(deployment.address, artifact.abi, providerOrSigner);
}

// Read-only job check tying the corridor payout to the PayPerTask flow:
// the job must exist, name this worker, and be awaiting approval
// (ResultSubmitted). A Paid job is refused so a job is never settled twice,
// and a material CELO bounty is refused: the linked job is an onchain record
// with a dust CELO bounty, while the corridor pays the real bounty in cNGN.
export async function checkJobForCorridorPayout(provider, jobId, worker, contractOverride) {
  const contract = contractOverride ?? loadPayPerTask(provider);
  const job = await contract.getJob(jobId);
  const status = Number(job.status);
  const names = ["Open", "ResultSubmitted", "Paid", "Cancelled"];
  if (job.worker.toLowerCase() !== worker.toLowerCase()) {
    throw new Error(`job #${jobId} worker is ${job.worker}, not ${worker}`);
  }
  if (status === 2) throw new Error(`job #${jobId} is already Paid in CELO; corridor payout would double-pay`);
  if (status !== 1) {
    throw new Error(`job #${jobId} is ${names[status] ?? status}; corridor payout needs ResultSubmitted`);
  }
  if (job.bounty > MAX_LINKED_JOB_CELO_BOUNTY) {
    throw new Error(
      `job #${jobId} locks ${ethers.formatEther(job.bounty)} CELO; corridor-linked jobs must carry a dust CELO bounty (<= 0.01) so the cNGN payout is the real settlement`
    );
  }
  return {
    jobId,
    status: names[status],
    description: job.description,
    agent: job.agent,
    celoBounty: ethers.formatEther(job.bounty),
  };
}

function txSummary(tx) {
  return { label: tx.label, to: tx.to, value: tx.value.toString(), chainId: tx.chainId, data: tx.data };
}

export async function runDryRun({ args, fetchImpl = fetch, provider }) {
  const deployment = loadDeployment();
  const agentAddress = deployment.deployer;
  const sellAmount = parseUsdt(args.amountUsdt);
  assertPositiveBounty(sellAmount);

  const preview = await requestPreview(fetchImpl, sellAmount);
  const plan = buildIndicativePlanFromPreview(preview, { worker: args.worker, agentAddress });

  const usdt = new ethers.Contract(USDT_ADDRESS, ERC20_ABI, provider);
  const cngn = new ethers.Contract(CNGN_ADDRESS, ERC20_ABI, provider);
  const [usdtBal, cngnBal, celoBal] = await Promise.all([
    usdt.balanceOf(agentAddress),
    cngn.balanceOf(agentAddress),
    provider.getBalance(agentAddress),
  ]);

  let job = null;
  if (args.jobId !== null) job = await checkJobForCorridorPayout(provider, args.jobId, plan.worker);

  const shortfall = sellAmount > usdtBal ? sellAmount - usdtBal : 0n;
  return {
    mode: "dry-run",
    broadcast: false,
    chainId: CHAIN_ID,
    agent: agentAddress,
    worker: plan.worker,
    workerIsPlaceholder: plan.worker.toLowerCase() === DEMO_WORKER_PLACEHOLDER.toLowerCase(),
    job,
    preview: {
      sellAmountUsdt: formatUsdt(preview.sellAmount),
      buyAmountCngn: formatCngn(preview.buyAmount),
      feeUsdt: formatUsdt(preview.feeAmount),
      takerPaysUsdt: formatUsdt(preview.takerPays),
      effectiveRateCngnPerUsdt: effectiveRateCngnPerUsdt(preview.buyAmount, preview.sellAmount),
      availableSellAmountUsdt:
        preview.availableSellAmount === null ? null : formatUsdt(preview.availableSellAmount),
      minBuyAtSlippageFloorCngn: formatCngn(slippageFloor(preview.buyAmount, args.maxSlippageBps)),
    },
    balances: {
      usdt: formatUsdt(usdtBal),
      cngn: formatCngn(cngnBal),
      celo: ethers.formatEther(celoBal),
      usdtShortfall: formatUsdt(shortfall),
    },
    plan: {
      indicative: true,
      approvalAmountUsdt: formatUsdt(plan.approval.amount),
      approvalSpender: "reactor from firm quote (live only)",
      swap: "built from firm quote transactions.swap with ERC-8021 tag appended (live only)",
      payoutTx: txSummary(plan.payout),
      payoutTagDecodesTo: decodeTag(plan.payout.data)?.codes ?? null,
    },
    notes: plan.notes,
  };
}

async function sendAndWait(signer, tx, label) {
  const sent = await signer.sendTransaction({ to: tx.to, data: tx.data, value: tx.value });
  console.log(`${label} sent: ${sent.hash}`);
  console.log(`  explorer: ${EXPLORER}/tx/${sent.hash}`);
  const receipt = await sent.wait();
  if (receipt.status !== 1) throw new Error(`${label} tx failed onchain: ${sent.hash}`);
  return receipt;
}

export async function runLive({ args, fetchImpl = fetch, provider }) {
  const deployment = loadDeployment();
  // Key is read only here, only in live mode, and never logged.
  const key = fs.readFileSync(path.join(ROOT, "deployer.key"), "utf8").trim();
  const signer = new ethers.Wallet(key, provider);
  const agentAddress = signer.address;
  if (agentAddress.toLowerCase() !== deployment.deployer.toLowerCase()) {
    throw new Error("deployer.key does not match the registered agent wallet");
  }
  const worker = validateWorkerAddress(args.worker, { agentAddress });
  const sellAmount = parseUsdt(args.amountUsdt);
  assertPositiveBounty(sellAmount);

  const usdt = new ethers.Contract(USDT_ADDRESS, ERC20_ABI, signer);
  const cngn = new ethers.Contract(CNGN_ADDRESS, ERC20_ABI, signer);

  let job = null;
  if (args.jobId !== null) job = await checkJobForCorridorPayout(provider, args.jobId, worker);

  const usdtBal = await usdt.balanceOf(agentAddress);
  if (usdtBal < sellAmount) {
    throw new Error(
      `agent USDT balance ${formatUsdt(usdtBal)} is below the bounty ${formatUsdt(sellAmount)}; fund the agent wallet first`
    );
  }
  const celoBal = await provider.getBalance(agentAddress);
  if (celoBal === 0n) throw new Error("agent wallet has no CELO for gas");

  const preview = await requestPreview(fetchImpl, sellAmount);
  const minBuy = slippageFloor(preview.buyAmount, args.maxSlippageBps);
  console.log(
    `preview: ${formatUsdt(preview.sellAmount)} USDT -> ${formatCngn(preview.buyAmount)} cNGN ` +
      `(floor ${formatCngn(minBuy)} cNGN at ${args.maxSlippageBps}bps)`
  );

  const firm = await requestFirmQuote(fetchImpl, signer, sellAmount, {
    sellAmountCap: sellAmount,
    minBuyAmount: minBuy,
  });
  console.log(
    `firm quote ${firm.rfqId}: takerPays ${formatUsdt(firm.takerPays)} USDT, ` +
      `buy ${formatCngn(firm.buyAmount)} cNGN, expires ${firm.expiresAt}`
  );

  const allowance = await usdt.allowance(agentAddress, firm.reactor);
  const plan = buildPlanFromFirmQuote(firm, { worker, agentAddress, currentAllowance: allowance });

  const run = {
    network: "celo",
    chainId: CHAIN_ID,
    track: "Stablecoin Corridors",
    corridor: "USDT->cNGN",
    agent: agentAddress,
    worker,
    job,
    rfqId: firm.rfqId,
    attributionCodes: ATTRIBUTION_CODES,
    amounts: {
      sellAmountUsdt: formatUsdt(firm.sellAmount),
      takerPaysUsdt: formatUsdt(firm.takerPays),
      feeUsdt: formatUsdt(firm.feeAmount),
      buyAmountCngn: formatCngn(firm.buyAmount),
    },
    startedAt: new Date().toISOString(),
    steps: [],
  };

  for (const tx of plan.approval.txs) {
    const receipt = await sendAndWait(signer, tx, tx.label);
    run.steps.push({ name: tx.label, tx: receipt.hash, gasUsed: receipt.gasUsed.toString() });
  }
  if (plan.approval.skipped) console.log("approval skipped: standing allowance covers takerPays");

  if (Date.now() >= plan.expiresAtMs) {
    throw new Error("firm quote expired during approval; request a new quote and rerun");
  }

  const cngnBefore = await cngn.balanceOf(agentAddress);
  const swapReceipt = await sendAndWait(signer, plan.swap, "swap");
  run.steps.push({ name: "swap", tx: swapReceipt.hash, gasUsed: swapReceipt.gasUsed.toString() });
  const swapOnchain = await provider.getTransaction(swapReceipt.hash);
  const swapTag = decodeTag(swapOnchain.data);
  if (!swapTag || !ATTRIBUTION_CODES.every((c) => swapTag.codes.includes(c))) {
    throw new Error(`attribution tag missing on swap tx ${swapReceipt.hash}`);
  }

  const cngnAfter = await cngn.balanceOf(agentAddress);
  const received = cngnAfter - cngnBefore;
  if (received < firm.buyAmount) {
    throw new Error(
      `swap delivered ${formatCngn(received)} cNGN, below quoted ${formatCngn(firm.buyAmount)}; payout halted, funds remain in agent wallet`
    );
  }

  const payoutReceipt = await sendAndWait(signer, plan.payout, "payout");
  run.steps.push({ name: "payout", tx: payoutReceipt.hash, gasUsed: payoutReceipt.gasUsed.toString() });

  // Close the linked onchain job record: release its dust CELO bounty so the
  // job ends Paid with nothing stranded in the contract.
  if (job) {
    const contract = loadPayPerTask(signer);
    const closeTx = await callTagged(signer, contract, "approveAndPay", [args.jobId]);
    console.log(`close-job sent: ${closeTx.hash}`);
    const closeReceipt = await closeTx.wait();
    if (closeReceipt.status !== 1) throw new Error(`close-job tx failed onchain: ${closeTx.hash}`);
    run.steps.push({ name: "close-job", tx: closeReceipt.hash, gasUsed: closeReceipt.gasUsed.toString() });
    run.verification = { ...(run.verification ?? {}), jobClosedPaid: true, dustCeloReleased: job.celoBounty };
  }

  try {
    await submitTxHash(fetchImpl, firm.rfqId, swapReceipt.hash, firm.claimToken);
    run.textileSubmit = "reported";
  } catch (e) {
    run.textileSubmit = `failed (settlement still reconciles onchain): ${e.message}`;
  }

  run.finishedAt = new Date().toISOString();
  run.verification = {
    ...(run.verification ?? {}),
    swapTagPresent: true,
    cngnReceived: formatCngn(received),
    cngnPaidToWorker: formatCngn(firm.buyAmount),
  };
  const outPath = path.join(ROOT, "runs", `corridor-run-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify(run, null, 2));
  console.log(`DONE corridor payout. Run record: ${outPath}`);
  return run;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const live = assertLiveGuards(args);
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  if (!live) {
    const report = await runDryRun({ args, provider });
    console.log(JSON.stringify(report, null, 2));
    console.log("\nDry-run only: nothing was signed or broadcast.");
    return;
  }
  await runLive({ args, provider });
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((e) => {
    console.error(`corridor-agent failed: ${e.message}`);
    process.exit(1);
  });
}
