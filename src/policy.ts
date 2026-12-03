/**
 * Payout policy — the guardrails around every payout.
 *
 * Adapted from the Neon Trader decision pattern (HSK hackathon): a decision
 * is a plain object with a written rationale, a hash of that rationale, and
 * one named check per gate, and every decision is appended to a JSONL
 * journal so the agent's reasoning is auditable after the fact. The code
 * here is written fresh for payouts — the gates are different (no trading
 * signals, no oracle; instead: size caps, daily cap, recipient rules, rate
 * deviation vs the preview, cooldown).
 *
 * Gates, in order — the first failure rejects the payout:
 * 1. Floor: the sell amount must clear Textile's $1 notional floor.
 * 2. Size: single payout must not exceed the max single payout.
 * 3. Daily: the day's payouts must not exceed the daily cap.
 * 4. Recipient: never the agent wallet itself, never a team/funder wallet.
 * 5. Rate: the firm quote must not deviate from the preview beyond the
 *    threshold (quotes are firm and all-or-nothing — there is no slippage
 *    parameter, so a moved market is rejected here instead).
 * 6. Cooldown: a minimum gap between payouts.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { keccak256, toHex, type Address, type Hex } from 'viem';
import { MIN_QUOTE_USDT_BASE, rateBpsDeviation, usdtBaseToHuman } from './amounts.js';

export interface PayoutLimits {
  /** Max single payout, USDT base units (default 100 USDT). */
  maxSinglePayoutUsdtBase: bigint;
  /** Max payouts per UTC day, USDT base units (default 250 USDT). */
  maxDailyPayoutUsdtBase: bigint;
  /** Max firm-quote deviation from the preview, basis points (default 100). */
  maxRateDeviationBps: bigint;
  /** Minimum gap between payouts, ms (default 60 s). */
  cooldownMs: number;
}

export const DEFAULT_LIMITS: PayoutLimits = {
  maxSinglePayoutUsdtBase: 100_000_000n, // 100 USDT
  maxDailyPayoutUsdtBase: 250_000_000n, // 250 USDT
  maxRateDeviationBps: 100n, // 1%
  cooldownMs: 60_000,
};

export interface PayoutState {
  /** USDT base units already paid out today (UTC day). */
  dailySpentUsdtBase: bigint;
  /** Unix ms of the last payout, or 0 if none. */
  lastPayoutAtMs: number;
  /** Now, Unix ms (injectable for tests). */
  nowMs: number;
}

export interface PayoutDecision {
  allowed: boolean;
  reason: string;
  rationale: string;
  rationaleHash: Hex;
  checks: {
    floor: string;
    size: string;
    daily: string;
    recipient: string;
    rate: string;
    cooldown: string;
  };
}

export interface PayoutInputs {
  sellAmountUsdtBase: bigint;
  previewBuyIdrxBase: bigint;
  quoteBuyIdrxBase: bigint;
  recipient: Address;
  agentWallet: Address;
  blockedRecipients: readonly Address[];
  limits?: Partial<PayoutLimits>;
  state: PayoutState;
}

function decision(
  allowed: boolean,
  reason: string,
  checks: PayoutDecision['checks'],
  summary: string,
): PayoutDecision {
  const rationale = `${allowed ? 'PAYOUT APPROVED' : 'PAYOUT REJECTED'} — ${reason} (${summary})`;
  return { allowed, reason, rationale, rationaleHash: keccak256(toHex(rationale)), checks };
}

