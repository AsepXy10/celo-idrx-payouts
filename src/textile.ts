/**
 * Textile FX RFQ API v2 client (keyless, wallet-only path).
 *
 * Flow: preview -> request (firm quote, EIP-712 takerProof) -> approve
 * (USDT approve(0) reset quirk, must confirm BEFORE the swap) -> swap
 * (broadcast transactions.swap ONLY, never the top-level encodedOrder) ->
 * submit (X-Rfq-Claim) -> poll status.
 *
 * Rules baked in from the research brief:
 * - All amounts are base-unit STRINGS, never floats.
 * - /rfq/request blocks while makers answer; client timeout is 75 s.
 * - no_quote is a 200, not an error.
 * - 429 rate_limited: max 4 outstanding RFQs; a slot frees only when a quote
 *   fills or its latestOrderDeadline passes — cancelling does NOT free it.
 * - Re-check the clock (Date.now() < expiresAt) immediately before broadcast.
 * - Store the claimToken: it is returned once and authorizes submit/status.
 */
import { randomBytes } from 'node:crypto';
import {
  encodeFunctionData,
  parseAbi,
  type Address,
  type Hex,
  type LocalAccount,
  type TransactionReceipt,
} from 'viem';
import { CHAIN_ID, IDRX, TEXTILE_API_BASE, TEXTILE_REACTOR, USDT } from './config.js';
import type { AnyPublicClient, AnyWalletClient } from './config.js';
import { celo } from 'viem/chains';

/** /rfq/request blocks up to ~70 s server-side (reply budget + preflight). */
export const RFQ_REQUEST_TIMEOUT_MS = 75_000;
/** Terminal RFQ statuses — polling stops on any of these. */
export const TERMINAL_STATUSES = new Set(['filled', 'failed', 'expired', 'no_quote']);

export class TextileError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'TextileError';
  }
}

const ERC20_ABI = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
]);

export interface PreviewResult {
  status: 'preview' | 'no_quote';
  sellAmount: string;
  buyAmount: string;
  feeAmount: string;
  takerPays: string;
  rateRay: string;
  availableSellAmount?: string;
  availableBuyAmount?: string;
  reason?: string;
  retryAfterMs?: number;
}

export interface FirmQuote {
  rfqId: string;
  claimToken: string;
  status: 'quoted';
  quote: {
    takerPays: string;
    buyAmount: string;
    feeAmount: string;
    reactor: Address;
    expiresAt: string;
    orderDeadline: string;
    latestOrderDeadline: string;
    quoteTtlMs: number;
  };
  transactions: {
    approval?: { to: Address; data: Hex; value: string };
    swap: { to: Address; data: Hex; value: string };
  };
}

export interface RfqStatusResult {
  rfqId: string;
  status: string;
  sellAmount?: string;
  buyAmount?: string;
  settledSellAmount?: string;
  settledBuyAmount?: string;
  txHash?: string;
}

export interface NoQuoteResult {
  status: 'no_quote';
  reason?: string;
  availableSellAmount?: string;
  availableBuyAmount?: string;
  retryAfterMs?: number;
}

