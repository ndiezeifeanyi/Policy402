"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Coins,
  Lock,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Terminal,
  Unlock,
  Wallet,
  Zap,
} from "lucide-react";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  custom,
  http,
  parseUnits,
  type Address,
  type EIP1193Provider,
  type Hex,
} from "viem";
import {
  BASE_SEPOLIA_CHAIN_ID,
  BASE_SEPOLIA_HEX,
  baseSepolia,
  erc20Abi,
  explorerAddressUrl,
  explorerTxUrl,
  formatUsdc,
  getPublicConfig,
} from "@/lib/chain";
import { vaultAbi } from "@/lib/vaultAbi";

interface VaultStatusState {
  usdcBalance: bigint;
  maxPerTx: bigint;
  dailyLimit: bigint;
  spentToday: bigint;
  frozen: boolean;
  agent: Address;
  owner: Address;
}

interface SignedChallenge {
  promptHash: Hex;
  recipient: Address;
  amount: string;
  expiry: number;
  nonce: string;
  sig: Hex;
  requestId: Hex;
}

interface ActivityEntry {
  id: string;
  kind: "settled" | "blocked" | "policy";
  label: string;
  detail: string;
  txHash?: string;
  explorerUrl?: string;
  blockNumber?: bigint;
  source: "onchain" | "session";
}

interface AttackResultState {
  status: "blocked" | "permissive" | "infra";
  mode?: "onchain_reverted" | "simulated_against_live_state";
  attackType?: "overspend" | "scammer";
  revertReason?: string;
  expectedReason?: string;
  note?: string;
  txHash?: string;
  explorerUrl?: string;
  attemptedUsd?: string;
  attemptedRecipient?: string;
  message?: string;
}

interface AgentStepState {
  step: "idle" | "requesting_402" | "paying" | "verifying" | "done" | "error";
  http402Status?: string;
  requestId?: string;
  payStatus?: string;
  payTone?: "emerald" | "amber" | "red";
  payTxHash?: string;
  payExplorerUrl?: string;
  reportStatus?: string;
  reportSource?: "openai" | "fallback";
  reportText?: string;
  errorText?: string;
}

const DEAD_ADDRESS: Address = "0x000000000000000000000000000000000000dEaD";

function extractErrorCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as {
    code?: unknown;
    data?: { originalError?: { code?: unknown } };
  };
  if (typeof e.code === "number") return e.code;
  if (typeof e.data?.originalError?.code === "number") {
    return e.data.originalError.code;
  }
  return undefined;
}

