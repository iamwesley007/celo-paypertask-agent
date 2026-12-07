// Amount math for the USDT -> cNGN corridor. All money math is BigInt
// atomic units; human strings only cross the CLI boundary.
import { USDT_DECIMALS, CNGN_DECIMALS } from "./config.mjs";

// Parse a non-negative decimal string ("5", "5.25") into atomic units.
// Rejects exponent notation, signs, and precision beyond `decimals`.
export function parseTokenAmount(text, decimals) {
  if (typeof text !== "string" || !/^\d+(\.\d+)?$/.test(text.trim())) {
    throw new Error(`invalid amount: ${JSON.stringify(text)}`);
  }
  const [whole, frac = ""] = text.trim().split(".");
  if (frac.length > decimals) {
    throw new Error(`amount ${text} has more than ${decimals} decimal places`);
  }
  const atomic = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  return atomic;
}

export function parseUsdt(text) {
  return parseTokenAmount(text, USDT_DECIMALS);
}

export function parseCngn(text) {
  return parseTokenAmount(text, CNGN_DECIMALS);
}

// Format atomic units as a trimmed decimal string ("7195.343682").
export function formatTokenAmount(atomic, decimals) {
  const value = BigInt(atomic);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole.toString()}${frac ? `.${frac}` : ""}`;
}

export function formatUsdt(atomic) {
  return formatTokenAmount(atomic, USDT_DECIMALS);
}

export function formatCngn(atomic) {
  return formatTokenAmount(atomic, CNGN_DECIMALS);
}

// Validate an atomic amount coming back from the Textile API (decimal string).
export function parseAtomic(value, field) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error(`quote field ${field} is not an atomic amount string: ${JSON.stringify(value)}`);
  }
  return BigInt(value);
}

// Minimum acceptable buyAmount for a firm quote, from the preview buyAmount
// minus the allowed slippage. Integer math, rounds down (conservative floor
// is the higher value, so round the deduction up).
export function slippageFloor(previewBuyAmount, maxSlippageBps) {
  const buy = BigInt(previewBuyAmount);
  const bps = BigInt(maxSlippageBps);
  if (bps < 0n || bps > 10_000n) throw new Error(`maxSlippageBps out of range: ${maxSlippageBps}`);
  const deduction = (buy * bps + 9_999n) / 10_000n; // ceil
  return buy - deduction;
}

// Effective rate as cNGN per 1 USDT, 4 decimal places, for display only.
export function effectiveRateCngnPerUsdt(buyAmountAtomic, sellAmountAtomic) {
  const buy = BigInt(buyAmountAtomic);
  const sell = BigInt(sellAmountAtomic);
  if (sell <= 0n) throw new Error("sell amount must be positive to compute a rate");
  // Both tokens use 6 decimals, so atomic ratio == human ratio.
  const scaled = (buy * 10_000n) / sell;
  return formatTokenAmount(scaled, 4);
}

export function assertPositiveBounty(sellAmountAtomic) {
  if (BigInt(sellAmountAtomic) <= 0n) throw new Error("bounty amount must be positive");
}
