import {
  buildLzReceiveOptions,
  DEFAULT_EXECUTOR_OPTIONS,
  DEFAULT_LZ_RECEIVE_GAS,
  SUPPORTED_CHAINS,
  type OmniChainConfig,
} from "./omniVmConfig";

export interface RelayerRuntimeConfig {
  privateKey: `0x${string}`;
  signerAddress: "0x8aA9F2046ff0cd7b5249197F8f575711375bFB8C";
  chains: {
    source: OmniChainConfig;
    destination: OmniChainConfig;
  };
  peerBytes32: `0x${string}`;
  pollIntervalMs: number;
  confirmations: number;
  lzReceiveGas: bigint;
  defaultOptions: `0x${string}`;
}

export function createRelayerConfig(
  direction: "sepolia-to-arb" | "arb-to-sepolia" = "sepolia-to-arb"
): RelayerRuntimeConfig {
  const rawKey = process.env.RELAYER_PRIVATE_KEY || process.env.PRIVATE_KEY;
  if (!rawKey) {
    throw new Error("Missing RELAYER_PRIVATE_KEY or PRIVATE_KEY in environment");
  }

  const normalizedKey = (
    rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`
  ) as `0x${string}`;

  const chains =
    direction === "sepolia-to-arb"
      ? {
          source: SUPPORTED_CHAINS.find((c) => c.lzEid === 40161) ?? SUPPORTED_CHAINS[0],
          destination: SUPPORTED_CHAINS.find((c) => c.lzEid === 40231) ?? SUPPORTED_CHAINS[1],
        }
      : {
          source: SUPPORTED_CHAINS.find((c) => c.lzEid === 40231) ?? SUPPORTED_CHAINS[1],
          destination: SUPPORTED_CHAINS.find((c) => c.lzEid === 40161) ?? SUPPORTED_CHAINS[0],
        };

  const rawGas = process.env.LZ_RECEIVE_GAS;
  const lzReceiveGas = rawGas ? BigInt(rawGas) : DEFAULT_LZ_RECEIVE_GAS;
  const defaultOptions =
    lzReceiveGas === DEFAULT_LZ_RECEIVE_GAS
      ? DEFAULT_EXECUTOR_OPTIONS
      : buildLzReceiveOptions(lzReceiveGas);

  return {
    privateKey: normalizedKey,
    signerAddress: "0x8aA9F2046ff0cd7b5249197F8f575711375bFB8C",
    chains,
    peerBytes32: "0x000000000000000000000000b0bce24bc3928cd24b49c9380408b7ef8f5414a3" as `0x${string}`,
    pollIntervalMs: Number(process.env.RELAYER_POLL_MS || 4000),
    confirmations: Number(process.env.RELAYER_CONFIRMATIONS || 1),
    lzReceiveGas,
    defaultOptions,
  };
}
