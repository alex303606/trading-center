import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BinanceConnector } from '../broker/binance.connector.js';
import { PrismaService } from '../database/prisma.service.js';
import { breakevenStop, RiskGuardService } from '../risk/risk-guard.service.js';
import { adxSeries, atrSeries, CandleLike, emaSeries, rsiSeries } from '../agents/technical.js';
import { MAX_TAKE_PROFIT_PCT, RSI_OVERBOUGHT } from '../agents/quant-analyst.agent.js';

const FEE_PER_SIDE = 0.001; // 0.1% taker fee per side
const SLIPPAGE = 0.0005; // 0.05% slippage
const DAILY_LOSS_PCT = 3.5;
const RR_MIN = 2.5;
const ROUND_TRIP_FEE = 0.002; // 0.2% for the R:R check

export interface StrategyParams {
  emaFast: number;
  emaSlow: number;
  stopAtr: number;
  takeAtr: number;
  minAdx: number;
  riskPct: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  emaFast: 20,
  emaSlow: 50,
  stopAtr: 2,
  takeAtr: 6,
  minAdx: 22,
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
    minAdx: num(p.minAdx, DEFAULT_PARAMS.minAdx),
    riskPct: num(p.riskPct, DEFAULT_PARAMS.riskPct),
  };
}

export interface BacktestParams {
  symbol: string;
  interval?: string;
  fastEma?: number;
  slowEma?: number;
  atrStopMultiplier?: number;
  atrTakeMultiplier?: number;
  minAdx?: number;
  initialBalance?: number;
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

function dayOf(openTime?: number): string {
  return new Date(openTime ?? 0).toISOString().slice(0, 10);
}

export function shouldBlockDay(dayPnl: number, dayStartBalance: number): boolean {
  return dayStartBalance > 0 && dayPnl <= -dayStartBalance * (DAILY_LOSS_PCT / 100);
}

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
  const emaFast = emaSeries(closes, params.emaFast);
  const emaSlow = emaSeries(closes, params.emaSlow);
  const atr = atrSeries(candles, 14);
  const adx = adxSeries(candles, 14);
  const rsi = rsiSeries(closes, 14);
  const startIndex = Math.max(params.emaFast, params.emaSlow, 15);

  let currentDay = dayOf(candles[0]?.openTime);
  let dayStartBalance = initialBalance;
  let dayPnl = 0;
  let dayBlocked = false;

  const realize = (pnl: number) => {
    balance += pnl;
    dayPnl += pnl;
    if (shouldBlockDay(dayPnl, dayStartBalance)) dayBlocked = true;
    const drawdown = riskGuard.evaluateDrawdown(balance, peak);
    peak = drawdown.peakBalance.toNumber();
    maxDrawdownPct = Math.max(maxDrawdownPct, drawdown.drawdownPct.toNumber());
  };

  const closeAt = (position: OpenPosition, price: number) => {
    const exit = position.side === 'LONG' ? price * (1 - SLIPPAGE) : price * (1 + SLIPPAGE);
    const gross = position.side === 'LONG'
      ? (exit - position.entry) * position.qty
      : (position.entry - exit) * position.qty;
    const feeIn = position.entry * position.qty * FEE_PER_SIDE;
    const feeOut = exit * position.qty * FEE_PER_SIDE;
    const pnl = gross - feeIn - feeOut;
    trades.push({ side: position.side, entry: position.entry, exit, pnl, pnlPct: (pnl / balance) * 100 });
    realize(pnl);
  };

