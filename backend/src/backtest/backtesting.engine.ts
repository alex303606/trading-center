import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BinanceConnector } from '../broker/binance.connector.js';
import { PrismaService } from '../database/prisma.service.js';
import { breakevenStop, RiskGuardService } from '../risk/risk-guard.service.js';
import { adxSeries, atrSeries, bollingerBands, CandleLike, emaSeries, rsiSeries } from '../agents/technical.js';
import { ADX_RANGE_MAX, isFallingKnife, MAX_TAKE_PROFIT_PCT, RSI_OVERBOUGHT, RSI_RANGE_OVERSOLD } from '../agents/quant-analyst.agent.js';

const FEE_PER_SIDE = 0.001; // 0.1% taker fee per side
const SLIPPAGE = 0.0005; // 0.05% slippage per side
const TOTAL_COST_PER_ROUND = 0.003; // 0.2% fees + 0.1% slippage = 0.3% round-trip buffer
const DAILY_LOSS_PCT = 3.5;
const RR_MIN = 2.5;
const OOS_SPLIT = 0.7; // first 70% in-sample, last 30% out-of-sample
const OOS_MIN_PROFIT_FACTOR = 1.2;
const CANDLE_TARGET = 1000;
const INTERVAL_MS: Record<string, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
};

function intervalMs(interval: string): number {
  return INTERVAL_MS[interval] ?? 3_600_000;
}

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

export interface SplitMetrics {
  tradeCount: number;
  winRate: number;
  profitFactor: number;
  maxDrawdownPct: number;
  netProfit: number;
  sharpeRatio: number;
  expectancy: number;
}

export interface BacktestMetrics extends SplitMetrics {
  finalBalance: number;
  inSample: SplitMetrics;
  outOfSample: SplitMetrics;
  passedOutOfSample: boolean;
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

/** RANGE mean-reversion trigger: sideways market, oversold, price at the lower Bollinger band. */
export function shouldEnterRange(adx: number, rsi: number, close: number, lowerBand: number): boolean {
  return (
    adx < ADX_RANGE_MAX &&
    rsi <= RSI_RANGE_OVERSOLD &&
    lowerBand > 0 &&
    close <= lowerBand * 1.02
  );
}

interface CoreResult {
  trades: BacktestTrade[];
  finalBalance: number;
  maxDrawdownPct: number;
}

function runBacktestCore(
  candles: CandleLike[],
  params: StrategyParams,
  initialBalance: number,
  riskGuard: RiskGuardService,
): CoreResult {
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
  const bb = bollingerBands(closes, 20, 2);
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
      let entered = false;

      // RANGE: mean-reversion LONG on an oversold bounce off the lower Bollinger band.
      if (shouldEnterRange(adx[i], rsi[i], candle.close, bb.lower[i]) && atr[i] > 0) {
        const close24hAgo = i >= 24 ? closes[i - 24] : null;
        if (!isFallingKnife(candle.close, close24hAgo, candle.open)) {
          const entry = candle.close * (1 + SLIPPAGE);
          const stop = entry - params.stopAtr * atr[i];
          const target = Math.min(bb.middle[i], entry * (1 + MAX_TAKE_PROFIT_PCT));
          const risk = entry - stop;
          const netReward = target - entry - entry * TOTAL_COST_PER_ROUND;
          if (risk > 0 && target > entry && netReward / risk >= RR_MIN) {
            const qty = (balance * (params.riskPct / 100)) / risk;
            const riskPctActual = (risk * qty * 100) / balance;
            if (riskGuard.isRiskInCorridor(riskPctActual)) {
              open = { side: 'LONG', entry, stop, take: target, qty };
              entered = true;
            }
          }
        }
      }

      // TREND: momentum entry on an EMA cross.
      if (!entered) {
        const side: 'LONG' | 'SHORT' | null =
          emaFast[i] > emaSlow[i] ? 'LONG' : emaFast[i] < emaSlow[i] ? 'SHORT' : null;

        if (side && adx[i] > params.minAdx && atr[i] > 0 && rsi[i] <= RSI_OVERBOUGHT) {
          const entry = side === 'LONG' ? candle.close * (1 + SLIPPAGE) : candle.close * (1 - SLIPPAGE);
          const stop = side === 'LONG' ? entry - params.stopAtr * atr[i] : entry + params.stopAtr * atr[i];
          const rawTake = side === 'LONG' ? entry + params.takeAtr * atr[i] : entry - params.takeAtr * atr[i];
          // Match the live bot: a spot LONG target never exceeds +6% from the entry.
          const take = side === 'LONG' ? Math.min(rawTake, entry * (1 + MAX_TAKE_PROFIT_PCT)) : rawTake;
          const risk = Math.abs(entry - stop);
          const netReward = Math.abs(take - entry) - entry * TOTAL_COST_PER_ROUND;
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
  }

  if (open && candles.length > 0) {
    const last = candles[candles.length - 1];
    closeAt(open, last.close);
  }

  return { trades, finalBalance: balance, maxDrawdownPct };
}

export function computeMetrics(
  trades: BacktestTrade[],
  finalBalance: number,
  initialBalance: number,
  maxDrawdownPct: number,
): SplitMetrics {
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossProfit = wins.reduce((sum, t) => sum + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, t) => sum + t.pnl, 0));
  const tradeCount = trades.length;
  const netProfit = finalBalance - initialBalance;
  const winRate = tradeCount > 0 ? wins.length / tradeCount : 0;
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : tradeCount > 0 ? grossProfit : 0;
  const expectancy = tradeCount > 0 ? netProfit / tradeCount : 0;

