export const OMNIVM_CONTRACT_ADDRESS =
  "0xB0bce24BC3928cd24B49c9380408b7ef8f5414A3" as const;

export const LZ_ENDPOINT_V2_ADDRESS =
  "0x6EDCE65403992e310A62460808c4b910D972f10f" as const;

export type SupportedChainKey = "sepolia" | "arbitrumSepolia";

export interface OmniVmChainConfig {
  key: SupportedChainKey;
  name: string;
  chainId: number;
  eid: number;
  rpcUrl: string;
  contractAddress: `0x${string}`;
  endpointAddress: `0x${string}`;
}

export function addressToPeerBytes32(addr: string): `0x${string}` {
  const clean = addr.toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{40}$/.test(clean)) {
    throw new Error(`Invalid EVM address: ${addr}`);
  }
  return `0x${"0".repeat(24)}${clean}`;
}

export const OMNIVM_PEER_BYTES32 = addressToPeerBytes32(
  OMNIVM_CONTRACT_ADDRESS
);

export const OMNIVM_CHAINS: Record<SupportedChainKey, OmniVmChainConfig> = {
  sepolia: {
    key: "sepolia",
    name: "Ethereum Sepolia",
    chainId: 11155111,
    eid: 40161,
    rpcUrl: process.env.SEPOLIA_RPC_URL || "https://rpc.sepolia.org",
    contractAddress: OMNIVM_CONTRACT_ADDRESS,
    endpointAddress: LZ_ENDPOINT_V2_ADDRESS,
  },
  arbitrumSepolia: {
    key: "arbitrumSepolia",
    name: "Arbitrum Sepolia",
    chainId: 421614,
    eid: 40231,
    rpcUrl:
      process.env.ARB_SEPOLIA_RPC_URL ||
      "https://sepolia-rollup.arbitrum.io/rpc",
    contractAddress: OMNIVM_CONTRACT_ADDRESS,
    endpointAddress: LZ_ENDPOINT_V2_ADDRESS,
  },
};
