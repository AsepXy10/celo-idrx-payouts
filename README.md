# IDR Payout — Celo "Agents Open for Business", Track 1 (Stablecoin Corridors)

A freelancer-payout agent on **Celo mainnet (chain 42220)**. It takes USDT from a
client, converts **USDT → IDRX** on [Textile FX](https://fx-docs.textilecredit.com)
(RFQ API v2, keyless wallet-only path), and pays a real freelancer in IDRX.
IDRX is the Indonesian-rupiah stablecoin, so this is the natural corridor for
paying Indonesian freelancers from USDT.

Built for the Celo **Agents Open for Business** hackathon
([rules](https://www.loops.house/agents-open-for-business)), Track 1
Stablecoin Corridors (Textile FX). Submissions close **Mon 7 Dec 2026 16:00 WIB**;
winners announced Fri 11 Dec 2026.

> **Honest funding note:** the hackathon USDT faucet gives **0.10 USDT**, but the
> Textile firm-quote floor on mainnet is **$1 of notional** (1.00 USDT for this
> corridor). The faucet USDT alone cannot fund a demo swap — the demo needs
> **≥ $1 of real USDT** (plus the 2 bps taker fee) funded from elsewhere
> (bridge / CEX / buy). The 0.25 CELO faucet covers gas and the ERC-8004
> registration.

## Architecture

```
src/
  config.ts       chain 42220, Forno RPC, token + contract addresses
  amounts.ts      base-unit math (IDRX 2dp vs USDT 6dp — never floats)
  textile.ts      Textile RFQ v2 client: preview / request / approve / swap /
                  submit / status (75 s client timeout on request)
  attribution.ts  ERC-8021 tag: append to swap + payout data, never approval
  policy.ts       payout guardrails (caps, recipient rules, rate deviation,
                  cooldown) + JSONL decision journal
  agent.ts        orchestrates one payout end to end (CLI)
  erc8004.ts      ERC-8004 register(agentURI) + setAgentURI helpers
agent.json        EIP-8004 registration-v1 file (publish, then register)
```

## The scored flow

1. **Preview** `POST /v2/rfq/preview` — indicative price, no RFQ slot taken.
2. **Firm quote** `POST /v2/rfq/request` — EIP-712 `TakerControl` proof signed
   by the agent wallet (keyless path, no API key). Quote TTL is 60 s.
3. **Policy check** — size caps, daily cap, recipient rules, firm-quote rate
   vs preview (max 100 bps deviation), cooldown. Rejected payouts are journaled
   and the quote is left to expire.
4. **Approve** `takerPays` USDT to the LimitOrderReactor — with the USDT
   `approve(0)` reset quirk when a nonzero allowance exists. The approval must
   **confirm before the swap** is broadcast.
5. **Swap** — broadcasts `transactions.swap` only (never the top-level
   `encodedOrder`), with the ERC-8021 attribution tag appended, after a
   clock re-check (`Date.now() < expiresAt`).
6. **Submit + poll** — `POST /v2/rfq/{id}/submit` with `X-Rfq-Claim`, then
   poll `GET /v2/rfq/{id}` until `filled`.
7. **Payout** — plain ERC-20 `transfer` of the bought IDRX to the freelancer's
   wallet, also tagged.
8. **Verify** — `verifyTx` on both tx hashes; both must return the tag.

Policy defaults (see `src/policy.ts`): max single payout 100 USDT, max daily
250 USDT, max rate deviation 100 bps, 60 s cooldown between payouts. Every
decision is written to `data/journal.jsonl` with a rationale hash.

## How to run

```bash
npm install
cp .env.example .env   # fill in PRIVATE_KEY + ATTRIBUTION_CODE
npm run build          # tsc
npm test               # unit tests

# Dry run (no broadcast; works without PRIVATE_KEY, policy-checks the preview)
npm start -- --sell-usdt 2 --recipient 0x<freelancer> --dry-run \
  --freelancer-name "Ayu" --job "Logo design"

# Live payout (needs PRIVATE_KEY + >= $1 USDT on the agent wallet)
npm start -- --sell-usdt 2 --recipient 0x<freelancer> \
  --freelancer-name "Ayu" --job "Logo design"
```

### Config (`.env`)

| Variable | What it is |
|---|---|
| `RPC_URL` | Celo RPC (default `https://forno.celo.org`) |
| `PRIVATE_KEY` | Agent wallet key — local only, **never committed, never printed** |
| `AGENT_WALLET` | Agent (taker) wallet address (default: the public burner wallet) |
| `ATTRIBUTION_CODE` | ERC-8021 code assigned at Loops registration (`celo_test1234` = dev placeholder, not credited) |
| `TEXTILE_API_KEY` | Optional; leave empty for the keyless wallet-only path |
| `AGENT_ID` | ERC-8004 agentId, filled after `register()` |
| `BLOCKED_RECIPIENTS` | Comma-separated team/funder wallets that may never be paid |

### ERC-8004 registration

1. Publish `agent.json` (GitHub Pages on this repo, IPFS, or a `data:` URI).
2. Call `register(agentURI)` on the Identity Registry
   (`0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`) — see `src/erc8004.ts`.
   Read the agentId from the `Registered` event on the receipt, not the
   return value.
3. Update `agent.json` with the `registrations` entry (and `setAgentURI` if
   the URI changed). Verify on [8004scan.io](https://8004scan.io).

### Attribution code

Get the assigned code from Loops House registration **before the first
transaction** — it cannot be added later. The agent verifies it against
`codeFromRepo('AsepXy10/celo-idrx-payouts')` at startup and refuses to run on
a mismatch. Tag placement: swap data + payout transfer data; **approval stays
untagged**.

## Demo evidence

_Fill in after the mainnet demo (by 7 Dec 2026 16:00 WIB):_

- ERC-8004 agentId: _(pending)_
- Agent registration tx: _(pending)_
- Swap tx (USDT → IDRX, tagged): _(pending)_
- Payout tx (IDRX → freelancer, tagged): _(pending)_
- Freelancer (named user, real job done): _(pending — name + job, wallet outside the team)_
- Amounts: _(pending — sell USDT / bought IDRX / fee)_
- `verifyTx` results: _(pending)_
