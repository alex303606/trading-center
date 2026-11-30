import { Prisma } from '@prisma/client';
import type { NewsSentimentAgent } from '../agents/news-sentiment.agent.js';
import type { PortfolioOrchestratorAgent } from '../agents/portfolio-orchestrator.agent.js';
import type { PostTradeReflectorAgent } from '../agents/post-trade-reflector.agent.js';
import type { BinanceConnector } from '../broker/binance.connector.js';
import type { PrismaService } from '../database/prisma.service.js';
import type { MarketNewsService } from '../news/market-news.service.js';
import type { RiskGuardService } from '../risk/risk-guard.service.js';
import type { TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import type { MarketScreenerService } from './market-screener.service.js';
import { TradingCycleWorker } from './trading-cycle.worker.js';

const account = { id: 'acc1', balance: new Prisma.Decimal(1000) };
const usdtBalance = [{ asset: 'USDT', free: '1000', locked: '0' }];

const makeWorker = () => {
  const prisma = {
    exchangeAccount: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    riskState: { findUnique: vi.fn() },
    equitySnapshot: { create: vi.fn() },
    position: { findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    trade: { create: vi.fn() },
  };
  const broker = {
    getCandles: vi.fn(),
    getBalance: vi.fn(),
    getOpenPositions: vi.fn(),
    getRecentTrades: vi.fn(),
    getTicker24h: vi.fn(),
    cancelOpenOrders: vi.fn().mockResolvedValue(1),
    placeMarketOrder: vi.fn(),
    safeSellPosition: vi.fn(),
  };
  const newsService = { syncNews: vi.fn() };
  const newsAgent = { analyzePending: vi.fn() };
  const orchestrator = { decide: vi.fn() };
  const riskGuard = {
    evaluateDailyLoss: vi.fn().mockResolvedValue({
      blocked: false,
      blockedUntil: null,
      dailyLossPct: new Prisma.Decimal(0),
      consecutiveLosses: 0,
    }),
  };
  const screener = { pickSymbols: vi.fn().mockResolvedValue(['BTCUSDT', 'ETHUSDT']) };
  const reflector = { reflectOnClosedTrades: vi.fn().mockResolvedValue(0) };
  const telegram = { send: vi.fn() };

  prisma.position.findMany.mockResolvedValue([]);
  prisma.exchangeAccount.update.mockResolvedValue(account);
  prisma.exchangeAccount.findUnique.mockResolvedValue({ balance: new Prisma.Decimal(1000) });
  prisma.equitySnapshot.create.mockResolvedValue({});
  broker.getBalance.mockResolvedValue(usdtBalance);
  broker.getCandles.mockResolvedValue([{ open: 100, high: 101, low: 99, close: 100.5, volume: 1 }]);
  broker.getRecentTrades.mockResolvedValue([]);
  orchestrator.decide.mockResolvedValue({ action: 'HOLD', orderPlaced: false });

  const worker = new TradingCycleWorker(
    prisma as unknown as PrismaService,
    broker as unknown as BinanceConnector,
    newsService as unknown as MarketNewsService,
    newsAgent as unknown as NewsSentimentAgent,
    orchestrator as unknown as PortfolioOrchestratorAgent,
    riskGuard as unknown as RiskGuardService,
    screener as unknown as MarketScreenerService,
    reflector as unknown as PostTradeReflectorAgent,
    telegram as unknown as TelegramNotificationService,
  );
  return { worker, prisma, broker, newsService, newsAgent, orchestrator, riskGuard, screener, reflector, telegram };
};

describe('TradingCycleWorker.runCycle', () => {
  it('skips a cycle when another is already running', async () => {
    const { worker, prisma, broker } = makeWorker();
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    prisma.riskState.findUnique.mockResolvedValue(null);

    let resolveCandles!: (value: unknown) => void;
    broker.getCandles.mockReturnValue(new Promise((resolve) => (resolveCandles = resolve)));

    const first = worker.runCycle('BTCUSDT');
    const second = await worker.runCycle('BTCUSDT');

    expect(second.status).toBe('skipped');
    expect(second.reason).toContain('already running');

    resolveCandles([{ open: 100, high: 101, low: 99, close: 100.5, volume: 1 }]);
    const firstResult = await first;
    expect(firstResult.status).toBe('completed');
  });

  it('resets a hung cycle after 3 minutes and runs a fresh one', async () => {
    const { worker, prisma } = makeWorker();
    const state = worker as unknown as { isRunning: boolean; startedAt: number | null };
    state.isRunning = true;
    state.startedAt = Date.now() - 4 * 60 * 1000;
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    prisma.riskState.findUnique.mockResolvedValue(null);

    const result = await worker.runCycle('BTCUSDT');

    expect(result.status).toBe('completed');
  });

  it('stops immediately when the Kill-Switch is active', async () => {
    const { worker, prisma, orchestrator } = makeWorker();
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    prisma.riskState.findUnique.mockResolvedValue({ id: 'rs1', killSwitchActive: true });

    const result = await worker.runCycle();

    expect(result.status).toBe('skipped');
    expect(result.reason).toContain('kill switch');
    expect(orchestrator.decide).not.toHaveBeenCalled();
  });

  it('runs the full pipeline and saves an equity snapshot', async () => {
    const { worker, prisma, newsService, newsAgent, orchestrator } = makeWorker();
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    prisma.riskState.findUnique.mockResolvedValue(null);

    const result = await worker.runCycle('BTCUSDT');

    expect(result.status).toBe('completed');
    expect(newsService.syncNews).toHaveBeenCalledTimes(1);
    expect(newsAgent.analyzePending).toHaveBeenCalledTimes(1);
    expect(orchestrator.decide).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'acc1', symbol: 'BTCUSDT' }),
    );
    expect(prisma.exchangeAccount.update).toHaveBeenCalledWith({
      where: { id: 'acc1' },
      data: { balance: 1000 },
    });
    expect(prisma.equitySnapshot.create).toHaveBeenCalledWith({
      data: { exchangeAccountId: 'acc1', balance: 1000, equity: 1000 },
    });
  });

  it('survives an RSS error and still completes the cycle', async () => {
    const { worker, prisma, newsService, orchestrator } = makeWorker();
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    prisma.riskState.findUnique.mockResolvedValue(null);
    newsService.syncNews.mockRejectedValue(new Error('feed down'));

    const result = await worker.runCycle('BTCUSDT');

    expect(result.status).toBe('completed');
    expect(orchestrator.decide).toHaveBeenCalled();
  });

  it('returns failed when the broker throws', async () => {
    const { worker, prisma, broker } = makeWorker();
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    prisma.riskState.findUnique.mockResolvedValue(null);
    broker.getCandles.mockRejectedValue(new Error('binance down'));

    const result = await worker.runCycle('BTCUSDT');

    expect(result.status).toBe('failed');
    expect(result.reason).toContain('binance down');
  });

  it('does not open new entries when 3 positions are already open', async () => {
    const { worker, prisma, broker, orchestrator } = makeWorker();
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    prisma.riskState.findUnique.mockResolvedValue(null);
    const open = (symbol: string) => ({
      id: symbol,
      symbol,
      side: 'BUY',
      quantity: new Prisma.Decimal(1),
      entryPrice: new Prisma.Decimal(100),
      stopLoss: new Prisma.Decimal(99),
      takeProfit: null,
      openedAt: new Date(),
    });
    prisma.position.findMany.mockResolvedValue([
      open('BTCUSDT'),
      open('ETHUSDT'),
      open('SOLUSDT'),
    ]);
    broker.getBalance.mockResolvedValue([
      { asset: 'USDT', free: '1000', locked: '0' },
      { asset: 'BTC', free: '1', locked: '0' },
      { asset: 'ETH', free: '1', locked: '0' },
      { asset: 'SOL', free: '1', locked: '0' },
    ]);

    const result = await worker.runCycle();

    expect(result.status).toBe('completed');
    expect(result.entries).toBe(0);
    expect(orchestrator.decide).not.toHaveBeenCalled();
  });

  it('skips entries when the daily loss limit is active', async () => {
    const { worker, prisma, riskGuard, orchestrator } = makeWorker();
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    prisma.riskState.findUnique.mockResolvedValue(null);
    riskGuard.evaluateDailyLoss.mockResolvedValue({
      blocked: true,
      blockedUntil: new Date(Date.now() + 3600_000),
      dailyLossPct: new Prisma.Decimal(3.6),
      consecutiveLosses: 0,
    });

    const result = await worker.runCycle('BTCUSDT');

    expect(result.status).toBe('completed');
    expect(result.reason).toContain('daily loss limit');
    expect(orchestrator.decide).not.toHaveBeenCalled();
  });

  it('records the exact netProfit from exchange trades on reconciliation', async () => {
    const { worker, prisma, broker, telegram } = makeWorker();
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    prisma.riskState.findUnique.mockResolvedValue(null);
    const position = {
      id: 'p1',
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: new Prisma.Decimal(1),
      entryPrice: new Prisma.Decimal(100),
      stopLoss: new Prisma.Decimal(99),
      takeProfit: new Prisma.Decimal(110),
      openedAt: new Date(),
    };
    prisma.position.findMany.mockResolvedValueOnce([position]); // reconcile sees it
    broker.getBalance.mockResolvedValue([{ asset: 'USDT', free: '1000', locked: '0' }]); // no BTC → closed
    broker.getRecentTrades.mockResolvedValue([
      { price: 110, quantity: 1, commission: 0.11, commissionAsset: 'USDT', time: Date.now(), isBuyer: false },
    ]);

    const result = await worker.runCycle('BTCUSDT');

    expect(result.status).toBe('completed');
    const tradeData = prisma.trade.create.mock.calls[0][0].data;
    expect(tradeData.exitPrice).toBe(110);
    expect(tradeData.fee).toBe(0.11);
    expect(tradeData.netProfit).toBeCloseTo(9.89, 3);
    expect(tradeData.pnlPct).toBeCloseTo(9.89, 3);
    expect(telegram.send).toHaveBeenCalledWith(expect.stringContaining('Сделка закрыта'));
  });

  it('falls back to the last candle price when the exchange history is empty', async () => {
    const { worker, prisma, broker } = makeWorker();
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    prisma.riskState.findUnique.mockResolvedValue(null);
    const position = {
      id: 'p1',
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: new Prisma.Decimal(1),
      entryPrice: new Prisma.Decimal(100),
      stopLoss: new Prisma.Decimal(99),
      takeProfit: new Prisma.Decimal(110),
      openedAt: new Date(),
    };
    prisma.position.findMany.mockResolvedValueOnce([position]);
    broker.getBalance.mockResolvedValue([{ asset: 'USDT', free: '1000', locked: '0' }]);
    broker.getRecentTrades.mockResolvedValue([]); // history not ready yet
    broker.getCandles.mockResolvedValue([{ open: 100, high: 106, low: 99, close: 105, volume: 1 }]);

    await worker.runCycle('BTCUSDT');

    const tradeData = prisma.trade.create.mock.calls[0][0].data;
    expect(tradeData.exitPrice).toBe(105);
    expect(tradeData.fee).toBe(0);
    expect(tradeData.netProfit).toBeCloseTo(5, 3);
  });

  it('moves the stop to breakeven and notifies at +1.5R', async () => {
    const { worker, prisma, broker, telegram } = makeWorker();
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    const position = {
      id: 'p1',
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: new Prisma.Decimal(1),
      entryPrice: new Prisma.Decimal(100),
      stopLoss: new Prisma.Decimal(99),
      takeProfit: new Prisma.Decimal(110),
      openedAt: new Date(),
    };
    prisma.position.findMany.mockResolvedValue([position]);
    broker.getTicker24h.mockResolvedValue({ symbol: 'BTCUSDT', quoteVolume: 0, lastPrice: 102 });

    await worker.monitorOpenPositions();

    expect(prisma.position.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'p1' } }),
    );
    expect(telegram.send).toHaveBeenCalledWith(expect.stringContaining('безубытк'));
  });

  it('closes at STOP_LOSS via the 1-minute monitor', async () => {
    const { worker, prisma, broker, telegram, reflector } = makeWorker();
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    const position = {
      id: 'p1',
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: new Prisma.Decimal(1),
      entryPrice: new Prisma.Decimal(100),
      stopLoss: new Prisma.Decimal(99),
      takeProfit: new Prisma.Decimal(110),
      openedAt: new Date(),
    };
    prisma.position.findMany.mockResolvedValue([position]);
    broker.getTicker24h.mockResolvedValue({ symbol: 'BTCUSDT', quoteVolume: 0, lastPrice: 98 });
    broker.safeSellPosition.mockResolvedValue({ orderId: '9', price: 98, quantity: 1 });

    await worker.monitorOpenPositions();

    expect(broker.safeSellPosition).toHaveBeenCalledWith('BTCUSDT', 1);
    expect(prisma.position.updateMany.mock.calls[0][0].data.status).toBe('CLOSED');
    expect(prisma.trade.create).toHaveBeenCalled();
    expect(telegram.send).toHaveBeenCalledWith(expect.stringContaining('Стоп-лосс сработал'));
    expect(reflector.reflectOnClosedTrades).toHaveBeenCalled();
  });

  it('closes at TAKE_PROFIT via the 1-minute monitor', async () => {
    const { worker, prisma, broker, telegram } = makeWorker();
    prisma.exchangeAccount.findFirst.mockResolvedValue(account);
    const position = {
      id: 'p1',
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: new Prisma.Decimal(1),
      entryPrice: new Prisma.Decimal(100),
      stopLoss: new Prisma.Decimal(99),
      takeProfit: new Prisma.Decimal(110),
      openedAt: new Date(),
    };
    prisma.position.findMany.mockResolvedValue([position]);
    broker.getTicker24h.mockResolvedValue({ symbol: 'BTCUSDT', quoteVolume: 0, lastPrice: 111 });
    broker.safeSellPosition.mockResolvedValue({ orderId: '10', price: 111, quantity: 1 });

    await worker.monitorOpenPositions();

    expect(broker.safeSellPosition).toHaveBeenCalled();
    expect(prisma.trade.create).toHaveBeenCalled();
    expect(telegram.send).toHaveBeenCalledWith(expect.stringContaining('Тейк-профит достигнут'));
  });
});
