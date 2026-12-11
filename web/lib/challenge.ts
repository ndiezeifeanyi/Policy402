import crypto from "node:crypto";
import { isAddress, isHex, keccak256, toHex, type Address, type Hex } from "viem";

export interface SignedChallenge {
  promptHash: Hex;
  recipient: Address;
  amount: string;
  expiry: number;
  nonce: string;
  sig: Hex;
  requestId: Hex;
}

function getChallengeSecret(): string {
  const secret = process.env.CHALLENGE_SECRET?.trim() ?? "";
  if (secret.length < 32) {
    throw new Error(
      "CHALLENGE_SECRET must be configured with at least 32 characters"
    );
  }
  return secret;
}

function signPayload(
  secret: string,
  promptHash: Hex,
  recipient: Address,
  amount: string,
  expiry: number,
  nonce: string
): Hex {
  const payload = `${promptHash}:${recipient.toLowerCase()}:${amount}:${expiry}:${nonce}`;
  const hexDigest = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("hex");
  return `0x${hexDigest}` as Hex;
}

export function issueChallenge(
  prompt: string,
  recipient: Address,
  amount: bigint
): SignedChallenge {
  const secret = getChallengeSecret();
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const nonce = crypto.randomUUID();
  const promptHash = keccak256(toHex(prompt.trim()));
  const amountStr = amount.toString();
  const sig = signPayload(secret, promptHash, recipient, amountStr, expiry, nonce);
  const requestId = keccak256(sig);

  return {
    promptHash,
    recipient,
    amount: amountStr,
    expiry,
    nonce,
    sig,
    requestId,
  };
}

export type VerifyChallengeResult =
  | { valid: true; challenge: SignedChallenge }
  | { valid: false; reason: string };

export function verifyChallenge(
  challenge: unknown,
  expectedPrompt?: string,
  options?: { graceSeconds?: number }
): VerifyChallengeResult {
  if (!challenge || typeof challenge !== "object") {
    return { valid: false, reason: "Missing challenge payload" };
  }

  const candidate = challenge as Record<string, unknown>;
  const { promptHash, recipient, amount, expiry, nonce, sig, requestId } =
    candidate;

  if (typeof recipient !== "string" || !isAddress(recipient)) {
    return { valid: false, reason: "Invalid challenge recipient" };
  }

  if (
    typeof promptHash !== "string" ||
    !isHex(promptHash) ||
    promptHash.length !== 66
  ) {
    return { valid: false, reason: "Invalid promptHash" };
  }

  if (typeof sig !== "string" || !isHex(sig) || sig.length !== 66) {
    return { valid: false, reason: "Invalid challenge signature" };
  }

  if (
    typeof requestId !== "string" ||
    !isHex(requestId) ||
    requestId.length !== 66
  ) {
    return { valid: false, reason: "Invalid requestId" };
  }

  if (typeof amount !== "string" || !/^\d+$/.test(amount)) {
    return { valid: false, reason: "Invalid challenge amount" };
  }

  if (typeof expiry !== "number" || !Number.isInteger(expiry)) {
    return { valid: false, reason: "Invalid challenge expiry" };
  }

  const now = Math.floor(Date.now() / 1000);
  const graceSeconds = Math.max(0, options?.graceSeconds ?? 0);
  if (expiry + graceSeconds < now) {
    return { valid: false, reason: "Challenge expired" };
  }

  if (typeof nonce !== "string" || nonce.length === 0) {
    return { valid: false, reason: "Invalid challenge nonce" };
  }

  let secret: string;
  try {
    secret = getChallengeSecret();
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Server misconfigured",
    };
  }

  const expectedSig = signPayload(
    secret,
    promptHash as Hex,
    recipient as Address,
    amount,
    expiry,
    nonce
  );

  const expectedBuf = Buffer.from(expectedSig.slice(2), "hex");
  const suppliedBuf = Buffer.from(sig.slice(2), "hex");
  if (expectedBuf.length !== suppliedBuf.length) {
    return { valid: false, reason: "Signature length mismatch" };
  }

  if (!crypto.timingSafeEqual(expectedBuf, suppliedBuf)) {
    return { valid: false, reason: "Invalid HMAC signature" };
  }

  const expectedRequestId = keccak256(sig as Hex);
  if (requestId.toLowerCase() !== expectedRequestId.toLowerCase()) {
    return { valid: false, reason: "RequestId mismatch" };
  }

  if (expectedPrompt !== undefined) {
    const expectedPromptHash = keccak256(toHex(expectedPrompt.trim()));
    if (promptHash.toLowerCase() !== expectedPromptHash.toLowerCase()) {
      return { valid: false, reason: "Prompt hash mismatch" };
    }
  }

  return {
    valid: true,
    challenge: {
      promptHash: promptHash as Hex,
      recipient: recipient as Address,
      amount,
      expiry,
      nonce,
      sig: sig as Hex,
      requestId: requestId as Hex,
    },
  };
}
