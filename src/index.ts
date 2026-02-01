import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { z } from 'zod';

// API endpoints
const PARADEX_API = 'https://api.prod.paradex.trade/v1';
const HYPERLIQUID_API = 'https://api.hyperliquid.xyz';

const agent = await createAgent({
  name: 'perp-dex-oracle',
  version: '1.0.0',
  description: 'Aggregated perp DEX data: Paradex (Starknet) + Hyperliquid. Prices, funding rates, volume, and cross-DEX comparison.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === Helpers ===
async function fetchParadexMarkets(): Promise<any[]> {
  const res = await fetch(`${PARADEX_API}/markets/summary?market=ALL`);
  if (!res.ok) throw new Error(`Paradex API error: ${res.status}`);
  const data = await res.json();
  return data.results || [];
}

async function fetchHyperliquidMeta(): Promise<any> {
  const res = await fetch(HYPERLIQUID_API + '/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'meta' }),
  });
  if (!res.ok) throw new Error(`Hyperliquid API error: ${res.status}`);
  return res.json();
}

async function fetchHyperliquidMids(): Promise<Record<string, string>> {
  const res = await fetch(HYPERLIQUID_API + '/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'allMids' }),
  });
  if (!res.ok) throw new Error(`Hyperliquid API error: ${res.status}`);
  return res.json();
}

// === FREE: Overview + supported DEXes ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview of supported DEXes and endpoints',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => ({
    output: {
      name: 'perp-dex-oracle',
      description: 'Aggregated perp DEX data across Starknet and L1/L2',
      dexes: [
        { name: 'Paradex', chain: 'Starknet', features: ['Zero fees', '250+ markets', 'Privacy'] },
        { name: 'Hyperliquid', chain: 'HyperEVM', features: ['High volume', '200+ perps', '40x leverage'] },
      ],
      endpoints: ['overview', 'markets', 'price', 'funding', 'volume', 'compare'],
      fetchedAt: new Date().toISOString(),
    },
  }),
});

