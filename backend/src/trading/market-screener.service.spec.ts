import type { BinanceConnector } from '../broker/binance.connector.js';
import type { PrismaService } from '../database/prisma.service.js';
import { MarketScreenerService, UNIVERSE_SYMBOLS } from './market-screener.service.js';

// candles with a flat close of 100 and a chosen range: ATR14 ≈ 2 * range, atrPct ≈ 2 * range
const candlesFor = (range: number) =>
  Array.from({ length: 60 }, (_, i) => ({
    open: 100,
    high: 100 + range,
    low: 100 - range,
    close: 100,
    volume: 1,
    openTime: i * 3_600_000,
  }));

const makeScreener = (tickers: Record<string, number>, ranges: Record<string, number>) => {
  const prisma = { position: { findMany: vi.fn().mockResolvedValue([]) } };
  const broker = {
    getTicker24h: vi.fn().mockImplementation(async (symbol: string) => ({
      symbol,
      quoteVolume: tickers[symbol] ?? 0,
      lastPrice: 100,
    })),
    getCandles: vi.fn().mockImplementation(async (symbol: string) => candlesFor(ranges[symbol] ?? 1)),
  };
  const service = new MarketScreenerService(
    prisma as unknown as PrismaService,
    broker as unknown as BinanceConnector,
  );
  return { service, prisma, broker };
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('MarketScreenerService.screen', () => {
  it('filters by quote volume and ranks the top 5 by ATR%', async () => {
    const { service } = makeScreener(
      {
        A: 2e8,
        B: 3e8,
        C: 1e8,
        D: 1.5e8,
        E: 1.2e8,
        F: 2.5e8,
        LOW: 5e7,
      },
      { A: 1, B: 5, C: 4, D: 2, E: 1.5, F: 3, LOW: 10 },
    );

    const screened = await service.screen(['A', 'B', 'C', 'D', 'E', 'F', 'LOW'], 100_000_000);

    // LOW is below the 100M volume threshold; the rest ranked by ATR% (B>C>F>D>E>A)
    expect(screened.map((s) => s.symbol)).toEqual(['B', 'C', 'F', 'D', 'E']);
    expect(screened[0].atrPct).toBeCloseTo(10, 1);
  });

  it('uses TRADING_WHITELIST when set', async () => {
    vi.stubEnv('TRADING_WHITELIST', 'BTCUSDT,ETHUSDT');
    const { service } = makeScreener(
      { BTCUSDT: 2e8, ETHUSDT: 3e8, SOLUSDT: 9e8 },
      { BTCUSDT: 1, ETHUSDT: 2, SOLUSDT: 10 },
    );

    const screened = await service.screen();

    // SOLUSDT excluded: only the whitelist is screened, ranked by ATR%
    expect(screened.map((s) => s.symbol)).toEqual(['ETHUSDT', 'BTCUSDT']);
  });

  it('survives a broken symbol without stopping the screen', async () => {
    const { service, broker } = makeScreener({ A: 2e8, B: 3e8 }, { A: 1, B: 2 });
    broker.getTicker24h.mockImplementation(async (symbol: string) => {
      if (symbol === 'A') throw new Error('down');
      return { symbol, quoteVolume: 3e8, lastPrice: 100 };
    });

    const screened = await service.screen(['A', 'B']);

    expect(screened.map((s) => s.symbol)).toEqual(['B']);
  });
});

describe('MarketScreenerService.pickSymbols', () => {
  it('always includes symbols with open positions', async () => {
    vi.stubEnv('TRADING_WHITELIST', '');
    const tickers: Record<string, number> = {};
    const ranges: Record<string, number> = {};
    UNIVERSE_SYMBOLS.slice(0, 5).forEach((symbol, i) => {
      tickers[symbol] = (6 - i) * 1e8;
      ranges[symbol] = i + 1;
    });
    const { service, prisma } = makeScreener(tickers, ranges);
    prisma.position.findMany.mockResolvedValue([{ symbol: 'XHELD' }]);

    const picked = await service.pickSymbols();

    expect(picked).toContain('XHELD');
    expect(picked).toHaveLength(6); // top 5 + the held symbol
  });

  it('caches the screen for an hour', async () => {
    vi.stubEnv('TRADING_WHITELIST', '');
    const { service, broker } = makeScreener({ A: 2e8, B: 3e8 }, { A: 1, B: 2 });

    await service.pickSymbols();
    await service.pickSymbols();

    // one screen pass over the universe, the second call is served from cache
    expect(broker.getTicker24h).toHaveBeenCalledTimes(UNIVERSE_SYMBOLS.length);
  });
});
