import {
  OMNIVM_CHAINS,
  OMNIVM_PEER_BYTES32,
  type OmniVmChainConfig,
} from "./omniVmConfig";

export interface RelayerRuntimeConfig {
  privateKey: `0x${string}`;
  signerAddress: "0x8aA9F2046ff0cd7b5249197F8f575711375bFB8C";
  chains: {
    source: OmniVmChainConfig;
    destination: OmniVmChainConfig;
  };
  peerBytes32: `0x${string}`;
  pollIntervalMs: number;
  confirmations: number;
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
          source: OMNIVM_CHAINS.sepolia,
          destination: OMNIVM_CHAINS.arbitrumSepolia,
        }
      : {
          source: OMNIVM_CHAINS.arbitrumSepolia,
          destination: OMNIVM_CHAINS.sepolia,
        };

  return {
    privateKey: normalizedKey,
    signerAddress: "0x8aA9F2046ff0cd7b5249197F8f575711375bFB8C",
    chains,
    peerBytes32: OMNIVM_PEER_BYTES32,
    pollIntervalMs: Number(process.env.RELAYER_POLL_MS || 4000),
    confirmations: Number(process.env.RELAYER_CONFIRMATIONS || 1),
  };
}
