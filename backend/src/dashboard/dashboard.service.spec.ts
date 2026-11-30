import { Prisma } from '@prisma/client';
import type { BinanceConnector } from '../broker/binance.connector.js';
import type { PrismaService } from '../database/prisma.service.js';
import { DashboardService } from './dashboard.service.js';

const makeService = (
  balances: object[],
  openSymbols: string[],
  prices: Record<string, number>,
) => {
  const prisma = {
    position: {
      findMany: vi.fn().mockResolvedValue(openSymbols.map((symbol) => ({ symbol }))),
    },
  };
  const broker = {
    getBalance: vi.fn().mockResolvedValue(balances),
    getTicker24h: vi.fn().mockImplementation(async (symbol: string) => {
      const price = prices[symbol];
      if (price == null) throw new Error('no pair');
      return { symbol, quoteVolume: 1_000_000_000, lastPrice: price };
    }),
  };
  const service = new DashboardService(
    prisma as unknown as PrismaService,
    broker as unknown as BinanceConnector,
  );
  return { service, prisma, broker };
};

describe('DashboardService.getBalanceBreakdown', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns free USDT and valued holdings for open positions', async () => {
    vi.stubEnv('TRADING_WHITELIST', '');
    const { service } = makeService(
      [
        { asset: 'USDT', free: '850.25', locked: '0' },
        { asset: 'ETH', free: '9.5', locked: '0' },
      ],
      ['ETHUSDT'],
      { ETHUSDT: 1000 },
    );

    const breakdown = await service.getBalanceBreakdown();

    expect(breakdown.freeUsdt).toBe('850.25');
    expect(breakdown.holdings).toEqual([
      { asset: 'ETH', amount: '9.5', valueUsdt: '9500.00' },
    ]);
  });

  it('values whitelisted assets even without an open position', async () => {
    vi.stubEnv('TRADING_WHITELIST', 'BTCUSDT');
    const { service } = makeService(
      [
        { asset: 'USDT', free: '100', locked: '0' },
        { asset: 'BTC', free: '0.5', locked: '0' },
      ],
      [],
      { BTCUSDT: 60000 },
    );

    const breakdown = await service.getBalanceBreakdown();

    expect(breakdown.holdings).toEqual([
      { asset: 'BTC', amount: '0.5', valueUsdt: '30000.00' },
    ]);
  });

  it('does not query dust coins outside the whitelist and positions', async () => {
    vi.stubEnv('TRADING_WHITELIST', 'BTCUSDT');
    const dust = Array.from({ length: 40 }, (_, i) => ({
      asset: `JUNK${i}`,
      free: '1000',
      locked: '0',
    }));
    const { service, broker } = makeService(
      [{ asset: 'USDT', free: '100', locked: '0' }, { asset: 'BTC', free: '0.1', locked: '0' }, ...dust],
      [],
      { BTCUSDT: 60000 },
    );

    await service.getBalanceBreakdown();

    expect(broker.getTicker24h).toHaveBeenCalledTimes(1);
    expect(broker.getTicker24h).toHaveBeenCalledWith('BTCUSDT');
  });

  it('drops holdings worth 1 USDT or less', async () => {
    vi.stubEnv('TRADING_WHITELIST', '');
    const { service } = makeService(
      [
        { asset: 'USDT', free: '100', locked: '0' },
        { asset: 'DOGE', free: '10', locked: '0' },
      ],
      ['DOGEUSDT'],
      { DOGEUSDT: 0.1 },
    );

    const breakdown = await service.getBalanceBreakdown();

    expect(breakdown.holdings).toEqual([]);
  });

  it('skips assets without a USDT pair', async () => {
    vi.stubEnv('TRADING_WHITELIST', '');
    const { service } = makeService(
      [
        { asset: 'USDT', free: '100', locked: '0' },
        { asset: 'BUSD', free: '500', locked: '0' },
      ],
      ['BUSDUSDT'],
      {},
    );

    const breakdown = await service.getBalanceBreakdown();

    expect(breakdown.holdings).toEqual([]);
  });

  it('caches the result for 15 seconds', async () => {
    vi.stubEnv('TRADING_WHITELIST', '');
    const { service, broker } = makeService(
      [
        { asset: 'USDT', free: '100', locked: '0' },
        { asset: 'ETH', free: '1', locked: '0' },
      ],
      ['ETHUSDT'],
      { ETHUSDT: 1000 },
    );

    await service.getBalanceBreakdown();
    await service.getBalanceBreakdown();

    expect(broker.getBalance).toHaveBeenCalledTimes(1);
  });

  it('is a graceful no-op without a broker', async () => {
    const prisma = { position: { findMany: vi.fn() } };
    const service = new DashboardService(prisma as unknown as PrismaService);

    expect(await service.getBalanceBreakdown()).toEqual({ freeUsdt: '0', holdings: [] });
  });
});

const makePositionsService = (positions: object[], prices: Record<string, number>) => {
  const prisma = { position: { findMany: vi.fn().mockResolvedValue(positions) } };
  const broker = {
    getBalance: vi.fn(),
    getTicker24h: vi.fn().mockImplementation(async (symbol: string) => {
      const price = prices[symbol];
      if (price == null) throw new Error('no pair');
      return { symbol, quoteVolume: 0, lastPrice: price };
    }),
  };
  const service = new DashboardService(
    prisma as unknown as PrismaService,
    broker as unknown as BinanceConnector,
  );
  return { service, prisma, broker };
};

const openPosition = (symbol: string, entry: string, quantity: string) => ({
  id: 'p1',
  exchangeAccountId: 'acc1',
  symbol,
  side: 'BUY',
  quantity: new Prisma.Decimal(quantity),
  entryPrice: new Prisma.Decimal(entry),
  stopLoss: new Prisma.Decimal(99),
  takeProfit: null,
  status: 'OPEN',
  openedAt: new Date(),
  closedAt: null,
});

describe('DashboardService.getOpenPositions', () => {
  it('enriches positions with current price and unrealized PnL', async () => {
    const { service } = makePositionsService([openPosition('BTCUSDT', '100', '2')], {
      BTCUSDT: 110,
    });

    const [position] = await service.getOpenPositions();

    expect(position.currentPrice).toBe('110');
    expect(position.unrealizedPnlUsdt).toBe('20.00');
    expect(position.unrealizedPnlPct).toBe('10.00');
  });

  it('marks values unavailable when the ticker fails', async () => {
    const { service } = makePositionsService([openPosition('BTCUSDT', '100', '2')], {});

    const [position] = await service.getOpenPositions();

    expect(position.currentPrice).toBe('—');
    expect(position.unrealizedPnlUsdt).toBe('—');
    expect(position.unrealizedPnlPct).toBe('—');
  });

  it('caches positions for 10 seconds', async () => {
    const { service, prisma } = makePositionsService([openPosition('BTCUSDT', '100', '2')], {
      BTCUSDT: 110,
    });

    await service.getOpenPositions();
    await service.getOpenPositions();

    expect(prisma.position.findMany).toHaveBeenCalledTimes(1);
  });

  it('marks positions unavailable without a broker', async () => {
    const prisma = { position: { findMany: vi.fn().mockResolvedValue([openPosition('BTCUSDT', '100', '2')]) } };
    const service = new DashboardService(prisma as unknown as PrismaService);

    const [position] = await service.getOpenPositions();

    expect(position.currentPrice).toBe('—');
  });
});
