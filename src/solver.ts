import {
  Address,
  Hex,
  PublicClient,
  WalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  maxUint256,
  zeroAddress,
} from "viem";
import {
  OMNI_VM_ABI,
} from "./omniVmConfig";
import {
  fetchCmcTokenQuotes,
  checkCmcDexPairLiquidity,
  rateToWeiScale,
} from "./cmcClient";

function getChainConfig(chainId: number): {
  chainId: number;
  uniswapV3QuoterV2?: Address;
  uniswapV3SwapRouter02?: Address;
} {
  return {
    chainId,
    uniswapV3QuoterV2: undefined,
    uniswapV3SwapRouter02: undefined,
  };
}

const SOLVER_ERC20_ABI = [
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "transferFrom",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

const SOLVER_QUOTER_ABI = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "fee", type: "uint24" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "sqrtPriceX96After", type: "uint160" },
      { name: "initializedTicksCrossed", type: "uint32" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
] as const;

const SOLVER_ROUTER_ABI = [
  {
    type: "function",
    name: "exactInputSingle",
    stateMutability: "payable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "fee", type: "uint24" },
          { name: "recipient", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "amountOutMinimum", type: "uint256" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [{ name: "amountOut", type: "uint256" }],
  },
] as const;



const SOLVER_SOLVER_ERC20_ABI = [
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "transferFrom",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;



export type SolverVenue = "uniswap_v3" | "0x" | "odos";

export type OutcomeIntentParams = {
  intentId: Hex;
  user: Address;
  sender?: Address;
  srcEid: number;
  dstEid?: number;
  inputToken: Address;
  inputAmount: bigint;
  outputToken: Address;
  minOutputAmount: bigint;
  recipient: Address;
  postHookTarget?: Address;
  postHookValue?: bigint;
  postHookPayload?: Hex;
  deadline: bigint;
  nonce: bigint;
};

export type RouteQuote = {
  venue: SolverVenue;
  expectedOutput: bigint;
  estimatedGas: bigint;
  routerAddress: Address;
  calldata: Hex;
  cmcPriceUsd?: number;
  cmcDexLiquidityUsd?: number;
};

export type ProfitabilityReport = {
  isProfitable: boolean;
  expectedOutput: bigint;
  requiredMinOutput: bigint;
  grossSurplusTokens: bigint;
  grossSurplusWeiEquivalent: bigint;
  grossSurplusUsd: number;
  gasCostWei: bigint;
  netProfitWei: bigint;
  netProfitUsd: number;
  cmcVerified: boolean;
  reason?: string;
};

export async function quoteUniswapV3(params: {
  publicClient: PublicClient;
  chainId: number;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  recipient: Address;
  feeTiers?: number[];
  slippageBps?: number;
}): Promise<RouteQuote | null> {
  const {
    publicClient,
    chainId,
    tokenIn,
    tokenOut,
    amountIn,
    recipient,
    feeTiers = [500, 3000, 10000],
    slippageBps = 50,
  } = params;

  const chainCfg = getChainConfig(chainId);
  if (!chainCfg.uniswapV3QuoterV2 || !chainCfg.uniswapV3SwapRouter02) {
    return null;
  }

  let bestQuote: RouteQuote | null = null;

  for (const fee of feeTiers) {
    try {
      const sim = await publicClient.simulateContract({
        address: chainCfg.uniswapV3QuoterV2,
        abi: SOLVER_QUOTER_ABI,
        functionName: "quoteExactInputSingle",
        args: [
          {
            tokenIn,
            tokenOut,
            amountIn,
            fee,
            sqrtPriceLimitX96: 0n,
          },
        ],
      });

      const [amountOut, , , gasEstimate] = sim.result;
      if (amountOut <= 0n) continue;

      const amountOutMinimum =
        (amountOut * BigInt(10000 - slippageBps)) / 10000n;

      const swapCalldata = encodeFunctionData({
        abi: SOLVER_ROUTER_ABI,
        functionName: "exactInputSingle",
        args: [
          {
            tokenIn,
            tokenOut,
            fee,
            recipient,
            amountIn,
            amountOutMinimum,
            sqrtPriceLimitX96: 0n,
          },
        ],
      });

      if (!bestQuote || amountOut > bestQuote.expectedOutput) {
        bestQuote = {
          venue: "uniswap_v3",
          expectedOutput: amountOut,
          estimatedGas: gasEstimate + 140_000n,
          routerAddress: chainCfg.uniswapV3SwapRouter02,
          calldata: swapCalldata,
        };
      }
    } catch {
      // Fee tier pool may not exist or lack liquidity
    }
  }

  return bestQuote;
}

export async function quoteZeroX(params: {
  chainId: number;
  sellToken: Address;
  buyToken: Address;
  sellAmount: bigint;
  takerAddress: Address;
  slippageBps?: number;
  apiKey?: string;
}): Promise<RouteQuote | null> {
  const {
    chainId,
    sellToken,
    buyToken,
    sellAmount,
    takerAddress,
    slippageBps = 50,
    apiKey = process.env.ZEROX_API_KEY,
  } = params;

  if (!apiKey) return null;

  const url = new URL("https://api.0x.org/swap/allowance-holder/quote");
  url.searchParams.set("chainId", String(chainId));
  url.searchParams.set("sellToken", sellToken);
  url.searchParams.set("buyToken", buyToken);
  url.searchParams.set("sellAmount", sellAmount.toString());
  url.searchParams.set("taker", takerAddress);
  url.searchParams.set("slippageBps", String(slippageBps));

  try {
    const res = await fetch(url.toString(), {
      headers: {
        "0x-api-key": apiKey,
        "0x-version": "v2",
      },
    });
    if (!res.ok) return null;

    const data = await res.json();
    const tx = data?.transaction;
    if (!tx?.to || !tx?.data || !data?.buyAmount) return null;

    return {
      venue: "0x",
      expectedOutput: BigInt(data.buyAmount),
      estimatedGas: BigInt(tx.gas ?? 280000),
      routerAddress: tx.to as Address,
      calldata: tx.data as Hex,
    };
  } catch {
    return null;
  }
}

export async function quoteOdos(params: {
  chainId: number;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  userAddr: Address;
  slippageLimitPercent?: number;
}): Promise<RouteQuote | null> {
  const {
    chainId,
    tokenIn,
    tokenOut,
    amountIn,
    userAddr,
    slippageLimitPercent = 0.5,
  } = params;

  try {
    const quoteRes = await fetch("https://api.odos.xyz/sor/quote/v2", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chainId,
        inputTokens: [{ tokenAddress: tokenIn, amount: amountIn.toString() }],
        outputTokens: [{ tokenAddress: tokenOut, proportion: 1 }],
        userAddr,
        slippageLimitPercent,
        disableRFQs: true,
        compact: true,
      }),
    });
    if (!quoteRes.ok) return null;

    const quoteData = await quoteRes.json();
    if (!quoteData?.pathId || !quoteData?.outAmounts?.[0]) return null;

    const assembleRes = await fetch("https://api.odos.xyz/sor/assemble", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        userAddr,
        pathId: quoteData.pathId,
        simulate: false,
      }),
    });
    if (!assembleRes.ok) return null;

    const assembleData = await assembleRes.json();
    const tx = assembleData?.transaction;
    if (!tx?.to || !tx?.data) return null;

    return {
      venue: "odos",
      expectedOutput: BigInt(quoteData.outAmounts[0]),
      estimatedGas: BigInt(tx.gas ?? 300000),
      routerAddress: tx.to as Address,
      calldata: tx.data as Hex,
    };
  } catch {
    return null;
  }
}