export function evaluatePayout(input: PayoutInputs): PayoutDecision {
  const limits: PayoutLimits = { ...DEFAULT_LIMITS, ...input.limits };
  const sellHuman = usdtBaseToHuman(input.sellAmountUsdtBase);
  const checks: PayoutDecision['checks'] = {
    floor: '',
    size: '',
    daily: '',
    recipient: '',
    rate: '',
    cooldown: '',
  };
  const summary =
    `sell ${sellHuman} USDT -> ${input.quoteBuyIdrxBase.toString()} IDRX base ` +
    `to ${input.recipient}, daily spent ${usdtBaseToHuman(input.state.dailySpentUsdtBase)} USDT`;

  // 1. Floor — below Textile's $1 notional floor the quote call returns 400.
  checks.floor = `sell ${sellHuman} USDT vs floor ${usdtBaseToHuman(MIN_QUOTE_USDT_BASE)} USDT`;
  if (input.sellAmountUsdtBase < MIN_QUOTE_USDT_BASE) {
    return decision(false, `below Textile $1 quote floor: ${sellHuman} USDT`, checks, summary);
  }

  // 2. Single-payout cap.
  checks.size = `sell ${sellHuman} USDT vs max single ${usdtBaseToHuman(limits.maxSinglePayoutUsdtBase)} USDT`;
  if (input.sellAmountUsdtBase > limits.maxSinglePayoutUsdtBase) {
    return decision(
      false,
      `single payout ${sellHuman} USDT exceeds max ${usdtBaseToHuman(limits.maxSinglePayoutUsdtBase)} USDT`,
      checks,
      summary,
    );
  }

  // 3. Daily cap.
  const dailyAfter = input.state.dailySpentUsdtBase + input.sellAmountUsdtBase;
  checks.daily = `daily ${usdtBaseToHuman(dailyAfter)} USDT vs cap ${usdtBaseToHuman(limits.maxDailyPayoutUsdtBase)} USDT`;
  if (dailyAfter > limits.maxDailyPayoutUsdtBase) {
    return decision(
      false,
      `daily cap exceeded: ${usdtBaseToHuman(dailyAfter)} USDT > ${usdtBaseToHuman(limits.maxDailyPayoutUsdtBase)} USDT`,
      checks,
      summary,
    );
  }

  // 4. Recipient rules — never pay yourself, never pay the team/funders.
  const recipientLower = input.recipient.toLowerCase();
  checks.recipient = `recipient ${input.recipient}`;
  if (recipientLower === input.agentWallet.toLowerCase()) {
    return decision(false, 'recipient is the agent wallet itself (self-payment scores zero)', checks, summary);
  }
  if (input.blockedRecipients.some((w) => w.toLowerCase() === recipientLower)) {
    return decision(false, `recipient ${input.recipient} is a blocked team/funder wallet`, checks, summary);
  }

  // 5. Rate deviation vs the preview.
  const deviationBps = rateBpsDeviation(
    input.quoteBuyIdrxBase,
    input.sellAmountUsdtBase,
    input.previewBuyIdrxBase,
    input.sellAmountUsdtBase,
  );
  checks.rate = `firm quote deviates ${deviationBps} bps from preview (max ${limits.maxRateDeviationBps})`;
  if (deviationBps > limits.maxRateDeviationBps) {
    return decision(
      false,
      `quote deviated ${deviationBps} bps from preview, beyond ${limits.maxRateDeviationBps} bps`,
      checks,
      summary,
    );
  }

  // 6. Cooldown between payouts.
  const sinceLast = input.state.lastPayoutAtMs === 0 ? Number.POSITIVE_INFINITY : input.state.nowMs - input.state.lastPayoutAtMs;
  checks.cooldown = `${sinceLast === Number.POSITIVE_INFINITY ? 'no prior payout' : `${Math.floor(sinceLast / 1000)}s since last payout`} (min ${limits.cooldownMs / 1000}s)`;
  if (sinceLast < limits.cooldownMs) {
    return decision(
      false,
      `cooldown: only ${Math.floor(sinceLast / 1000)}s since last payout, need ${limits.cooldownMs / 1000}s`,
      checks,
      summary,
    );
  }

  return decision(true, `all gates passed, rate deviation ${deviationBps} bps`, checks, summary);
}

/** One journal line: the decision plus what it was about. */
export interface JournalEntry {
  ts: string;
  decision: 'approved' | 'rejected';
  reason: string;
  rationaleHash: Hex;
  sellAmountUsdtBase: string;
  quoteBuyIdrxBase: string;
  recipient: string;
  checks: PayoutDecision['checks'];
}

export function appendJournal(journalPath: string, entry: JournalEntry): void {
  appendFileSync(journalPath, `${JSON.stringify(entry)}\n`, 'utf8');
}

/**
 * Rebuild today's payout state from the journal (UTC day). Only approved
 * payouts count toward the daily cap and the cooldown.
 */
export function loadJournalState(journalPath: string, nowMs: number): PayoutState {
  const state: PayoutState = { dailySpentUsdtBase: 0n, lastPayoutAtMs: 0, nowMs };
  if (!existsSync(journalPath)) return state;
  const today = new Date(nowMs).toISOString().slice(0, 10);
  for (const line of readFileSync(journalPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let entry: JournalEntry;
    try {
      entry = JSON.parse(line) as JournalEntry;
    } catch {
      continue;
    }
    if (entry.decision !== 'approved') continue;
    const tsMs = Date.parse(entry.ts);
    if (Number.isNaN(tsMs)) continue;
    if (entry.ts.slice(0, 10) === today) {
      state.dailySpentUsdtBase += BigInt(entry.sellAmountUsdtBase);
    }
    if (tsMs > state.lastPayoutAtMs) state.lastPayoutAtMs = tsMs;
  }
  return state;
}
