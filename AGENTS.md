# Policy402 Engineering Invariants

## Honest Security Model
A stolen agent key or compromised server can move at most `dailyLimit` per UTC day (up to ~2x across the 00:00 UTC midnight boundary), only to whitelisted recipients, until the owner freezes outflows or rotates the agent. Never claim unmeasured confirmation times.

## Network & Token
- Base Sepolia Testnet ONLY (Chain ID: `84532`, hex: `0x14a34`, Explorer: `https://sepolia.basescan.org`).
- Official Circle Testnet USDC: `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (6 decimals: `$0.10 = 100000`, `$0.25 = 250000`, `$5.00 = 5000000`).
- Daily cap uses UTC calendar buckets (`block.timestamp / 1 days`).

## Monorepo & Git Hygiene
- Root `/.gitignore` ignores `.env`, `.env.*`, `contracts/.env`, `web/.env.local`, `node_modules`, `.next`, `contracts/out`, `contracts/cache`, `contracts/broadcast` and explicitly un-ignores `!.env.example`, `!contracts/.env.example`, `!web/.env.example`.
- `web/.gitignore` must also end with `!.env.example`.
- `/contracts` holds the Foundry Solidity project; `/web` holds the Next.js App Router + Tailwind v4 + pure `viem` v2 app.
- Never commit private keys, secrets, or nested `.git` directories inside `contracts/lib/*`.

## Solidity & Foundry Locks
- Locked pragma: `pragma solidity 0.8.24;`
- `contracts/foundry.toml`: `solc_version = "0.8.24"`, `evm_version = "cancun"`, `remappings = ["@openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/"]`, `[rpc_endpoints]` `base_sepolia = "${BASE_SEPOLIA_RPC_URL}"`.
- Never pass `--no-commit` to Foundry commands; use `--no-git` for `forge init` and `forge install`.
- OpenZeppelin v5.6.1 imports (`IERC20`, `SafeERC20`, `Ownable`, `Ownable2Step`, `ReentrancyGuard`).

## Next.js, TypeScript & Pure viem Locks
- Use pure `viem` v2 ONLY (never install or import `wagmi`, `@tanstack/react-query`, `@walletconnect/*`, or `ethers`).
- Tailwind v4 (do not create `tailwind.config.js`).
- `web/tsconfig.json` uses `"target": "ES2020"` (or `"ES2022"`) for BigInt literals.
- Reference every `NEXT_PUBLIC_*` env var literally (`process.env.NEXT_PUBLIC_VAULT_ADDRESS`, etc.); never use dynamic indexing or destructuring on `process.env`.
- Validate env vars lazily inside handlers and helper functions; never throw at module top level.
- Every Next.js API route exports `export const dynamic = "force-dynamic";` and `export const maxDuration = 30;`.
- Never make server-to-server `fetch("/api/...")` self-calls; the browser orchestrates the 3-step HTTP 402 flow.
- Guard browser-only APIs (`window.ethereum`, `Date.now()`) behind a mounted `useEffect` state.
- Render AI report text strictly as plain React text nodes; never use `dangerouslySetInnerHTML`.