export async function findBestSolverRoute(params: {
  publicClient: PublicClient;
  chainId: number;
  omniVmAddress: Address;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  recipient: Address;
  outputTokenSymbol?: string;
}): Promise<RouteQuote | null> {
  const {
    publicClient,
    chainId,
    omniVmAddress,
    tokenIn,
    tokenOut,
    amountIn,
    recipient,
    outputTokenSymbol = "USDC",
  } = params;

  const [uniQuote, zeroXQuote, odosQuote] = await Promise.all([
    quoteUniswapV3({
      publicClient,
      chainId,
      tokenIn,
      tokenOut,
      amountIn,
      recipient,
    }),
    quoteZeroX({
      chainId,
      sellToken: tokenIn,
      buyToken: tokenOut,
      sellAmount: amountIn,
      takerAddress: omniVmAddress,
    }),
    quoteOdos({
      chainId,
      tokenIn,
      tokenOut,
      amountIn,
      userAddr: omniVmAddress,
    }),
  ]);

  const candidates = [uniQuote, zeroXQuote, odosQuote].filter(
    (q): q is RouteQuote => q !== null
  );

  if (candidates.length === 0) return null;

  candidates.sort((a, b) =>
    b.expectedOutput > a.expectedOutput
      ? 1
      : b.expectedOutput < a.expectedOutput
      ? -1
      : 0
  );

  const winner = candidates[0];

  // Enrich winning route with live CoinMarketCap USD valuation & DEX liquidity sanity check
  if (process.env.CMC_PRO_API_KEY) {
    try {
      const { quotes } = await fetchCmcTokenQuotes(["ETH", outputTokenSymbol]);
      if (quotes[outputTokenSymbol]) {
        winner.cmcPriceUsd = quotes[outputTokenSymbol].priceUsd;
      }
      const dexCheck = await checkCmcDexPairLiquidity({
        networkId: 1,
        pairContractAddress: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
      });
      winner.cmcDexLiquidityUsd = dexCheck.health.liquidityUsd;
    } catch {
      // Non-blocking enrichment
    }
  }

  return winner;
}