  let sharpeRatio = 0;
  if (tradeCount > 1) {
    const mean = netProfit / tradeCount;
    const variance = trades.reduce((sum, t) => sum + (t.pnl - mean) ** 2, 0) / tradeCount;
    const std = Math.sqrt(variance);
    sharpeRatio = std > 0 ? (mean / std) * Math.sqrt(tradeCount) : 0;
  }

  return { tradeCount, winRate, profitFactor, maxDrawdownPct, netProfit, sharpeRatio, expectancy };
}


export function runBacktest(
  candles: CandleLike[],
  params: StrategyParams,
  initialBalance: number,
  riskGuard: RiskGuardService,
): { trades: BacktestTrade[]; metrics: BacktestMetrics } {
  const full = runBacktestCore(candles, params, initialBalance, riskGuard);
  const metrics = computeMetrics(full.trades, full.finalBalance, initialBalance, full.maxDrawdownPct);

  const splitIndex = Math.floor(candles.length * OOS_SPLIT);
  const inSample = runBacktestCore(candles.slice(0, splitIndex), params, initialBalance, riskGuard);
  const outSample = runBacktestCore(candles.slice(splitIndex), params, initialBalance, riskGuard);
  const inSampleMetrics = computeMetrics(inSample.trades, inSample.finalBalance, initialBalance, inSample.maxDrawdownPct);
  const outSampleMetrics = computeMetrics(outSample.trades, outSample.finalBalance, initialBalance, outSample.maxDrawdownPct);

  const passedOutOfSample =
    outSampleMetrics.profitFactor >= OOS_MIN_PROFIT_FACTOR && outSampleMetrics.expectancy > 0;

  return {
    trades: full.trades,
    metrics: {
      ...metrics,
      finalBalance: full.finalBalance,
      inSample: inSampleMetrics,
      outOfSample: outSampleMetrics,
      passedOutOfSample,
    },
  };
}

@Injectable()
export class BacktestingEngine {
  constructor(
    private readonly prisma: PrismaService,
    private readonly riskGuard: RiskGuardService,
    private readonly broker: BinanceConnector,
  ) {}

  // Load candles from the DB cache, or backfill the last 1000 klines when it is short/stale.
  private async loadCandles(symbol: string, interval: string): Promise<CandleLike[]> {
    const existing = await this.prisma.candle.findMany({
      where: { symbol, interval },
      orderBy: { openTime: 'asc' },
      take: CANDLE_TARGET,
    });
    const last = existing[existing.length - 1];
    const fresh =
      existing.length >= CANDLE_TARGET &&
      last != null &&
      Date.now() - last.openTime.getTime() < intervalMs(interval) * 2;

    if (fresh) {
      return existing.map((c) => ({
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        openTime: c.openTime.getTime(),
      }));
    }

    const candles = await this.broker.getCandles(symbol, interval, CANDLE_TARGET);
    try {
      await this.prisma.candle.createMany({
        data: candles.map((c) => ({
          symbol,
          interval,
          openTime: new Date(c.openTime),
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
          closeTime: new Date(c.closeTime),
        })),
        skipDuplicates: true,
      });
    } catch {
      // a cache write failure must not block the test
    }
    return candles;
  }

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
      candles = await this.loadCandles(symbol, interval);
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
          sharpeRatio: metrics.sharpeRatio,
          expectancy: metrics.expectancy,
          passedOutOfSample: metrics.passedOutOfSample,
          inSample: metrics.inSample,
          outOfSample: metrics.outOfSample,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    return metrics;
  }
}
