import { NotFoundException } from '@nestjs/common';
import { Criticality, Prisma, RiskIncidentType } from '@prisma/client';
import type { BacktestingEngine } from '../backtest/backtesting.engine.js';
import type { PrismaService } from '../database/prisma.service.js';
import type { TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import type { MarketScreenerService } from '../trading/market-screener.service.js';
import type { TradingCycleWorker } from '../trading/trading-cycle.worker.js';
import { DashboardController } from './dashboard.controller.js';
import type { DashboardService } from './dashboard.service.js';

const makeController = () => {
  const prisma = {
    exchangeAccount: { findFirst: vi.fn() },
    riskState: { findUnique: vi.fn(), update: vi.fn(), upsert: vi.fn() },
    marketNews: { count: vi.fn(), findMany: vi.fn() },
    equitySnapshot: { findMany: vi.fn() },
    position: { findMany: vi.fn(), count: vi.fn() },
    trade: { findMany: vi.fn() },
    agentDecisionLog: { findMany: vi.fn() },
    agentLesson: { findMany: vi.fn() },
    backtestRun: { findMany: vi.fn(), deleteMany: vi.fn() },
    riskIncident: { create: vi.fn() },
  };
  prisma.trade.findMany.mockResolvedValue([]);
  prisma.position.count.mockResolvedValue(0);

  const worker = { getStatus: vi.fn(), runCycle: vi.fn() };
  const screener = { pickSymbols: vi.fn().mockResolvedValue(['BTCUSDT', 'ETHUSDT']) };
  const backtestEngine = { run: vi.fn() };
  const telegram = { send: vi.fn() };
  const dashboardService = {
    getBalanceBreakdown: vi.fn().mockResolvedValue({ freeUsdt: '1000', holdings: [] }),
    getOpenPositions: vi.fn().mockResolvedValue([]),
    getWatchedPairs: vi.fn().mockResolvedValue([]),
  };
  const controller = new DashboardController(
    prisma as unknown as PrismaService,
    worker as unknown as TradingCycleWorker,
    screener as unknown as MarketScreenerService,
    backtestEngine as unknown as BacktestingEngine,
    dashboardService as unknown as DashboardService,
    telegram as unknown as TelegramNotificationService,
  );
  return { controller, prisma, worker, screener, backtestEngine, dashboardService, telegram };
};

describe('DashboardController.summary', () => {
  it('returns balance, drawdown, daily loss and risk multiplier', async () => {
    const { controller, prisma, worker, dashboardService } = makeController();
    dashboardService.getBalanceBreakdown.mockResolvedValue({
      freeUsdt: '850.25',
      holdings: [{ asset: 'ETH', amount: '5.6746', valueUsdt: '9500.00' }],
    });
    prisma.exchangeAccount.findFirst.mockResolvedValue({ id: 'acc1', balance: new Prisma.Decimal(1000.5) });
    prisma.riskState.findUnique.mockResolvedValue({
      drawdownPct: new Prisma.Decimal(7.5),
      killSwitchActive: false,
    });
    prisma.marketNews.count.mockResolvedValue(0);
    prisma.trade.findMany.mockResolvedValue([
      { netProfit: new Prisma.Decimal(-10), closedAt: new Date() },
    ]);
    worker.getStatus.mockReturnValue({ isRunning: false, lastRunAt: null });

    const summary = await controller.summary();

    expect(summary.balance).toBe('1000.5');
    expect(summary.freeUsdt).toBe('850.25');
    expect(summary.holdings).toEqual([{ asset: 'ETH', amount: '5.6746', valueUsdt: '9500.00' }]);
    expect(summary.risk.drawdownPct).toBe('7.5');
    expect(summary.risk.killSwitchActive).toBe(false);
    expect(summary.dailyLossPct).toBe('0.9896');
    expect(summary.activeRiskMultiplier).toBe(0.5);
    expect(summary.openPositionsCount).toBe(0);
    expect(summary.maxPositions).toBe(3);
    expect(summary.newsVetoActive).toBe(false);
    expect(summary.watchedSymbols).toContain('BTCUSDT');
  });

  it('reports a news veto, a kill switch and the full risk multiplier', async () => {
    const { controller, prisma, worker } = makeController();
    prisma.exchangeAccount.findFirst.mockResolvedValue({ id: 'acc1', balance: new Prisma.Decimal(8500) });
    prisma.riskState.findUnique.mockResolvedValue({
      drawdownPct: new Prisma.Decimal(4),
      killSwitchActive: true,
    });
    prisma.marketNews.count.mockResolvedValue(2);
    worker.getStatus.mockReturnValue({ isRunning: false, lastRunAt: null });

    const summary = await controller.summary();

    expect(summary.risk.killSwitchActive).toBe(true);
    expect(summary.newsVetoActive).toBe(true);
    expect(summary.activeRiskMultiplier).toBe(1);
  });
});

describe('DashboardController.resetKillSwitch', () => {
  it('resets the kill switch and daily loss limit via upsert', async () => {
    const { controller, prisma } = makeController();
    prisma.exchangeAccount.findFirst.mockResolvedValue({ id: 'acc1', balance: new Prisma.Decimal(1000) });
    prisma.riskState.upsert.mockResolvedValue({});
    prisma.riskIncident.create.mockResolvedValue({});

    const result = await controller.resetKillSwitch();

    expect(result).toEqual({ ok: true });
    expect(prisma.riskState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { exchangeAccountId: 'acc1' },
        update: expect.objectContaining({
          killSwitchActive: false,
          killSwitchActivatedAt: null,
          killSwitchReason: null,
          dailyLimitResetAt: expect.any(Date),
        }),
      }),
    );
    const incident = prisma.riskIncident.create.mock.calls[0][0].data;
    expect(incident.type).toBe(RiskIncidentType.KILL_SWITCH);
    expect(incident.severity).toBe(Criticality.MEDIUM);
  });

  it('throws when there is no active account', async () => {
    const { controller, prisma } = makeController();
    prisma.exchangeAccount.findFirst.mockResolvedValue(null);
    await expect(controller.resetKillSwitch()).rejects.toThrow(NotFoundException);
  });
});

