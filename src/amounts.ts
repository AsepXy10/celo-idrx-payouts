/**
 * Base-unit amount math.
 *
 * IDRX has 2 decimals and USDT has 6 — the easiest amount bug in this build
 * is mixing them up. Every amount in this codebase is a bigint of base units,
 * carried as a string across the Textile API boundary. Never use floats for
 * money: 1 USDT = 1,000,000 base units, 1 IDRX = 100 base units, and a
 * Rp 100,000 payout = 10,000,000 IDRX base units.
 */
import { formatUnits, parseUnits } from 'viem';
import { IDRX_DECIMALS, USDT_DECIMALS } from './config.js';

/** Textile firm-quote floor on mainnet: $1 of notional = 1.00 USDT. */
export const MIN_QUOTE_USDT_BASE = 1_000_000n;

/** Human USDT ("2.5") -> base units (2500000n). Throws on bad input. */
export function usdtToBase(human: string): bigint {
  return parseUnits(human, USDT_DECIMALS);
}

/** Human IDRX ("100000") -> base units (10000000n). Throws on bad input. */
export function idrxToBase(human: string): bigint {
  return parseUnits(human, IDRX_DECIMALS);
}

/** USDT base units -> human string ("2500000n" -> "2.5"). */
export function usdtBaseToHuman(base: bigint): string {
  return formatUnits(base, USDT_DECIMALS);
}

/** IDRX base units -> human string ("10000000n" -> "100000"). */
export function idrxBaseToHuman(base: bigint): string {
  return formatUnits(base, IDRX_DECIMALS);
}

/**
 * Deviation between a firm-quote rate and a reference (preview) rate, in
 * basis points, using pure integer math. A rate is a buy/sell ratio of base
 * units, so deviation = |qBuy/qSell - pBuy/pSell| / (pBuy/pSell) * 10000.
 * Throws if any amount is not positive.
 */
export function rateBpsDeviation(
  quoteBuy: bigint,
  quoteSell: bigint,
  refBuy: bigint,
  refSell: bigint,
): bigint {
  if (quoteBuy <= 0n || quoteSell <= 0n || refBuy <= 0n || refSell <= 0n) {
    throw new Error('rateBpsDeviation: all amounts must be positive');
  }
  const diff = quoteBuy * refSell - refBuy * quoteSell;
  const abs = diff < 0n ? -diff : diff;
  return (abs * 10_000n) / (refBuy * quoteSell);
}
