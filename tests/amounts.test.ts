/**
 * Base-unit amount math: IDRX 2dp vs USDT 6dp conversions, and the
 * integer rate-deviation helper used by the policy gate.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  idrxBaseToHuman,
  idrxToBase,
  MIN_QUOTE_USDT_BASE,
  rateBpsDeviation,
  usdtBaseToHuman,
  usdtToBase,
} from '../src/amounts.js';

describe('USDT base units (6dp)', () => {
  test('1 USDT = 1,000,000 base units (the Textile quote floor)', () => {
    assert.equal(usdtToBase('1'), 1_000_000n);
    assert.equal(MIN_QUOTE_USDT_BASE, 1_000_000n);
  });

  test('0.10 USDT (faucet) is below the $1 floor', () => {
    assert.equal(usdtToBase('0.10'), 100_000n);
    assert.ok(usdtToBase('0.10') < MIN_QUOTE_USDT_BASE);
  });

  test('2.5 USDT round-trips through base units', () => {
    assert.equal(usdtBaseToHuman(usdtToBase('2.5')), '2.5');
  });

  test('smallest unit 0.000001 USDT = 1 base unit; non-numeric input throws', () => {
    assert.equal(usdtToBase('0.000001'), 1n);
    assert.throws(() => usdtToBase('abc'));
  });
});

describe('IDRX base units (2dp)', () => {
  test('1 IDRX = 100 base units', () => {
    assert.equal(idrxToBase('1'), 100n);
  });

  test('Rp 100,000 = 10,000,000 base units', () => {
    assert.equal(idrxToBase('100000'), 10_000_000n);
  });

  test('18,398.98 IDRX round-trips through base units', () => {
    assert.equal(idrxBaseToHuman(idrxToBase('18398.98')), '18398.98');
  });
});

describe('live ladder conversion (2 Dec 2026 snapshot)', () => {
  test('1 USDT -> 1,839,898 IDRX base units = 18,398.98 IDRX', () => {
    // First ladder level: sell 1,000,000 (1 USDT) -> buy 1,839,898 IDRX base.
    const buyBase = 1_839_898n;
    assert.equal(idrxBaseToHuman(buyBase), '18398.98');
    // And the reverse: that many IDRX base units is NOT 1,839,898 IDRX.
    assert.notEqual(idrxBaseToHuman(buyBase), '1839898');
  });

  test('rate from base units: 1 USDT buys ~18,399 IDRX', () => {
    const rate = Number(1_839_898n) / 100 / (Number(1_000_000n) / 1_000_000);
    assert.ok(rate > 18_300 && rate < 18_500);
  });
});

describe('rateBpsDeviation (integer math, no floats)', () => {
  test('identical rates deviate 0 bps', () => {
    assert.equal(rateBpsDeviation(1_839_898n, 1_000_000n, 1_839_898n, 1_000_000n), 0n);
  });

  test('1% worse quote deviates exactly 100 bps', () => {
    // Preview 2,000,000 IDRX base per 1 USDT; quote 1,980,000 (-1% exactly).
    assert.equal(rateBpsDeviation(1_980_000n, 1_000_000n, 2_000_000n, 1_000_000n), 100n);
  });

  test('1% better quote also deviates 100 bps (absolute value)', () => {
    assert.equal(rateBpsDeviation(2_020_000n, 1_000_000n, 2_000_000n, 1_000_000n), 100n);
  });

  test('deviation is symmetric in direction of the ratio', () => {
    // Same 1% move expressed with a doubled sell size.
    assert.equal(rateBpsDeviation(3_960_000n, 2_000_000n, 2_000_000n, 1_000_000n), 100n);
  });

  test('zero amounts throw instead of dividing by zero', () => {
    assert.throws(() => rateBpsDeviation(0n, 1_000_000n, 1_839_898n, 1_000_000n));
    assert.throws(() => rateBpsDeviation(1_839_898n, 1_000_000n, 0n, 1_000_000n));
  });
});
