/**
 * Policy gates: accept/reject cases for every gate in src/policy.ts.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { getAddress, type Address } from 'viem';
import { evaluatePayout, type PayoutInputs, type PayoutState } from '../src/policy.js';
import { AGENT_WALLET } from '../src/config.js';

const FREELANCER = getAddress('0x1111111111111111111111111111111111111111');
const TEAM_WALLET = getAddress('0x2222222222222222222222222222222222222222');

function baseInput(overrides: Partial<PayoutInputs> = {}): PayoutInputs {
  const state: PayoutState = { dailySpentUsdtBase: 0n, lastPayoutAtMs: 0, nowMs: 1_000_000_000 };
  return {
    sellAmountUsdtBase: 2_000_000n, // 2 USDT
    previewBuyIdrxBase: 3_679_796n, // ~2 x 1,839,898
    quoteBuyIdrxBase: 3_679_796n,
    recipient: FREELANCER,
    agentWallet: AGENT_WALLET,
    blockedRecipients: [TEAM_WALLET],
    state,
    ...overrides,
  };
}

describe('policy accepts a clean payout', () => {
  test('2 USDT to a freelancer, quote matches preview', () => {
    const d = evaluatePayout(baseInput());
    assert.equal(d.allowed, true);
    assert.match(d.rationale, /PAYOUT APPROVED/);
    assert.ok(d.rationaleHash.startsWith('0x') && d.rationaleHash.length === 66);
  });

  test('exactly at the $1 floor is allowed', () => {
    const d = evaluatePayout(
      baseInput({ sellAmountUsdtBase: 1_000_000n, previewBuyIdrxBase: 1_839_898n, quoteBuyIdrxBase: 1_839_898n }),
    );
    assert.equal(d.allowed, true);
  });

  test('exactly at the 100 bps deviation cap is allowed', () => {
    // 1% worse than preview = exactly 100 bps (see amounts.test.ts).
    const d = evaluatePayout(
      baseInput({ previewBuyIdrxBase: 2_000_000n, quoteBuyIdrxBase: 1_980_000n, sellAmountUsdtBase: 1_000_000n }),
    );
    assert.equal(d.allowed, true);
  });
});

describe('policy rejects — floor and caps', () => {
  test('0.10 USDT (faucet size) is below the $1 floor', () => {
    const d = evaluatePayout(
      baseInput({ sellAmountUsdtBase: 100_000n, previewBuyIdrxBase: 183_989n, quoteBuyIdrxBase: 183_989n }),
    );
    assert.equal(d.allowed, false);
    assert.match(d.reason, /floor/);
  });

  test('single payout above the 100 USDT cap is rejected', () => {
    const d = evaluatePayout(baseInput({ sellAmountUsdtBase: 101_000_000n }));
    assert.equal(d.allowed, false);
    assert.match(d.reason, /exceeds max/);
  });

  test('daily cap: 249 USDT spent + 2 USDT more is rejected', () => {
    const d = evaluatePayout(
      baseInput({ state: { dailySpentUsdtBase: 249_000_000n, lastPayoutAtMs: 0, nowMs: 1_000_000_000 } }),
    );
    assert.equal(d.allowed, false);
    assert.match(d.reason, /daily cap/);
  });

  test('daily cap: 248 USDT spent + 2 USDT more is allowed', () => {
    const d = evaluatePayout(
      baseInput({ state: { dailySpentUsdtBase: 248_000_000n, lastPayoutAtMs: 0, nowMs: 1_000_000_000 } }),
    );
    assert.equal(d.allowed, true);
  });
});

describe('policy rejects — recipient rules', () => {
  test('paying the agent wallet itself is rejected', () => {
    const d = evaluatePayout(baseInput({ recipient: AGENT_WALLET as Address }));
    assert.equal(d.allowed, false);
    assert.match(d.reason, /agent wallet itself/);
  });

  test('paying a blocked team/funder wallet is rejected', () => {
    const d = evaluatePayout(baseInput({ recipient: TEAM_WALLET }));
    assert.equal(d.allowed, false);
    assert.match(d.reason, /blocked/);
  });
});

describe('policy rejects — rate deviation and cooldown', () => {
  test('quote 2% worse than preview (> 100 bps) is rejected', () => {
    const d = evaluatePayout(
      baseInput({ previewBuyIdrxBase: 2_000_000n, quoteBuyIdrxBase: 1_960_000n, sellAmountUsdtBase: 1_000_000n }),
    );
    assert.equal(d.allowed, false);
    assert.match(d.reason, /deviated 200 bps/);
  });

  test('payout 30 s after the last one is rejected by the cooldown', () => {
    const d = evaluatePayout(
      baseInput({ state: { dailySpentUsdtBase: 2_000_000n, lastPayoutAtMs: 999_970_000, nowMs: 1_000_000_000 } }),
    );
    assert.equal(d.allowed, false);
    assert.match(d.reason, /cooldown/);
  });

  test('payout 61 s after the last one passes the cooldown', () => {
    const d = evaluatePayout(
      baseInput({ state: { dailySpentUsdtBase: 2_000_000n, lastPayoutAtMs: 999_939_000, nowMs: 1_000_000_000 } }),
    );
    assert.equal(d.allowed, true);
  });
});

describe('policy decision shape', () => {
  test('every gate gets a named check string, even on rejection', () => {
    const d = evaluatePayout(baseInput({ sellAmountUsdtBase: 100_000n }));
    for (const key of ['floor', 'size', 'daily', 'recipient', 'rate', 'cooldown'] as const) {
      assert.equal(typeof d.checks[key], 'string');
    }
    assert.ok(d.checks.floor.length > 0);
  });
});
