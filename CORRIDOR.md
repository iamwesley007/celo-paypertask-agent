# PayPerTask — Stablecoin Corridors extension (USDT → cNGN via Textile FX)

Second-track extension of the submitted PayPerTask entry (Loops House project
`paypertask-935a4`, Verified Agent Payments track) for the **Stablecoin
Corridors with Textile FX** track ($1,000 / $600 / $400; submissions close
Dec 7, 2026 09:00 GMT / 10:00 WAT).

## What it adds

The original entry settles a job bounty in CELO from the PayPerTask contract.
The corridor flow settles the same kind of job in a **local stablecoin**: a
bounty funded in USDT is converted **USDT → cNGN** through Textile FX and paid
out in cNGN to a Nigerian worker wallet.

```
Client funds agent wallet in USDT
        │
Agent verifies delivered work (PayPerTask job in ResultSubmitted state)
        │
Textile preview ──► firm quote (taker + TakerControl proof)
        │
Approve exactly takerPays USDT to the Textile reactor
        │
Broadcast transactions.swap with the ERC-8021 attribution suffix appended
        │
Verify cNGN received ──► transfer cNGN to the worker (tagged)
        │
Report swap hash to Textile, save run record
```

## How it maps to the track requirements

| Requirement | How this extension meets it |
| --- | --- |
| At least one tagged Textile FX conversion on Celo mainnet in a listed corridor, used in the product flow | The agent converts the job bounty itself (USDT → cNGN, chain 42220) as the payout leg of a verified job. The swap calldata carries the ERC-8021 suffix with the Loops-assigned tag `celo_06dad60c3e09`; Textile's own `includeAttribution` stays off so only one suffix is present. |
| Payments in a local stablecoin reach a recipient outside the team | The cNGN payout goes to an external Nigerian worker wallet. The code refuses the agent's own wallet and the dry-run placeholder as recipients. |
| ERC-8004 identity | Unchanged: agent ID **10086** (registry `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`), Self Agent ID **206**. |

Tokens (decimals verified onchain): USDT
`0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e` (6 dp), cNGN
`0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f` (6 dp).

Live preview check (2026-11-26, dry-run): **5 USDT → 7,196.296621 cNGN** at an
effective 1,439.2593 cNGN/USDT, protocol fee 0.000999 USDT, published corridor
depth ~46,718 USDT. Previews move; the firm quote is what settles.

## Code

```
scripts/corridor/config.mjs    — chain, tokens, Textile base URL, defaults
scripts/corridor/amounts.mjs   — BigInt amount math, slippage floor, rate
scripts/corridor/textile.mjs   — RFQ v2 client: preview, firm quote,
                                  TakerControl signing, quote validation
scripts/corridor/plan.mjs      — pure tx builders: approval, tagged swap,
                                  tagged payout, worker guards
scripts/corridor-agent.mjs     — CLI: dry-run (default) and gated live mode
test/corridor.test.mjs         — 20 tests (node --test)
```

Safety properties, all enforced in code and covered by tests:

- **Dry-run is the default** and never reads the deployer key, never creates a
  signer, never requests a firm quote, and never broadcasts. It fetches a
  preview, builds the indicative plan, and reads balances read-only.
- **Live mode needs both `--live` and `--confirm-live`.**
- Firm quotes are validated before use: taker match, `takerPays` within the
  bounty cap, `buyAmount` at or above the slippage floor (default 1% under
  preview), swap target/value/chain checks, expiry check.
- Approval is for **exactly `takerPays`** (skipped if allowance suffices;
  reset first if a partial allowance exists). The approval is plain calldata;
  the swap and payout carry the attribution suffix.
- The payout is halted if the swap delivers less cNGN than quoted.
- With `--job-id`, the PayPerTask job must be `ResultSubmitted` for that
  worker and carry only a dust CELO bounty (≤ 0.01 CELO): the job is the
  onchain record, the corridor pays the real bounty in cNGN, and the agent
  then releases the dust via `approveAndPay` so the job closes Paid with
  nothing stranded. An already-Paid job, or one locking a material CELO
  bounty, is refused so no job settles twice.

## Run it

```bash
npm run test:corridor                                   # 20/20 tests
npm run corridor:dry-run                                # 5 USDT preview + funding gap
node scripts/corridor-agent.mjs --amount-usdt 5 --worker 0x<worker>
```

Live (only after funding + recipient are settled):

```bash
node scripts/corridor-agent.mjs --amount-usdt 5 --worker 0x<worker> \
  --job-id <id> --live --confirm-live
```

## Remaining live steps

1. **Approve the $1 live run** (user decision, pending). Planned first live
   bounty: **1 USDT** — Textile's mainnet floor — converting to roughly
   1,439 cNGN at the dry-run rate.
2. **Fund the agent wallet** `0x8fD6d6FCBf95c0f4042a3B8DDC352937950D5CD3` with
   **1 USDT** on Celo (dry-run shows the exact shortfall; currently 0 USDT
   held). Keep CELO for gas — the wallet held 0.1629 CELO at the dry-run
   check; a small top-up (~0.1 CELO) gives comfortable headroom for
   approve + swap + payout.
3. **Name the external recipient**: a real Nigerian worker wallet outside the
   team, plus the job they delivered. The prior runs' team-controlled worker
   wallet does not satisfy the outside-the-team rule.
4. Post the job / collect the delivery so the PayPerTask job is in
   `ResultSubmitted` state for that worker with a dust CELO bounty
   (≤ 0.01 CELO), or run without `--job-id` and keep the delivery evidence
   offchain.
5. Run live mode once (`--amount-usdt 1 --live --confirm-live`), then paste
   the swap + payout tx hashes and the run record into the Loops House update
   (draft: `LOOPS-UPDATE-CORRIDOR.md`) and post it.

Nothing in this extension has been broadcast yet; work is paused at the
live-run boundary above.
