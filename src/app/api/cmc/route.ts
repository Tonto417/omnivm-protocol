import { NextRequest, NextResponse } from "next/server";
import {
  fetchCmcTokenQuotes,
  checkCmcDexPairLiquidity,
} from "../../../cmcClient";

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const symbolsParam = searchParams.get("symbols") || "ETH,USDC,WBTC,ARB,OP";
    const symbols = symbolsParam.split(",");

    const quotesResult = await fetchCmcTokenQuotes(symbols);

    // Also fetch primary WETH/USDC Uniswap V3 pool liquidity on Ethereum as benchmark DEX health
    let dexHealth = null;
    let dexEndpoint = null;
    try {
      const dexRes = await checkCmcDexPairLiquidity({
        networkSlug: "ethereum",
        pairContractAddress: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
      });
      dexHealth = dexRes.health;
      dexEndpoint = dexRes.endpoint;
    } catch {
      // Non-fatal if DEX endpoint tier/network is temporarily unavailable
    }

    return NextResponse.json({
      ok: true,
      endpoints: [quotesResult.endpoint, dexEndpoint].filter(Boolean),
      quotes: quotesResult.quotes,
      dexHealth,
      timestamp: new Date().toISOString(),
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to fetch CMC data";
    return NextResponse.json(
      { ok: false, error: message },
      { status: 500 }
    );
  }
}