// === FREE: List all markets ===
addEntrypoint({
  key: 'markets',
  description: 'List all available perp markets across DEXes',
  input: z.object({
    dex: z.enum(['paradex', 'hyperliquid', 'all']).optional().default('all'),
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const results: any = { fetchedAt: new Date().toISOString() };
    
    if (ctx.input.dex === 'all' || ctx.input.dex === 'paradex') {
      const paradex = await fetchParadexMarkets();
      results.paradex = paradex.map((m: any) => ({
        symbol: m.symbol,
        price: m.mark_price,
        volume24h: m.volume_24h,
      })).slice(0, 50); // Limit for free tier
    }
    
    if (ctx.input.dex === 'all' || ctx.input.dex === 'hyperliquid') {
      const meta = await fetchHyperliquidMeta();
      results.hyperliquid = meta.universe
        .filter((m: any) => !m.isDelisted)
        .map((m: any) => ({
          symbol: m.name + '-PERP',
          maxLeverage: m.maxLeverage,
        })).slice(0, 50);
    }
    
    return { output: results };
  },
});

// === PAID $0.001: Get price for specific market ===
addEntrypoint({
  key: 'price',
  description: 'Get current price and funding for a specific market',
  input: z.object({
    symbol: z.string().describe('e.g., BTC, ETH, SOL'),
    dex: z.enum(['paradex', 'hyperliquid', 'both']).optional().default('both'),
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const sym = ctx.input.symbol.toUpperCase();
    const results: any = { symbol: sym, fetchedAt: new Date().toISOString() };
    
    if (ctx.input.dex === 'both' || ctx.input.dex === 'paradex') {
      const markets = await fetchParadexMarkets();
      const market = markets.find((m: any) => 
        m.symbol.startsWith(sym + '-USD') || m.symbol.startsWith('k' + sym)
      );
      if (market) {
        results.paradex = {
          symbol: market.symbol,
          markPrice: market.mark_price,
          lastPrice: market.last_traded_price,
          bid: market.bid,
          ask: market.ask,
          fundingRate: market.funding_rate,
          openInterest: market.open_interest,
        };
      }
    }
    
    if (ctx.input.dex === 'both' || ctx.input.dex === 'hyperliquid') {
      const mids = await fetchHyperliquidMids();
      if (mids[sym]) {
        results.hyperliquid = {
          symbol: sym + '-PERP',
          midPrice: mids[sym],
        };
      }
    }
    
    return { output: results };
  },
});

// === PAID $0.002: Funding rates comparison ===
addEntrypoint({
  key: 'funding',
  description: 'Compare funding rates across DEXes for top assets',
  input: z.object({
    limit: z.number().min(1).max(30).optional().default(10),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const paradexMarkets = await fetchParadexMarkets();
    
    // Get top markets by volume with funding data
    const fundingData = paradexMarkets
      .filter((m: any) => m.funding_rate)
      .sort((a: any, b: any) => parseFloat(b.volume_24h) - parseFloat(a.volume_24h))
      .slice(0, ctx.input.limit)
      .map((m: any) => ({
        symbol: m.symbol,
        fundingRate: m.funding_rate,
        fundingAnnualized: (parseFloat(m.funding_rate) * 3 * 365 * 100).toFixed(2) + '%',
        markPrice: m.mark_price,
        volume24h: m.volume_24h,
      }));
    
    return {
      output: {
        dex: 'paradex',
        fundingRates: fundingData,
        note: 'Funding rate is per 8h. Annualized = rate × 3 × 365',
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID $0.002: Volume leaders ===
addEntrypoint({
  key: 'volume',
  description: 'Get top markets by 24h volume',
  input: z.object({
    dex: z.enum(['paradex', 'hyperliquid']).optional().default('paradex'),
    limit: z.number().min(1).max(50).optional().default(10),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    if (ctx.input.dex === 'paradex') {
      const markets = await fetchParadexMarkets();
      const sorted = markets
        .sort((a: any, b: any) => parseFloat(b.volume_24h) - parseFloat(a.volume_24h))
        .slice(0, ctx.input.limit)
        .map((m: any) => ({
          symbol: m.symbol,
          volume24h: m.volume_24h,
          totalVolume: m.total_volume,
          openInterest: m.open_interest,
          priceChange24h: m.price_change_rate_24h,
        }));
      
      return {
        output: {
          dex: 'paradex',
          topMarkets: sorted,
          fetchedAt: new Date().toISOString(),
        },
      };
    }
    
    // Hyperliquid doesn't expose volume in meta, return what we have
    const meta = await fetchHyperliquidMeta();
    return {
      output: {
        dex: 'hyperliquid',
        markets: meta.universe.filter((m: any) => !m.isDelisted).slice(0, ctx.input.limit),
        note: 'Volume data requires additional API call',
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID $0.005: Cross-DEX comparison ===
addEntrypoint({
  key: 'compare',
  description: 'Compare same asset across Paradex and Hyperliquid',
  input: z.object({
    symbol: z.string().describe('e.g., BTC, ETH, SOL'),
  }),
  price: { amount: 5000 },
  handler: async (ctx) => {
    const sym = ctx.input.symbol.toUpperCase();
    
    // Fetch from both DEXes
    const [paradexMarkets, hlMids, hlMeta] = await Promise.all([
      fetchParadexMarkets(),
      fetchHyperliquidMids(),
      fetchHyperliquidMeta(),
    ]);
    
    const paradexMarket = paradexMarkets.find((m: any) => 
      m.symbol.startsWith(sym + '-USD') || m.symbol.startsWith('k' + sym)
    );
    
    const hlAsset = hlMeta.universe.find((m: any) => m.name === sym);
    
    const comparison: any = {
      symbol: sym,
      fetchedAt: new Date().toISOString(),
    };
    
    if (paradexMarket) {
      comparison.paradex = {
        symbol: paradexMarket.symbol,
        markPrice: paradexMarket.mark_price,
        fundingRate: paradexMarket.funding_rate,
        volume24h: paradexMarket.volume_24h,
        openInterest: paradexMarket.open_interest,
        fees: 'Zero (retail)',
      };
    }
    
    if (hlAsset && hlMids[sym]) {
      comparison.hyperliquid = {
        symbol: sym + '-PERP',
        midPrice: hlMids[sym],
        maxLeverage: hlAsset.maxLeverage + 'x',
        fees: 'Maker: 0.01%, Taker: 0.035%',
      };
    }
    
    // Price delta if both available
    if (comparison.paradex && comparison.hyperliquid) {
      const pPrice = parseFloat(comparison.paradex.markPrice);
      const hPrice = parseFloat(comparison.hyperliquid.midPrice);
      comparison.priceDelta = {
        absolute: (pPrice - hPrice).toFixed(6),
        percent: (((pPrice - hPrice) / hPrice) * 100).toFixed(4) + '%',
        arbitrageNote: Math.abs(pPrice - hPrice) / hPrice > 0.001 
          ? 'Potential arbitrage opportunity' 
          : 'Prices aligned',
      };
    }
    
    return { output: comparison };
  },
});

const port = Number(process.env.PORT ?? 3000);
console.log(`perp-dex-oracle running on port ${port}`);

export default { port, fetch: app.fetch };
