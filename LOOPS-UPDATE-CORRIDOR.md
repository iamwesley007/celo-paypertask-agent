# Loops House project update — DRAFT (do not post until the live run is done)

Project: paypertask-935a4 — PayPerTask
Second track: Stablecoin Corridors with Textile FX
Status when posting: corridor extension built, tested, and dry-run verified;
live conversion completed in the run below. Replace every [BRACKET] with the
real value from runs/corridor-run-<timestamp>.json before posting.

---

## PayPerTask now pays in cNGN: USDT bounty → Textile FX → Nigerian worker

PayPerTask already hires a worker onchain and pays when the work is delivered
and verified. This update adds a second settlement rail for the Stablecoin
Corridors track: the bounty is funded in USDT, converted to cNGN through
Textile FX, and paid out in cNGN — the currency the worker actually spends.

**The job:** [JOB DESCRIPTION — one line, e.g. "Write a one-line summary of …"]

**The flow, live on Celo mainnet:**

1. Agent previewed and requested a firm Textile quote for [5] USDT → cNGN
   (RFQ [rfq_…]).
2. Approved exactly [takerPays] USDT to the Textile reactor:
   https://celoscan.io/tx/[APPROVAL TX]
3. Executed the conversion with the ERC-8021 attribution tag
   `celo_06dad60c3e09` appended to the swap calldata (Textile
   `includeAttribution` left off, one suffix only):
   https://celoscan.io/tx/[SWAP TX]
4. Paid [buyAmount] cNGN to the worker [WORKER ADDRESS]:
   https://celoscan.io/tx/[PAYOUT TX]

**Numbers:** [5] USDT in, [fee] USDT protocol fee, [buyAmount] cNGN out at an
effective [rate] cNGN/USDT. Full run record in the repo:
`runs/corridor-run-[timestamp].json`.

**Identity:** ERC-8004 agent ID 10086; Self Agent ID 206. Same agent, same
job lifecycle — post, deliver, verify, pay — with the payout leg now crossing
a stablecoin corridor into local currency.

**Code:** https://github.com/iamwesley007/celo-paypertask-agent
(`scripts/corridor-agent.mjs`, `scripts/corridor/`, `CORRIDOR.md`).
Dry-run mode is the default and broadcasts nothing; 20 corridor tests cover
quote validation, attribution tagging, amount math, and dry-run safety,
alongside the original 12 contract tests.

Demo: [VIDEO LINK]
