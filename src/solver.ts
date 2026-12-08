import {
  Address,
  Hex,
  PublicClient,
  WalletClient,
  encodeFunctionData,
  maxUint256,
  zeroAddress,
} from "viem";
import {
  ERC20_ABI,
  OMNI_VM_ABI,
  UNISWAP_V3_QUOTER_V2_ABI,
  UNISWAP_V3_ROUTER_02_ABI,
  getChainConfig,
} from "./omniVmConfig";
import {
  fetchCmcTokenQuotes,
  checkCmcDexPairLiquidity,
  rateToWeiScale,
} from "./cmcClient";

export type SolverVenue = "uniswap_v3" | "0x" | "odos";

export type OutcomeIntentParams = {
  intentId: Hex;
  user: Address;
  srcEid: number;
  inputToken: Address;
  inputAmount: bigint;
  outputToken: Address;
  minOutputAmount: bigint;
  recipient: Address;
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
        abi: UNISWAP_V3_QUOTER_V2_ABI,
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
        abi: UNISWAP_V3_ROUTER_02_ABI,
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
        networkSlug: "ethereum",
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
      abi: ERC20_ABI,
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
        intentId: intent.intentId,
        user: intent.user,
        srcEid: intent.srcEid,
        inputToken: intent.inputToken,
        inputAmount: intent.inputAmount,
        outputToken: intent.outputToken,
        minOutputAmount: intent.minOutputAmount,
        recipient: intent.recipient,
        deadline: intent.deadline,
        nonce: intent.nonce,
      },
      instructions,
    ],
  });

  const txHash = await walletClient.writeContract(request);
  return { txHash, route, profitability };
}
