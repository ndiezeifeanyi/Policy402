# Policy402

**Onchain Spend Guardrails for Autonomous AI Agents** -- a hackathon MVP on **Base Sepolia Testnet** (`84532`) pairing a Solidity spend-policy vault (`AgentPolicyVault`) with an x402-style pay-per-call USDC API and a pure `viem` v2 dashboard.

## Problem Statement & Honest Security Model

Autonomous AI agents given raw private keys or custodial hot wallets face unbounded financial loss if the agent key is leaked, prompt-injected, or running on a compromised backend.

Policy402 separates **fund custody and spend enforcement** (onchain smart contract controlled by the human owner) from **execution** (hot agent key):

> **Honest Bounded-Loss Security Model:** A stolen agent key or compromised server can move at most `dailyLimit` per UTC day (up to ~2x across the `00:00 UTC` midnight boundary), only to whitelisted recipients, until the owner freezes outflows or rotates the agent.

No off-chain rate limiter or prompt filter is relied upon as the primary security boundary -- all limits (`maxPerTx`, `dailyLimit`, `approvedRecipients`, `frozen`, `settledRequests`) are enforced atomically by `AgentPolicyVault` on Base Sepolia.

---

## Architecture Flow

```text
1. Browser UI --POST /api/tools/research (no x-payment)------------------> Server
   Server     <--HTTP 402 + HMAC-signed challenge (requestId, $0.10)-----

2. Browser UI --POST /api/agent/pay { challenge }-----------------------> Server
   Server     --verifyChallenge() + withAgentLock()---------------------> AgentPolicyVault.executeAgentPayment()
              <--AgentPaymentSettled(requestId, merchant, 100000, ts)---- (Base Sepolia USDC transfer)
              <--{ settled: true, txHash, explorerUrl }------------------

3. Browser UI --POST /api/tools/research (header x-payment: txHash)-----> Server
   Server     --waitForTransactionReceipt() + parseEventLogs(AgentPaymentSettled)
              --optional OpenAI synthesis (6s timeout + deterministic fallback)
              <--HTTP 200 (X-PAYMENT-RESPONSE: verified) + AI Report----
```

---

## Base Sepolia Deployment Details

| Item | Value |
| --- | --- |
| Network | Base Sepolia Testnet (`Chain ID: 84532` / `0x14a34`) |
| Explorer | `https://sepolia.basescan.org` |
| Circle Testnet USDC | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (6 decimals) |
| Deployed `AgentPolicyVault` | `0x92bc42d93fe5a37f7a8bc4Cc1D7F97eDA5242c8B` |
| BaseScan Vault Link | https://sepolia.basescan.org/address/0x92bc42d93fe5a37f7a8bc4Cc1D7F97eDA5242c8B |
| Live Vercel URL | https://policy403.vercel.app/ |

---

## Step-by-Step Deployment & Environment Setup

### 1. Deploy & Verify `AgentPolicyVault` on Base Sepolia

1. Copy `contracts/.env.example` to `contracts/.env` and fill `USDC_ADDRESS`, `AGENT_ADDRESS`, `MERCHANT_ADDRESS`, and `BASE_SEPOLIA_RPC_URL`.
2. Import your deployer key into Foundry's encrypted keystore:
   ```bash
   cast wallet import deployer --interactive
   ```
3. Run the deployment and Sourcify verification from `/contracts`:
   ```bash
   forge script script/Deploy.s.sol:Deploy \
     --rpc-url $BASE_SEPOLIA_RPC_URL \
     --account deployer \
     --broadcast \
     --verify \
     --verifier sourcify
   ```
   *(Alternatively, replace `--account deployer` with `--private-key $DEPLOYER_PRIVATE_KEY`.)*
4. Look up the real deployment block number for `NEXT_PUBLIC_DEPLOY_BLOCK`:
   - Either inspect `contracts/broadcast/Deploy.s.sol/84532/run-latest.json` (`receipts[0].blockNumber`), or run:
   ```bash
   cast receipt <txHash> blockNumber --rpc-url base_sepolia
   ```

### 2. Configure `/web` Environment & Secrets

1. Copy `web/.env.example` to `web/.env.local`.
2. Generate a 32+ byte HMAC signing secret:
   ```bash
   openssl rand -hex 32
   ```
