import { Prisma } from '@prisma/client';
import type { BinanceConnector } from '../broker/binance.connector.js';
import type { PrismaService } from '../database/prisma.service.js';
import type { TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import { DashboardService } from './dashboard.service.js';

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

const makeBroker = (prices: Record<string, number>) => ({
  getBalance: vi.fn(),
  getTicker24h: vi.fn().mockImplementation(async (symbol: string) => {
    const price = prices[symbol];
    if (price == null) throw new Error('no pair');
    return { symbol, quoteVolume: 0, lastPrice: price };
  }),
  getTickerPrice: vi.fn().mockImplementation(async (symbol: string) => prices[symbol] ?? null),
  getCandles: vi.fn().mockResolvedValue([{ open: 1, high: 1, low: 1, close: 0, volume: 1, openTime: 0, closeTime: 0 }]),
});

const makeBreakdownService = (
  positions: object[],
  prices: Record<string, number>,
  balance = '1000',
) => {
  const prisma = {
    exchangeAccount: {
      findFirst: vi.fn().mockResolvedValue({ id: 'acc1', balance: new Prisma.Decimal(balance) }),
    },
    position: { findMany: vi.fn().mockResolvedValue(positions) },
  };
  const broker = makeBroker(prices);
  const service = new DashboardService(
    prisma as unknown as PrismaService,
    broker as unknown as BinanceConnector,
  );
  return { service, prisma, broker };
};

const makePositionsService = (positions: object[], prices: Record<string, number>) => {
  const prisma = { position: { findMany: vi.fn().mockResolvedValue(positions) } };
  const broker = makeBroker(prices);
  const service = new DashboardService(
    prisma as unknown as PrismaService,
    broker as unknown as BinanceConnector,
  );
  return { service, prisma, broker };
};

describe('DashboardService.getBalanceBreakdown', () => {
  it('derives holdings from open positions and free cash from equity', async () => {
    const { service, broker } = makeBreakdownService(
      [openPosition('ETHUSDT', '900', '9.5')],
      { ETHUSDT: 1000 },
      '10000',
    );

    const breakdown = await service.getBalanceBreakdown();

    expect(breakdown.holdings).toEqual([
      { asset: 'ETH', amount: '9.5', priceUsdt: '1000.00', valueUsdt: '9500.00', sharePct: '95.0' },
    ]);
    expect(breakdown.freeUsdt).toBe('500.00');
    expect(broker.getTickerPrice).toHaveBeenCalledTimes(1);
  });

  it('keeps free cash + holdings equal to account capital', async () => {
    const { service } = makeBreakdownService(
      [openPosition('ETHUSDT', '1000', '5.6746')],
      { ETHUSDT: 1654.3 },
      '9865.10',
    );

    const { freeUsdt, holdings } = await service.getBalanceBreakdown();
    const holdingsTotal = holdings.reduce((sum, h) => sum + Number(h.valueUsdt), 0);

    expect((Number(freeUsdt) + holdingsTotal).toFixed(2)).toBe('9865.10');
  });

  it('drops positions worth 1 USDT or less', async () => {
    const { service } = makeBreakdownService(
      [openPosition('DOGEUSDT', '0.1', '10')],
      { DOGEUSDT: 0.1 },
      '100',
    );

    const breakdown = await service.getBalanceBreakdown();

    expect(breakdown.holdings).toEqual([]);
    expect(breakdown.freeUsdt).toBe('100.00');
  });

  it('skips positions whose ticker is unavailable', async () => {
    const { service } = makeBreakdownService(
      [openPosition('BUSDUSDT', '1', '500')],
      {},
      '100',
    );

    const breakdown = await service.getBalanceBreakdown();

    expect(breakdown.holdings).toEqual([]);
    expect(breakdown.freeUsdt).toBe('100.00');
  });

  it('keeps the account balance when the positions query fails', async () => {
    const { service, prisma } = makeBreakdownService([], {}, '1000');
    prisma.position.findMany.mockRejectedValue(new Error('db down'));

    const breakdown = await service.getBalanceBreakdown();

    expect(breakdown.freeUsdt).toBe('1000.00');
    expect(breakdown.holdings).toEqual([]);
  });

  it('caches the breakdown for 15 seconds', async () => {
    const { service, prisma } = makeBreakdownService(
      [openPosition('ETHUSDT', '900', '1')],
      { ETHUSDT: 1000 },
      '2000',
    );

    await service.getBalanceBreakdown();
    await service.getBalanceBreakdown();

    expect(prisma.position.findMany).toHaveBeenCalledTimes(1);
  });

  it('returns the equity as free cash without a broker', async () => {
    const prisma = {
      exchangeAccount: {
        findFirst: vi.fn().mockResolvedValue({ id: 'acc1', balance: new Prisma.Decimal('750.25') }),
      },
      position: { findMany: vi.fn() },
    };
    const service = new DashboardService(prisma as unknown as PrismaService);

    expect(await service.getBalanceBreakdown()).toEqual({ freeUsdt: '750.25', holdings: [] });
  });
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
    const prisma = {
      position: { findMany: vi.fn().mockResolvedValue([openPosition('BTCUSDT', '100', '2')]) },
    };
    const service = new DashboardService(prisma as unknown as PrismaService);

    const [position] = await service.getOpenPositions();

    expect(position.currentPrice).toBe('—');
  });
});

