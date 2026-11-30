import { Injectable } from '@nestjs/common';
import { BinanceConnector } from '../broker/binance.connector.js';
import { PrismaService } from '../database/prisma.service.js';
import { atrSeries } from '../agents/technical.js';

const DEFAULT_UNIVERSE = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'AVAXUSDT',
  'LINKUSDT', 'SUIUSDT', 'ADAUSDT', 'DOGEUSDT', 'DOTUSDT',
  'NEARUSDT', 'APTUSDT', 'ATOMUSDT', 'UNIUSDT', 'LTCUSDT',
];

export const UNIVERSE_SYMBOLS = (process.env.UNIVERSE_SYMBOLS ?? DEFAULT_UNIVERSE.join(','))
  .split(',')
  .map((s) => s.trim().toUpperCase())
  .filter((s) => s.length > 0);

export const DEFAULT_MIN_QUOTE_VOLUME_USDT = 100_000_000;
export const SCREENER_TOP_N = 5;
const CACHE_TTL_MS = 60 * 60 * 1000;

export function whitelistSymbols(): string[] {
  return (process.env.TRADING_WHITELIST ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s.length > 0);
}

export interface ScreenedSymbol {
  symbol: string;
  quoteVolume: number;
  atrPct: number;
}

@Injectable()
export class MarketScreenerService {
  private cached: { at: number; screened: ScreenedSymbol[] } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly broker: BinanceConnector,
  ) {}

  async pickSymbols(): Promise<string[]> {
    const now = Date.now();
    let screened: ScreenedSymbol[];
    if (this.cached && now - this.cached.at < CACHE_TTL_MS) {
      screened = this.cached.screened;
    } else {
      screened = await this.screen();
      this.cached = { at: now, screened };
    }

    const open = await this.prisma.position.findMany({
      where: { status: 'OPEN' },
      select: { symbol: true },
      distinct: ['symbol'],
    });
    return [...new Set([...screened.map((s) => s.symbol), ...open.map((p) => p.symbol)])];
  }

  async screen(universe?: string[], minVolume?: number): Promise<ScreenedSymbol[]> {
    const threshold = minVolume ?? Number(process.env.MIN_QUOTE_VOLUME_USDT ?? DEFAULT_MIN_QUOTE_VOLUME_USDT);
    const whitelist = whitelistSymbols();
    const useWhitelist = universe == null && whitelist.length > 0;
    const symbols = universe ?? (useWhitelist ? whitelist : UNIVERSE_SYMBOLS);
    const scored: ScreenedSymbol[] = [];

    for (const symbol of symbols) {
      try {
        const [ticker, candles] = await Promise.all([
          this.broker.getTicker24h(symbol),
          this.broker.getCandles(symbol, '1h', 100),
        ]);
        if (ticker.quoteVolume < threshold) continue;
        const last = candles[candles.length - 1];
        if (!last || last.close <= 0) continue;
        const atr = atrSeries(candles, 14);
        scored.push({
          symbol,
          quoteVolume: ticker.quoteVolume,
          atrPct: ((atr[atr.length - 1] ?? 0) / last.close) * 100,
        });
      } catch {
        // one broken symbol must not stop the screen
      }
    }

    scored.sort((a, b) => b.atrPct - a.atrPct || b.quoteVolume - a.quoteVolume);
    return useWhitelist ? scored : scored.slice(0, SCREENER_TOP_N);
  }
}
