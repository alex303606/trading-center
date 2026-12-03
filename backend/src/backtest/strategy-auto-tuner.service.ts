import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma, StrategyStatus } from '@prisma/client';
import { LlmClient } from '../agents/llm.client.js';
import { BinanceConnector } from '../broker/binance.connector.js';
import { PrismaService } from '../database/prisma.service.js';
import { RiskGuardService } from '../risk/risk-guard.service.js';
import { DEFAULT_PARAMS, runBacktest, StrategyParams } from './backtesting.engine.js';

export interface TunableParams {
  adxTrendThreshold: number;
  adxRangeThreshold: number;
  rsiTrendMax: number;
  rsiRangeMax: number;
  tpAtrMultiplier: number;
  slAtrMultiplier: number;
}

const BOUNDS: Record<keyof TunableParams, { min: number; max: number; def: number }> = {
  adxTrendThreshold: { min: 20, max: 28, def: 22 },
  adxRangeThreshold: { min: 16, max: 22, def: 20 },
  rsiTrendMax: { min: 62, max: 72, def: 68 },
  rsiRangeMax: { min: 30, max: 38, def: 35 },
  tpAtrMultiplier: { min: 3.5, max: 5.0, def: 4.0 },
  slAtrMultiplier: { min: 1.3, max: 2.0, def: 1.5 },
};

export const DEFAULT_TUNABLE: TunableParams = {
  adxTrendThreshold: 22,
  adxRangeThreshold: 20,
  rsiTrendMax: 68,
  rsiRangeMax: 35,
  tpAtrMultiplier: 4.0,
  slAtrMultiplier: 1.5,
};

export function clampParams(raw: unknown): TunableParams {
  const r = (raw ?? {}) as Record<string, unknown>;
  const num = (v: unknown, key: keyof TunableParams): number => {
    const n = typeof v === 'number' && Number.isFinite(v) ? v : BOUNDS[key].def;
    return Math.min(BOUNDS[key].max, Math.max(BOUNDS[key].min, n));
  };
  return {
    adxTrendThreshold: num(r.adxTrendThreshold, 'adxTrendThreshold'),
    adxRangeThreshold: num(r.adxRangeThreshold, 'adxRangeThreshold'),
    rsiTrendMax: num(r.rsiTrendMax, 'rsiTrendMax'),
    rsiRangeMax: num(r.rsiRangeMax, 'rsiRangeMax'),
    tpAtrMultiplier: num(r.tpAtrMultiplier, 'tpAtrMultiplier'),
    slAtrMultiplier: num(r.slAtrMultiplier, 'slAtrMultiplier'),
  };
}

export function shouldTune(winRate: number, profitFactor: number): boolean {
  return winRate < 0.45 || profitFactor < 1.2;
}

export function acceptCandidate(
  candidate: { passedOutOfSample: boolean; outOfSample: { profitFactor: number; expectancy: number } },
  current: { outOfSample: { profitFactor: number } },
): boolean {
  return (
    candidate.passedOutOfSample &&
    candidate.outOfSample.profitFactor >= 1.3 &&
    candidate.outOfSample.expectancy > 0 &&
    candidate.outOfSample.profitFactor > current.outOfSample.profitFactor
  );
}

function toStrategyParams(p: TunableParams): StrategyParams {
  return {
    emaFast: DEFAULT_PARAMS.emaFast,
    emaSlow: DEFAULT_PARAMS.emaSlow,
    stopAtr: p.slAtrMultiplier,
    takeAtr: p.tpAtrMultiplier,
    minAdx: p.adxTrendThreshold,
    riskPct: DEFAULT_PARAMS.riskPct,
  };
}

@Injectable()
export class StrategyAutoTunerService {
  private readonly logger = new Logger(StrategyAutoTunerService.name);
  private readonly model = process.env.AI_PRO_MODEL ?? '';

  constructor(
    private readonly prisma: PrismaService,
    private readonly broker: BinanceConnector,
    private readonly riskGuard: RiskGuardService,
    @Optional() private readonly llm?: LlmClient,
  ) {}

  @Cron('15 0 * * *')
  async nightlyTune(): Promise<void> {
    try {
      const account = await this.prisma.exchangeAccount.findFirst({ where: { isActive: true } });
      if (!account) return;

      const since = new Date(Date.now() - 7 * 24 * 3600 * 1000);
      const trades = await this.prisma.trade.findMany({
        where: { exchangeAccountId: account.id, closedAt: { gte: since } },
      });
      const winners = trades.filter((t) => Number(t.netProfit) > 0);
      const winRate = trades.length > 0 ? winners.length / trades.length : 0;
      const grossProfit = winners.reduce((sum, t) => sum + Number(t.netProfit), 0);
      const grossLoss = Math.abs(
        trades.filter((t) => Number(t.netProfit) <= 0).reduce((sum, t) => sum + Number(t.netProfit), 0),
      );
      const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : trades.length > 0 ? grossProfit : 0;
      if (!shouldTune(winRate, profitFactor)) return;

      const current = await this.loadActiveParams();
      const candidate = this.llm ? clampParams(await this.propose(winRate, profitFactor)) : current;
      if (JSON.stringify(candidate) === JSON.stringify(current)) return;

      const candles = await this.broker.getCandles('BTCUSDT', '1h', 1000);
      const currentMetrics = runBacktest(candles, toStrategyParams(current), 10_000, this.riskGuard).metrics;
      const candidateMetrics = runBacktest(candles, toStrategyParams(candidate), 10_000, this.riskGuard).metrics;

      if (acceptCandidate(candidateMetrics, currentMetrics)) {
        await this.saveActiveParams(candidate);
        this.logger.log('Strategy auto-tuned: candidate passed the out-of-sample exam and beat the current params');
      } else {
        this.logger.log('Strategy auto-tune candidate rejected: did not pass the out-of-sample exam');
      }
    } catch (error) {
      this.logger.warn(`Strategy auto-tune failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async propose(winRate: number, profitFactor: number): Promise<unknown> {
    const raw = await this.llm!.completeJson<unknown>(this.model, [
      {
        role: 'system',
        content:
          'You are a strategy auto-tuner. Propose updated parameters within strict safe bounds to improve a losing strategy. ' +
          'Respond with JSON only: ' +
          '{"adxTrendThreshold":20..28,"adxRangeThreshold":16..22,"rsiTrendMax":62..72,"rsiRangeMax":30..38,"tpAtrMultiplier":3.5..5.0,"slAtrMultiplier":1.3..2.0}.',
      },
      {
        role: 'user',
        content: JSON.stringify({ winRate, profitFactor, bounds: BOUNDS }),
      },
    ]);
    return raw;
  }

  private async loadActiveParams(): Promise<TunableParams> {
    const strategy = await this.prisma.strategy.findFirst({ where: { status: StrategyStatus.ACTIVE } });
    return strategy ? clampParams(strategy.parameters) : { ...DEFAULT_TUNABLE };
  }

  private async saveActiveParams(params: TunableParams): Promise<void> {
    const json = params as unknown as Prisma.InputJsonValue;
    const existing = await this.prisma.strategy.findFirst({ where: { status: StrategyStatus.ACTIVE } });
    if (existing) {
      await this.prisma.strategy.update({ where: { id: existing.id }, data: { parameters: json } });
    } else {
      await this.prisma.strategy.create({
        data: { name: 'Auto-tuned', parameters: json, status: StrategyStatus.ACTIVE },
      });
    }
  }
}