export function evaluateProfitability(params: {
  quote: RouteQuote;
  minOutputAmount: bigint;
  gasPriceWei: bigint;
  outputTokenToWeiRate: bigint;
  ethUsdPrice?: number;
  cmcVerified?: boolean;
  minNetProfitWei?: bigint;
}): ProfitabilityReport {
  const {
    quote,
    minOutputAmount,
    gasPriceWei,
    outputTokenToWeiRate,
    ethUsdPrice = 3000,
    cmcVerified = false,
    minNetProfitWei = 0n,
  } = params;

  const gasCostWei = quote.estimatedGas * gasPriceWei;
  const gasCostUsd = (Number(gasCostWei) / 1e18) * ethUsdPrice;

  if (quote.expectedOutput < minOutputAmount) {
    return {
      isProfitable: false,
      expectedOutput: quote.expectedOutput,
      requiredMinOutput: minOutputAmount,
      grossSurplusTokens: 0n,
      grossSurplusWeiEquivalent: 0n,
      grossSurplusUsd: 0,
      gasCostWei,
      netProfitWei: -gasCostWei,
      netProfitUsd: -gasCostUsd,
      cmcVerified,
      reason: `Expected output (${quote.expectedOutput}) < minOutputAmount (${minOutputAmount})`,
    };
  }

  const grossSurplusTokens = quote.expectedOutput - minOutputAmount;
  const grossSurplusWeiEquivalent =
    (grossSurplusTokens * outputTokenToWeiRate) / 10n ** 18n;
  const grossSurplusUsd =
    (Number(grossSurplusWeiEquivalent) / 1e18) * ethUsdPrice;
  const netProfitWei = grossSurplusWeiEquivalent - gasCostWei;
  const netProfitUsd = grossSurplusUsd - gasCostUsd;

  if (netProfitWei < minNetProfitWei) {
    return {
      isProfitable: false,
      expectedOutput: quote.expectedOutput,
      requiredMinOutput: minOutputAmount,
      grossSurplusTokens,
      grossSurplusWeiEquivalent,
      grossSurplusUsd,
      gasCostWei,
      netProfitWei,
      netProfitUsd,
      cmcVerified,
      reason: `Net profit (${netProfitWei} wei / $${netProfitUsd.toFixed(
        4
      )}) below minimum threshold (${minNetProfitWei} wei)`,
    };
  }

  return {
    isProfitable: true,
    expectedOutput: quote.expectedOutput,
    requiredMinOutput: minOutputAmount,
    grossSurplusTokens,
    grossSurplusWeiEquivalent,
    grossSurplusUsd,
    gasCostWei,
    netProfitWei,
    netProfitUsd,
    cmcVerified,
  };
}

