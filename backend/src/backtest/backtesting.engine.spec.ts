import type { PrismaService } from '../database/prisma.service.js';
import { RiskGuardService } from '../risk/risk-guard.service.js';
import { CandleLike } from '../agents/technical.js';
import type { BinanceConnector } from '../broker/binance.connector.js';
import { BacktestingEngine, DEFAULT_PARAMS, runBacktest, shouldBlockDay } from './backtesting.engine.js';

const riskGuard = new RiskGuardService({} as unknown as PrismaService);

function trendCandles(count: number, step: number): CandleLike[] {
  const candles: CandleLike[] = [];
  let price = 100;
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = open + step;
    candles.push({
      open,
      high: Math.max(open, close) + 0.5,
      low: Math.min(open, close) - 0.5,
      close,
      volume: 1,
      openTime: i * 3_600_000,
    });
    price = close;
  }
  return candles;
}

function trendThenCrash(): CandleLike[] {
  const candles = trendCandles(55, 1);
  const last = candles[candles.length - 1].close; // 155
  candles.push({
    open: last,
    high: last + 0.1,
    low: last - 11,
    close: last - 10,
    volume: 1,
    openTime: candles.length * 3_600_000,
  });
  return candles;
}

function breakevenScenario(): CandleLike[] {
  const candles = trendCandles(55, 1); // closes 101..155, entry at close 151
  const add = (close: number) => {
    const prev = candles[candles.length - 1];
    const open = prev.close;
    candles.push({
      open,
      high: Math.max(open, close) + 0.5,
      low: Math.min(open, close) - 0.5,
      close,
      volume: 1,
      openTime: candles.length * 3_600_000,
    });
  };
  add(156);
  add(157);
  add(158); // +1.5R reached → stop moves to entry + 0.2%
  for (const c of [157, 156, 155, 154, 153, 152, 151]) add(c);
  return candles;
}

function flatCandles(count: number): CandleLike[] {
  return Array.from({ length: count }, (_, i) => ({
    open: 100,
    high: 100,
    low: 100,
    close: 100,
    volume: 1,
    openTime: i * 3_600_000,
  }));
}

