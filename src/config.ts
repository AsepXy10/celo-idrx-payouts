/**
 * Static configuration for the IDR Payout agent (Celo mainnet, chain 42220).
 *
 * All addresses were confirmed in two sources (Textile address book + Loops
 * House page) — see research-brief-2026-12-02.md §1.2. Only the PUBLIC
 * burner wallet address appears here; no private key, mnemonic, or seed
 * phrase ever belongs in this file.
 */
import 'dotenv/config';
import { getAddress, type Address, type PublicClient, type WalletClient } from 'viem';

export const CHAIN_ID = 42220;
export const RPC_URL = process.env.RPC_URL ?? 'https://forno.celo.org';
export const TEXTILE_API_BASE = 'https://api.textilecredit.com/v2';

/**
 * Client types for helper functions. viem's PublicClient/WalletClient are
 * generic over transport/chain/account, and two different instantiations
 * are not mutually assignable — so helpers take the any-generic form and
 * callers pass whatever concrete client createPublicClient /
 * createWalletClient returned.
 */
export type AnyPublicClient = PublicClient<any, any, any>;
export type AnyWalletClient = WalletClient<any, any, any>;

/** USDT (Tether) on Celo — 6 decimals. */
export const USDT: Address = getAddress('0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e');
/** IDRX (Indonesian-rupiah stablecoin) on Celo — 2 decimals. */
export const IDRX: Address = getAddress('0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22');
/** Textile LimitOrderReactor — the contract that pulls USDT and settles the swap. */
export const TEXTILE_REACTOR: Address = getAddress('0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3');
/** Textile fee controller on Celo (taker fee 0.02% / 2 bps, taken inside the quote). */
export const FEE_CONTROLLER: Address = getAddress('0x356f4FBe18893997D2F893AE8860eD6060b4521d');
/** Canonical Permit2. */
export const PERMIT2: Address = getAddress('0x000000000022D473030F116dDEE9F6B43aC78BA3');
/** ERC-8004 Identity Registry (Celo mainnet). */
export const ERC8004_IDENTITY_REGISTRY: Address = getAddress(
  '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
);
/** ERC-8004 Reputation Registry (Celo mainnet). */
export const ERC8004_REPUTATION_REGISTRY: Address = getAddress(
  '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63',
);

export const USDT_DECIMALS = 6;
export const IDRX_DECIMALS = 2;
/** Textile taker fee on Celo, in basis points (already inside takerPays). */
export const TAKER_FEE_BPS = 2;

/**
 * Public burner wallet used as the agent (taker) wallet in the demo.
 * This is an address, not a secret. The matching private key lives only in
 * the operator's local .env as PRIVATE_KEY and is never printed or committed.
 */
export const AGENT_WALLET: Address = getAddress(
  process.env.AGENT_WALLET ?? '0x27Fd42D8052DFaF83218D36aa61711eB3c6fE8F8',
);

/** ERC-8021 attribution code assigned at Loops House registration. */
export const ATTRIBUTION_CODE = process.env.ATTRIBUTION_CODE ?? 'celo_test1234';
/** Optional Textile API key. Leave empty for the keyless wallet-only path. */
export const TEXTILE_API_KEY: string | undefined = process.env.TEXTILE_API_KEY || undefined;
/** ERC-8004 agentId, filled in after register() (see src/erc8004.ts). */
export const AGENT_ID: string | undefined = process.env.AGENT_ID || undefined;

/** Wallets that may never receive a payout (team / funder wallets). */
export function blockedRecipients(): Address[] {
  const raw = process.env.BLOCKED_RECIPIENTS ?? '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => getAddress(s as `0x${string}`));
}