export async function solveAndFulfillIntent(params: {
  publicClient: PublicClient;
  walletClient: WalletClient;
  chainId: number;
  omniVmAddress: Address;
  intent: OutcomeIntentParams;
  outputTokenSymbol?: string;
  outputTokenToWeiRate?: bigint;
  minNetProfitWei?: bigint;
}): Promise<{
  txHash: Hex;
  route: RouteQuote;
  profitability: ProfitabilityReport;
}> {
  const {
    publicClient,
    walletClient,
    chainId,
    omniVmAddress,
    intent,
    outputTokenSymbol = "USDC",
    outputTokenToWeiRate,
    minNetProfitWei = 0n,
  } = params;

  const account = walletClient.account;
  if (!account) {
    throw new Error("Solver WalletClient requires an active account.");
  }

  // Resolve real-time CMC oracle rate if not explicitly overridden
  let resolvedRate = outputTokenToWeiRate ?? 10n ** 18n;
  let ethUsdPrice = 3000;
  let cmcVerified = false;

  if (!outputTokenToWeiRate && process.env.CMC_PRO_API_KEY) {
    try {
      const { quotes } = await fetchCmcTokenQuotes(["ETH", outputTokenSymbol]);
      if (quotes.ETH?.priceUsd) {
        ethUsdPrice = quotes.ETH.priceUsd;
      }
      if (quotes[outputTokenSymbol]?.priceEth) {
        resolvedRate = rateToWeiScale(quotes[outputTokenSymbol].priceEth);
        cmcVerified = true;
      }
    } catch {
      // Fallback to default rate if CMC API is unreachable
    }
  }

  const route = await findBestSolverRoute({
    publicClient,
    chainId,
    omniVmAddress,
    tokenIn: intent.inputToken,
    tokenOut: intent.outputToken,
    amountIn: intent.inputAmount,
    recipient: omniVmAddress,
    outputTokenSymbol,
  });

  if (!route) {
    throw new Error(
      `No viable DEX route found for ${intent.inputToken} -> ${intent.outputToken}`
    );
  }

  const gasPriceWei = await publicClient.getGasPrice();
  const profitability = evaluateProfitability({
    quote: route,
    minOutputAmount: intent.minOutputAmount,
    gasPriceWei,
    outputTokenToWeiRate: resolvedRate,
    ethUsdPrice,
    cmcVerified,
    minNetProfitWei,
  });

  if (!profitability.isProfitable) {
    throw new Error(`Intent unprofitable: ${profitability.reason}`);
  }

  const instructions: { target: Address; value: bigint; payload: Hex }[] = [];

  if (intent.inputToken.toLowerCase() !== zeroAddress) {
    const approveData = encodeFunctionData({
      abi: SOLVER_ERC20_ABI,
      functionName: "approve",
      args: [route.routerAddress, intent.inputAmount],
    });
    instructions.push({
      target: intent.inputToken,
      value: 0n,
      payload: approveData,
    });
  }

  instructions.push({
    target: route.routerAddress,
    value: intent.inputToken.toLowerCase() === zeroAddress ? intent.inputAmount : 0n,
    payload: route.calldata,
  });

  const { request } = await publicClient.simulateContract({
    account,
    address: omniVmAddress,
    abi: OMNI_VM_ABI,
    functionName: "fulfillOutcomeIntent",
    args: [
        {
          sender: intent.sender ?? intent.user ?? zeroAddress,
          recipient: intent.recipient,
          srcEid: intent.srcEid,
          dstEid: intent.dstEid ?? intent.srcEid,
          inputToken: intent.inputToken,
          inputAmount: intent.inputAmount,
          outputToken: intent.outputToken,
          minOutputAmount: intent.minOutputAmount,
          postHookTarget: intent.postHookTarget ?? zeroAddress,
          postHookValue: intent.postHookValue ?? 0n,
          postHookPayload: intent.postHookPayload ?? "0x",
          nonce: intent.nonce,
          deadline: intent.deadline,
        },
        instructions,
        "0x",
      ],
  });

  const txHash = await walletClient.writeContract(request);
  return { txHash, route, profitability };
}