function formatShortAddress(addr: string): string {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function getRateLimitMessage(
  res: Response,
  data?: { retryAfterSeconds?: unknown }
): string | null {
  if (res.status !== 429) return null;
  if (
    typeof data?.retryAfterSeconds === "number" &&
    Number.isFinite(data.retryAfterSeconds)
  ) {
    return `Rate limited, retry in ${Math.max(1, Math.ceil(data.retryAfterSeconds))}s`;
  }
  const headerVal = res.headers.get("Retry-After");
  const parsed = headerVal ? Number(headerVal) : NaN;
  const seconds = Number.isFinite(parsed) ? Math.max(1, Math.ceil(parsed)) : 60;
  return `Rate limited, retry in ${seconds}s`;
}

function extractReadableTxError(err: unknown): string {
  if (err instanceof BaseError) {
    const revert = err.walk(
      (inner) => inner instanceof ContractFunctionRevertedError
    );
    if (revert instanceof ContractFunctionRevertedError && revert.data?.errorName) {
      return `Contract reverted: ${revert.data.errorName}`;
    }
    return err.shortMessage;
  }
  return err instanceof Error ? err.message : "Transaction failed";
}

export default function HomePage() {
  const [mounted, setMounted] = useState(false);

  const config = useMemo(() => getPublicConfig(), []);

  const publicClient = useMemo(
    () =>
      createPublicClient({
        chain: baseSepolia,
        transport: http(config.rpcUrl),
      }),
    [config.rpcUrl]
  );

  // Wallet state
  const eip6963ProviderRef = useRef<EIP1193Provider | null>(null);
  const [account, setAccount] = useState<Address | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [ownerUsdcBalance, setOwnerUsdcBalance] = useState<bigint | null>(null);
  const [walletBusy, setWalletBusy] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);

  // Vault state
  const [vaultStatus, setVaultStatus] = useState<VaultStatusState | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  // Owner controls
  const [depositInput, setDepositInput] = useState("5");
  const [maxPerTxInput, setMaxPerTxInput] = useState("0.25");
  const [dailyLimitInput, setDailyLimitInput] = useState("5.00");
  const [ownerBusyAction, setOwnerBusyAction] = useState<string | null>(null);
  const [ownerNotice, setOwnerNotice] = useState<{
    tone: "emerald" | "red" | "amber";
    text: string;
    txHash?: string;
  } | null>(null);

  // Agent & x402 Console
  const [prompt, setPrompt] = useState(
    "Summarize cross-border USDC adoption in Lagos SMEs"
  );
  const [agentBusy, setAgentBusy] = useState(false);
  const [agentState, setAgentState] = useState<AgentStepState>({ step: "idle" });
  const [attackResult, setAttackResult] = useState<AttackResultState | null>(
    null
  );

  // Activity feed
  const [onchainFeed, setOnchainFeed] = useState<ActivityEntry[]>([]);
  const [sessionFeed, setSessionFeed] = useState<ActivityEntry[]>([]);
  const [feedLoading, setFeedLoading] = useState(false);

  const pushSessionEntry = useCallback((entry: Omit<ActivityEntry, "source">) => {
    setSessionFeed((prev) => [{ ...entry, source: "session" }, ...prev]);
  }, []);

  const refreshVaultData = useCallback(async () => {
    if (!config.isConfigured || !config.vaultAddress) return;
    setStatusLoading(true);
    setStatusError(null);

    try {
      const result = await publicClient.readContract({
        address: config.vaultAddress,
        abi: vaultAbi,
        functionName: "getVaultStatus",
      });

      const [
        usdcBalance,
        maxPerTx,
        dailyLimit,
        spentToday,
        frozen,
        agent,
        owner,
      ] = result;

      setVaultStatus({
        usdcBalance,
        maxPerTx,
        dailyLimit,
        spentToday,
        frozen,
        agent,
        owner,
      });

      if (account) {
        try {
          const bal = await publicClient.readContract({
            address: config.usdcAddress,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [account],
          });
          setOwnerUsdcBalance(bal);
        } catch {
          setOwnerUsdcBalance(null);
        }
      }
    } catch (err) {
      setStatusError(
        err instanceof Error ? err.message : "Failed to read vault status"
      );
    } finally {
      setStatusLoading(false);
    }
  }, [account, config.isConfigured, config.usdcAddress, config.vaultAddress, publicClient]);

  const refreshOnchainLogs = useCallback(async () => {
    if (!config.isConfigured || !config.vaultAddress) return;
    setFeedLoading(true);
    try {
      const latestBlock = await publicClient.getBlockNumber();
      const windowStart = latestBlock > 9_000n ? latestBlock - 9_000n : 0n;
      const fromBlock =
        windowStart > config.deployBlock ? windowStart : config.deployBlock;

      const logs = await publicClient.getLogs({
        address: config.vaultAddress,
        event: {
          type: "event",
          name: "AgentPaymentSettled",
          inputs: [
            { name: "requestId", type: "bytes32", indexed: true },
            { name: "recipient", type: "address", indexed: true },
            { name: "amount", type: "uint256", indexed: false },
            { name: "timestamp", type: "uint256", indexed: false },
          ],
        },
        fromBlock,
        toBlock: latestBlock,
      });

      const entries: ActivityEntry[] = logs
        .slice()
        .reverse()
        .map((log, idx) => {
          const amount = log.args.amount ?? 0n;
          const recipient = log.args.recipient ?? "0x0";
          const txHash = log.transactionHash;
          return {
            id: `onchain-${txHash}-${log.logIndex ?? idx}`,
            kind: "settled",
            label: `Settled $${formatUsdc(amount)} USDC`,
            detail: `Recipient ${formatShortAddress(recipient)} · Block #${log.blockNumber.toString()}`,
            txHash,
            explorerUrl: explorerTxUrl(txHash),
            blockNumber: log.blockNumber,
            source: "onchain",
          };
        });

      setOnchainFeed(entries);
    } catch {
      // Non-fatal: keep existing feed if RPC log scan rate-limits
    } finally {
      setFeedLoading(false);
    }
  }, [config.deployBlock, config.isConfigured, config.vaultAddress, publicClient]);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!mounted) return;
    void refreshVaultData();
    void refreshOnchainLogs();
  }, [mounted, refreshVaultData, refreshOnchainLogs]);

  const resolveInjectedProvider = useCallback((): EIP1193Provider | null => {
    if (eip6963ProviderRef.current) return eip6963ProviderRef.current;
    if (typeof window === "undefined" || !window.ethereum) return null;
    const maybeMulti = window.ethereum as EIP1193Provider & {
      providers?: Array<EIP1193Provider & { isMetaMask?: boolean }>;
    };
    if (Array.isArray(maybeMulti.providers) && maybeMulti.providers.length > 0) {
      return (
        maybeMulti.providers.find((p) => p.isMetaMask) ?? maybeMulti.providers[0]
      );
    }
    return window.ethereum;
  }, []);

  // MetaMask & EIP-6963 discovery + event subscriptions
  useEffect(() => {
    if (!mounted || typeof window === "undefined") return;

    const handleAnnounce = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          info?: { rdns?: string; name?: string };
          provider?: EIP1193Provider;
        }>
      ).detail;
      if (!detail?.provider) return;
      const isMetaMask =
        detail.info?.rdns === "io.metamask" ||
        detail.info?.name?.toLowerCase().includes("metamask");
      if (isMetaMask || !eip6963ProviderRef.current) {
        eip6963ProviderRef.current = detail.provider;
      }
    };

    window.addEventListener("eip6963:announceProvider", handleAnnounce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));

    const provider = resolveInjectedProvider();
    if (!provider) {
      return () => {
        window.removeEventListener("eip6963:announceProvider", handleAnnounce);
      };
    }

    const eth = provider as {
      request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
      on?: (event: string, listener: (...args: unknown[]) => void) => void;
      removeListener?: (
        event: string,
        listener: (...args: unknown[]) => void
      ) => void;
    };

    const handleAccountsChanged = (accounts: unknown) => {
      if (Array.isArray(accounts) && typeof accounts[0] === "string") {
        setAccount(accounts[0] as Address);
      } else {
        setAccount(null);
        setOwnerUsdcBalance(null);
      }
    };

    const handleChainChanged = (hexChain: unknown) => {
      if (typeof hexChain === "string") {
        setChainId(parseInt(hexChain, 16));
      }
    };

    // Hydrate existing authorized account silently
    eth
      .request({ method: "eth_accounts" })
      .then((accs) => handleAccountsChanged(accs))
      .catch(() => {});
    eth
      .request({ method: "eth_chainId" })
      .then((cid) => handleChainChanged(cid))
      .catch(() => {});

    eth.on?.("accountsChanged", handleAccountsChanged);
    eth.on?.("chainChanged", handleChainChanged);

    return () => {
      window.removeEventListener("eip6963:announceProvider", handleAnnounce);
      eth.removeListener?.("accountsChanged", handleAccountsChanged);
      eth.removeListener?.("chainChanged", handleChainChanged);
    };
  }, [mounted, resolveInjectedProvider]);

  const ensureBaseSepoliaChain = useCallback(async () => {
    const eth = resolveInjectedProvider();
    if (!eth) {
      throw new Error("MetaMask (window.ethereum) is not available");
    }

    try {
      await eth.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: BASE_SEPOLIA_HEX }],
      });
    } catch (err) {
      const code = extractErrorCode(err);
      if (code === 4902) {
        await eth.request({
          method: "wallet_addEthereumChain",
          params: [
            {
              chainId: BASE_SEPOLIA_HEX,
              chainName: "Base Sepolia",
              nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
              rpcUrls: ["https://sepolia.base.org"],
              blockExplorerUrls: ["https://sepolia.basescan.org"],
            },
          ],
        });
      } else {
        throw err;
      }
    }
    setChainId(BASE_SEPOLIA_CHAIN_ID);
  }, [resolveInjectedProvider]);

  const connectWallet = useCallback(async () => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("eip6963:requestProvider"));
    }
    let provider = resolveInjectedProvider();
    if (!provider && typeof window !== "undefined") {
      await new Promise((r) => setTimeout(r, 150));
      provider = resolveInjectedProvider();
    }
    if (!provider) {
      setWalletError(
        "MetaMask not detected. Make sure MetaMask is unlocked, enabled for this site in Chrome extensions, and not in Incognito or an embedded preview."
      );
      return;
    }

    setWalletBusy(true);
    setWalletError(null);
    try {
      const walletClient = createWalletClient({
        chain: baseSepolia,
        transport: custom(provider),
      });
      const addresses = await walletClient.requestAddresses();
      if (!addresses[0]) {
        throw new Error("No wallet account returned");
      }
      setAccount(addresses[0]);
      await ensureBaseSepoliaChain();
      await refreshVaultData();
    } catch (err) {
      setWalletError(extractReadableTxError(err));
    } finally {
      setWalletBusy(false);
    }
  }, [ensureBaseSepoliaChain, refreshVaultData, resolveInjectedProvider]);

  const isOwner = Boolean(
    account &&
      vaultStatus &&
      account.toLowerCase() === vaultStatus.owner.toLowerCase()
  );
  const isWrongChain =
    chainId !== null && chainId !== BASE_SEPOLIA_CHAIN_ID;
  const canWriteOwner = Boolean(
    config.isConfigured &&
      account &&
      isOwner &&
      !isWrongChain &&
      !ownerBusyAction
  );

  const getConnectedWalletClient = useCallback(() => {
    const provider = resolveInjectedProvider();
    if (!provider || !account) {
      throw new Error("Connect your MetaMask wallet first");
    }
    return createWalletClient({
      account,
      chain: baseSepolia,
      transport: custom(provider),
    });
  }, [account, resolveInjectedProvider]);

  const handleDeposit = async () => {
    if (!config.vaultAddress || !account) return;
    setOwnerBusyAction("deposit");
    setOwnerNotice(null);

    try {
      await ensureBaseSepoliaChain();
      const amount = parseUnits(depositInput.trim() || "0", 6);
      if (amount <= 0n) {
        throw new Error("Deposit amount must be greater than 0");
      }

      const walletClient = getConnectedWalletClient();
      const allowance = await publicClient.readContract({
        address: config.usdcAddress,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account, config.vaultAddress],
      });

      let justApproved = false;
      if (allowance < amount) {
        const approveHash = await walletClient.writeContract({
          address: config.usdcAddress,
          abi: erc20Abi,
          functionName: "approve",
          args: [config.vaultAddress, amount],
          account,
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        justApproved = true;
      }

      let depositHash: Hex;
      try {
        depositHash = await walletClient.writeContract({
          address: config.vaultAddress,
          abi: vaultAbi,
          functionName: "deposit",
          args: [amount],
          account,
        });
      } catch (firstErr) {
        if (!justApproved) throw firstErr;
        // Public RPC nodes can briefly serve stale allowance right after approve receipt
        await new Promise((r) => setTimeout(r, 1500));
        depositHash = await walletClient.writeContract({
          address: config.vaultAddress,
          abi: vaultAbi,
          functionName: "deposit",
          args: [amount],
          account,
        });
      }

      await publicClient.waitForTransactionReceipt({ hash: depositHash });
      setOwnerNotice({
        tone: "emerald",
        text: `Deposited $${formatUsdc(amount)} USDC into vault.`,
        txHash: depositHash,
      });
      pushSessionEntry({
        id: `session-deposit-${depositHash}`,
        kind: "policy",
        label: `Deposited $${formatUsdc(amount)} USDC`,
        detail: "Owner funded vault",
        txHash: depositHash,
        explorerUrl: explorerTxUrl(depositHash),
      });
      await refreshVaultData();
    } catch (err) {
      setOwnerNotice({
        tone: "red",
        text: extractReadableTxError(err),
      });
    } finally {
      setOwnerBusyAction(null);
    }
  };

  const handleSavePolicy = async () => {
    if (!config.vaultAddress || !account) return;
    setOwnerBusyAction("policy");
    setOwnerNotice(null);

    try {
      await ensureBaseSepoliaChain();
      const nextMaxPerTx = parseUnits(maxPerTxInput.trim() || "0", 6);
      const nextDailyLimit = parseUnits(dailyLimitInput.trim() || "0", 6);
      if (nextMaxPerTx <= 0n || nextDailyLimit < nextMaxPerTx) {
        throw new Error(
          "Max Per Tx must be > 0 and Daily Limit must be >= Max Per Tx"
        );
      }

      const walletClient = getConnectedWalletClient();
      const txHash = await walletClient.writeContract({
        address: config.vaultAddress,
        abi: vaultAbi,
        functionName: "setPolicy",
        args: [nextMaxPerTx, nextDailyLimit],
        account,
      });
      await publicClient.waitForTransactionReceipt({ hash: txHash });
      setOwnerNotice({
        tone: "emerald",
        text: `Policy saved: Max/Tx $${formatUsdc(nextMaxPerTx)}, Daily $${formatUsdc(nextDailyLimit)}.`,
        txHash,
      });
      pushSessionEntry({
        id: `session-policy-${txHash}`,
        kind: "policy",
        label: "Updated Onchain Limits",
        detail: `Max/Tx $${formatUsdc(nextMaxPerTx)} · Daily $${formatUsdc(nextDailyLimit)}`,
        txHash,
        explorerUrl: explorerTxUrl(txHash),
      });
      await refreshVaultData();
    } catch (err) {
      setOwnerNotice({
        tone: "red",
        text: extractReadableTxError(err),
      });
    } finally {
      setOwnerBusyAction(null);
    }
  };

  const handleToggleFreeze = async () => {
    if (!config.vaultAddress || !account || !vaultStatus) return;
    setOwnerBusyAction("freeze");
    setOwnerNotice(null);

    try {
      await ensureBaseSepoliaChain();
      const targetFreeze = !vaultStatus.frozen;
      const walletClient = getConnectedWalletClient();
      const txHash = await walletClient.writeContract({
        address: config.vaultAddress,
        abi: vaultAbi,
        functionName: "setFrozen",
        args: [targetFreeze],
        account,
      });
      await publicClient.waitForTransactionReceipt({ hash: txHash });
      setOwnerNotice({
        tone: targetFreeze ? "amber" : "emerald",
        text: targetFreeze ? "Vault frozen onchain." : "Vault unfrozen onchain.",
        txHash,
      });
      pushSessionEntry({
        id: `session-freeze-${txHash}`,
        kind: "policy",
        label: targetFreeze ? "Vault Frozen" : "Vault Unfrozen",
        detail: "Emergency freeze toggled by owner",
        txHash,
        explorerUrl: explorerTxUrl(txHash),
      });
      await refreshVaultData();
    } catch (err) {
      setOwnerNotice({
        tone: "red",
        text: extractReadableTxError(err),
      });
    } finally {
      setOwnerBusyAction(null);
    }
  };

  const handleRevokeAgent = async () => {
    if (!config.vaultAddress || !account) return;
    const ok = window.confirm(
      "Revoke current AI agent onchain by rotating agent address to 0x0000...dEaD?"
    );
    if (!ok) return;

    setOwnerBusyAction("revoke");
    setOwnerNotice(null);
    try {
      await ensureBaseSepoliaChain();
      const walletClient = getConnectedWalletClient();
      const txHash = await walletClient.writeContract({
        address: config.vaultAddress,
        abi: vaultAbi,
        functionName: "setAgent",
        args: [DEAD_ADDRESS],
        account,
      });
      await publicClient.waitForTransactionReceipt({ hash: txHash });
      setOwnerNotice({
        tone: "amber",
        text: "Agent key revoked onchain (rotated to 0x0000...dEaD).",
        txHash,
      });
      pushSessionEntry({
        id: `session-revoke-${txHash}`,
        kind: "policy",
        label: "Agent Revoked",
        detail: "Rotated agent to 0x0000...dEaD",
        txHash,
        explorerUrl: explorerTxUrl(txHash),
      });
      await refreshVaultData();
    } catch (err) {
      setOwnerNotice({
        tone: "red",
        text: extractReadableTxError(err),
      });
    } finally {
      setOwnerBusyAction(null);
    }
  };

  const handleRestoreAgent = async () => {
    if (!config.vaultAddress || !account || !config.agentAddress) return;
    setOwnerBusyAction("restore");
    setOwnerNotice(null);
    try {
      await ensureBaseSepoliaChain();
      const walletClient = getConnectedWalletClient();
      const txHash = await walletClient.writeContract({
        address: config.vaultAddress,
        abi: vaultAbi,
        functionName: "setAgent",
        args: [config.agentAddress],
        account,
      });
      await publicClient.waitForTransactionReceipt({ hash: txHash });
      setOwnerNotice({
        tone: "emerald",
        text: `Agent restored to ${formatShortAddress(config.agentAddress)}.`,
        txHash,
      });
      pushSessionEntry({
        id: `session-restore-${txHash}`,
        kind: "policy",
        label: "Agent Restored",
        detail: `Rotated agent back to ${formatShortAddress(config.agentAddress)}`,
        txHash,
        explorerUrl: explorerTxUrl(txHash),
      });
      await refreshVaultData();
    } catch (err) {
      setOwnerNotice({
        tone: "red",
        text: extractReadableTxError(err),
      });
    } finally {
      setOwnerBusyAction(null);
    }
  };

  const handleRunAiTask = async () => {
    const frozenPrompt = prompt.trim();
    if (!frozenPrompt || frozenPrompt.length > 500) {
      setAgentState({
        step: "error",
        errorText: "Prompt must be between 1 and 500 characters.",
      });
      return;
    }

    setAgentBusy(true);
    setAttackResult(null);
    setAgentState({ step: "requesting_402" });

    try {
      // Step 1: Request protected endpoint without payment -> expect HTTP 402 + signed challenge
      const res1 = await fetch("/api/tools/research", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: frozenPrompt }),
      });

      const data1 = (await res1.json()) as {
        status?: number;
        challenge?: SignedChallenge;
        error?: string;
        retryAfterSeconds?: number;
      };

      const rl1 = getRateLimitMessage(res1, data1);
      if (rl1) {
        setAgentState({
          step: "error",
          errorText: rl1,
        });
        return;
      }

      if (res1.status !== 402 || !data1.challenge) {
        setAgentState({
          step: "error",
          errorText:
            data1.error || `Expected HTTP 402 challenge, received ${res1.status}`,
        });
        return;
      }

      const challenge = data1.challenge;
      setAgentState({
        step: "paying",
        http402Status: "HTTP 402 Payment Required ($0.10 USDC)",
        requestId: challenge.requestId,
      });

      // Step 2: Instruct agent to settle signed challenge onchain
      const res2 = await fetch("/api/agent/pay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challenge }),
      });

      const data2 = (await res2.json()) as {
        settled?: boolean;
        pending?: boolean;
        blocked?: boolean;
        revertReason?: string;
        errorType?: string;
        message?: string;
        error?: string;
        retryAfterSeconds?: number;
        txHash?: string;
        explorerUrl?: string;
      };

      const rl2 = getRateLimitMessage(res2, data2);
      if (rl2) {
        setAgentState({
          step: "error",
          http402Status: "HTTP 402 Payment Required ($0.10 USDC)",
          requestId: challenge.requestId,
          errorText: rl2,
        });
        return;
      }

      if (res2.status !== 200 || data2.errorType === "infra") {
        setAgentState({
          step: "error",
          http402Status: "HTTP 402 Payment Required ($0.10 USDC)",
          requestId: challenge.requestId,
          payStatus: `Infrastructure / RPC Error: ${data2.message || data2.error || `HTTP ${res2.status}`}`,
          payTone: "amber",
        });
        return;
      }

      if (data2.blocked) {
        setAgentState({
          step: "error",
          http402Status: "HTTP 402 Payment Required ($0.10 USDC)",
          requestId: challenge.requestId,
          payStatus: `BLOCKED ONCHAIN: ${data2.revertReason || "Reverted"}`,
          payTone: "red",
          payTxHash: data2.txHash,
          payExplorerUrl: data2.explorerUrl,
        });
        pushSessionEntry({
          id: `session-pay-blocked-${challenge.requestId}`,
          kind: "blocked",
          label: `Blocked Agent Payment (${data2.revertReason || "Reverted"})`,
          detail: "Onchain vault rejected $0.10 USDC settlement",
          txHash: data2.txHash,
          explorerUrl: data2.explorerUrl,
        });
        await refreshVaultData();
        return;
      }

      if (!data2.txHash || (!data2.settled && !data2.pending)) {
        setAgentState({
          step: "error",
          http402Status: "HTTP 402 Payment Required ($0.10 USDC)",
          requestId: challenge.requestId,
          payStatus: "Infrastructure / RPC Error: Missing transaction hash",
          payTone: "amber",
        });
        return;
      }

      const payBanner = data2.settled
        ? "$0.10 USDC Settled Onchain"
        : "Transaction submitted, confirming onchain...";
      const payTone = data2.settled ? "emerald" : "amber";

      setAgentState({
        step: "verifying",
        http402Status: "HTTP 402 Payment Required ($0.10 USDC)",
        requestId: challenge.requestId,
        payStatus: payBanner,
        payTone,
        payTxHash: data2.txHash,
        payExplorerUrl: data2.explorerUrl,
      });

      // Step 3: Retry research endpoint with x-payment txHash
      const res3 = await fetch("/api/tools/research", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-payment": data2.txHash,
        },
        body: JSON.stringify({ prompt: frozenPrompt, challenge }),
      });

      const data3 = (await res3.json()) as {
        ok?: boolean;
        source?: "openai" | "fallback";
        report?: string;
        error?: string;
        retryAfterSeconds?: number;
        explorerUrl?: string;
      };

      const rl3 = getRateLimitMessage(res3, data3);
      if (rl3) {
        setAgentState({
          step: "error",
          http402Status: "HTTP 402 Payment Required ($0.10 USDC)",
          requestId: challenge.requestId,
          payStatus: payBanner,
          payTone,
          payTxHash: data2.txHash,
          payExplorerUrl: data2.explorerUrl,
          errorText: rl3,
        });
        return;
      }

      if (!res3.ok || !data3.ok || !data3.report) {
        setAgentState({
          step: "error",
          http402Status: "HTTP 402 Payment Required ($0.10 USDC)",
          requestId: challenge.requestId,
          payStatus: payBanner,
          payTone,
          payTxHash: data2.txHash,
          payExplorerUrl: data2.explorerUrl,
          errorText: data3.error || `Verification failed (HTTP ${res3.status})`,
        });
        return;
      }

      setAgentState({
        step: "done",
        http402Status: "HTTP 402 Payment Required ($0.10 USDC)",
        requestId: challenge.requestId,
        payStatus: "$0.10 USDC Settled Onchain",
        payTone: "emerald",
        payTxHash: data2.txHash,
        payExplorerUrl: data3.explorerUrl || data2.explorerUrl,
        reportStatus: "HTTP 200 OK · X-PAYMENT-RESPONSE: verified",
        reportSource: data3.source,
        reportText: data3.report,
      });

      pushSessionEntry({
        id: `session-settled-${data2.txHash}`,
        kind: "settled",
        label: "Settled $0.10 USDC via HTTP 402",
        detail: `Request ${formatShortAddress(challenge.requestId)} · ${data3.source === "openai" ? "OpenAI" : "Fallback"}`,
        txHash: data2.txHash,
        explorerUrl: data3.explorerUrl || data2.explorerUrl,
      });

      await refreshVaultData();
      await refreshOnchainLogs();
    } catch (err) {
      setAgentState((prev) => ({
        ...prev,
        step: "error",
        errorText:
          err instanceof Error ? err.message : "Network error running 402 flow",
      }));
    } finally {
      setAgentBusy(false);
    }
  };

  const handleSimulateAttack = async (attackType: "overspend" | "scammer") => {
    setAgentBusy(true);
    setAttackResult(null);

    try {
      const res = await fetch("/api/agent/attack", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attackType }),
      });

      const data = (await res.json()) as {
        blocked?: boolean;
        mode?: "onchain_reverted" | "simulated_against_live_state";
        attackType?: "overspend" | "scammer";
        revertReason?: string;
        expectedReason?: string;
        note?: string;
        txHash?: string;
        explorerUrl?: string;
        attemptedUsd?: string;
        attemptedRecipient?: string;
        reason?: string;
        errorType?: string;
        message?: string;
        error?: string;
        retryAfterSeconds?: number;
      };

      const rlAttack = getRateLimitMessage(res, data);
      if (rlAttack) {
        setAttackResult({
          status: "infra",
          message: rlAttack,
        });
        return;
      }

      if (res.status === 409) {
        setAttackResult({
          status: "permissive",
          message:
            data.reason ||
            "Policy too permissive for this demo — lower maxPerTx or remove recipient from whitelist",
        });
        return;
      }

      if (!res.ok || data.errorType === "infra") {
        setAttackResult({
          status: "infra",
          message:
            data.message ||
            data.error ||
            `Infrastructure error (HTTP ${res.status})`,
        });
        return;
      }

      setAttackResult({
        status: "blocked",
        mode: data.mode,
        attackType: data.attackType ?? attackType,
        revertReason: data.revertReason,
        expectedReason: data.expectedReason,
        note: data.note,
        txHash: data.txHash,
        explorerUrl: data.explorerUrl,
        attemptedUsd: data.attemptedUsd,
        attemptedRecipient: data.attemptedRecipient,
      });

      pushSessionEntry({
        id: `session-atk-${data.txHash ?? attackType}-${sessionFeed.length + 1}`,
        kind: "blocked",
        label: data.note
          ? `Attack Blocked (${data.note}: ${data.revertReason || "Reverted"})`
          : `Attack Blocked: ${data.revertReason || "Reverted"}`,
        detail:
          attackType === "overspend"
            ? `Attempted ${data.attemptedUsd ?? "overspend"} (${data.mode === "onchain_reverted" ? "reverted onchain" : "simulated"})`
            : `Attempted unapproved recipient ${formatShortAddress(data.attemptedRecipient ?? DEAD_ADDRESS)}`,
        txHash: data.txHash,
        explorerUrl: data.explorerUrl,
      });

      await refreshVaultData();
    } catch (err) {
      setAttackResult({
        status: "infra",
        message:
          err instanceof Error
            ? err.message
            : "Infrastructure error executing attack simulation",
      });
    } finally {
      setAgentBusy(false);
    }
  };

  if (!mounted) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center">
        <div className="text-sm text-slate-400 font-mono">
          Loading Policy402 console...
        </div>
      </div>
    );
  }

  const dailyPct =
    vaultStatus && vaultStatus.dailyLimit > 0n
      ? Math.min(
          100,
          Number((vaultStatus.spentToday * 100n) / vaultStatus.dailyLimit)
        )
      : 0;

  const overspendSubtext = vaultStatus
    ? `Attempts $${formatUsdc(vaultStatus.maxPerTx + 1n)} vs $${formatUsdc(vaultStatus.maxPerTx)} cap`
    : "Attempts $0.250001 vs $0.25 cap";

  const isLocalRpc =
    config.rpcUrl.includes("localhost") || config.rpcUrl.includes("127.0.0.1");

  const showRestoreAgent = Boolean(
    vaultStatus &&
      config.agentAddress &&
      vaultStatus.agent.toLowerCase() !== config.agentAddress.toLowerCase()
  );

  const combinedActivity = [...sessionFeed, ...onchainFeed];

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
        {/* Header */}
        <header className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between border-b border-slate-800 pb-5">
          <div className="space-y-1">
            <div className="flex items-center gap-3 flex-wrap">
              <div className="h-9 w-9 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center">
                <Shield className="h-5 w-5 text-emerald-400" />
              </div>
              <h1 className="text-2xl font-bold tracking-tight text-white">
                Policy402
              </h1>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/10 border border-sky-500/30 px-2.5 py-0.5 text-xs font-medium text-sky-300">
                Base Sepolia · {BASE_SEPOLIA_CHAIN_ID}
              </span>
              {config.vaultAddress && (
                <a
                  href={explorerAddressUrl(config.vaultAddress)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-full bg-slate-900 border border-slate-700 px-2.5 py-0.5 text-xs font-mono text-slate-300 hover:border-slate-500 hover:text-white transition"
                >
                  Vault {formatShortAddress(config.vaultAddress)}
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </a>
              )}
            </div>
            <p className="text-sm text-slate-400">
              Onchain Spend Guardrails for Autonomous AI Agents
            </p>
          </div>

          <div className="flex items-center gap-3 flex-wrap">
            {account ? (
              <div className="flex items-center gap-2.5 rounded-xl bg-slate-900 border border-slate-800 px-3.5 py-2 text-xs">
                <Wallet className="h-4 w-4 text-emerald-400" />
                <div className="flex flex-col">
                  <span className="font-mono text-slate-200">
                    {formatShortAddress(account)}
                  </span>
                  <span className="text-slate-400">
                    {ownerUsdcBalance !== null
                      ? `$${formatUsdc(ownerUsdcBalance)} USDC`
                      : "USDC balance --"}
                  </span>
                </div>
                <span
                  className={`ml-1 rounded-md px-2 py-0.5 font-semibold tracking-wide ${
                    isOwner
                      ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                      : "bg-slate-800 text-slate-300 border border-slate-700"
                  }`}
                >
                  {isOwner ? "OWNER" : "VIEW-ONLY"}
                </span>
                {isWrongChain && (
                  <button
                    type="button"
                    onClick={() => void ensureBaseSepoliaChain()}
                    className="ml-1 rounded-md bg-amber-500/20 border border-amber-500/40 px-2 py-0.5 text-amber-200 hover:bg-amber-500/30 transition"
                  >
                    Switch to Base Sepolia
                  </button>
                )}
              </div>
            ) : (
              <button
                type="button"
                onClick={() => void connectWallet()}
                disabled={walletBusy}
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-slate-950 font-semibold text-sm px-4 py-2.5 transition cursor-pointer"
              >
                <Wallet className="h-4 w-4" />
                {walletBusy ? "Connecting..." : "Connect MetaMask"}
              </button>
            )}
          </div>
        </header>

        {walletError && (
          <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
            {walletError}
          </div>
        )}

        {isLocalRpc && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200 flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />
            <span>
              Local test RPC detected - BaseScan links will not resolve.
            </span>
          </div>
        )}

        {!config.isConfigured && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-4 text-sm text-amber-100 space-y-1">
            <div className="font-semibold flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-amber-400" />
              Environment Configuration Required
            </div>
            <p className="text-amber-200/90">
              Set <code className="font-mono">NEXT_PUBLIC_VAULT_ADDRESS</code>{" "}
              and{" "}
              <code className="font-mono">NEXT_PUBLIC_MERCHANT_ADDRESS</code>{" "}
              (plus server secrets in <code className="font-mono">.env.local</code>)
              to connect to your Base Sepolia deployment.
            </p>
          </div>
        )}

        {/* Honest Security Model Banner */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-3 text-xs text-slate-300 flex items-start gap-2.5">
          <ShieldCheck className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
          <div>
            <span className="font-semibold text-slate-100">
              Bounded-Loss Security Model:{" "}
            </span>
            A stolen agent key or compromised server can move at most{" "}
            <code className="font-mono text-emerald-300">dailyLimit</code> per
            UTC day (up to ~2x across the 00:00 UTC midnight boundary), only to
            whitelisted recipients, until the owner freezes outflows or rotates
            the agent.
          </div>
        </div>

        {/* Live Onchain KPI Strip */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Live Onchain Vault Telemetry
            </h2>
            <button
              type="button"
              onClick={() => {
                void refreshVaultData();
                void refreshOnchainLogs();
              }}
              disabled={statusLoading || !config.isConfigured}
              className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-white disabled:opacity-50 transition cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${statusLoading ? "animate-spin" : ""}`}
              />
              Refresh
            </button>
          </div>

          {statusError && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
              RPC Telemetry Warning: {statusError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4 space-y-1">
              <div className="text-xs text-slate-400 flex items-center gap-1.5">
                <Coins className="h-3.5 w-3.5 text-emerald-400" />
                Vault USDC Balance
              </div>
              <div className="text-2xl font-bold font-mono text-white">
                {vaultStatus ? `$${formatUsdc(vaultStatus.usdcBalance)}` : "--"}
              </div>
              <div className="text-xs text-slate-500">
                Circle Testnet USDC (6 decimals)
              </div>
            </div>

            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4 space-y-1">
              <div className="text-xs text-slate-400 flex items-center gap-1.5">
                <Zap className="h-3.5 w-3.5 text-sky-400" />
                Max Per Tx
              </div>
              <div className="text-2xl font-bold font-mono text-white">
                {vaultStatus ? `$${formatUsdc(vaultStatus.maxPerTx)}` : "--"}
              </div>
              <div className="text-xs text-slate-500">
                Single settlement ceiling
              </div>
            </div>

            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4 space-y-1">
              <div className="text-xs text-slate-400 flex items-center gap-1.5">
                <Activity className="h-3.5 w-3.5 text-violet-400" />
                Spent Today / Daily Cap
              </div>
              <div className="text-2xl font-bold font-mono text-white">
                {vaultStatus
                  ? `$${formatUsdc(vaultStatus.spentToday)} / $${formatUsdc(vaultStatus.dailyLimit)}`
                  : "--"}
              </div>
              <div className="text-xs text-slate-500">
                {dailyPct}% of UTC daily budget used
              </div>
            </div>

            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4 space-y-1">
              <div className="text-xs text-slate-400 flex items-center gap-1.5">
                <Shield className="h-3.5 w-3.5 text-emerald-400" />
                Security Status
              </div>
              <div className="pt-0.5">
                {vaultStatus ? (
                  vaultStatus.frozen ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-red-500/15 border border-red-500/40 px-3 py-1 text-sm font-bold text-red-300">
                      <Lock className="h-4 w-4" />
                      FROZEN
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 px-3 py-1 text-sm font-bold text-emerald-300">
                      <Unlock className="h-4 w-4" />
                      ACTIVE
                    </span>
                  )
                ) : (
                  <span className="text-2xl font-bold font-mono text-slate-500">
                    --
                  </span>
                )}
              </div>
              <div className="text-xs text-slate-500 font-mono truncate">
                {vaultStatus
                  ? `Agent: ${formatShortAddress(vaultStatus.agent)}`
                  : "Agent: --"}
              </div>
            </div>
          </div>

          {/* Daily Budget Burn-Down Bar */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900 px-4 py-3 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-300">
                Daily Budget Burn-Down ({dailyPct}%)
              </span>
              <span className="text-slate-400">
                UTC calendar-bucket reset at 00:00 UTC (
                <code className="font-mono">block.timestamp / 1 days</code>)
              </span>
            </div>
            <div className="h-2.5 w-full rounded-full bg-slate-800 overflow-hidden">
              <div
                className={`h-full transition-all duration-300 ${
                  dailyPct >= 90
                    ? "bg-red-500"
                    : dailyPct >= 60
                      ? "bg-amber-400"
                      : "bg-emerald-500"
                }`}
                style={{ width: `${dailyPct}%` }}
              />
            </div>
          </div>
        </section>

        {/* Main Two-Column Console */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Left Column: Human Owner Policy Controls */}
          <section className="lg:col-span-5 rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-5">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h2 className="text-base font-semibold text-white">
                  Human Owner Policy Controls
                </h2>
                <p className="text-xs text-slate-400">
                  Signed directly via MetaMask on Base Sepolia
                </p>
              </div>
              <ShieldCheck className="h-5 w-5 text-emerald-400" />
            </div>

            {!isOwner && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
                Connect Vault Owner wallet to modify policy.
              </div>
            )}

            {ownerNotice && (
              <div
                className={`rounded-xl border px-3.5 py-2.5 text-xs space-y-1 ${
                  ownerNotice.tone === "emerald"
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                    : ownerNotice.tone === "amber"
                      ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
                      : "border-red-500/40 bg-red-500/10 text-red-200"
                }`}
              >
                <div>{ownerNotice.text}</div>
                {ownerNotice.txHash && (
                  <a
                    href={explorerTxUrl(ownerNotice.txHash)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 underline font-mono"
                  >
                    View on BaseScan
                    <ArrowUpRight className="h-3 w-3" />
                  </a>
                )}
              </div>
            )}

            {/* Fund Vault */}
            <div className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/60 p-4">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="deposit-usdc"
                  className="text-xs font-semibold uppercase tracking-wider text-slate-300"
                >
                  Fund Vault (USDC)
                </label>
                <a
                  href="https://faucet.circle.com"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-xs text-sky-400 hover:text-sky-300"
                >
                  Circle Faucet
                  <ArrowUpRight className="h-3 w-3" />
                </a>
              </div>
              <div className="flex gap-2">
                <input
                  id="deposit-usdc"
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={depositInput}
                  onChange={(e) => setDepositInput(e.target.value)}
                  className="w-28 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm font-mono text-white focus:border-emerald-500 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={!canWriteOwner}
                  onClick={() => void handleDeposit()}
                  className="flex-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 disabled:cursor-not-allowed text-slate-950 font-semibold text-sm px-3.5 py-2 transition cursor-pointer"
                >
                  {ownerBusyAction === "deposit"
                    ? "Approving / Depositing..."
                    : "Approve & Deposit USDC"}
                </button>
              </div>
            </div>

            {/* Update Limits */}
            <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/60 p-4">
              <div className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Update Spend Limits
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="max-per-tx"
                    className="block text-xs text-slate-400 mb-1"
                  >
                    Max Per Tx ($)
                  </label>
                  <input
                    id="max-per-tx"
                    type="number"
                    min="0.01"
                    step="0.01"
                    value={maxPerTxInput}
                    onChange={(e) => setMaxPerTxInput(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm font-mono text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label
                    htmlFor="daily-limit"
                    className="block text-xs text-slate-400 mb-1"
                  >
                    Daily Limit ($)
                  </label>
                  <input
                    id="daily-limit"
                    type="number"
                    min="0.01"
                    step="0.01"
                    value={dailyLimitInput}
                    onChange={(e) => setDailyLimitInput(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm font-mono text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
              </div>
              <button
                type="button"
                disabled={!canWriteOwner}
                onClick={() => void handleSavePolicy()}
                className="w-full rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-sm px-3.5 py-2 transition cursor-pointer"
              >
                {ownerBusyAction === "policy"
                  ? "Saving Policy..."
                  : "Save Onchain Policy"}
              </button>
            </div>

            {/* Emergency Controls */}
            <div className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/60 p-4">
              <div className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Emergency Controls
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  disabled={!canWriteOwner || !vaultStatus}
                  onClick={() => void handleToggleFreeze()}
                  className={`inline-flex items-center justify-center gap-2 rounded-lg font-semibold text-sm px-3.5 py-2.5 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                    vaultStatus?.frozen
                      ? "bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 hover:bg-emerald-500/30"
                      : "bg-amber-500/20 border border-amber-500/40 text-amber-200 hover:bg-amber-500/30"
                  }`}
                >
                  {vaultStatus?.frozen ? (
                    <>
                      <Unlock className="h-4 w-4" />
                      {ownerBusyAction === "freeze"
                        ? "Unfreezing..."
                        : "Unfreeze Vault"}
                    </>
                  ) : (
                    <>
                      <Lock className="h-4 w-4" />
                      {ownerBusyAction === "freeze"
                        ? "Freezing..."
                        : "Freeze Vault"}
                    </>
                  )}
                </button>

                <button
                  type="button"
                  disabled={!canWriteOwner}
                  onClick={() => void handleRevokeAgent()}
                  className="inline-flex items-center justify-center gap-2 rounded-lg bg-red-500/20 border border-red-500/40 text-red-200 hover:bg-red-500/30 disabled:opacity-40 disabled:cursor-not-allowed font-semibold text-sm px-3.5 py-2.5 transition cursor-pointer"
                >
                  <ShieldOff className="h-4 w-4" />
                  {ownerBusyAction === "revoke"
                    ? "Revoking..."
                    : "Revoke Agent"}
                </button>
              </div>

              {showRestoreAgent && (
                <button
                  type="button"
                  disabled={!canWriteOwner}
                  onClick={() => void handleRestoreAgent()}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-sky-500/20 border border-sky-500/40 text-sky-200 hover:bg-sky-500/30 disabled:opacity-40 disabled:cursor-not-allowed font-semibold text-sm px-3.5 py-2.5 transition cursor-pointer"
                >
                  <RotateCcw className="h-4 w-4" />
                  {ownerBusyAction === "restore"
                    ? "Restoring Agent..."
                    : "Restore Configured Agent"}
                </button>
              )}
            </div>
          </section>

          {/* Right Column: Autonomous AI Agent & x402-Style Console */}
          <section className="lg:col-span-7 space-y-5">
            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-4">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <div>
                  <h2 className="text-base font-semibold text-white">
                    Autonomous AI Agent &amp; x402-Style Console
                  </h2>
                  <p className="text-xs text-slate-400">
                    Browser orchestrates HTTP 402 challenge → Onchain vault
                    settlement → Verified AI response
                  </p>
                </div>
                <Bot className="h-5 w-5 text-sky-400" />
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="agent-prompt"
                    className="text-xs font-semibold uppercase tracking-wider text-slate-300"
                  >
                    Research Prompt
                  </label>
                  <span className="text-xs font-mono text-slate-500">
                    {prompt.length}/500
                  </span>
                </div>
                <textarea
                  id="agent-prompt"
                  rows={2}
                  maxLength={500}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white focus:border-sky-500 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={agentBusy || !config.isConfigured}
                  onClick={() => void handleRunAiTask()}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-sky-500 hover:bg-sky-400 disabled:opacity-40 disabled:cursor-not-allowed text-slate-950 font-semibold text-sm px-4 py-3 transition cursor-pointer"
                >
                  <Terminal className="h-4 w-4" />
                  {agentBusy && agentState.step !== "idle"
                    ? "Running HTTP 402 Settlement Flow..."
                    : "Run AI Task ($0.10 USDC via HTTP 402)"}
                </button>
              </div>

              {/* Stepper Trace */}
              {agentState.step !== "idle" && (
                <div className="rounded-xl border border-slate-800 bg-slate-950/80 p-4 space-y-2.5 text-xs">
                  <div className="flex items-center justify-between text-slate-300">
                    <span className="font-semibold">
                      1. Challenge:{" "}
                      {agentState.http402Status || "Requesting HTTP 402..."}
                    </span>
                    {agentState.requestId && (
                      <span className="font-mono text-slate-500">
                        req {formatShortAddress(agentState.requestId)}
                      </span>
                    )}
                  </div>

                  {agentState.payStatus && (
                    <div
                      className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                        agentState.payTone === "emerald"
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                          : agentState.payTone === "amber"
                            ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                            : "border-red-500/40 bg-red-500/10 text-red-200 font-semibold"
                      }`}
                    >
                      <span>2. Settlement: {agentState.payStatus}</span>
                      {agentState.payTxHash && agentState.payExplorerUrl && (
                        <a
                          href={agentState.payExplorerUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 underline font-mono shrink-0"
                        >
                          BaseScan
                          <ArrowUpRight className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  )}

                  {agentState.reportStatus && (
                    <div className="flex items-center justify-between gap-2 text-emerald-300 font-medium">
                      <span className="inline-flex items-center gap-1.5">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        3. {agentState.reportStatus}
                      </span>
                      {agentState.reportSource === "fallback" && (
                        <span className="rounded-md bg-amber-500/15 border border-amber-500/40 px-2 py-0.5 text-amber-200">
                          Static report — OpenAI unavailable
                        </span>
                      )}
                    </div>
                  )}

                  {agentState.errorText && (
                    <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-red-200">
                      {agentState.errorText}
                    </div>
                  )}

                  {agentState.reportText && (
                    <div className="mt-2 rounded-xl border border-slate-800 bg-slate-900 p-3.5 text-sm text-slate-200 whitespace-pre-wrap leading-relaxed">
                      {agentState.reportText}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Red Test Onchain Attack Defense Panel */}
            <div className="rounded-2xl border border-red-500/35 bg-red-950/20 p-5 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-semibold text-red-200 flex items-center gap-2">
                    <ShieldAlert className="h-5 w-5 text-red-400" />
                    Test Onchain Attack Defense
                  </h3>
                  <p className="text-xs text-red-200/75">
                    Simulates a compromised agent key or prompt-injected tool
                    call against the live Base Sepolia vault
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  disabled={agentBusy || !config.isConfigured}
                  onClick={() => void handleSimulateAttack("overspend")}
                  className="rounded-xl border border-red-500/40 bg-red-500/15 hover:bg-red-500/25 disabled:opacity-40 disabled:cursor-not-allowed px-3.5 py-2.5 text-xs font-semibold text-red-100 transition cursor-pointer flex flex-col items-center justify-center gap-0.5 text-center"
                >
                  <span>Simulate Overspend Attack (cap + 1 unit)</span>
                  <span className="text-[11px] font-normal font-mono text-red-200/80">
                    {overspendSubtext}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={agentBusy || !config.isConfigured}
                  onClick={() => void handleSimulateAttack("scammer")}
                  className="rounded-xl border border-red-500/40 bg-red-500/15 hover:bg-red-500/25 disabled:opacity-40 disabled:cursor-not-allowed px-3.5 py-2.5 text-xs font-semibold text-red-100 transition cursor-pointer"
                >
                  Simulate Scammer Address Attack
                </button>
              </div>

              {attackResult && (
                <div>
                  {attackResult.status === "blocked" && (
                    <div
                      className={`rounded-xl border p-4 space-y-2 text-xs ${
                        attackResult.note
                          ? "border-amber-500/60 bg-amber-950/30"
                          : "border-red-500/60 bg-red-950/60"
                      }`}
                    >
                      <div className="flex items-center justify-between flex-wrap gap-2">
                        <span className="text-sm font-bold tracking-wide text-red-200">
                          BLOCKED BY SMART CONTRACT
                        </span>
                        {attackResult.mode === "onchain_reverted" ? (
                          <span className="rounded-full bg-red-500/20 border border-red-400/40 px-2.5 py-0.5 font-mono text-red-200">
                            Onchain Reverted Tx
                          </span>
                        ) : (
                          <span className="rounded-full bg-amber-500/20 border border-amber-400/40 px-2.5 py-0.5 text-amber-200">
                            Simulated against live Base Sepolia state
                          </span>
                        )}
                      </div>
                      {attackResult.note && (
                        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-200 font-medium">
                          {attackResult.note}
                          {attackResult.expectedReason
                            ? ` (expected ${attackResult.expectedReason}, got ${attackResult.revertReason})`
                            : ""}
                        </div>
                      )}
                      <div className="text-red-100">
                        Solidity Custom Error:{" "}
                        <code className="font-mono font-bold text-white">
                          {attackResult.revertReason}
                        </code>
                      </div>
                      <div className="text-red-200/80 font-mono">
                        Attempted {attackResult.attemptedUsd} to{" "}
                        {attackResult.attemptedRecipient}
                      </div>
                      {attackResult.txHash && attackResult.explorerUrl && (
                        <a
                          href={attackResult.explorerUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 underline font-mono text-red-200 hover:text-white"
                        >
                          View Reverted Transaction on BaseScan
                          <ArrowUpRight className="h-3.5 w-3.5" />
                        </a>
                      )}
                    </div>
                  )}

                  {attackResult.status === "permissive" && (
                    <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-200">
                      {attackResult.message}
                    </div>
                  )}

                  {attackResult.status === "infra" && (
                    <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-200">
                      {attackResult.message?.startsWith("Rate limited")
                        ? attackResult.message
                        : `Infrastructure / RPC Error: ${attackResult.message}`}
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>

        {/* Bottom Onchain Activity Feed */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-800 pb-3">
            <div>
              <h2 className="text-base font-semibold text-white">
                Onchain Activity Feed
              </h2>
              <p className="text-xs text-slate-400">
                Onchain history shows recent ~9,000 blocks (~5 hours at ~2s
                blocks). Reverted attack transactions emit no events and appear
                in this session log only.
              </p>
            </div>
            {feedLoading && (
              <span className="text-xs font-mono text-slate-400">
                Scanning Base Sepolia logs...
              </span>
            )}
          </div>

          {combinedActivity.length === 0 ? (
            <div className="py-6 text-center text-xs text-slate-500">
              No AgentPaymentSettled events or session actions recorded yet.
            </div>
          ) : (
            <div className="divide-y divide-slate-800">
              {combinedActivity.map((item) => (
                <div
                  key={item.id}
                  className="py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs"
                >
                  <div className="flex items-start gap-2.5">
                    <span
                      className={`mt-0.5 inline-block h-2 w-2 rounded-full shrink-0 ${
                        item.kind === "settled"
                          ? "bg-emerald-400"
                          : item.kind === "blocked"
                            ? "bg-red-400"
                            : "bg-sky-400"
                      }`}
                    />
                    <div>
                      <div className="font-semibold text-slate-100">
                        {item.label}
                      </div>
                      <div className="text-slate-400 font-mono">
                        {item.detail}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] uppercase tracking-wider text-slate-300">
                      {item.source}
                    </span>
                    {item.txHash && item.explorerUrl && (
                      <a
                        href={item.explorerUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-mono text-sky-400 hover:text-sky-300"
                      >
                        BaseScan
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </a>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