describe('runBacktest', () => {
  it('produces winning trades on a rising trend', () => {
    const { trades, metrics } = runBacktest(trendCandles(80, 1), DEFAULT_PARAMS, 1000, riskGuard);

    expect(metrics.tradeCount).toBeGreaterThan(0);
    expect(metrics.winRate).toBe(1);
    expect(metrics.netProfit).toBeGreaterThan(0);
    expect(metrics.finalBalance).toBeGreaterThan(1000);
    expect(metrics.maxDrawdownPct).toBe(0);
    expect(trades.every((t) => t.pnl > 0)).toBe(true);
  });

  it('caps a LONG take-profit at +6% from the entry', () => {
    const candles = trendCandles(55, 1);
    const prev = candles[candles.length - 1].close; // 155
    candles.push({
      open: prev,
      high: prev * 1.3,
      low: prev,
      close: prev * 1.2,
      volume: 1,
      openTime: candles.length * 3_600_000,
    });

    const { trades } = runBacktest(candles, { ...DEFAULT_PARAMS, stopAtr: 1.5 }, 1000, riskGuard);

    const longs = trades.filter((t) => t.side === 'LONG');
    expect(longs.length).toBeGreaterThan(0);
    for (const trade of longs) {
      expect(trade.exit).toBeLessThanOrEqual(trade.entry * 1.06 + 1e-6);
    }
  });

  it('closes a trade at its stopLoss and records drawdown on a reversal', () => {
    const { trades, metrics } = runBacktest(trendThenCrash(), { ...DEFAULT_PARAMS, stopAtr: 1.5 }, 1000, riskGuard);

    const stopped = trades.filter((t) => t.pnl < 0);
    expect(stopped.length).toBeGreaterThan(0);
    expect(metrics.netProfit).toBeLessThan(0);
    expect(metrics.maxDrawdownPct).toBeGreaterThan(0);
  });

  it('applies the 1-2% corridor and skips over-sized risk', () => {
    const { metrics } = runBacktest(
      trendCandles(80, 1),
      { ...DEFAULT_PARAMS, riskPct: 5 },
      1000,
      riskGuard,
    );
    expect(metrics.tradeCount).toBe(0);
    expect(metrics.finalBalance).toBe(1000);
  });

  it('deducts round-trip fees and slippage from a stop-out', () => {
    const { trades } = runBacktest(trendThenCrash(), { ...DEFAULT_PARAMS, stopAtr: 1.5 }, 1000, riskGuard);
    const stopped = trades.find((t) => t.pnl < 0)!;
    // the raw 1% risk burn is -10 USDT; fees and slippage make the real loss worse
    expect(stopped.pnl).toBeLessThan(-10);
  });

  it('skips entries when R:R is below 2.5', () => {
    const { metrics } = runBacktest(
      trendCandles(80, 1),
      { ...DEFAULT_PARAMS, takeAtr: 3 },
      1000,
      riskGuard,
    );
    expect(metrics.tradeCount).toBe(0);
  });

  it('does not trade a flat market (ADX below 22)', () => {
    const { metrics } = runBacktest(flatCandles(80), DEFAULT_PARAMS, 1000, riskGuard);
    expect(metrics.tradeCount).toBe(0);
    expect(metrics.finalBalance).toBe(1000);
  });

  it('respects the minAdx parameter', () => {
    const { metrics } = runBacktest(
      trendCandles(80, 1),
      { ...DEFAULT_PARAMS, minAdx: 101 },
      1000,
      riskGuard,
    );
    expect(metrics.tradeCount).toBe(0);
  });

  it('moves the stop to breakeven at +1.5R and survives the reversal', () => {
    const { trades } = runBacktest(breakevenScenario(), { ...DEFAULT_PARAMS, stopAtr: 1.5 }, 1000, riskGuard);
    expect(trades).toHaveLength(1);
    // breakeven exit is near entry (≈ 0 after fees); without it the same reversal loses ≈ -10
    expect(trades[0].pnl).toBeGreaterThan(-1);
  });

  it('computes profitFactor from wins and losses', () => {
    const { metrics } = runBacktest(trendThenCrash(), DEFAULT_PARAMS, 1000, riskGuard);
    expect(metrics.profitFactor).toBe(0);
  });
});

describe('shouldBlockDay (daily loss limit)', () => {
  it('blocks the day at a 3.5% loss', () => {
    expect(shouldBlockDay(-35, 1000)).toBe(true);
    expect(shouldBlockDay(-36, 1000)).toBe(true);
  });

  it('does not block below the threshold', () => {
    expect(shouldBlockDay(-34, 1000)).toBe(false);
    expect(shouldBlockDay(10, 1000)).toBe(false);
  });
});

describe('BacktestingEngine.run(params)', () => {
  it('fetches candles, runs and saves a BacktestRun with defaults', async () => {
    const prisma = { backtestRun: { create: vi.fn().mockResolvedValue({}) } };
    const broker = { getCandles: vi.fn().mockResolvedValue(trendCandles(80, 1)) };
    const engine = new BacktestingEngine(
      prisma as unknown as PrismaService,
      riskGuard,
      broker as unknown as BinanceConnector,
    );

    const metrics = await engine.run({ symbol: 'BTCUSDT', interval: '1h' });

    expect(broker.getCandles).toHaveBeenCalledWith('BTCUSDT', '1h', 1000);
    expect(metrics.tradeCount).toBeGreaterThan(0);

    const saved = prisma.backtestRun.create.mock.calls[0][0].data;
    expect(saved.symbol).toBe('BTCUSDT');
    expect(saved.strategyId).toBeNull();
    expect(saved.parametersSnapshot).toHaveProperty('minAdx', 22);
    expect(saved.parametersSnapshot).toHaveProperty('stopAtr', 1.5);
    expect(saved.parametersSnapshot).toHaveProperty('takeAtr', 4);
  });
});