const makeCloseService = (position: object | null) => {
  const prisma = {
    position: {
      findFirst: vi.fn().mockResolvedValue(position),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    trade: { create: vi.fn().mockResolvedValue({}) },
    exchangeAccount: {
      findUnique: vi.fn().mockResolvedValue({ id: 'acc1', balance: new Prisma.Decimal('1000') }),
      update: vi.fn().mockResolvedValue({}),
    },
  };
  const broker = {
    safeSellPosition: vi.fn().mockResolvedValue({ orderId: '9', price: 110, quantity: 2 }),
  };
  const telegram = { send: vi.fn() };
  const service = new DashboardService(
    prisma as unknown as PrismaService,
    broker as unknown as BinanceConnector,
    telegram as unknown as TelegramNotificationService,
  );
  return { service, prisma, broker, telegram };
};

describe('DashboardService.closePositionManually', () => {
  it('sells via safeSellPosition and closes the position', async () => {
    const position = openPosition('BTCUSDT', '100', '2');
    const { service, prisma, broker, telegram } = makeCloseService(position);

    const result = await service.closePositionManually('p1');

    expect(broker.safeSellPosition).toHaveBeenCalledWith('BTCUSDT', 2);
    expect(result.status).toBe('closed');
    expect(result.exitPrice).toBe(110);
    // gross 20, fees 0.2 + 0.22 → 19.58
    expect(result.realizedPnl).toBeCloseTo(19.58, 2);

    expect(prisma.position.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'p1', status: 'OPEN' },
        data: expect.objectContaining({ status: 'CLOSED' }),
      }),
    );
    expect(prisma.trade.create.mock.calls[0][0].data.netProfit).toBeCloseTo(19.58, 2);
    expect(prisma.exchangeAccount.update.mock.calls[0][0].data.balance.toString()).toBe('1019.58');
    expect(telegram.send).toHaveBeenCalledWith(expect.stringContaining('закрыта вручную'));
  });

  it('throws NotFound for a missing or already closed position', async () => {
    const { service } = makeCloseService(null);

    await expect(service.closePositionManually('p404')).rejects.toThrow(
      'Открытая позиция не найдена',
    );
  });

  it('throws BadRequest when the broker is unavailable', async () => {
    const prisma = { position: { findFirst: vi.fn().mockResolvedValue(openPosition('BTCUSDT', '100', '1')) } };
    const service = new DashboardService(prisma as unknown as PrismaService);

    await expect(service.closePositionManually('p1')).rejects.toThrow('Биржа недоступна');
  });
});

describe('DashboardService.getWatchedPairs', () => {
  it('returns the ticker price and falls back to the last candle', async () => {
    const { service, broker } = makePositionsService([], { BTCUSDT: 60788.5 });
    broker.getCandles.mockResolvedValue([
      { open: 1, high: 1, low: 1, close: 55, volume: 1, openTime: 0, closeTime: 0 },
    ]);

    const pairs = await service.getWatchedPairs(['BTCUSDT', 'ETHUSDT']);

    expect(pairs).toEqual([
      { symbol: 'BTCUSDT', price: 60788.5 },
      { symbol: 'ETHUSDT', price: 55 },
    ]);
  });
});
