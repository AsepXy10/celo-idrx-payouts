/**
 * ERC-8004 agent registration on Celo mainnet (Identity Registry).
 *
 * Steps: publish agent.json first (any HTTPS URL, IPFS, or data: URI) ->
 * register(agentURI) from the owner wallet -> read the agentId from the
 * Registered event on the receipt (NOT from the return value, which is
 * _lastId at simulation time and is wrong if anyone else registers first)
 * -> update agent.json with the registrations entry -> setAgentURI if the
 * URI changes.
 *
 * Gas is a single ERC-721 mint (Celo docs: a typical tx costs below $0.01);
 * the 0.25 CELO faucet covers it many times over.
 */
import {
  decodeEventLog,
  parseAbi,
  parseAbiItem,
  type Address,
  type Hex,
} from 'viem';
import { ERC8004_IDENTITY_REGISTRY } from './config.js';
import type { AnyPublicClient, AnyWalletClient } from './config.js';
import { celo } from 'viem/chains';
const IDENTITY_ABI = parseAbi([
  'function register(string agentURI) returns (uint256 agentId)',
  'function register(string agentURI, (string key, bytes value)[] metadata) returns (uint256 agentId)',
  'function register() returns (uint256 agentId)',
  'function setAgentURI(uint256 agentId, string newURI)',
  'function ownerOf(uint256 agentId) view returns (address)',
  'function tokenURI(uint256 agentId) view returns (string)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
  'event URIUpdated(uint256 indexed agentId, string newURI)',
]);

const REGISTERED_EVENT = parseAbiItem(
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
);

/**
 * Register the agent and return its agentId, read from the Registered event
 * in the mined receipt.
 */
export async function registerAgent(args: {
  publicClient: AnyPublicClient;
  walletClient: AnyWalletClient;
  account: Address;
  agentURI: string;
}): Promise<{ agentId: bigint; txHash: Hex }> {
  const hash = await args.walletClient.writeContract({
    address: ERC8004_IDENTITY_REGISTRY,
    abi: IDENTITY_ABI,
    functionName: 'register',
    args: [args.agentURI],
    chain: celo,
    account: args.account,
  });
  const receipt = await args.publicClient.waitForTransactionReceipt({ hash });
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== ERC8004_IDENTITY_REGISTRY.toLowerCase()) continue;
    try {
      const decoded = decodeEventLog({
        abi: [REGISTERED_EVENT],
        data: log.data,
        topics: log.topics,
      });
      return { agentId: decoded.args.agentId as bigint, txHash: hash };
    } catch {
      // Not the Registered event — keep scanning.
    }
  }
  throw new Error(`Registered event not found in receipt of ${hash} — registration may have failed`);
}
/** Point an existing agentId at a new registration-file URI. */
export async function setAgentURI(args: {
  publicClient: AnyPublicClient;
  walletClient: AnyWalletClient;
  account: Address;
  agentId: bigint;
  newURI: string;
}): Promise<Hex> {
  const hash = await args.walletClient.writeContract({
    address: ERC8004_IDENTITY_REGISTRY,
    abi: IDENTITY_ABI,
    functionName: 'setAgentURI',
    args: [args.agentId, args.newURI],
    chain: celo,
    account: args.account,
  });
  await args.publicClient.waitForTransactionReceipt({ hash });
  return hash;
}

/** Read the owner of an agentId (verification). */
export async function getAgentOwner(
  publicClient: AnyPublicClient,
  agentId: bigint,
): Promise<Address> {
  return publicClient.readContract({
    address: ERC8004_IDENTITY_REGISTRY,
    abi: IDENTITY_ABI,
    functionName: 'ownerOf',
    args: [agentId],
  }) as Promise<Address>;
}

/** Read the registration-file URI of an agentId (verification). */
export async function getAgentURI(publicClient: AnyPublicClient, agentId: bigint): Promise<string> {
  return publicClient.readContract({
    address: ERC8004_IDENTITY_REGISTRY,
    abi: IDENTITY_ABI,
    functionName: 'tokenURI',
    args: [agentId],
  }) as Promise<string>;
}
