import { NextResponse } from "next/server";
import { explorerTxUrl } from "@/lib/chain";
import { verifyChallenge } from "@/lib/challenge";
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

const EXPECTED_AMOUNT = "100000";

export async function POST(req: Request) {
  if (isDemoDisabled()) {
    return NextResponse.json(
      { error: "Demo is currently disabled" },
      { status: 503 }
    );
  }

  const rl = checkRateLimit(req, "/api/agent/pay");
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

  let body: { challenge?: unknown };
  try {
    body = (await req.json()) as { challenge?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  let config: ReturnType<typeof getServerConfig>;
  try {
    config = getServerConfig();
  } catch (err) {
    return NextResponse.json(
      {
        settled: false,
        blocked: false,
        errorType: "infra",
        message:
          err instanceof Error ? err.message : "Vault configuration missing",
      },
      { status: 503 }
    );
  }

  const verified = verifyChallenge(body.challenge);
  if (!verified.valid) {
    return NextResponse.json(
      { error: `Invalid challenge: ${verified.reason}` },
      { status: 400 }
    );
  }

  const { challenge } = verified;
  if (
    challenge.recipient.toLowerCase() !== config.merchantAddress.toLowerCase() ||
    challenge.amount !== EXPECTED_AMOUNT
  ) {
    return NextResponse.json(
      { error: "Challenge recipient or amount does not match allowed policy" },
      { status: 400 }
    );
  }

  return withAgentLock(async () => {
    let publicClient: ReturnType<typeof getPublicClient>;
    let agentAccount: ReturnType<typeof getAgentClients>["agentAccount"];
    let walletClient: ReturnType<typeof getAgentClients>["walletClient"];

    try {
      publicClient = getPublicClient();
      const clients = getAgentClients();
      agentAccount = clients.agentAccount;
      walletClient = clients.walletClient;
    } catch (err) {
      return NextResponse.json(
        {
          settled: false,
          blocked: false,
          errorType: "infra",
          message:
            err instanceof Error
              ? err.message
              : "Agent client configuration missing",
        },
        { status: 503 }
      );
    }

    try {
      await publicClient.simulateContract({
        address: config.vaultAddress,
        abi: vaultAbi,
        functionName: "executeAgentPayment",
        args: [
          challenge.recipient,
          BigInt(challenge.amount),
          challenge.requestId,
        ],
        account: agentAccount,
      });
    } catch (err) {
      const classified = classifyError(err);
      if (classified.kind === "policy_block") {
        return NextResponse.json(
          {
            settled: false,
            blocked: true,
            revertReason: classified.revertReason,
          },
          { status: 200 }
        );
      }
      return NextResponse.json(
        {
          settled: false,
          blocked: false,
          errorType: "infra",
          message: classified.message,
        },
        { status: 503 }
      );
    }

    let txHash: `0x${string}`;
    try {
      txHash = await walletClient.writeContract({
        address: config.vaultAddress,
        abi: vaultAbi,
        functionName: "executeAgentPayment",
        args: [
          challenge.recipient,
          BigInt(challenge.amount),
          challenge.requestId,
        ],
        account: agentAccount,
      });
    } catch (err) {
      const classified = classifyError(err);
      if (classified.kind === "policy_block") {
        return NextResponse.json(
          {
            settled: false,
            blocked: true,
            revertReason: classified.revertReason,
          },
          { status: 200 }
        );
      }
      return NextResponse.json(
        {
          settled: false,
          blocked: false,
          errorType: "infra",
          message: classified.message,
        },
        { status: 503 }
      );
    }

    try {
      const receipt = await publicClient.waitForTransactionReceipt({
        hash: txHash,
        timeout: 10_000,
      });

      if (receipt.status === "success") {
        return NextResponse.json(
          {
            settled: true,
            txHash,
            explorerUrl: explorerTxUrl(txHash),
          },
          { status: 200 }
        );
      }

      return NextResponse.json(
        {
          settled: false,
          blocked: true,
          revertReason: "RevertedOnchain",
          txHash,
          explorerUrl: explorerTxUrl(txHash),
        },
        { status: 200 }
      );
    } catch (err) {
      const classified = classifyError(err);
      if (classified.kind === "timeout") {
        return NextResponse.json(
          {
            settled: false,
            pending: true,
            txHash,
            explorerUrl: explorerTxUrl(txHash),
          },
          { status: 200 }
        );
      }
      if (classified.kind === "policy_block") {
        return NextResponse.json(
          {
            settled: false,
            blocked: true,
            revertReason: classified.revertReason,
            txHash,
            explorerUrl: explorerTxUrl(txHash),
          },
          { status: 200 }
        );
      }
      return NextResponse.json(
        {
          settled: false,
          pending: true,
          txHash,
          explorerUrl: explorerTxUrl(txHash),
        },
        { status: 200 }
      );
    }
  });
}
