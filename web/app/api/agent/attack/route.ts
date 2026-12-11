import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { keccak256, toHex, type Address } from "viem";
import { explorerTxUrl, formatUsdc } from "@/lib/chain";
import { vaultAbi } from "@/lib/vaultAbi";
import {
  checkRateLimit,
  classifyError,
  getAgentClients,
  getPublicClient,
  getServerConfig,
  isDemoDisabled,
  withAgentLock,
} from "@/lib/viemServer";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const SCAMMER_ADDRESS: Address = "0x000000000000000000000000000000000000dEaD";
const SCAMMER_AMOUNT = 100000n;

export async function POST(req: Request) {
  if (isDemoDisabled()) {
    return NextResponse.json(
      { error: "Demo is currently disabled" },
      { status: 503 }
    );
  }

  const rl = checkRateLimit(req, "/api/agent/attack");
  if (!rl.allowed) {
    return NextResponse.json(
      {
        error: `Rate limit exceeded. Retry in ${rl.retryAfterSeconds}s.`,
        retryAfterSeconds: rl.retryAfterSeconds,
      },
      {
        status: 429,
        headers: {
          "Retry-After": String(rl.retryAfterSeconds),
        },
      }
    );
  }

  let body: { attackType?: unknown };
  try {
    body = (await req.json()) as { attackType?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (body.attackType !== "overspend" && body.attackType !== "scammer") {
    return NextResponse.json(
      { error: 'attackType must be "overspend" or "scammer"' },
      { status: 400 }
    );
  }

  const attackType = body.attackType;

  return withAgentLock(async () => {
    let config: ReturnType<typeof getServerConfig>;
    let publicClient: ReturnType<typeof getPublicClient>;
    let agentAccount: ReturnType<typeof getAgentClients>["agentAccount"];
    let walletClient: ReturnType<typeof getAgentClients>["walletClient"];

    try {
      config = getServerConfig();
      publicClient = getPublicClient();
      const clients = getAgentClients();
      agentAccount = clients.agentAccount;
      walletClient = clients.walletClient;
    } catch (err) {
      return NextResponse.json(
        {
          errorType: "infra",
          message:
            err instanceof Error
              ? err.message
              : "Server or agent configuration missing",
        },
        { status: 503 }
      );
    }

    let attackAmount: bigint;
    let attackRecipient: Address;

    try {
      if (attackType === "overspend") {
        const liveMaxPerTx = (await publicClient.readContract({
          address: config.vaultAddress,
          abi: vaultAbi,
          functionName: "maxPerTx",
        })) as bigint;
        attackAmount = liveMaxPerTx + 1n;
        attackRecipient = config.merchantAddress;
      } else {
        attackAmount = SCAMMER_AMOUNT;
        attackRecipient = SCAMMER_ADDRESS;
      }
    } catch (err) {
      const classified = classifyError(err);
      return NextResponse.json(
        {
          errorType: "infra",
          message:
            classified.kind === "policy_block"
              ? classified.revertReason
              : classified.message,
        },
        { status: 503 }
      );
    }

    const attemptedUsd = `$${formatUsdc(attackAmount)}`;
    const requestId = keccak256(toHex(crypto.randomUUID()));

    // Step A: Mandatory Safety Gate
    let revertReason: string;
    try {
      await publicClient.simulateContract({
        address: config.vaultAddress,
        abi: vaultAbi,
        functionName: "executeAgentPayment",
        args: [attackRecipient, attackAmount, requestId],
        account: agentAccount,
      });

      // Simulation succeeded — DO NOT broadcast any transaction!
      return NextResponse.json(
        {
          blocked: false,
          reason:
            "Policy too permissive for this demo — lower maxPerTx or remove recipient from whitelist",
        },
        { status: 409 }
      );
    } catch (err) {
      const classified = classifyError(err);
      if (classified.kind !== "policy_block") {
        return NextResponse.json(
          {
            errorType: "infra",
            message: classified.message,
          },
          { status: 503 }
        );
      }
      revertReason = classified.revertReason;
    }

    const expectedReason =
      attackType === "overspend"
        ? "ExceedsPerTxLimit"
        : "RecipientNotWhitelisted";
    const guardrailNote =
      revertReason !== expectedReason
        ? {
            expectedReason,
            note: "Blocked by a different guardrail",
          }
        : {};

    // Step B: Broadcast real reverting tx for an authentic BaseScan receipt
    try {
      const txHash = await walletClient.writeContract({
        address: config.vaultAddress,
        abi: vaultAbi,
        functionName: "executeAgentPayment",
        args: [attackRecipient, attackAmount, requestId],
        account: agentAccount,
        gas: 120_000n,
      });

      const receipt = await publicClient.waitForTransactionReceipt({
        hash: txHash,
        timeout: 10_000,
      });

      if (receipt.status === "reverted") {
        return NextResponse.json(
          {
            blocked: true,
            mode: "onchain_reverted",
            attackType,
            revertReason,
            ...guardrailNote,
            txHash,
            explorerUrl: explorerTxUrl(txHash),
            attemptedAmount: attackAmount.toString(),
            attemptedUsd,
            attemptedRecipient: attackRecipient,
          },
          { status: 200 }
        );
      }

      return NextResponse.json(
        {
          blocked: false,
          reason:
            "Policy changed between simulation and execution — transaction succeeded unexpectedly",
        },
        { status: 409 }
      );
    } catch {
      return NextResponse.json(
        {
          blocked: true,
          mode: "simulated_against_live_state",
          attackType,
          revertReason,
          ...guardrailNote,
          attemptedAmount: attackAmount.toString(),
          attemptedUsd,
          attemptedRecipient: attackRecipient,
        },
        { status: 200 }
      );
    }
  });
}
