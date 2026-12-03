/**
 * ERC-8021 attribution tags (Celo).
 *
 * The tag is a suffix appended to the END of transaction calldata; the EVM
 * discards trailing bytes, so execution semantics never change, and indexers
 * read only the LAST tag — never append a second suffix yourself.
 *
 * Where it goes (Loops FAQ):
 * - Swap tx: append to transactions.swap.data (keyless path). Do NOT set
 *   includeAttribution when using an API key — pick ONE tagging path.
 * - Payout transfer: append to the ERC-20 transfer calldata.
 * - Approval tx: NO tag (plain approve calldata).
 *
 * The code is assigned at Loops House registration (usually derived from the
 * GitHub repo). A self-derived code is a DIFFERENT value and will silently
 * never be credited — verify the assigned code against codeFromRepo at
 * startup. Before registration, local dev uses the placeholder celo_test1234.
 */
import { concat, type Hex } from 'viem';
import type { AnyPublicClient } from './config.js';
import {
  codeFromRepo,
  fromDataSuffix,
  toDataSuffix,
  verifyTx,
  type DecodedSuffix,
  type TxClient,
} from '@celo/attribution-tags';
import { ATTRIBUTION_CODE } from './config.js';

/** Placeholder for local dev only — never credited on any leaderboard. */
export const PLACEHOLDER_CODE = 'celo_test1234';

const CODE_RE = /^[a-z0-9_]{1,32}$/;

/** The attribution code in effect (env ATTRIBUTION_CODE or the placeholder). */
export function getAttributionCode(): string {
  const code = ATTRIBUTION_CODE;
  if (!CODE_RE.test(code)) {
    throw new Error(
      `Invalid attribution code ${JSON.stringify(code)} — codes must match [a-z0-9_]{1,32}`,
    );
  }
  return code;
}

/** Append the ERC-8021 suffix to calldata. Pure — safe to unit test.
 * Idempotent: if the data already ends with a tag carrying this code, it is
 * returned unchanged (indexers read only the last tag, so a second suffix
 * would be dead weight). */
export function tagCallData(data: Hex): Hex {
  const code = getAttributionCode();
  const existing = decodeTag(data);
  if (existing && existing.codes.includes(code)) return data;
  return concat([data, toDataSuffix(code)]);
}

/**
 * Decode the ERC-8021 tag from the tail of a transaction's calldata.
 * Returns null when the data carries no tag (e.g. a plain approval).
 */
export function decodeTag(data: Hex): DecodedSuffix | null {
  try {
    return fromDataSuffix(data);
  } catch {
    return null;
  }
}

/** True when the calldata ends with a tag (optionally the given code). */
export function hasAttributionTag(data: Hex, code?: string): boolean {
  const decoded = decodeTag(data);
  if (!decoded) return false;
  return code ? decoded.codes.includes(code) : decoded.codes.length > 0;
}

/**
 * Assert the configured code matches the code derived from the repo slug.
 * Throws on mismatch or while the dev placeholder is still configured —
 * call this once at startup before any mainnet transaction.
 */
export function verifyAssignedCode(repoSlug: string): string {
  const code = getAttributionCode();
  if (code === PLACEHOLDER_CODE) {
    throw new Error(
      'Attribution code is still the dev placeholder celo_test1234 — set ATTRIBUTION_CODE ' +
        'from Loops House registration before any mainnet transaction.',
    );
  }
  const derived = codeFromRepo(repoSlug);
  if (derived !== code) {
    throw new Error(
      `ATTRIBUTION_CODE ${code} does not match codeFromRepo('${repoSlug}') = ${derived}. ` +
        'Use the code assigned at Loops registration.',
    );
  }
  return code;
}

/**
 * Verify a mined transaction carries the tag, on-chain.
 * Should return { codes: ["celo_…"], schemaId: 0 }; null means the suffix
 * did not reach the wire. Takes a viem public client and adapts it to the
 * SDK's minimal TxClient shape.
 */
export async function verifyTransaction(
  publicClient: AnyPublicClient,
  hash: `0x${string}`,
): Promise<DecodedSuffix | null> {
  const client: TxClient = {
    getTransaction: async ({ hash: h }: { hash: `0x${string}` }) => {
      const tx = await publicClient.getTransaction({ hash: h });
      return tx ? { input: tx.input, to: tx.to } : null;
    },
    getTransactionReceipt: async ({ hash: h }: { hash: `0x${string}` }) => {
      const receipt = await publicClient.getTransactionReceipt({ hash: h });
      return receipt
        ? {
            status: receipt.status,
            logs: receipt.logs.map((l: { address: string; topics: readonly string[]; data: string }) => ({
              address: l.address,
              topics: [...l.topics] as string[],
              data: l.data,
            })),
          }
        : null;
    },
  };
  return verifyTx({ client, hash });
}
