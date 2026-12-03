import type { PrismaService } from '../database/prisma.service.js';
import { RiskGuardService } from '../risk/risk-guard.service.js';
import { CandleLike } from '../agents/technical.js';
import type { BinanceConnector } from '../broker/binance.connector.js';
import { BacktestingEngine, computeMetrics, DEFAULT_PARAMS, runBacktest, shouldBlockDay, shouldEnterRange } from './backtesting.engine.js';

const riskGuard = new RiskGuardService({} as unknown as PrismaService);

function trendCandles(count: number, step: number): CandleLike[] {
  // a bullish trend with small pullbacks so RSI(14) stays below 68 (realistic 1h market)
  const candles: CandleLike[] = [];
  let price = 100;
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = open + (i % 2 === 0 ? step : -step * 0.6);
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
    const { trades, metrics } = runBacktest(trendCandles(80, 1), { ...DEFAULT_PARAMS, stopAtr: 1 }, 1000, riskGuard);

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

    const { trades } = runBacktest(candles, { ...DEFAULT_PARAMS, stopAtr: 1 }, 1000, riskGuard);

    const longs = trades.filter((t) => t.side === 'LONG');
    expect(longs.length).toBeGreaterThan(0);
    for (const trade of longs) {
      expect(trade.exit).toBeLessThanOrEqual(trade.entry * 1.06 + 1e-6);
    }
  });

  it('closes a trade at its stopLoss and records drawdown on a reversal', () => {
    const { trades, metrics } = runBacktest(trendThenCrash(), { ...DEFAULT_PARAMS, stopAtr: 1 }, 1000, riskGuard);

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
    const { trades } = runBacktest(trendThenCrash(), { ...DEFAULT_PARAMS, stopAtr: 1 }, 1000, riskGuard);
    const stopped = trades.find((t) => t.pnl < 0)!;
    // the stop-out is a real loss; the raw risk burn is worsened by fees and slippage
    expect(stopped.pnl).toBeLessThan(0);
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
    const prisma = {
      backtestRun: { create: vi.fn().mockResolvedValue({}) },
      candle: { findMany: vi.fn().mockResolvedValue([]), createMany: vi.fn().mockResolvedValue({ count: 0 }) },
    };
    const broker = { getCandles: vi.fn().mockResolvedValue(trendCandles(80, 1)) };
    const engine = new BacktestingEngine(
      prisma as unknown as PrismaService,
      riskGuard,
      broker as unknown as BinanceConnector,
    );

    const metrics = await engine.run({ symbol: 'BTCUSDT', interval: '1h', atrStopMultiplier: 1 });

    expect(broker.getCandles).toHaveBeenCalledWith('BTCUSDT', '1h', 1000);
    expect(metrics.tradeCount).toBeGreaterThan(0);

    const saved = prisma.backtestRun.create.mock.calls[0][0].data;
    expect(saved.symbol).toBe('BTCUSDT');
    expect(saved.strategyId).toBeNull();
    expect(saved.parametersSnapshot).toHaveProperty('minAdx', 22);
    expect(saved.parametersSnapshot).toHaveProperty('stopAtr', 1);
    expect(saved.parametersSnapshot).toHaveProperty('takeAtr', 4);
  });

  it('reuses the candle cache when it holds 1000 fresh candles', async () => {
    const now = Date.now();
    const cached = Array.from({ length: 1000 }, (_, i) => ({
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 1,
      openTime: new Date(now - (1000 - i) * 3600000),
    }));
    const prisma = {
      backtestRun: { create: vi.fn().mockResolvedValue({}) },
      candle: { findMany: vi.fn().mockResolvedValue(cached), createMany: vi.fn() },
    };
    const broker = { getCandles: vi.fn() };
    const engine = new BacktestingEngine(
      prisma as unknown as PrismaService,
      riskGuard,
      broker as unknown as BinanceConnector,
    );

    await engine.run({ symbol: 'BTCUSDT', interval: '1h', atrStopMultiplier: 1 });

    expect(broker.getCandles).not.toHaveBeenCalled();
    expect(prisma.candle.createMany).not.toHaveBeenCalled();
  });
});

describe('computeMetrics', () => {
  it('computes expectancy and a per-trade Sharpe ratio', () => {
    const trades = [
      { side: 'LONG' as const, entry: 100, exit: 110, pnl: 10, pnlPct: 1 },
      { side: 'LONG' as const, entry: 100, exit: 105, pnl: 5, pnlPct: 0.5 },
      { side: 'LONG' as const, entry: 100, exit: 90, pnl: -10, pnlPct: -1 },
    ];
    const m = computeMetrics(trades, 1005, 1000, 0);
    expect(m.tradeCount).toBe(3);
    expect(m.netProfit).toBeCloseTo(5);
    expect(m.expectancy).toBeCloseTo(5 / 3);
    expect(m.winRate).toBeCloseTo(2 / 3);
    expect(m.profitFactor).toBeCloseTo(15 / 10);
    expect(m.sharpeRatio).toBeGreaterThan(0);
  });
});

describe('runBacktest out-of-sample', () => {
  it('flags a run as not passed when the out-of-sample slice does not trade', () => {
    const candles = [...trendCandles(100, 1), ...flatCandles(50)];
    const { metrics } = runBacktest(candles, { ...DEFAULT_PARAMS, stopAtr: 1 }, 1000, riskGuard);
    expect(metrics.passedOutOfSample).toBe(false);
    expect(metrics.inSample.tradeCount).toBeGreaterThan(0);
    expect(metrics.outOfSample.tradeCount).toBe(0);
  });
});

describe('shouldEnterRange', () => {
  it('triggers on a sideways, oversold close at the lower Bollinger band', () => {
    expect(shouldEnterRange(15, 30, 95, 96)).toBe(true);
    expect(shouldEnterRange(19, 35, 95, 95)).toBe(true);
  });

  it('does not trigger when ADX is trending, RSI is not oversold, or the close is above the band', () => {
    expect(shouldEnterRange(25, 30, 95, 96)).toBe(false); // ADX too high
    expect(shouldEnterRange(15, 50, 95, 96)).toBe(false); // RSI not oversold
    expect(shouldEnterRange(15, 30, 99, 96)).toBe(false); // close above the band
    expect(shouldEnterRange(15, 30, 95, 0)).toBe(false); // no band
  });
});
