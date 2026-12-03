import { Prisma, RiskIncidentType } from '@prisma/client';
import type { PrismaService } from '../database/prisma.service.js';
import type { TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import {
  breakevenStop,
  isTimeStop,
  RiskGuardService,
  TradeIntent,
} from './risk-guard.service.js';

const dec = (value: string | number) => new Prisma.Decimal(value);

function makeService() {
  const prisma = {
    exchangeAccount: { findUnique: vi.fn() },
    riskState: { findUnique: vi.fn(), upsert: vi.fn() },
    riskIncident: { create: vi.fn(), findFirst: vi.fn().mockResolvedValue(null) },
    trade: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const telegram = { send: vi.fn() };
  return {
    service: new RiskGuardService(prisma as unknown as PrismaService, telegram as unknown as TelegramNotificationService),
    prisma,
    telegram,
  };
}

const intent = (overrides: Partial<TradeIntent> = {}): TradeIntent => ({
  side: 'LONG',
  entryPrice: 100,
  stopLoss: 99,
  takeProfit: 103,
  quantity: 10,
  ...overrides,
});

describe('RiskGuardService.stopLoss validation', () => {
  const service = new RiskGuardService({} as unknown as PrismaService);

  it('rejects a missing stopLoss immediately', () => {
    expect(service.validateStopLoss('LONG', 100, null).allowed).toBe(false);
    expect(service.validateStopLoss('LONG', 100, undefined).allowed).toBe(false);
  });

  it('rejects zero and negative stopLoss', () => {
    expect(service.validateStopLoss('LONG', 100, 0).allowed).toBe(false);
    expect(service.validateStopLoss('LONG', 100, -5).allowed).toBe(false);
  });

  it('LONG: stop must be strictly below entry', () => {
    expect(service.validateStopLoss('LONG', 100, 100).allowed).toBe(false);
    expect(service.validateStopLoss('LONG', 100, 101).allowed).toBe(false);
    expect(service.validateStopLoss('LONG', 100, 99).allowed).toBe(true);
  });

  it('SHORT: stop must be strictly above entry', () => {
    expect(service.validateStopLoss('SHORT', 100, 100).allowed).toBe(false);
    expect(service.validateStopLoss('SHORT', 100, 99).allowed).toBe(false);
    expect(service.validateStopLoss('SHORT', 100, 101).allowed).toBe(true);
  });
});

describe('RiskGuardService.max loss and risk corridor', () => {
  const service = new RiskGuardService({} as unknown as PrismaService);

  it('computes loss as price distance times quantity (no leverage)', () => {
    expect(service.computeMaxLoss(100, 99, 1).toFixed(8)).toBe('1.00000000');
    expect(service.computeMaxLoss(100, 101, 2).toFixed(8)).toBe('2.00000000');
    expect(service.computeMaxLoss(100, 95, 0.1).toFixed(8)).toBe('0.50000000');
  });

  it('computes required margin as entry * quantity / leverage', () => {
    expect(service.computeRequiredMargin(100, 10, 1).toFixed(8)).toBe('1000.00000000');
    expect(service.computeRequiredMargin(100, 10, 10).toFixed(8)).toBe('100.00000000');
    expect(service.computeRequiredMargin(100, 20, 1).toFixed(8)).toBe('2000.00000000');
  });

  it('0.005% risk is below the corridor and rejected', () => {
    const riskPct = service.computeRiskPct(0.05, 1000);
    expect(riskPct.toFixed(4)).toBe('0.0050');
    expect(service.isRiskInCorridor(riskPct)).toBe(false);
  });

  it('0.01% risk sits on the lower bound and is accepted', () => {
    const riskPct = service.computeRiskPct(0.1, 1000);
    expect(riskPct.toFixed(4)).toBe('0.0100');
    expect(service.isRiskInCorridor(riskPct)).toBe(true);
  });

  it('0.05% risk is inside the corridor and accepted', () => {
    const riskPct = service.computeRiskPct(0.5, 1000);
    expect(riskPct.toFixed(4)).toBe('0.0500');
    expect(service.isRiskInCorridor(riskPct)).toBe(true);
  });

  it('0.9% risk is inside the widened corridor and accepted', () => {
    const riskPct = service.computeRiskPct(9, 1000);
    expect(riskPct.toFixed(4)).toBe('0.9000');
    expect(service.isRiskInCorridor(riskPct)).toBe(true);
  });

  it('1.5% risk is inside the corridor and accepted', () => {
    const riskPct = service.computeRiskPct(15, 1000);
    expect(riskPct.toFixed(4)).toBe('1.5000');
    expect(service.isRiskInCorridor(riskPct)).toBe(true);
  });

  it('2.0% risk sits on the upper bound and is accepted', () => {
    const riskPct = service.computeRiskPct(20, 1000);
    expect(riskPct.toFixed(4)).toBe('2.0000');
    expect(service.isRiskInCorridor(riskPct)).toBe(true);
  });

  it('2.1% risk is above the corridor and rejected', () => {
    const riskPct = service.computeRiskPct(21, 1000);
    expect(riskPct.toFixed(4)).toBe('2.1000');
    expect(service.isRiskInCorridor(riskPct)).toBe(false);
  });
});

describe('RiskGuardService.evaluateRisk (balance 1000, leverage 1)', () => {
  const service = new RiskGuardService({} as unknown as PrismaService);
  const base = { side: 'LONG' as const, entryPrice: 100, quantity: 10, takeProfit: 103 };

  it('rejects a 0.005% trade (below the minimum)', () => {
    // risk = |100 - 99.995| * 10 = 0.05 -> 0.005%
    const result = service.evaluateRisk({ ...base, stopLoss: 99.995 }, 1000);
    expect(result.allowed).toBe(false);
    expect(result.riskPct?.toFixed(4)).toBe('0.0050');
  });

  it('accepts a 0.05% trade (inside the widened corridor)', () => {
    const result = service.evaluateRisk({ ...base, stopLoss: 99.95 }, 1000);
    expect(result.allowed).toBe(true);
    expect(result.riskPct?.toFixed(4)).toBe('0.0500');
  });

  it('accepts a 0.9% trade (inside the widened corridor)', () => {
    const result = service.evaluateRisk({ ...base, stopLoss: 99.1 }, 1000);
    expect(result.allowed).toBe(true);
    expect(result.riskPct?.toFixed(4)).toBe('0.9000');
  });

  it('accepts a 1.0% trade', () => {
    const result = service.evaluateRisk({ ...base, stopLoss: 99 }, 1000);
    expect(result.allowed).toBe(true);
    expect(result.riskPct?.toFixed(4)).toBe('1.0000');
  });

  it('accepts a 1.5% trade', () => {
    const result = service.evaluateRisk({ ...base, stopLoss: 98.5, takeProfit: 104.2 }, 1000);
    expect(result.allowed).toBe(true);
    expect(result.riskPct?.toFixed(4)).toBe('1.5000');
  });

  it('accepts a 2.0% trade', () => {
    const result = service.evaluateRisk({ ...base, stopLoss: 98, takeProfit: 105.3 }, 1000);
    expect(result.allowed).toBe(true);
    expect(result.riskPct?.toFixed(4)).toBe('2.0000');
  });

  it('rejects a 2.1% trade', () => {
    const result = service.evaluateRisk({ ...base, stopLoss: 97.9 }, 1000);
    expect(result.allowed).toBe(false);
    expect(result.riskPct?.toFixed(4)).toBe('2.1000');
  });

  it('rejects a missing stopLoss regardless of the numbers', () => {
    const result = service.evaluateRisk({ ...base, stopLoss: null }, 1000);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('stopLoss is required');
  });
});

describe('RiskGuardService.evaluateRisk margin check', () => {
  const service = new RiskGuardService({} as unknown as PrismaService);

  it('rejects when required margin exceeds the balance', () => {
    const result = service.evaluateRisk(
      { side: 'LONG', entryPrice: 100, stopLoss: 99.5, takeProfit: 103, quantity: 20 },
      1000,
    );
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('insufficient margin');
    expect(result.requiredMargin?.toFixed(8)).toBe('2000.00000000');
  });

  it('leverage reduces required margin without changing max loss', () => {
    const result = service.evaluateRisk(
      { side: 'LONG', entryPrice: 100, stopLoss: 99.5, takeProfit: 103, quantity: 20, leverage: 2 },
      1000,
    );
    expect(result.allowed).toBe(true);
    expect(result.maxLoss?.toFixed(8)).toBe('10.00000000');
    expect(result.requiredMargin?.toFixed(8)).toBe('1000.00000000');
  });

  it('rejects non-positive leverage', () => {
    const result = service.evaluateRisk(
      { side: 'LONG', entryPrice: 100, stopLoss: 98.5, takeProfit: 104, quantity: 10, leverage: 0 },
      1000,
    );
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('leverage must be positive');
  });
});

describe('RiskGuardService R:R filter', () => {
  const service = new RiskGuardService({} as unknown as PrismaService);

  it('rejects a trade with R:R below 2.5', () => {
    const result = service.evaluateRisk(
      { side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 101, quantity: 10 },
      1000,
    );
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('R:R');
    expect(result.rewardRiskRatio?.toFixed(2)).toBe('0.70');
  });

  it('accepts a trade with R:R >= 2.5', () => {
    const result = service.evaluateRisk(
      { side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 103, quantity: 10 },
      1000,
    );
    expect(result.allowed).toBe(true);
    expect(result.rewardRiskRatio?.toFixed(2)).toBe('2.70');
  });

  it('rejects a trade without takeProfit', () => {
    const result = service.evaluateRisk(
      { side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: null, quantity: 10 },
      1000,
    );
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('takeProfit');
  });
});

describe('RiskGuardService risk reduction on drawdown', () => {
  const service = new RiskGuardService({} as unknown as PrismaService);

  it('halves the corridor when drawdown exceeds 5%', () => {
    const result = service.evaluateRisk(
      { side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 103, quantity: 10 },
      1000,
      6,
    );
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('0.50-0.75');
  });

  it('accepts a reduced trade inside 0.5-0.75%', () => {
    const result = service.evaluateRisk(
      { side: 'LONG', entryPrice: 100, stopLoss: 99.4, takeProfit: 103, quantity: 10 },
      1000,
      6,
    );
    expect(result.allowed).toBe(true);
    expect(result.riskPct?.toFixed(4)).toBe('0.6000');
  });

  it('keeps the base corridor below 5% drawdown', () => {
    const result = service.evaluateRisk(
      { side: 'LONG', entryPrice: 100, stopLoss: 99, takeProfit: 103, quantity: 10 },
      1000,
      4.9,
    );
    expect(result.allowed).toBe(true);
  });
});

describe('RiskGuardService.evaluateDrawdown (kill switch at >= 15%)', () => {
  const service = new RiskGuardService({} as unknown as PrismaService);

  it('14.9% drawdown does not trigger the kill switch', () => {
    const result = service.evaluateDrawdown(8510, 10000);
    expect(result.drawdownPct.toFixed(4)).toBe('14.9000');
    expect(result.killSwitch).toBe(false);
    expect(result.peakBalance.toFixed(8)).toBe('10000.00000000');
  });

  it('15.0% drawdown triggers the kill switch', () => {
    const result = service.evaluateDrawdown(8500, 10000);
    expect(result.drawdownPct.toFixed(4)).toBe('15.0000');
    expect(result.killSwitch).toBe(true);
  });

  it('a growing balance raises the peak and resets drawdown to 0', () => {
    const result = service.evaluateDrawdown(12000, 10000);
    expect(result.peakBalance.toFixed(8)).toBe('12000.00000000');
    expect(result.drawdownPct.toFixed(4)).toBe('0.0000');
    expect(result.killSwitch).toBe(false);
  });
});

describe('RiskGuardService daily loss limit', () => {
  it('blocks entries when the 24h loss reaches 3.5% of the day-start balance', async () => {
    const { service, prisma, telegram } = makeService();
    prisma.exchangeAccount.findUnique.mockResolvedValue({ id: 'acc1', balance: dec(1000) });
    prisma.riskState.findUnique.mockResolvedValue(null);
    prisma.trade.findMany.mockResolvedValue([
      { netProfit: dec(-40), closedAt: new Date(Date.now() - 3600_000) },
    ]);

    const result = await service.preTradeCheck('acc1', intent());

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('daily loss limit');
    expect(prisma.riskIncident.create).toHaveBeenCalledTimes(1);
    expect(prisma.riskIncident.create.mock.calls[0][0].data.type).toBe(
      RiskIncidentType.DAILY_LOSS_LIMIT,
    );
    expect(telegram.send).toHaveBeenCalledWith(expect.stringContaining('Дневной лимит'));
  });

  it('blocks entries after 3 consecutive stop-outs', async () => {
    const { service, prisma } = makeService();
    prisma.exchangeAccount.findUnique.mockResolvedValue({ id: 'acc1', balance: dec(1000) });
    prisma.riskState.findUnique.mockResolvedValue(null);
    prisma.trade.findMany.mockResolvedValue([
      { netProfit: dec(-1), closedAt: new Date(Date.now() - 1 * 3600_000) },
      { netProfit: dec(-1), closedAt: new Date(Date.now() - 2 * 3600_000) },
      { netProfit: dec(-1), closedAt: new Date(Date.now() - 3 * 3600_000) },
    ]);

    const result = await service.preTradeCheck('acc1', intent());

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('daily loss limit');
  });

  it('keeps the block after a service restart (reads the incident from the DB)', async () => {
    const { service, prisma } = makeService();
    prisma.trade.findMany.mockResolvedValue([
      { netProfit: dec(-40), closedAt: new Date(Date.now() - 3600_000) },
    ]);

    const blocked = await service.evaluateDailyLoss('acc1', 1000);
    expect(blocked.blocked).toBe(true);
    expect(prisma.riskIncident.create).toHaveBeenCalledTimes(1);
    expect(prisma.riskIncident.create.mock.calls[0][0].data.type).toBe(
      RiskIncidentType.DAILY_LOSS_LIMIT,
    );

    // "restart": a fresh service instance sees the persisted incident in the DB
    prisma.riskIncident.findFirst.mockResolvedValue({ id: 'inc1', type: RiskIncidentType.DAILY_LOSS_LIMIT });
    const restarted = new RiskGuardService(prisma as unknown as PrismaService);
    const stillBlocked = await restarted.evaluateDailyLoss('acc1', 1000);

    expect(stillBlocked.blocked).toBe(true);
    expect(stillBlocked.blockedUntil).toBeInstanceOf(Date);
    expect(prisma.riskIncident.create).toHaveBeenCalledTimes(1); // no duplicate incident
    expect(prisma.trade.findMany).toHaveBeenCalledTimes(1); // trades not re-queried
  });

  it('lifts the block after a manual daily reset (dailyLimitResetAt)', async () => {
    const { service, prisma } = makeService();
    const resetAt = new Date(Date.now() - 5 * 60_000);
    prisma.riskState.findUnique.mockResolvedValue({ dailyLimitResetAt: resetAt });
    prisma.riskIncident.findFirst.mockResolvedValue(null);
    prisma.trade.findMany.mockResolvedValue([]);

    const result = await service.evaluateDailyLoss('acc1', 1000);

    expect(result.blocked).toBe(false);
    expect(prisma.riskIncident.findFirst.mock.calls[0][0].where.occurredAt.gte).toBe(resetAt);
    expect(prisma.trade.findMany.mock.calls[0][0].where.closedAt.gte).toBe(resetAt);
  });
});

describe('breakevenStop', () => {
  it('moves a LONG stop to entry + 0.2% after +1.5R', () => {
    const stop = breakevenStop('LONG', 100, 99, 101.5);
    expect(stop?.toFixed(8)).toBe('100.20000000');
  });

  it('moves a SHORT stop to entry - 0.2% after -1.5R', () => {
    const stop = breakevenStop('SHORT', 100, 101, 98.5);
    expect(stop?.toFixed(8)).toBe('99.80000000');
  });

  it('does nothing before the trigger', () => {
    expect(breakevenStop('LONG', 100, 99, 101.4)).toBeNull();
  });
});

describe('isTimeStop', () => {
  it('closes after 24h when the position never reached +1R', () => {
    const opened = new Date(Date.now() - 25 * 3600_000);
    expect(isTimeStop('LONG', 100, 99, 100.5, opened)).toBe(true);
  });

  it('keeps a position that reached +1R even after 24h', () => {
    const opened = new Date(Date.now() - 25 * 3600_000);
    expect(isTimeStop('LONG', 100, 99, 101.5, opened)).toBe(false);
  });

  it('does nothing before the window elapses', () => {
    const opened = new Date(Date.now() - 5 * 3600_000);
    expect(isTimeStop('LONG', 100, 99, 100.5, opened)).toBe(false);
  });
});

describe('RiskGuardService.preTradeCheck', () => {
  it('blocks every trade when the Kill-Switch is active', async () => {
    const { service, prisma } = makeService();
    prisma.exchangeAccount.findUnique.mockResolvedValue({ id: 'acc1', balance: dec(1000) });
    prisma.riskState.findUnique.mockResolvedValue({ id: 'rs1', killSwitchActive: true });

    const result = await service.preTradeCheck('acc1', intent());
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Kill-Switch');
    expect(prisma.riskIncident.create).not.toHaveBeenCalled();
  });

  it('records a RiskIncident when risk is outside the corridor', async () => {
    const { service, prisma } = makeService();
    prisma.exchangeAccount.findUnique.mockResolvedValue({ id: 'acc1', balance: dec(1000) });
    prisma.riskState.findUnique.mockResolvedValue(null);

    const result = await service.preTradeCheck('acc1', intent({ stopLoss: 97.9 }));
    expect(result.allowed).toBe(false);
    expect(prisma.riskIncident.create).toHaveBeenCalledTimes(1);
    expect(prisma.riskIncident.create.mock.calls[0][0].data.type).toBe(
      RiskIncidentType.MAX_RISK_EXCEEDED,
    );
  });

  it('allows an in-corridor trade without incidents', async () => {
    const { service, prisma } = makeService();
    prisma.exchangeAccount.findUnique.mockResolvedValue({ id: 'acc1', balance: dec(1000) });
    prisma.riskState.findUnique.mockResolvedValue(null);

    const result = await service.preTradeCheck('acc1', intent());
    expect(result.allowed).toBe(true);
    expect(prisma.riskIncident.create).not.toHaveBeenCalled();
  });

  it('rejects when the account does not exist', async () => {
    const { service, prisma } = makeService();
    prisma.exchangeAccount.findUnique.mockResolvedValue(null);

    const result = await service.preTradeCheck('missing', intent());
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('account not found');
  });
});

describe('RiskGuardService.refreshRiskState', () => {
  it('activates the Kill-Switch and logs an incident at 15% drawdown', async () => {
    const { service, prisma, telegram } = makeService();
    prisma.riskState.findUnique.mockResolvedValue({
      id: 'rs1',
      exchangeAccountId: 'acc1',
      peakBalance: dec(10000),
      killSwitchActive: false,
    });
    prisma.riskState.upsert.mockResolvedValue({ id: 'rs1' });

    await service.refreshRiskState('acc1', 8500);

    const upsert = prisma.riskState.upsert.mock.calls[0][0];
    expect(upsert.update.killSwitchActive).toBe(true);
    expect(upsert.update.peakBalance.toFixed(8)).toBe('10000.00000000');
    expect(upsert.update.drawdownPct.toFixed(4)).toBe('15.0000');
    expect(prisma.riskIncident.create).toHaveBeenCalledTimes(1);
    expect(prisma.riskIncident.create.mock.calls[0][0].data.type).toBe(
      RiskIncidentType.KILL_SWITCH,
    );
    expect(telegram.send).toHaveBeenCalledWith(expect.stringContaining('Kill-Switch активирован'));
  });

  it('stays silent at 14.9% drawdown', async () => {
    const { service, prisma } = makeService();
    prisma.riskState.findUnique.mockResolvedValue({
      id: 'rs1',
      exchangeAccountId: 'acc1',
      peakBalance: dec(10000),
      killSwitchActive: false,
    });
    prisma.riskState.upsert.mockResolvedValue({ id: 'rs1' });

    await service.refreshRiskState('acc1', 8510);

    const upsert = prisma.riskState.upsert.mock.calls[0][0];
    expect(upsert.update.killSwitchActive).toBeUndefined();
    expect(upsert.update.drawdownPct.toFixed(4)).toBe('14.9000');
    expect(prisma.riskIncident.create).not.toHaveBeenCalled();
  });

  it('never auto-resets an active Kill-Switch on recovery', async () => {
    const { service, prisma } = makeService();
    prisma.riskState.findUnique.mockResolvedValue({
      id: 'rs1',
      exchangeAccountId: 'acc1',
      peakBalance: dec(10000),
      killSwitchActive: true,
    });
    prisma.riskState.upsert.mockResolvedValue({ id: 'rs1' });

    await service.refreshRiskState('acc1', 12000);

    const upsert = prisma.riskState.upsert.mock.calls[0][0];
    expect(upsert.update.killSwitchActive).toBeUndefined();
    expect(upsert.update.peakBalance.toFixed(8)).toBe('12000.00000000');
    expect(prisma.riskIncident.create).not.toHaveBeenCalled();
  });

  it('creates the initial RiskState from the first balance', async () => {
    const { service, prisma } = makeService();
    prisma.riskState.findUnique.mockResolvedValue(null);
    prisma.riskState.upsert.mockResolvedValue({ id: 'rs1' });

    await service.refreshRiskState('acc1', 5000);

    const upsert = prisma.riskState.upsert.mock.calls[0][0];
    expect(upsert.create.exchangeAccountId).toBe('acc1');
    expect(upsert.create.peakBalance.toFixed(8)).toBe('5000.00000000');
    expect(upsert.create.killSwitchActive).toBe(false);
  });
});