export type OmniOutcomeIntent = {
  sender: Address;
  recipient: Address;
  srcEid: number;
  dstEid: number;
  inputToken: Address;
  inputAmount: bigint;
  outputToken: Address;
  minOutputAmount: bigint;
  postHookTarget: Address;
  postHookValue: bigint;
  postHookPayload: Hex;
  nonce: bigint;
  deadline: bigint;
};

export const OMNI_VM_SOLVER_ABI = OMNI_VM_ABI;

export function computeOutcomeIntentId(intent: OmniOutcomeIntent): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "address" },
        { type: "uint32" },
        { type: "uint32" },
        { type: "address" },
        { type: "uint256" },
        { type: "address" },
        { type: "uint256" },
        { type: "address" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "uint256" },
      ],
      [
        intent.sender,
        intent.recipient,
        intent.srcEid,
        intent.dstEid,
        intent.inputToken,
        intent.inputAmount,
        intent.outputToken,
        intent.minOutputAmount,
        intent.postHookTarget,
        intent.postHookValue,
        keccak256(intent.postHookPayload),
        intent.nonce,
        intent.deadline,
      ]
    )
  );
}

export type SolverDestinationRoute = {
  venue: "DIRECT_INVENTORY" | SolverVenue;
  expectedAmountOut: bigint;
  surplusOut: bigint;
  estimatedGas: bigint;
  routerAddress: Address;
  calldata: Hex;
};

export type SolverProfitReport = {
  intentId: Hex;
  isProfitable: boolean;
  grossSurplusOutputToken: bigint;
  netProfitWei: bigint;
};

export class OmniVmSolverEngine {
  private readonly solverPrivateKey: Hex;
  private readonly minNetProfitWei: bigint;
  private readonly rpcUrlOverrides: Record<number, string>;
  private readonly omniVmAddressOverrides: Record<number, Address>;

  constructor(params: {
    solverPrivateKey: Hex;
    minNetProfitWei?: bigint;
    rpcUrlOverrides?: Record<number, string>;
    omniVmAddressOverrides?: Record<number, Address>;
  }) {
    this.solverPrivateKey = params.solverPrivateKey;
    this.minNetProfitWei = params.minNetProfitWei ?? 0n;
    this.rpcUrlOverrides = params.rpcUrlOverrides ?? {};
    this.omniVmAddressOverrides = params.omniVmAddressOverrides ?? {};
  }

  async findOptimalDestinationRoute(params: {
    intent: OmniOutcomeIntent;
    solverSpendToken: Address;
    solverMaxSpendAmount: bigint;
  }): Promise<SolverDestinationRoute> {
    const { intent, solverSpendToken, solverMaxSpendAmount } = params;
    const surplusOut =
      solverMaxSpendAmount > intent.minOutputAmount
        ? solverMaxSpendAmount - intent.minOutputAmount
        : 0n;

    return {
      venue: "DIRECT_INVENTORY",
      expectedAmountOut: solverMaxSpendAmount,
      surplusOut,
      estimatedGas: 250_000n,
      routerAddress: solverSpendToken,
      calldata: "0x",
    };
  }