describe('DashboardController lists and triggers', () => {
  it('returns the latest news ordered by publishedAt desc', async () => {
    const { controller, prisma } = makeController();
    const rows = [{ id: 'n1', headline: 'x', veto: false }];
    prisma.marketNews.findMany.mockResolvedValue(rows);

    const result = await controller.news('20');

    expect(result).toBe(rows);
    expect(prisma.marketNews.findMany).toHaveBeenCalledWith({
      orderBy: { publishedAt: 'desc' },
      take: 20,
      select: expect.objectContaining({ headline: true, veto: true, criticality: true }),
    });
  });

  it('clamps the news limit to at most 100', async () => {
    const { controller, prisma } = makeController();
    prisma.marketNews.findMany.mockResolvedValue([]);

    await controller.news('9999');

    expect(prisma.marketNews.findMany.mock.calls[0][0].take).toBe(100);
  });

  it('returns equity, positions, decisions and backtests', async () => {
    const { controller, prisma, dashboardService } = makeController();
    prisma.equitySnapshot.findMany.mockResolvedValue([]);
    prisma.position.findMany.mockResolvedValue([]);
    prisma.trade.findMany.mockResolvedValue([]);
    prisma.agentDecisionLog.findMany.mockResolvedValue([]);
    prisma.backtestRun.findMany.mockResolvedValue([]);

    await controller.equity();
    await controller.positions();
    await controller.decisions();
    await controller.backtests();

    expect(prisma.equitySnapshot.findMany).toHaveBeenCalled();
    expect(dashboardService.getOpenPositions).toHaveBeenCalled();
    expect(prisma.agentDecisionLog.findMany).toHaveBeenCalled();
    expect(prisma.backtestRun.findMany).toHaveBeenCalled();
  });

  it('triggers a manual cycle with the given symbol', async () => {
    const { controller, worker } = makeController();
    worker.runCycle.mockResolvedValue({ status: 'completed' });

    await controller.triggerCycle({ symbol: 'ETHUSDT' });

    expect(worker.runCycle).toHaveBeenCalledWith('ETHUSDT');
  });

  it('defaults the cycle to BTCUSDT', async () => {
    const { controller, worker } = makeController();
    worker.runCycle.mockResolvedValue({ status: 'completed' });

    await controller.triggerCycle({});

    expect(worker.runCycle).toHaveBeenCalledWith('BTCUSDT');
  });
});

describe('DashboardController.lessons and backtests/run', () => {
  it('returns active AI lessons', async () => {
    const { controller, prisma } = makeController();
    const rows = [{ id: 'l1', lesson: 'Не входить в боковик' }];
    prisma.agentLesson.findMany.mockResolvedValue(rows);

    const result = await controller.lessons();

    expect(result).toBe(rows);
    expect(prisma.agentLesson.findMany).toHaveBeenCalledWith({
      where: { isActive: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  });

  it('runs a backtest with the given params', async () => {
    const { controller, backtestEngine } = makeController();
    backtestEngine.run.mockResolvedValue({ tradeCount: 3 });
    const body = {
      symbol: 'BTCUSDT',
      interval: '1h',
      fastEma: 20,
      slowEma: 50,
      atrStopMultiplier: 1.5,
      atrTakeMultiplier: 4,
      minAdx: 22,
      initialBalance: 10000,
    };

    await controller.runBacktest(body);

    expect(backtestEngine.run).toHaveBeenCalledWith(body);
  });

  it('deletes all backtest runs', async () => {
    const { controller, prisma } = makeController();
    prisma.backtestRun.deleteMany.mockResolvedValue({ count: 3 });

    const result = await controller.clearBacktests();

    expect(result).toEqual({ deleted: 3 });
    expect(prisma.backtestRun.deleteMany).toHaveBeenCalledTimes(1);
  });
});

describe('DashboardController.telegram test', () => {
  it('sends a Telegram test message', async () => {
    const { controller, telegram } = makeController();

    const result = await controller.testTelegram();

    expect(result).toEqual({ ok: true });
    expect(telegram.send).toHaveBeenCalledWith(
      '✅ Связь с Центром управления трейдингом установлена',
    );
  });
});
