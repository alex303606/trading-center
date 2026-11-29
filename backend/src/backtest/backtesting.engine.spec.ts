import type { PrismaService } from '../database/prisma.service.js';
import { RiskGuardService } from '../risk/risk-guard.service.js';
import { CandleLike } from '../agents/technical.js';
import { DEFAULT_PARAMS, runBacktest } from './backtesting.engine.js';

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

  it('closes a trade at its stopLoss and records drawdown on a reversal', () => {
    const { trades, metrics } = runBacktest(trendThenCrash(), DEFAULT_PARAMS, 1000, riskGuard);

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

  it('computes profitFactor from wins and losses', () => {
    // crash at the very end yields a single losing trade; profitFactor must be 0 with no wins.
    const { metrics } = runBacktest(trendThenCrash(), DEFAULT_PARAMS, 1000, riskGuard);
    expect(metrics.profitFactor).toBe(0);
  });
});

describe('runBacktest drawdown math', () => {
  it('tracks max drawdown from the equity peak', () => {
    const candles = trendThenCrash();
    const { metrics } = runBacktest(candles, DEFAULT_PARAMS, 1000, riskGuard);
    // the only trade is a stop-out at ~1% of balance, so drawdown must stay well under the 15% kill-switch.
    expect(metrics.maxDrawdownPct).toBeGreaterThan(0);
    expect(metrics.maxDrawdownPct).toBeLessThan(15);
  });
});
