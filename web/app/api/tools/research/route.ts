import { NextResponse } from "next/server";
import { isHash, parseEventLogs, type Hex } from "viem";
import { explorerTxUrl } from "@/lib/chain";
import { issueChallenge, verifyChallenge } from "@/lib/challenge";
import { vaultAbi } from "@/lib/vaultAbi";
import {
  checkRateLimit,
  getPublicClient,
  getServerConfig,
  isDemoDisabled,
  redeemedTxHashes,
} from "@/lib/viemServer";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const RESEARCH_PRICE = 100000n; // $0.10 USDC (6 decimals)

function buildFallbackReport(prompt: string): string {
  const topic = prompt.trim();
  return [
    `• Scope: Research brief generated for "${topic}" via Policy402 pay-per-call endpoint.`,
    "• Settlement Verification: $0.10 USDC transfer was verified directly against Base Sepolia AgentPaymentSettled event logs.",
    "• Policy Enforcement: Onchain vault guardrails constrained the autonomous agent within its approved per-transaction and UTC daily caps.",
    "• Operational Note: Live OpenAI synthesis was unavailable or not configured, so this deterministic summary was returned.",
  ].join("\n");
}

async function generateReport(
  prompt: string,
  apiKey: string,
  model: string
): Promise<{ source: "openai" | "fallback"; report: string }> {
  if (!apiKey) {
    return { source: "fallback", report: buildFallbackReport(prompt) };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6_000);

  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content:
              "You are a concise fintech research analyst. Respond with plain text only — no HTML or markdown headings.",
          },
          {
            role: "user",
            content: `Provide exactly 4 concise plain-text bullet insights (starting each line with "• ") on the following topic:\n\n${prompt.trim()}`,
          },
        ],
        max_completion_tokens: 300,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      return { source: "fallback", report: buildFallbackReport(prompt) };
    }

    const data = (await response.json()) as {
      choices?: Array<{
        message?: { content?: string | null };
      }>;
    };
    const text = data.choices?.[0]?.message?.content?.trim();

    if (!text) {
      return { source: "fallback", report: buildFallbackReport(prompt) };
    }

    return { source: "openai", report: text };
  } catch {
    return { source: "fallback", report: buildFallbackReport(prompt) };
  } finally {
    clearTimeout(timer);
  }
}

export async function POST(req: Request) {
  if (isDemoDisabled()) {
    return NextResponse.json(
      { error: "Demo is currently disabled" },
      { status: 503 }
    );
  }

  const rl = checkRateLimit(req, "/api/tools/research");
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

  let body: { prompt?: unknown; challenge?: unknown };
  try {
    body = (await req.json()) as { prompt?: unknown; challenge?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (
    typeof body.prompt !== "string" ||
    body.prompt.trim().length === 0 ||
    body.prompt.trim().length > 500
  ) {
    return NextResponse.json(
      { error: "Prompt must be a non-empty string up to 500 characters" },
      { status: 400 }
    );
  }

  const prompt = body.prompt.trim();

  let config: ReturnType<typeof getServerConfig>;
  try {
    config = getServerConfig();
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Vault configuration missing",
      },
      { status: 503 }
    );
  }

  const paymentHeader = req.headers.get("x-payment")?.trim() ?? "";

  if (!paymentHeader) {
    try {
      const challenge = issueChallenge(
        prompt,
        config.merchantAddress,
        RESEARCH_PRICE
      );
      return NextResponse.json(
        {
          protocol: "x402-style",
          status: 402,
          message: "Payment Required",
          challenge,
          paymentRequirements: {
            chainId: 84532,
            network: "base-sepolia",
            token: config.usdcAddress,
            amount: RESEARCH_PRICE.toString(),
            amountUsd: "$0.10",
            recipient: config.merchantAddress,
            vault: config.vaultAddress,
            requestId: challenge.requestId,
            expiresAt: challenge.expiry,
          },
        },
        { status: 402 }
      );
    } catch (err) {
      return NextResponse.json(
        {
          error:
            err instanceof Error
              ? err.message
              : "Failed to issue payment challenge",
        },
        { status: 503 }
      );
    }
  }

  if (!isHash(paymentHeader)) {
    return NextResponse.json(
      { error: "Invalid x-payment transaction hash" },
      { status: 400 }
    );
  }

  const txHash = paymentHeader as Hex;
  const verified = verifyChallenge(body.challenge, prompt, {
    graceSeconds: 120,
  });
  if (!verified.valid) {
    return NextResponse.json(
      { error: `Invalid challenge: ${verified.reason}` },
      { status: 402 }
    );
  }

  const { challenge } = verified;
  const isInGraceWindow = challenge.expiry < Math.floor(Date.now() / 1000);
  if (
    challenge.recipient.toLowerCase() !== config.merchantAddress.toLowerCase() ||
    challenge.amount !== RESEARCH_PRICE.toString()
  ) {
    return NextResponse.json(
      { error: "Challenge payment terms do not match endpoint requirements" },
      { status: 402 }
    );
  }

  const key = txHash.toLowerCase();
  if (redeemedTxHashes.has(key)) {
    return NextResponse.json(
      { error: "Payment already redeemed" },
      { status: 402 }
    );
  }
  redeemedTxHashes.add(key);

  try {
    const publicClient = getPublicClient();
    const receipt = isInGraceWindow
      ? await publicClient.getTransactionReceipt({ hash: txHash })
      : await publicClient.waitForTransactionReceipt({
          hash: txHash,
          timeout: 10_000,
        });

    if (receipt.status !== "success") {
      redeemedTxHashes.delete(key);
      return NextResponse.json(
        { error: "Payment transaction reverted onchain" },
        { status: 402 }
      );
    }

    const vaultLogs = receipt.logs.filter(
      (log) => log.address.toLowerCase() === config.vaultAddress.toLowerCase()
    );

    const parsedLogs = parseEventLogs({
      abi: vaultAbi,
      eventName: "AgentPaymentSettled",
      logs: vaultLogs,
    });

    const expectedAmount = BigInt(challenge.amount);
    const matchingLog = parsedLogs.find(
      (log) =>
        log.args.requestId?.toLowerCase() ===
          challenge.requestId.toLowerCase() &&
        log.args.recipient?.toLowerCase() ===
          challenge.recipient.toLowerCase() &&
        log.args.amount !== undefined &&
        log.args.amount >= expectedAmount
    );

    if (!matchingLog) {
      redeemedTxHashes.delete(key);
      return NextResponse.json(
        {
          error:
            "Transaction receipt does not contain a matching AgentPaymentSettled event from the configured vault",
        },
        { status: 402 }
      );
    }
  } catch (err) {
    redeemedTxHashes.delete(key);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? `Payment verification failed: ${err.message}`
            : "Payment verification failed",
      },
      { status: 402 }
    );
  }

  const { source, report } = await generateReport(
    prompt,
    config.openaiApiKey,
    config.openaiModel
  );

  return NextResponse.json(
    {
      ok: true,
      txHash,
      explorerUrl: explorerTxUrl(txHash),
      source,
      report,
    },
    {
      status: 200,
      headers: {
        "X-PAYMENT-RESPONSE": "verified",
      },
    }
  );
}
