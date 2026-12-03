/**
 * IDR Payout — one payout, end to end.
 *
 *   npm start -- --sell-usdt 2 --recipient 0x<freelancer> [--dry-run]
 *              [--freelancer-name "Ayu"] [--job "Logo design"]
 *
 * Flow: preview -> firm quote -> policy check -> approve (confirm BEFORE
 * the swap) -> clock re-check -> swap (tagged) -> submit -> poll status ->
 * IDRX transfer to the freelancer (tagged) -> verify both txs.
 *
 * --dry-run stops before any broadcast (before approve). With PRIVATE_KEY
 * set it still fetches the firm quote and runs the full policy check; without
 * a key it policy-checks against the preview numbers instead (the firm quote
 * needs a takerProof signature from the agent wallet, which is signing, not
 * broadcasting — but a dry run must never require a key).
 *
 * Safety: PRIVATE_KEY is read only from the local .env, never printed.
 * The attribution code is verified against the repo slug at startup when it
 * is not the dev placeholder. The payout recipient must be a real person
 * outside the team — never the agent wallet, never a funder wallet.
 */
import 'dotenv/config';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  isAddress,
  type Address,
  type Hex,
} from 'viem';
import { celo } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import {
  AGENT_WALLET,
  blockedRecipients,
  IDRX,
  RPC_URL,
  TEXTILE_API_KEY,
} from './config.js';
import { idrxBaseToHuman, usdtBaseToHuman, usdtToBase } from './amounts.js';
import {
  broadcastSwap,
  encodeTransfer,
  ensureApproval,
  pollStatus,
  previewQuote,
  requestQuote,
  submitTx,
  TextileError,
  type FirmQuote,
} from './textile.js';
import {
  getAttributionCode,
  hasAttributionTag,
  tagCallData,
  verifyAssignedCode,
  verifyTransaction,
} from './attribution.js';
import {
  appendJournal,
  evaluatePayout,
  loadJournalState,
  type JournalEntry,
} from './policy.js';

const REPO_SLUG = 'AsepXy10/celo-idrx-payouts';
const JOURNAL_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'journal.jsonl');

interface CliArgs {
  sellUsdt: string;
  recipient: Address;
  dryRun: boolean;
  freelancerName: string;
  job: string;
}

function parseArgs(argv: string[]): CliArgs {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
  };
  const sellUsdt = get('--sell-usdt');
  const recipientRaw = get('--recipient');
  if (!sellUsdt) throw new Error('missing --sell-usdt <amount in USDT, e.g. 2>');
  if (!recipientRaw || !isAddress(recipientRaw)) {
    throw new Error('missing or invalid --recipient <0x address of the freelancer>');
  }
  return {
    sellUsdt,
    recipient: getAddress(recipientRaw),
    dryRun: argv.includes('--dry-run'),
    freelancerName: get('--freelancer-name') ?? 'freelancer',
    job: get('--job') ?? 'freelance work',
  };
}