  for (let i = startIndex; i < candles.length; i++) {
    const candle = candles[i];
    const day = dayOf(candle.openTime);
    let closedThisBar = false;
    if (day !== currentDay) {
      currentDay = day;
      dayStartBalance = balance;
      dayPnl = 0;
      dayBlocked = false;
    }

    if (open) {
      const breakeven = breakevenStop(open.side, open.entry, open.stop, candle.close);
      if (breakeven) open.stop = breakeven.toNumber();

      let exit: number | null = null;
      if (open.side === 'LONG') {
        if (candle.low <= open.stop) exit = open.stop;
        else if (candle.high >= open.take) exit = open.take;
      } else {
        if (candle.high >= open.stop) exit = open.stop;
        else if (candle.low <= open.take) exit = open.take;
      }
      if (exit !== null) {
        closeAt(open, exit);
        open = null;
        closedThisBar = true;
      }
    }

    if (riskGuard.evaluateDrawdown(balance, peak).killSwitch) {
      if (open) {
        closeAt(open, candle.close);
        open = null;
        closedThisBar = true;
      }
      break;
    }

    if (!open && !closedThisBar && !dayBlocked) {
      const side: 'LONG' | 'SHORT' | null =
        emaFast[i] > emaSlow[i] ? 'LONG' : emaFast[i] < emaSlow[i] ? 'SHORT' : null;

      if (side && adx[i] > params.minAdx && atr[i] > 0 && rsi[i] <= RSI_OVERBOUGHT) {
        const entry = side === 'LONG' ? candle.close * (1 + SLIPPAGE) : candle.close * (1 - SLIPPAGE);
        const stop = side === 'LONG' ? entry - params.stopAtr * atr[i] : entry + params.stopAtr * atr[i];
        const rawTake = side === 'LONG' ? entry + params.takeAtr * atr[i] : entry - params.takeAtr * atr[i];
        // Match the live bot: a spot LONG target never exceeds +6% from the entry.
        const take = side === 'LONG' ? Math.min(rawTake, entry * (1 + MAX_TAKE_PROFIT_PCT)) : rawTake;
        const risk = Math.abs(entry - stop);
        const netReward = Math.abs(take - entry) - entry * ROUND_TRIP_FEE;
        if (risk > 0 && netReward / risk >= RR_MIN) {
          const qty = (balance * (params.riskPct / 100)) / risk;
          const riskPctActual = (risk * qty * 100) / balance;
          if (riskGuard.isRiskInCorridor(riskPctActual)) {
            open = { side, entry, stop, take, qty };
          }
        }
      }
    }
  }

  if (open && candles.length > 0) {
    const last = candles[candles.length - 1];
    closeAt(open, last.close);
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
    private readonly broker: BinanceConnector,
  ) {}

  async run(params: BacktestParams): Promise<BacktestMetrics> {
    const symbol = params.symbol;
    if (!symbol) {
      throw new BadRequestException('Не указана торговая пара (symbol)');
    }
    const interval = params.interval ?? '1h';
    const initialBalance = params.initialBalance ?? 10_000;
    const strategyParams: StrategyParams = {
      emaFast: params.fastEma ?? 20,
      emaSlow: params.slowEma ?? 50,
      stopAtr: params.atrStopMultiplier ?? 1.5,
      takeAtr: params.atrTakeMultiplier ?? 4,
      minAdx: params.minAdx ?? 22,
      riskPct: 1,
    };

    let candles: CandleLike[];
    try {
      candles = await this.broker.getCandles(symbol, interval, 1000);
    } catch (error) {
      throw new BadGatewayException(
        `Не удалось загрузить исторические свечи ${symbol} ${interval}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (candles.length === 0) {
      throw new BadRequestException(`Нет исторических свечей для ${symbol} ${interval}`);
    }

    const { metrics } = runBacktest(candles, strategyParams, initialBalance, this.riskGuard);

    const firstOpenTime = candles[0]?.openTime;
    const lastOpenTime = candles[candles.length - 1]?.openTime;
    const startDate = firstOpenTime != null ? new Date(firstOpenTime) : new Date();
    const endDate = lastOpenTime != null ? new Date(lastOpenTime) : startDate;

    await this.prisma.backtestRun.create({
      data: {
        strategyId: null,
        symbol,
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
        parametersSnapshot: strategyParams as unknown as Prisma.InputJsonValue,
        results: {
          netProfit: metrics.netProfit,
          profitFactor: metrics.profitFactor,
        } as Prisma.InputJsonValue,
      },
    });
    return metrics;
  }
}