async function postJson(
  path: string,
  body: unknown,
  opts: { timeoutMs?: number; apiKey?: string; claimToken?: string } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
    if (opts.claimToken) headers['X-Rfq-Claim'] = opts.claimToken;
    const res = await fetch(`${TEXTILE_API_BASE}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, json };
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      throw new TextileError('timeout', `POST ${path} timed out after ${opts.timeoutMs ?? 30_000} ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(
  path: string,
  opts: { claimToken?: string } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (opts.claimToken) headers['X-Rfq-Claim'] = opts.claimToken;
  const res = await fetch(`${TEXTILE_API_BASE}${path}`, { headers });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

function asString(v: unknown, field: string): string {
  if (typeof v !== 'string' || v === '') {
    throw new TextileError('bad_response', `Textile response missing string field ${field}`);
  }
  return v;
}

/** Indicative price for a size. No auth, no taker, no RFQ slot taken. */
export async function previewQuote(args: {
  sellAmount: string;
  apiKey?: string;
}): Promise<PreviewResult | NoQuoteResult> {
  const { status, json } = await postJson(
    '/rfq/preview',
    {
      chainId: CHAIN_ID,
      sellToken: USDT,
      buyToken: IDRX,
      sellAmount: args.sellAmount,
    },
    { apiKey: args.apiKey },
  );
  if (status === 429) {
    throw new TextileError(
      'rate_limited',
      'Textile rate limit: max 4 outstanding RFQs',
      typeof json.retryAfterMs === 'number' ? json.retryAfterMs : undefined,
    );
  }
  if (status !== 200) {
    throw new TextileError('preview_failed', `preview returned HTTP ${status}: ${JSON.stringify(json)}`);
  }
  if (json.status === 'no_quote') {
    return {
      status: 'no_quote',
      reason: typeof json.reason === 'string' ? json.reason : undefined,
      availableSellAmount: typeof json.availableSellAmount === 'string' ? json.availableSellAmount : undefined,
      availableBuyAmount: typeof json.availableBuyAmount === 'string' ? json.availableBuyAmount : undefined,
      retryAfterMs: typeof json.retryAfterMs === 'number' ? json.retryAfterMs : undefined,
    };
  }
  return {
    status: 'preview',
    sellAmount: asString(json.sellAmount, 'sellAmount'),
    buyAmount: asString(json.buyAmount, 'buyAmount'),
    feeAmount: asString(json.feeAmount, 'feeAmount'),
    takerPays: asString(json.takerPays, 'takerPays'),
    rateRay: asString(json.rateRay, 'rateRay'),
    availableSellAmount: typeof json.availableSellAmount === 'string' ? json.availableSellAmount : undefined,
  };
}

/** Live price ladder for the Celo corridors (min/max size per pair). */
export async function getLevels(): Promise<Record<string, unknown>> {
  const { status, json } = await getJson(`/rfq/levels?chainId=${CHAIN_ID}`);
  if (status !== 200) {
    throw new TextileError('levels_failed', `levels returned HTTP ${status}: ${JSON.stringify(json)}`);
  }
  return json;
}

export interface TakerProof {
  nonce: Hex;
  issuedAt: number;
  signature: Hex;
}

/**
 * Proof of control for the keyless path: EIP-712 TakerControl signed by the
 * taker wallet. issuedAt is Unix milliseconds and must be within 60 s of
 * Textile's clock.
 */
export async function signTakerProof(account: LocalAccount): Promise<TakerProof> {
  const nonce = `0x${randomBytes(32).toString('hex')}` as Hex;
  const issuedAt = Date.now();
  const signature = await account.signTypedData({
    domain: { name: 'Textile Taker Control', version: '1', chainId: CHAIN_ID },
    types: {
      TakerControl: [
        { name: 'taker', type: 'address' },
        { name: 'chainId', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
        { name: 'issuedAt', type: 'uint256' },
      ],
    },
    primaryType: 'TakerControl',
    message: {
      taker: account.address,
      chainId: BigInt(CHAIN_ID),
      nonce,
      issuedAt: BigInt(issuedAt),
    },
  });
  return { nonce, issuedAt, signature };
}

function parseFirmQuote(json: Record<string, unknown>): FirmQuote {
  const quote = json.quote as Record<string, unknown> | undefined;
  const txs = json.transactions as Record<string, unknown> | undefined;
  const swap = txs?.swap as Record<string, unknown> | undefined;
  if (!quote || !swap) {
    throw new TextileError('bad_response', `firm quote missing quote/transactions.swap: ${JSON.stringify(json)}`);
  }
  return {
    rfqId: asString(json.rfqId, 'rfqId'),
    claimToken: asString(json.claimToken, 'claimToken'),
    status: 'quoted',
    quote: {
      takerPays: asString(quote.takerPays, 'quote.takerPays'),
      buyAmount: asString(quote.buyAmount, 'quote.buyAmount'),
      feeAmount: asString(quote.feeAmount, 'quote.feeAmount'),
      reactor: asString(quote.reactor, 'quote.reactor') as Address,
      expiresAt: asString(quote.expiresAt, 'quote.expiresAt'),
      orderDeadline: asString(quote.orderDeadline, 'quote.orderDeadline'),
      latestOrderDeadline: asString(quote.latestOrderDeadline, 'quote.latestOrderDeadline'),
      quoteTtlMs: typeof quote.quoteTtlMs === 'number' ? quote.quoteTtlMs : 60_000,
    },
    transactions: {
      swap: {
        to: asString(swap.to, 'transactions.swap.to') as Address,
        data: asString(swap.data, 'transactions.swap.data') as Hex,
        value: typeof swap.value === 'string' ? swap.value : '0',
      },
    },
  };
}

/**
 * Firm quote: signed maker orders + calldata to execute. Keyless callers send
 * takerProof; with an API key the proof is omitted. A verified proof earns a
 * ~12 h grant (IP-bound without a key), so we send unsigned first and sign
 * again only on 401 proof_of_control_required.
 */
export async function requestQuote(args: {
  sellAmount: string;
  taker: Address;
  account: LocalAccount;
  apiKey?: string;
}): Promise<FirmQuote | NoQuoteResult> {
  const body: Record<string, unknown> = {
    chainId: CHAIN_ID,
    sellToken: USDT,
    buyToken: IDRX,
    sellAmount: args.sellAmount,
    taker: args.taker,
  };
  let res = await postJson('/rfq/request', body, {
    timeoutMs: RFQ_REQUEST_TIMEOUT_MS,
    apiKey: args.apiKey,
  });
  if (res.status === 401 && !args.apiKey) {
    // Proof of control required — sign TakerControl and retry once.
    const proof = await signTakerProof(args.account);
    res = await postJson(
      '/rfq/request',
      { ...body, takerProof: proof },
      { timeoutMs: RFQ_REQUEST_TIMEOUT_MS },
    );
  }
  if (res.status === 429) {
    throw new TextileError(
      'rate_limited',
      'Textile rate limit: max 4 outstanding RFQs',
      typeof res.json.retryAfterMs === 'number' ? res.json.retryAfterMs : undefined,
    );
  }
  if (res.status === 400) {
    throw new TextileError(
      'below_floor',
      `firm quote rejected (HTTP 400 — likely below the $1 notional floor): ${JSON.stringify(res.json)}`,
    );
  }
  if (res.status !== 200) {
    throw new TextileError('request_failed', `request returned HTTP ${res.status}: ${JSON.stringify(res.json)}`);
  }
  if (res.json.status === 'no_quote') {
    return {
      status: 'no_quote',
      reason: typeof res.json.reason === 'string' ? res.json.reason : undefined,
      availableSellAmount:
        typeof res.json.availableSellAmount === 'string' ? res.json.availableSellAmount : undefined,
      availableBuyAmount:
        typeof res.json.availableBuyAmount === 'string' ? res.json.availableBuyAmount : undefined,
      retryAfterMs: typeof res.json.retryAfterMs === 'number' ? res.json.retryAfterMs : undefined,
    };
  }
  return parseFirmQuote(res.json);
}

/**
 * Approve takerPays USDT to the reactor. USDT-style tokens reject
 * approve(nonzero -> nonzero), so a standing nonzero allowance below the
 * required amount is first reset to 0 and confirmed. The approval MUST
 * confirm before the swap is broadcast — the reactor pulls the sell token
 * inside executeBatch, so a same-block race reverts the swap.
 * Returns the approval tx hash, or null when the allowance already covered it.
 */
export async function ensureApproval(args: {
  publicClient: AnyPublicClient;
  walletClient: AnyWalletClient;
  owner: Address;
  amount: bigint;
}): Promise<{ txHash: Hex | null; reset: boolean }> {
  const allowance = (await args.publicClient.readContract({
    address: USDT,
    abi: ERC20_ABI,
    functionName: 'allowance',
    args: [args.owner, TEXTILE_REACTOR],
  })) as bigint;
  if (allowance >= args.amount) return { txHash: null, reset: false };

  let reset = false;
  if (allowance > 0n) {
    const resetHash = await args.walletClient.writeContract({
      address: USDT,
      abi: ERC20_ABI,
      functionName: 'approve',
      args: [TEXTILE_REACTOR, 0n],
      chain: celo,
      account: args.owner,
    });
    await args.publicClient.waitForTransactionReceipt({ hash: resetHash });
    reset = true;
  }
  const hash = await args.walletClient.writeContract({
    address: USDT,
    abi: ERC20_ABI,
    functionName: 'approve',
    args: [TEXTILE_REACTOR, args.amount],
    chain: celo,
    account: args.owner,
  });
  await args.publicClient.waitForTransactionReceipt({ hash });
  return { txHash: hash, reset };
}

/**
 * Broadcast transactions.swap (the ONLY calldata to send — never the
 * top-level encodedOrder/signature, which is only the first order of a
 * possible multi-maker batch). Re-checks the quote clock immediately before
 * sending: past expiresAt, Textile rejects /submit and stops counting the
 * quote, so a stale quote must be re-requested instead.
 */
export async function broadcastSwap(args: {
  publicClient: AnyPublicClient;
  walletClient: AnyWalletClient;
  account: Address;
  quote: FirmQuote;
  /** Optional transform applied to swap data (e.g. the attribution tag). */
  tagData?: (data: Hex) => Hex;
}): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
  const expiresAtMs = Date.parse(args.quote.quote.expiresAt);
  if (Number.isNaN(expiresAtMs)) {
    throw new TextileError('bad_response', `quote.expiresAt is not a date: ${args.quote.quote.expiresAt}`);
  }
  if (Date.now() >= expiresAtMs) {
    throw new TextileError(
      'quote_expired',
      `quote expired at ${args.quote.quote.expiresAt} — request a new quote, do not send`,
    );
  }
  const data = args.tagData
    ? args.tagData(args.quote.transactions.swap.data)
    : args.quote.transactions.swap.data;
  const hash = await args.walletClient.sendTransaction({
    account: args.account,
    // chain: undefined = use the chain the client was created with (celo).
    // Required by the type when the client is the any-generic helper form.
    chain: undefined,
    to: args.quote.transactions.swap.to,
    data,
    value: 0n, // fee is taken in the sell token, not native CELO
  });
  const receipt = await args.publicClient.waitForTransactionReceipt({ hash });
  return { hash, receipt };
}

/** Report the swap tx hash after broadcast (courtesy, idempotent). */
export async function submitTx(args: {
  rfqId: string;
  txHash: Hex;
  claimToken: string;
}): Promise<void> {
  const { status, json } = await postJson(
    `/rfq/${args.rfqId}/submit`,
    { txHash: args.txHash },
    { claimToken: args.claimToken },
  );
  if (status === 404) {
    throw new TextileError('unknown_rfq', `submit: unknown rfqId or wrong claimToken for ${args.rfqId}`);
  }
  if (status !== 200 && status !== 202) {
    throw new TextileError('submit_failed', `submit returned HTTP ${status}: ${JSON.stringify(json)}`);
  }
}

/** Current status of an RFQ (same auth as submit). */
export async function getRfqStatus(args: {
  rfqId: string;
  claimToken: string;
}): Promise<RfqStatusResult> {
  const { status, json } = await getJson(`/rfq/${args.rfqId}`, { claimToken: args.claimToken });
  if (status === 404) {
    throw new TextileError('unknown_rfq', `status: unknown rfqId or wrong claimToken for ${args.rfqId}`);
  }
  if (status !== 200) {
    throw new TextileError('status_failed', `status returned HTTP ${status}: ${JSON.stringify(json)}`);
  }
  return {
    rfqId: args.rfqId,
    status: asString(json.status, 'status'),
    sellAmount: typeof json.sellAmount === 'string' ? json.sellAmount : undefined,
    buyAmount: typeof json.buyAmount === 'string' ? json.buyAmount : undefined,
    settledSellAmount: typeof json.settledSellAmount === 'string' ? json.settledSellAmount : undefined,
    settledBuyAmount: typeof json.settledBuyAmount === 'string' ? json.settledBuyAmount : undefined,
    txHash: typeof json.txHash === 'string' ? json.txHash : undefined,
  };
}

/** Poll until a terminal status (filled/failed/expired/no_quote) or attempts run out. */
export async function pollStatus(args: {
  rfqId: string;
  claimToken: string;
  intervalMs?: number;
  maxAttempts?: number;
}): Promise<RfqStatusResult> {
  const intervalMs = args.intervalMs ?? 5_000;
  const maxAttempts = args.maxAttempts ?? 24;
  let last: RfqStatusResult | undefined;
  for (let i = 0; i < maxAttempts; i++) {
    last = await getRfqStatus({ rfqId: args.rfqId, claimToken: args.claimToken });
    if (TERMINAL_STATUSES.has(last.status)) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new TextileError(
    'poll_timeout',
    `RFQ ${args.rfqId} did not reach a terminal status after ${maxAttempts} polls (last: ${last?.status})`,
  );
}

/** Plain ERC-20 transfer calldata (used for the payout leg). */
export function encodeTransfer(to: Address, amount: bigint): Hex {
  return encodeFunctionData({
    abi: ERC20_ABI,
    functionName: 'transfer',
    args: [to, amount],
  });
}