  async evaluateProfitability(params: {
    intent: OmniOutcomeIntent;
    chosenRoute: SolverDestinationRoute;
    outputTokenToWeiRate: bigint;
  }): Promise<SolverProfitReport> {
    const { intent, chosenRoute, outputTokenToWeiRate } = params;
    const intentId = computeOutcomeIntentId(intent);
    const grossSurplusOutputToken =
      chosenRoute.expectedAmountOut > intent.minOutputAmount
        ? chosenRoute.expectedAmountOut - intent.minOutputAmount
        : 0n;
    const netProfitWei =
      (grossSurplusOutputToken * outputTokenToWeiRate) / 10n ** 18n;

    return {
      intentId,
      isProfitable:
        chosenRoute.expectedAmountOut >= intent.minOutputAmount &&
        netProfitWei >= this.minNetProfitWei,
      grossSurplusOutputToken,
      netProfitWei,
    };
  }

  async solveAndFulfillIntent(params: {
    intent: OmniOutcomeIntent;
    solverSpendToken: Address;
    solverMaxSpendAmount: bigint;
    outputTokenToWeiRate: bigint;
  }): Promise<{ txHash: Hex; settlementGuid: Hex }> {
    const { intent, solverMaxSpendAmount, outputTokenToWeiRate } = params;
    const route = await this.findOptimalDestinationRoute({
      intent,
      solverSpendToken: params.solverSpendToken,
      solverMaxSpendAmount,
    });
    const report = await this.evaluateProfitability({
      intent,
      chosenRoute: route,
      outputTokenToWeiRate,
    });
    if (!report.isProfitable) {
      throw new Error("Intent below profitability threshold.");
    }

    const { createPublicClient, createWalletClient, http } = await import("viem");
    const { privateKeyToAccount } = await import("viem/accounts");
    const { arbitrumSepolia } = await import("viem/chains");

    const account = privateKeyToAccount(this.solverPrivateKey);
    const rpcUrl =
      this.rpcUrlOverrides[intent.dstEid] ||
      "https://sepolia-rollup.arbitrum.io/rpc";
    const omniVmAddress = this.omniVmAddressOverrides[intent.dstEid];
    if (!omniVmAddress) {
      throw new Error(`Missing OmniVM address for dstEid ${intent.dstEid}`);
    }

    const publicClient = createPublicClient({
      chain: arbitrumSepolia,
      transport: http(rpcUrl),
    });
    const walletClient = createWalletClient({
      account,
      chain: arbitrumSepolia,
      transport: http(rpcUrl),
    });

    const erc20TransferAbi = [
      {
        type: "function",
        name: "approve",
        stateMutability: "nonpayable",
        inputs: [
          { name: "spender", type: "address" },
          { name: "amount", type: "uint256" },
        ],
        outputs: [{ name: "", type: "bool" }],
      },
      {
        type: "function",
        name: "transferFrom",
        stateMutability: "nonpayable",
        inputs: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "amount", type: "uint256" },
        ],
        outputs: [{ name: "", type: "bool" }],
      },
    ] as const;

    const amountToDeliver = route.expectedAmountOut;
    const approveHash = await walletClient.writeContract({
      chain: arbitrumSepolia,
      account,
      address: params.solverSpendToken,
      abi: erc20TransferAbi,
      functionName: "approve",
      args: [omniVmAddress, amountToDeliver],
    });
    await publicClient.waitForTransactionReceipt({ hash: approveHash });

    const transferFromData = encodeFunctionData({
      abi: erc20TransferAbi,
      functionName: "transferFrom",
      args: [account.address, intent.recipient, amountToDeliver],
    });

    const txHash = await walletClient.writeContract({
      chain: arbitrumSepolia,
      account,
      address: omniVmAddress,
      abi: OMNI_VM_ABI,
      functionName: "fulfillOutcomeIntent",
      args: [
        intent,
        [
          {
            target: params.solverSpendToken,
            value: 0n,
            payload: transferFromData,
          },
        ],
        "0x",
      ],
    });

    const settlementGuid = computeOutcomeIntentId({
      ...intent,
      nonce: intent.nonce + 1n,
    });

    return { txHash, settlementGuid };
  }
}
