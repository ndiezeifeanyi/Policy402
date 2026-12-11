import {
  BaseError,
  ContractFunctionRevertedError,
  WaitForTransactionReceiptTimeoutError,
  createPublicClient,
  createWalletClient,
  http,
  isAddress,
  isHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia, DEFAULT_USDC_ADDRESS } from "./chain";

export interface ServerConfig {
  vaultAddress: Address;
  merchantAddress: Address;
  usdcAddress: Address;
  agentAddress: Address | null;
  rpcUrl: string;
  agentPrivateKey: Hex | null;
  geminiApiKey: string;
  geminiModel: string;
  demoDisabled: boolean;
}

export function getServerConfig(): ServerConfig {
  const rawVault = process.env.NEXT_PUBLIC_VAULT_ADDRESS?.trim() ?? "";
  const rawMerchant = process.env.NEXT_PUBLIC_MERCHANT_ADDRESS?.trim() ?? "";
  const rawUsdc = process.env.NEXT_PUBLIC_USDC_ADDRESS?.trim() ?? "";
  const rawAgent = process.env.NEXT_PUBLIC_AGENT_ADDRESS?.trim() ?? "";
  const rpcUrl = process.env.RPC_URL?.trim() || "https://sepolia.base.org";
  const rawAgentKey = process.env.AGENT_PRIVATE_KEY?.trim() ?? "";
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim() ?? "";
  const geminiModel =
    process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
  const demoDisabled = process.env.DEMO_DISABLED?.trim() === "true";

  if (!isAddress(rawVault)) {
    throw new Error("NEXT_PUBLIC_VAULT_ADDRESS is missing or invalid");
  }
  if (!isAddress(rawMerchant)) {
    throw new Error("NEXT_PUBLIC_MERCHANT_ADDRESS is missing or invalid");
  }

  const usdcAddress = isAddress(rawUsdc)
    ? (rawUsdc as Address)
    : DEFAULT_USDC_ADDRESS;
  const agentAddress = isAddress(rawAgent) ? (rawAgent as Address) : null;
  const agentPrivateKey =
    isHex(rawAgentKey) && rawAgentKey.length === 66
      ? (rawAgentKey as Hex)
      : null;

  return {
    vaultAddress: rawVault as Address,
    merchantAddress: rawMerchant as Address,
    usdcAddress,
    agentAddress,
    rpcUrl,
    agentPrivateKey,
    geminiApiKey,
    geminiModel,
    demoDisabled,
  };
}

export function isDemoDisabled(): boolean {
  return process.env.DEMO_DISABLED?.trim() === "true";
}

export function getPublicClient() {
  const { rpcUrl } = getServerConfig();
  return createPublicClient({
    chain: baseSepolia,
    transport: http(rpcUrl),
  });
}

export function getAgentClients() {
  const { rpcUrl, agentPrivateKey } = getServerConfig();
  if (!agentPrivateKey) {
    throw new Error("AGENT_PRIVATE_KEY is missing or invalid");
  }
  const agentAccount = privateKeyToAccount(agentPrivateKey);
  const walletClient = createWalletClient({
    account: agentAccount,
    chain: baseSepolia,
    transport: http(rpcUrl),
  });
  return { agentAccount, walletClient };
}

export type ClassifiedError =
  | { kind: "timeout"; message: string }
  | { kind: "policy_block"; revertReason: string }
  | { kind: "infra"; message: string };

export function classifyError(err: unknown): ClassifiedError {
  if (
    err instanceof WaitForTransactionReceiptTimeoutError ||
    (err instanceof Error && err.name === "WaitForTransactionReceiptTimeoutError")
  ) {
    return { kind: "timeout", message: "Receipt confirmation timed out" };
  }

  if (err instanceof BaseError) {
    const revertError = err.walk(
      (e) => e instanceof ContractFunctionRevertedError
    );
    if (
      revertError instanceof ContractFunctionRevertedError &&
      revertError.data?.errorName
    ) {
      return {
        kind: "policy_block",
        revertReason: revertError.data.errorName,
      };
    }
    return {
      kind: "infra",
      message: err.shortMessage || "RPC or transaction execution error",
    };
  }

  return {
    kind: "infra",
    message:
      err instanceof Error
        ? err.message
        : "Unexpected infrastructure or RPC error",
  };
}

// Best-effort in-memory guards per serverless instance.
// On multi-instance serverless deployments, the 5-minute signed challenge expiry
// and onchain settledRequests[requestId] mapping provide the durable bounds.

let agentLockTail: Promise<void> = Promise.resolve();

export async function withAgentLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = agentLockTail;
  let release!: () => void;
  agentLockTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

const rateLimitBuckets = new Map<string, number[]>();

export function checkRateLimit(req: Request, maxPerMin = 5): boolean {
  const forwarded = req.headers.get("x-forwarded-for");
  const realIp = req.headers.get("x-real-ip");
  const ip =
    forwarded?.split(",")[0]?.trim() || realIp?.trim() || "local";

  const now = Date.now();
  const windowStart = now - 60_000;
  const timestamps = (rateLimitBuckets.get(ip) ?? []).filter(
    (ts) => ts > windowStart
  );

  if (timestamps.length >= maxPerMin) {
    rateLimitBuckets.set(ip, timestamps);
    return false;
  }

  timestamps.push(now);
  rateLimitBuckets.set(ip, timestamps);
  return true;
}

export const redeemedTxHashes = new Set<string>();
