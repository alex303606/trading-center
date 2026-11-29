import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service.js';
import { RiskGuardService } from '../risk/risk-guard.service.js';
import { CandleLike, computeAtr, computeEma } from '../agents/technical.js';

export interface StrategyParams {
  emaFast: number;
  emaSlow: number;
  stopAtr: number;
  takeAtr: number;
  riskPct: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  emaFast: 20,
  emaSlow: 50,
  stopAtr: 2,
  takeAtr: 3,
  riskPct: 1,
};

export function parseParams(raw: unknown): StrategyParams {
  const p = (raw ?? {}) as Record<string, unknown>;
  const num = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return {
    emaFast: num(p.emaFast, DEFAULT_PARAMS.emaFast),
    emaSlow: num(p.emaSlow, DEFAULT_PARAMS.emaSlow),
    stopAtr: num(p.stopAtr, DEFAULT_PARAMS.stopAtr),
    takeAtr: num(p.takeAtr, DEFAULT_PARAMS.takeAtr),
    riskPct: num(p.riskPct, DEFAULT_PARAMS.riskPct),
  };
}

export interface BacktestTrade {
  side: 'LONG' | 'SHORT';
  entry: number;
  exit: number;
  pnl: number;
  pnlPct: number;
}

export interface BacktestMetrics {
  tradeCount: number;
  winRate: number;
  profitFactor: number;
  maxDrawdownPct: number;
  netProfit: number;
  finalBalance: number;
}

interface OpenPosition {
  side: 'LONG' | 'SHORT';
  entry: number;
  stop: number;
  take: number;
  qty: number;
}

// shortcut: recomputes EMA/ATR from scratch per candle (O(n²)) — switch to rolling series for large histories.
export function runBacktest(
  candles: CandleLike[],
  params: StrategyParams,
  initialBalance: number,
  riskGuard: RiskGuardService,
): { trades: BacktestTrade[]; metrics: BacktestMetrics } {
  const trades: BacktestTrade[] = [];
  let balance = initialBalance;
  let peak = initialBalance;
  let maxDrawdownPct = 0;
  let open: OpenPosition | null = null;

  const closes = candles.map((c) => c.close);
  const startIndex = Math.max(params.emaFast, params.emaSlow);

  const realize = (pnl: number) => {
    balance += pnl;
    const drawdown = riskGuard.evaluateDrawdown(balance, peak);
    peak = drawdown.peakBalance.toNumber();
    maxDrawdownPct = Math.max(maxDrawdownPct, drawdown.drawdownPct.toNumber());
  };

  for (let i = startIndex; i < candles.length; i++) {
    const candle = candles[i];

    if (open) {
      let exit: number | null = null;
      if (open.side === 'LONG') {
        if (candle.low <= open.stop) exit = open.stop;
        else if (candle.high >= open.take) exit = open.take;
      } else {
        if (candle.high >= open.stop) exit = open.stop;
        else if (candle.low <= open.take) exit = open.take;
      }
      if (exit !== null) {
        const pnl = open.side === 'LONG' ? (exit - open.entry) * open.qty : (open.entry - exit) * open.qty;
        trades.push({ side: open.side, entry: open.entry, exit, pnl, pnlPct: (pnl / balance) * 100 });
        realize(pnl);
        open = null;
      }
    }

    if (riskGuard.evaluateDrawdown(balance, peak).killSwitch) {
      if (open) {
        const pnl = open.side === 'LONG' ? (candle.close - open.entry) * open.qty : (open.entry - candle.close) * open.qty;
        trades.push({ side: open.side, entry: open.entry, exit: candle.close, pnl, pnlPct: (pnl / balance) * 100 });
        realize(pnl);
        open = null;
      }
      break;
    }

    if (!open) {
      const emaFast = computeEma(closes.slice(0, i + 1), params.emaFast);
      const emaSlow = computeEma(closes.slice(0, i + 1), params.emaSlow);
      const side: 'LONG' | 'SHORT' | null =
        emaFast > emaSlow ? 'LONG' : emaFast < emaSlow ? 'SHORT' : null;

      if (side) {
        const atr = computeAtr(candles.slice(0, i + 1), 14);
        if (atr > 0) {
          const entry = candle.close;
          const stop = side === 'LONG' ? entry - params.stopAtr * atr : entry + params.stopAtr * atr;
          const take = side === 'LONG' ? entry + params.takeAtr * atr : entry - params.takeAtr * atr;
          const perUnit = Math.abs(entry - stop);
          const qty = (balance * (params.riskPct / 100)) / perUnit;
          const riskPctActual = (perUnit * qty * 100) / balance;
          if (riskGuard.isRiskInCorridor(riskPctActual)) {
            open = { side, entry, stop, take, qty };
          }
        }
      }
    }
  }

  if (open && closes.length > 0) {
    const lastClose = closes[closes.length - 1];
    const pnl = open.side === 'LONG' ? (lastClose - open.entry) * open.qty : (open.entry - lastClose) * open.qty;
    trades.push({ side: open.side, entry: open.entry, exit: lastClose, pnl, pnlPct: (pnl / balance) * 100 });
    realize(pnl);
  }

  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossProfit = wins.reduce((sum, t) => sum + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, t) => sum + t.pnl, 0));

  const metrics: BacktestMetrics = {
    tradeCount: trades.length,
    winRate: trades.length > 0 ? wins.length / trades.length : 0,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : trades.length > 0 ? grossProfit : 0,
    maxDrawdownPct,
    netProfit: balance - initialBalance,
    finalBalance: balance,
  };

  return { trades, metrics };
}

@Injectable()
export class BacktestingEngine {
  constructor(
    private readonly prisma: PrismaService,
    private readonly riskGuard: RiskGuardService,
  ) {}

  async run(
    strategyId: string,
    candles: CandleLike[],
    initialBalance: number,
    interval = '1h',
  ): Promise<BacktestMetrics> {
    const strategy = await this.prisma.strategy.findUniqueOrThrow({ where: { id: strategyId } });
    const params = parseParams(strategy.parameters);
    const { metrics } = runBacktest(candles, params, initialBalance, this.riskGuard);

    const firstOpenTime = candles[0]?.openTime;
    const lastOpenTime = candles[candles.length - 1]?.openTime;
    const startDate = firstOpenTime != null ? new Date(firstOpenTime) : new Date();
    const endDate = lastOpenTime != null ? new Date(lastOpenTime) : startDate;

    await this.prisma.backtestRun.create({
      data: {
        strategyId,
        symbol: strategy.symbol ?? 'UNKNOWN',
        interval,
        startDate,
        endDate,
        initialBalance,
        finalBalance: metrics.finalBalance,
        totalReturnPct: initialBalance > 0 ? (metrics.netProfit / initialBalance) * 100 : 0,
        maxDrawdownPct: metrics.maxDrawdownPct,
        winRate: metrics.winRate,
        tradeCount: metrics.tradeCount,
        status: 'COMPLETED',
        parametersSnapshot: params as unknown as Prisma.InputJsonValue,
        results: {
          netProfit: metrics.netProfit,
          profitFactor: metrics.profitFactor,
        } as Prisma.InputJsonValue,
      },
    });
    return metrics;
  }
}
