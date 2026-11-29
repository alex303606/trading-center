import { NotFoundException } from '@nestjs/common';
import { Criticality, Prisma, RiskIncidentType } from '@prisma/client';
import type { PrismaService } from '../database/prisma.service.js';
import type { MarketScreenerService } from '../trading/market-screener.service.js';
import type { TradingCycleWorker } from '../trading/trading-cycle.worker.js';
import { DashboardController } from './dashboard.controller.js';

const makeController = () => {
  const prisma = {
    exchangeAccount: { findFirst: vi.fn() },
    riskState: { findUnique: vi.fn(), update: vi.fn() },
    marketNews: { count: vi.fn() },
    equitySnapshot: { findMany: vi.fn() },
    position: { findMany: vi.fn(), count: vi.fn() },
    trade: { findMany: vi.fn() },
    agentDecisionLog: { findMany: vi.fn() },
    backtestRun: { findMany: vi.fn() },
    riskIncident: { create: vi.fn() },
  };
  prisma.trade.findMany.mockResolvedValue([]);
  prisma.position.count.mockResolvedValue(0);

  const worker = { getStatus: vi.fn(), runCycle: vi.fn() };
  const screener = { pickSymbols: vi.fn().mockResolvedValue(['BTCUSDT', 'ETHUSDT']) };
  const controller = new DashboardController(
    prisma as unknown as PrismaService,
    worker as unknown as TradingCycleWorker,
    screener as unknown as MarketScreenerService,
  );
  return { controller, prisma, worker, screener };
};

describe('DashboardController.summary', () => {
  it('returns balance, drawdown, daily loss and risk multiplier', async () => {
    const { controller, prisma, worker } = makeController();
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
  it('resets the kill switch and records an incident', async () => {
    const { controller, prisma } = makeController();
    prisma.exchangeAccount.findFirst.mockResolvedValue({ id: 'acc1' });
    prisma.riskState.update.mockResolvedValue({});
    prisma.riskIncident.create.mockResolvedValue({});

    const result = await controller.resetKillSwitch();

    expect(result).toEqual({ ok: true });
    expect(prisma.riskState.update).toHaveBeenCalledWith({
      where: { exchangeAccountId: 'acc1' },
      data: { killSwitchActive: false, killSwitchActivatedAt: null, killSwitchReason: null },
    });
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
  it('returns equity, positions, decisions and backtests', async () => {
    const { controller, prisma } = makeController();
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
    expect(prisma.position.findMany).toHaveBeenCalled();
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
