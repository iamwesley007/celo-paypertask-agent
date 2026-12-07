# Corridor demo script (60–90 seconds)

Record after the live run, with the run record open. Screen-share a terminal
plus Celoscan tabs for the swap and payout transactions.

## Shot list + narration

**0:00 — Title card / repo page**
> "PayPerTask hires a worker onchain and pays when the work is verified.
> Now it pays in cNGN. A USDT bounty crosses a Textile FX corridor and lands
> as Nigerian stablecoin."

**0:10 — Terminal: tests**
Run: `npm run test:corridor`
> "Twenty tests cover quote validation, the attribution tag, amount math,
> and dry-run safety — dry-run is the default and broadcasts nothing."

**0:25 — Terminal: dry-run**
Run: `node scripts/corridor-agent.mjs --amount-usdt 5 --worker 0x<worker>`
> "Dry-run previews the corridor: five USDT becomes about seven thousand one
> hundred ninety-six cNGN, and it shows the exact funding gap before a single
> transaction exists."

**0:40 — Terminal: live run output / run record**
Show `runs/corridor-run-<timestamp>.json`.
> "Live, the agent requests a firm quote, approves exactly what the quote
> charges, executes the swap, checks the cNGN it received, then pays the
> worker."

**0:55 — Celoscan: swap tx, input data tail**
> "The swap carries our ERC-8021 attribution tag — the Loops-assigned code —
> appended to the calldata, so the conversion is credited to this entry."

**1:10 — Celoscan: payout tx**
> "And the worker is paid in cNGN, in the currency they spend. Same agent,
> ERC-8004 ID 10086 — post, deliver, verify, pay, now across a corridor."

**1:20 — Close on the Loops House project page.**