3. Fill the 7 required variables in `web/.env.local` and your Vercel project settings:
   - `NEXT_PUBLIC_VAULT_ADDRESS`
   - `NEXT_PUBLIC_MERCHANT_ADDRESS`
   - `NEXT_PUBLIC_AGENT_ADDRESS`
   - `NEXT_PUBLIC_DEPLOY_BLOCK`
   - `AGENT_PRIVATE_KEY` *(mark **Sensitive** in Vercel)*
   - `CHALLENGE_SECRET` *(mark **Sensitive** in Vercel)*
   - `OPENAI_API_KEY` *(optional for live OpenAI synthesis; falls back cleanly to a deterministic 4-bullet report if omitted)*
   *(Defaults already exist for `NEXT_PUBLIC_RPC_URL`, `NEXT_PUBLIC_USDC_ADDRESS`, `RPC_URL`, `OPENAI_MODEL` = `gpt-4o-mini`, and `DEMO_DISABLED`.)*
4. **Important for Vercel:** Whenever you add or edit any `NEXT_PUBLIC_*` variable in Vercel, trigger a fresh redeploy because Next.js inlines `NEXT_PUBLIC_*` values at build time.
5. Fund the agent wallet with Base Sepolia ETH for gas, obtain Circle Testnet USDC from `https://faucet.circle.com`, and deposit **at least `$5.00` USDC** into the vault via the dashboard before judging.

---

## Known Limitations

- **UTC Calendar-Bucket Daily Cap:** `spentByDay[block.timestamp / 1 days]` resets at `00:00 UTC`. A compromised agent active right before and after midnight UTC can spend up to `~2x dailyLimit` across that boundary.
- **Per-Instance Serverless Guards:** The `/web` rate limiter, nonce lock (`withAgentLock`), and `redeemedTxHashes` replay set are in-memory per serverless instance. Across multiple Vercel instances, the 5-minute signed challenge expiry (`expiry`) and onchain `settledRequests[requestId]` mapping provide the durable replay and settlement bounds.
- **x402-Style Protocol:** Implements the core HTTP `402` challenge/settlement/verification flow (`x-payment` and `X-PAYMENT-RESPONSE`) adapted for onchain `AgentPolicyVault` settlement rather than full facilitator-spec x402 headers.
- **Circle USDC Admin Controls:** Official Circle Testnet USDC (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`) is a centrally managed token contract that can pause or blacklist addresses.
- **Testnet Only:** Intended exclusively for Base Sepolia (`84532`) hackathon evaluation.

---

## Open-Source Libraries & AI Disclosure

- **Smart Contracts & Tooling:** OpenZeppelin Contracts `v5.6.1` (`Ownable`, `Ownable2Step`, `ReentrancyGuard`, `IERC20`, `SafeERC20`), Foundry (`forge`, `anvil`, `cast`).
- **Frontend & Backend:** Next.js (App Router), React, Tailwind CSS v4, `viem` v2, `lucide-react`.
- **Network & Token:** Base Sepolia Testnet, Circle Testnet USDC.
- **AI Assistance:** Built with Google Antigravity; optional runtime synthesis uses the OpenAI API (`gpt-4o-mini` default).

---

## 60-Second Live Judge Demo Checklist

1. **Connect Owner Wallet:** Open the dashboard, click **Connect MetaMask** (auto-switches/adds Base Sepolia `84532`), and verify the `OWNER` badge and live `getVaultStatus()` KPIs (`>= $5.00` Vault Balance, `$0.25` Max/Tx, `$5.00` Daily Cap, `ACTIVE`).
2. **Happy-Path HTTP 402 Call (`$0.10` USDC):** Click **Run AI Task ($0.10 USDC via HTTP 402)** and watch all 3 browser-orchestrated steps complete (`HTTP 402` challenge -> onchain `AgentPaymentSettled` BaseScan link -> `HTTP 200` report).
3. **Overspend Attack Defense:** Click **Simulate Overspend Attack (cap + 1 unit)** and verify the red **BLOCKED BY SMART CONTRACT** banner with `ExceedsPerTxLimit` and a real reverting BaseScan transaction link.
4. **Unapproved Recipient Defense:** Click **Simulate Scammer Address Attack** and verify `RecipientNotWhitelisted` reverts onchain with zero USDC moved.
5. **Emergency Freeze + Instant Recovery:** Click **Freeze Vault** -> confirm subsequent agent task returns `BLOCKED ONCHAIN: VaultFrozen` -> click **Unfreeze Vault** to restore normal operation.
