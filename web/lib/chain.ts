import { erc20Abi, formatUnits, isAddress, type Address } from "viem";
import { baseSepolia } from "viem/chains";

export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const BASE_SEPOLIA_HEX = "0x14a34";
export const BASESCAN_URL = "https://sepolia.basescan.org";
export const DEFAULT_USDC_ADDRESS: Address =
  "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

export { baseSepolia, erc20Abi };

export interface PublicConfig {
  vaultAddress: Address | null;
  merchantAddress: Address | null;
  usdcAddress: Address;
  agentAddress: Address | null;
  rpcUrl: string;
  deployBlock: bigint;
  isConfigured: boolean;
}

export function getPublicConfig(): PublicConfig {
  const rawVault = process.env.NEXT_PUBLIC_VAULT_ADDRESS?.trim() ?? "";
  const rawMerchant = process.env.NEXT_PUBLIC_MERCHANT_ADDRESS?.trim() ?? "";
  const rawUsdc = process.env.NEXT_PUBLIC_USDC_ADDRESS?.trim() ?? "";
  const rawAgent = process.env.NEXT_PUBLIC_AGENT_ADDRESS?.trim() ?? "";
  const rawRpcUrl = process.env.NEXT_PUBLIC_RPC_URL?.trim() ?? "";
  const rawDeployBlock = process.env.NEXT_PUBLIC_DEPLOY_BLOCK?.trim() ?? "0";

  const vaultAddress = isAddress(rawVault) ? (rawVault as Address) : null;
  const merchantAddress = isAddress(rawMerchant) ? (rawMerchant as Address) : null;
  const usdcAddress = isAddress(rawUsdc)
    ? (rawUsdc as Address)
    : DEFAULT_USDC_ADDRESS;
  const agentAddress = isAddress(rawAgent) ? (rawAgent as Address) : null;
  const rpcUrl = rawRpcUrl || "https://sepolia.base.org";
  const deployBlock = /^\d+$/.test(rawDeployBlock)
    ? BigInt(rawDeployBlock)
    : 0n;

  return {
    vaultAddress,
    merchantAddress,
    usdcAddress,
    agentAddress,
    rpcUrl,
    deployBlock,
    isConfigured: Boolean(vaultAddress && merchantAddress),
  };
}

export function formatUsdc(amount: bigint): string {
  const formatted = formatUnits(amount, 6);
  const [whole, frac = ""] = formatted.split(".");
  const padded = (frac + "00").slice(0, 2);
  const trimmedExtra = frac.slice(2).replace(/0+$/, "");
  return `${whole}.${padded}${trimmedExtra}`;
}

export function explorerTxUrl(txHash: string): string {
  return `${BASESCAN_URL}/tx/${txHash}`;
}

export function explorerAddressUrl(address: string): string {
  return `${BASESCAN_URL}/address/${address}`;
}
