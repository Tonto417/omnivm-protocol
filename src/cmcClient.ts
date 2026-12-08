/**
 * CoinMarketCap (CMC) API Intelligence Module for OmniVM Protocol
 * Endpoints used:
 *  1. GET https://pro-api.coinmarketcap.com/v2/cryptocurrency/quotes/latest
 *  2. GET https://pro-api.coinmarketcap.com/v4/dex/pairs/quotes/latest
 */

const CMC_BASE_URL = "https://pro-api.coinmarketcap.com";
const CACHE_TTL_MS = 30_000;

export interface CmcTokenQuote {
  symbol: string;
  name: string;
  priceUsd: number;
  priceEth: number;
  percentChange24h: number;
  volume24hUsd: number;
  marketCapUsd: number;
  lastUpdated: string;
}

export interface CmcDexPairHealth {
  dexSlug: string;
  networkSlug: string;
  pairContractAddress: string;
  priceUsd: number;
  liquidityUsd: number;
  volume24hUsd: number;
  dataAvailable: boolean;
  isHealthy: boolean;
  warning?: string;
}

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const quoteCache = new Map<string, CacheEntry<Record<string, CmcTokenQuote>>>();
const dexCache = new Map<string, CacheEntry<CmcDexPairHealth>>();

function getApiKey(): string {
  const key = process.env.CMC_PRO_API_KEY?.trim();
  if (!key) {
    throw new Error(
      "Missing CMC_PRO_API_KEY environment variable. Add it to your .env file (never commit it)."
    );
  }
  return key;
}

export async function fetchCmcTokenQuotes(
  symbols: string[] = ["ETH", "USDC", "WBTC", "ARB", "OP"]
): Promise<{
  quotes: Record<string, CmcTokenQuote>;
  endpoint: string;
  rawSample?: unknown;
}> {
  const normalized = Array.from(
    new Set(symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))
  ).sort();
  const cacheKey = normalized.join(",");
  const endpoint = `${CMC_BASE_URL}/v2/cryptocurrency/quotes/latest?symbol=${encodeURIComponent(
    cacheKey
  )}&convert=USD`;

  const cached = quoteCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { quotes: cached.data, endpoint };
  }

  const apiKey = getApiKey();
  const response = await fetch(endpoint, {
    method: "GET",
    headers: {
      "X-CMC_PRO_API_KEY": apiKey,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`CMC Quotes API Error (${response.status}): ${errText}`);
  }

  const json = await response.json();
  const dataObj = json?.data ?? {};
  const result: Record<string, CmcTokenQuote> = {};

  const ethEntry = Array.isArray(dataObj.ETH) ? dataObj.ETH[0] : dataObj.ETH;
  const ethUsdPrice: number = ethEntry?.quote?.USD?.price || 3000;

  for (const sym of normalized) {
    const entry = Array.isArray(dataObj[sym]) ? dataObj[sym][0] : dataObj[sym];
    const usdQuote = entry?.quote?.USD;
    if (entry && usdQuote) {
      const priceUsd = Number(usdQuote.price ?? 0);
      result[sym] = {
        symbol: sym,
        name: entry.name ?? sym,
        priceUsd,
        priceEth: ethUsdPrice > 0 ? priceUsd / ethUsdPrice : 0,
        percentChange24h: Number(usdQuote.percent_change_24h ?? 0),
        volume24hUsd: Number(usdQuote.volume_24h ?? 0),
        marketCapUsd: Number(usdQuote.market_cap ?? 0),
        lastUpdated: usdQuote.last_updated ?? new Date().toISOString(),
      };
    }
  }

  quoteCache.set(cacheKey, {
    data: result,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });

  return { quotes: result, endpoint, rawSample: json };
}

export function rateToWeiScale(priceEth: number): bigint {
  if (!Number.isFinite(priceEth) || priceEth <= 0) {
    return 10n ** 18n;
  }
  const scaled = Math.round(priceEth * 1e9);
  return BigInt(scaled) * 10n ** 9n;
}