function loadAccount(): ReturnType<typeof privateKeyToAccount> | undefined {
  const pk = process.env.PRIVATE_KEY;
  if (!pk) return undefined;
  if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) {
    throw new Error('PRIVATE_KEY malformed in .env (expected 0x + 64 hex chars)');
  }
  const account = privateKeyToAccount(pk as Hex);
  if (account.address.toLowerCase() !== AGENT_WALLET.toLowerCase()) {
    throw new Error(
      `PRIVATE_KEY does not match AGENT_WALLET ${AGENT_WALLET} (got ${account.address}) — refusing to run`,
    );
  }
  return account;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const sellAmountBase = usdtToBase(args.sellUsdt);
  console.log(`IDR Payout — ${args.sellUsdt} USDT -> IDRX -> ${args.freelancerName} (${args.job})`);
  console.log(`Recipient: ${args.recipient}`);
  console.log(`Mode: ${args.dryRun ? 'DRY RUN (no broadcast)' : 'LIVE'}`);

  // Attribution code: verify the assigned code once, before any transaction.
  const code = getAttributionCode();
  if (code !== 'celo_test1234') {
    verifyAssignedCode(REPO_SLUG);
    console.log(`Attribution code verified against ${REPO_SLUG}: ${code}`);
  } else {
    console.log('WARNING: using dev placeholder attribution code celo_test1234 (not credited).');
  }

  const publicClient = createPublicClient({ chain: celo, transport: http(RPC_URL) });
  const account = loadAccount();

  // 1. Preview — indicative price, no RFQ slot taken.
  const preview = await previewQuote({
    sellAmount: sellAmountBase.toString(),
    apiKey: TEXTILE_API_KEY,
  });
  if (preview.status === 'no_quote') {
    throw new TextileError(
      'no_quote',
      `no preview quote for ${args.sellUsdt} USDT (${preview.reason ?? 'no reason given'}). ` +
        `Available sell: ${preview.availableSellAmount ?? 'n/a'}. Retry smaller or later.`,
    );
  }
  console.log(
    `Preview: ${usdtBaseToHuman(BigInt(preview.takerPays))} USDT -> ` +
      `${idrxBaseToHuman(BigInt(preview.buyAmount))} IDRX (fee ${idrxBaseToHuman(BigInt(preview.feeAmount))} IDRX)`,
  );

  // 2. Firm quote — needs a takerProof signature, so a keyless dry run
  //    policy-checks against the preview numbers instead.
  let quoteBuyIdrxBase = BigInt(preview.buyAmount);
  let firm: FirmQuote | undefined;
  if (account) {
    const quote = await requestQuote({
      sellAmount: sellAmountBase.toString(),
      taker: AGENT_WALLET,
      account,
      apiKey: TEXTILE_API_KEY,
    });
    if (quote.status === 'no_quote') {
      throw new TextileError(
        'no_quote',
        `no firm quote for ${args.sellUsdt} USDT (${quote.reason ?? 'no reason given'}). ` +
          `Available sell: ${quote.availableSellAmount ?? 'n/a'}.`,
      );
    }
    firm = quote as FirmQuote;
    quoteBuyIdrxBase = BigInt(firm.quote.buyAmount);
    console.log(
      `Firm quote ${firm.rfqId}: takerPays ${usdtBaseToHuman(BigInt(firm.quote.takerPays))} USDT, ` +
        `buy ${idrxBaseToHuman(quoteBuyIdrxBase)} IDRX, expires ${firm.quote.expiresAt}`,
    );
  } else if (args.dryRun) {
    console.log('No PRIVATE_KEY — dry run policy-checks against the preview numbers (no firm quote).');
  } else {
    throw new Error('PRIVATE_KEY missing in .env — required for a live payout (and for the firm quote)');
  }

  // 3. Policy check.
  mkdirSync(dirname(JOURNAL_PATH), { recursive: true });
  const state = loadJournalState(JOURNAL_PATH, Date.now());
  const decision = evaluatePayout({
    sellAmountUsdtBase: sellAmountBase,
    previewBuyIdrxBase: BigInt(preview.buyAmount),
    quoteBuyIdrxBase,
    recipient: args.recipient,
    agentWallet: AGENT_WALLET,
    blockedRecipients: blockedRecipients(),
    state,
  });
  console.log(decision.rationale);
  const journalEntry: JournalEntry = {
    ts: new Date().toISOString(),
    decision: decision.allowed ? 'approved' : 'rejected',
    reason: decision.reason,
    rationaleHash: decision.rationaleHash,
    sellAmountUsdtBase: sellAmountBase.toString(),
    quoteBuyIdrxBase: quoteBuyIdrxBase.toString(),
    recipient: args.recipient,
    checks: decision.checks,
  };
  appendJournal(JOURNAL_PATH, journalEntry);
  if (!decision.allowed) {
    console.log('Payout rejected by policy. Quote left to expire (cancelling does not free the RFQ slot).');
    process.exit(1);
  }

  if (args.dryRun) {
    console.log(
      'DRY RUN — stopping here. Next steps would be: approve -> swap (tagged) -> submit -> poll -> payout transfer (tagged).',
    );
    process.exit(0);
  }

  // From here on a key and a firm quote both exist (enforced above).
  const walletClient = createWalletClient({ account: account!, chain: celo, transport: http(RPC_URL) });
  const firmQuote = firm!;

  // 4. Approve takerPays USDT to the reactor; must confirm BEFORE the swap.
  const approval = await ensureApproval({
    publicClient,
    walletClient,
    owner: AGENT_WALLET,
    amount: BigInt(firmQuote.quote.takerPays),
  });
  console.log(
    approval.txHash
      ? `Approval confirmed: ${approval.txHash}${approval.reset ? ' (reset-to-zero first)' : ''}`
      : 'Allowance already covered takerPays — no approval tx needed.',
  );

  // 5. Swap — tagged, clock re-checked inside broadcastSwap.
  const { hash: swapHash, receipt } = await broadcastSwap({
    publicClient,
    walletClient,
    account: AGENT_WALLET,
    quote: firmQuote,
    tagData: tagCallData,
  });
  console.log(`Swap broadcast: ${swapHash} (status ${receipt.status})`);
  if (receipt.status !== 'success') {
    throw new Error(`swap tx ${swapHash} reverted on-chain`);
  }

  // 6. Submit + poll.
  await submitTx({ rfqId: firmQuote.rfqId, txHash: swapHash, claimToken: firmQuote.claimToken });
  console.log(`Submitted tx hash to Textile (rfq ${firmQuote.rfqId}). Polling status…`);
  const status = await pollStatus({ rfqId: firmQuote.rfqId, claimToken: firmQuote.claimToken });
  console.log(`RFQ status: ${status.status} (settled buy ${status.settledBuyAmount ?? 'n/a'} IDRX base)`);
  if (status.status !== 'filled') {
    throw new Error(`RFQ did not fill (status ${status.status}) — payout aborted, USDT swap already settled on-chain`);
  }

  // 7. Payout leg — transfer the bought IDRX to the freelancer, tagged.
  const payoutAmount = BigInt(firmQuote.quote.buyAmount);
  const transferData = tagCallData(encodeTransfer(args.recipient, payoutAmount));
  if (!hasAttributionTag(transferData, code)) {
    throw new Error('internal error: payout transfer data lost its attribution tag');
  }
  const payoutHash = await walletClient.sendTransaction({
    account: AGENT_WALLET,
    to: IDRX,
    data: transferData,
    value: 0n,
  });
  const payoutReceipt = await publicClient.waitForTransactionReceipt({ hash: payoutHash });
  console.log(
    `Payout sent: ${payoutHash} (status ${payoutReceipt.status}) — ` +
      `${idrxBaseToHuman(payoutAmount)} IDRX to ${args.recipient}`,
  );
  if (payoutReceipt.status !== 'success') {
    throw new Error(`payout tx ${payoutHash} reverted on-chain`);
  }

  // 8. Verify both txs carry the tag on-chain.
  const swapTag = await verifyTransaction(publicClient, swapHash);
  const payoutTag = await verifyTransaction(publicClient, payoutHash);
  console.log(`Swap tag verified: ${JSON.stringify(swapTag)}`);
  console.log(`Payout tag verified: ${JSON.stringify(payoutTag)}`);
  if (!swapTag || !payoutTag) {
    console.log('WARNING: one of the txs did not verify with a tag — check before submitting evidence.');
  }

  console.log(
    `\nDONE — paid ${args.freelancerName} ${idrxBaseToHuman(payoutAmount)} IDRX for "${args.job}".\n` +
      `Swap tx: ${swapHash}\nPayout tx: ${payoutHash}\n` +
      `Record both hashes + the ERC-8004 agentId in README.md "Demo evidence".`,
  );
}

main().catch((err) => {
  console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