function extractDexUsdMetrics(pairItem: any): {
  priceUsd: number;
  liquidityUsd: number;
  volume24hUsd: number;
  found: boolean;
} {
  if (!pairItem || typeof pairItem !== "object") {
    return { priceUsd: 0, liquidityUsd: 0, volume24hUsd: 0, found: false };
  }

  // Handle v4 array quote format: [{ price, volume_24h, liquidity, ... }]
  if (Array.isArray(pairItem.quote) && pairItem.quote.length > 0) {
    const q = pairItem.quote[0];
    return {
      priceUsd: Number(q?.price ?? 0),
      liquidityUsd: Number(q?.liquidity ?? q?.total_liquidity ?? 0),
      volume24hUsd: Number(q?.volume_24h ?? 0),
      found: true,
    };
  }

  // Handle object quote format: { USD: { price, liquidity, volume_24h } } or direct fields
  const usdObj = pairItem.quote?.USD ?? pairItem.quote ?? pairItem;
  const priceUsd = Number(usdObj?.price ?? 0);
  const liquidityUsd = Number(
    usdObj?.liquidity ?? usdObj?.total_liquidity ?? pairItem?.liquidity ?? 0
  );
  const volume24hUsd = Number(usdObj?.volume_24h ?? pairItem?.volume_24h ?? 0);
  const found =
    priceUsd > 0 || liquidityUsd > 0 || volume24hUsd > 0 || Boolean(pairItem.quote);

  return { priceUsd, liquidityUsd, volume24hUsd, found };
}

export async function checkCmcDexPairLiquidity(params: {
  networkSlug: string;
  pairContractAddress: string;
  minLiquidityUsd?: number;
}): Promise<{
  health: CmcDexPairHealth;
  endpoint: string;
  rawSample?: unknown;
}> {
  const {
    networkSlug,
    pairContractAddress,
    minLiquidityUsd = 50_000,
  } = params;
  const cacheKey = `${networkSlug}:${pairContractAddress.toLowerCase()}`;
  const endpoint = `${CMC_BASE_URL}/v4/dex/pairs/quotes/latest?network_slug=${encodeURIComponent(
    networkSlug
  )}&contract_address=${encodeURIComponent(pairContractAddress)}&convert=USD`;

  const cached = dexCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { health: cached.data, endpoint };
  }

  const apiKey = getApiKey();
  const response = await fetch(endpoint, {
    method: "GET",
    headers: {
      "X-CMC_PRO_API_KEY": apiKey,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`CMC DEX API Error (${response.status}): ${errText}`);
  }

  const json = await response.json();
  const rawData = json?.data;
  const pairItem = Array.isArray(rawData)
    ? rawData[0]
    : rawData && typeof rawData === "object"
    ? Object.values(rawData)[0]
    : null;

  const metrics = extractDexUsdMetrics(pairItem);
  const dataAvailable = metrics.found && metrics.liquidityUsd > 0;
  const isHealthy = dataAvailable ? metrics.liquidityUsd >= minLiquidityUsd : true;

  const health: CmcDexPairHealth = {
    dexSlug:
      (pairItem as any)?.dex_slug ??
      (pairItem as any)?.dex_name ??
      "uniswap-v3",
    networkSlug,
    pairContractAddress,
    priceUsd: metrics.priceUsd,
    liquidityUsd: metrics.liquidityUsd,
    volume24hUsd: metrics.volume24hUsd,
    dataAvailable,
    isHealthy,
    warning: !dataAvailable
      ? "CMC v4 DEX pair quote returned no populated liquidity field for this address/slug; solver falling back to on-chain QuoterV2/0x/Odos simulation."
      : isHealthy
      ? undefined
      : `Low DEX pool liquidity ($${metrics.liquidityUsd.toLocaleString()} < $${minLiquidityUsd.toLocaleString()} threshold)`,
  };

  dexCache.set(cacheKey, {
    data: health,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });

  return { health, endpoint, rawSample: json };
}

if (typeof process !== "undefined" && process.argv[1]?.endsWith("cmcClient.ts")) {
  (async () => {
    try {
      console.log("=== OmniVM x CoinMarketCap Live API Verification ===");
      const quotesRes = await fetchCmcTokenQuotes(["ETH", "USDC", "WBTC", "ARB"]);
      console.log("\n[1] Endpoint:", quotesRes.endpoint);
      console.log("[1] Parsed Quotes:", JSON.stringify(quotesRes.quotes, null, 2));

      const dexRes = await checkCmcDexPairLiquidity({
        networkSlug: "ethereum",
        pairContractAddress: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
      });
      console.log("\n[2] Endpoint:", dexRes.endpoint);
      console.log("[2] Parsed DEX Pool Health:", JSON.stringify(dexRes.health, null, 2));
      if (!dexRes.health.dataAvailable) {
        console.log("[2] Raw v4 DEX Payload Sample:", JSON.stringify(dexRes.rawSample, null, 2));
      }
    } catch (err) {
      console.error("CMC Verification Error:", err);
      process.exit(1);
    }
  })();
}
