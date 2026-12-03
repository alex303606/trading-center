import { Injectable, Optional } from '@nestjs/common';
import { Criticality, Prisma, RiskIncidentType } from '@prisma/client';
import { PrismaService } from '../database/prisma.service.js';
import { TelegramNotificationService } from '../notifications/telegram-notification.service.js';

export type TradeSide = 'LONG' | 'SHORT';
export type Decimalish = Prisma.Decimal | number | string;

export const MIN_RISK_PCT = new Prisma.Decimal(0.01);
export const MAX_RISK_PCT = new Prisma.Decimal(2);
export const KILL_SWITCH_DRAWDOWN_PCT = new Prisma.Decimal(15);
export const MIN_RR = new Prisma.Decimal(2.5);
export const FEE_RATE = new Prisma.Decimal(0.003); // 0.2% round-trip fee + 0.1% slippage = 0.3%
export const DAILY_LOSS_LIMIT_PCT = new Prisma.Decimal(3.5);
export const MAX_CONSECUTIVE_LOSSES = 3;
export const DRAWDOWN_REDUCE_PCT = new Prisma.Decimal(5);
export const REDUCED_MIN_RISK_PCT = new Prisma.Decimal(0.5);
export const REDUCED_MAX_RISK_PCT = new Prisma.Decimal(0.75);
export const BREAKEVEN_TRIGGER_R = new Prisma.Decimal(1.5);
export const BREAKEVEN_COVER_PCT = new Prisma.Decimal(0.2);
export const TIME_STOP_HOURS = 24;

const HUNDRED = new Prisma.Decimal(100);

const toDec = (value: Decimalish): Prisma.Decimal => new Prisma.Decimal(value);

export interface TradeIntent {
  side: TradeSide;
  entryPrice: Decimalish;
  stopLoss: Decimalish | null | undefined;
  takeProfit: Decimalish | null | undefined;
  quantity: Decimalish;
  leverage?: Decimalish;
}

export interface RiskEvaluation {
  allowed: boolean;
  reason?: string;
  riskPct?: Prisma.Decimal;
  maxLoss?: Prisma.Decimal;
  requiredMargin?: Prisma.Decimal;
  rewardRiskRatio?: Prisma.Decimal;
}

export interface DrawdownEvaluation {
  peakBalance: Prisma.Decimal;
  drawdownPct: Prisma.Decimal;
  killSwitch: boolean;
}

export interface DailyLossState {
  blocked: boolean;
  blockedUntil: Date | null;
  dailyLossPct: Prisma.Decimal;
  consecutiveLosses: number;
}

export function riskCorridor(drawdownPct: Decimalish): { min: Prisma.Decimal; max: Prisma.Decimal } {
  return toDec(drawdownPct).gt(DRAWDOWN_REDUCE_PCT)
    ? { min: REDUCED_MIN_RISK_PCT, max: REDUCED_MAX_RISK_PCT }
    : { min: MIN_RISK_PCT, max: MAX_RISK_PCT };
}

export function computeDailyLoss(
  trades: { netProfit: Decimalish; closedAt: Date }[],
  balance: Decimalish,
  now: Date = new Date(),
): { dailyLossPct: Prisma.Decimal; consecutiveLosses: number } {
  const since = now.getTime() - 24 * 3600 * 1000;
  const recent = trades.filter((t) => t.closedAt.getTime() >= since);
  let dailyPnl = new Prisma.Decimal(0);
  for (const trade of recent) {
    dailyPnl = dailyPnl.plus(toDec(trade.netProfit));
  }
  const dayStartBalance = toDec(balance).minus(dailyPnl);
  const loss = dailyPnl.lt(0) ? dailyPnl.neg() : new Prisma.Decimal(0);
  const dailyLossPct = dayStartBalance.gt(0) ? loss.div(dayStartBalance).times(HUNDRED) : new Prisma.Decimal(0);

  let consecutiveLosses = 0;
  for (const trade of recent) {
    if (toDec(trade.netProfit).lt(0)) consecutiveLosses += 1;
    else break;
  }
  return { dailyLossPct, consecutiveLosses };
}

export function breakevenStop(
  side: TradeSide,
  entryPrice: Decimalish,
  stopLoss: Decimalish,
  currentPrice: Decimalish,
): Prisma.Decimal | null {
  const entry = toDec(entryPrice);
  const stop = toDec(stopLoss);
  const current = toDec(currentPrice);
  const risk = entry.minus(stop).abs();
  if (risk.lte(0)) return null;
  const cover = entry.times(BREAKEVEN_COVER_PCT).div(HUNDRED);
  if (side === 'LONG' && current.gte(entry.plus(risk.times(BREAKEVEN_TRIGGER_R)))) {
    return entry.plus(cover);
  }
  if (side === 'SHORT' && current.lte(entry.minus(risk.times(BREAKEVEN_TRIGGER_R)))) {
    return entry.minus(cover);
  }
  return null;
}

export function reachedProfitMultiple(
  side: TradeSide,
  entryPrice: Decimalish,
  stopLoss: Decimalish,
  currentPrice: Decimalish,
  multiple: Decimalish = 1,
): boolean {
  const entry = toDec(entryPrice);
  const stop = toDec(stopLoss);
  const current = toDec(currentPrice);
  const risk = entry.minus(stop).abs();
  if (risk.lte(0)) return false;
  const target = risk.times(toDec(multiple));
  return side === 'LONG' ? current.gte(entry.plus(target)) : current.lte(entry.minus(target));
}

export function isTimeStop(
  side: TradeSide,
  entryPrice: Decimalish,
  stopLoss: Decimalish,
  currentPrice: Decimalish,
  openedAt: Date,
  now: Date = new Date(),
  maxHours = TIME_STOP_HOURS,
): boolean {
  if (now.getTime() - openedAt.getTime() < maxHours * 3600 * 1000) return false;
  return !reachedProfitMultiple(side, entryPrice, stopLoss, currentPrice, 1);
}

function nextUtcMidnight(now: Date): Date {
  const next = new Date(now);
  next.setUTCHours(24, 0, 0, 0);
  return next;
}

function startOfUtcDay(now: Date): Date {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

@Injectable()
export class RiskGuardService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly telegram?: TelegramNotificationService,
  ) {}

  validateStopLoss(
    side: TradeSide,
    entryPrice: Decimalish,
    stopLoss: Decimalish | null | undefined,
  ): RiskEvaluation {
    if (stopLoss === null || stopLoss === undefined) {
      return { allowed: false, reason: 'stopLoss is required' };
    }
    const entry = toDec(entryPrice);
    const stop = toDec(stopLoss);
    if (stop.lte(0)) {
      return { allowed: false, reason: 'stopLoss must be positive' };
    }
    if (side === 'LONG' && stop.gte(entry)) {
      return { allowed: false, reason: 'LONG stopLoss must be strictly below entry price' };
    }
    if (side === 'SHORT' && stop.lte(entry)) {
      return { allowed: false, reason: 'SHORT stopLoss must be strictly above entry price' };
    }
    return { allowed: true };
  }

  computeMaxLoss(entryPrice: Decimalish, stopLoss: Decimalish, quantity: Decimalish): Prisma.Decimal {
    return toDec(entryPrice).minus(toDec(stopLoss)).abs().times(toDec(quantity));
  }

  computeRequiredMargin(entryPrice: Decimalish, quantity: Decimalish, leverage: Decimalish = 1): Prisma.Decimal {
    return toDec(entryPrice).times(toDec(quantity)).div(toDec(leverage));
  }

  computeRiskPct(maxLoss: Decimalish, balance: Decimalish): Prisma.Decimal {
    const balanceDec = toDec(balance);
    if (balanceDec.lte(0)) {
      throw new Error('balance must be positive to compute risk percentage');
    }
    return toDec(maxLoss).div(balanceDec).times(HUNDRED);
  }

  isRiskInCorridor(riskPct: Decimalish, drawdownPct: Decimalish = 0): boolean {
    const pct = toDec(riskPct);
    const corridor = riskCorridor(drawdownPct);
    return pct.gte(corridor.min) && pct.lte(corridor.max);
  }

  computeRewardRiskRatio(intent: TradeIntent): Prisma.Decimal | null {
    if (intent.takeProfit === null || intent.takeProfit === undefined) return null;
    if (intent.stopLoss === null || intent.stopLoss === undefined) return null;
    const entry = toDec(intent.entryPrice);
    const stop = toDec(intent.stopLoss);
    const take = toDec(intent.takeProfit);
    const risk = entry.minus(stop).abs();
    if (risk.lte(0)) return null;
    const netReward = take.minus(entry).abs().minus(entry.times(FEE_RATE));
    return netReward.div(risk);
  }

  evaluateRisk(intent: TradeIntent, balance: Decimalish, drawdownPct: Decimalish = 0): RiskEvaluation {
    const stopCheck = this.validateStopLoss(intent.side, intent.entryPrice, intent.stopLoss);
    if (!stopCheck.allowed) {
      return stopCheck;
    }
    const balanceDec = toDec(balance);
    if (balanceDec.lte(0)) {
      return { allowed: false, reason: 'account balance must be positive' };
    }
    const leverage = toDec(intent.leverage ?? 1);
    if (leverage.lte(0)) {
      return { allowed: false, reason: 'leverage must be positive' };
    }

    const maxLoss = this.computeMaxLoss(intent.entryPrice, intent.stopLoss!, intent.quantity);
    const riskPct = this.computeRiskPct(maxLoss, balanceDec);
    const corridor = riskCorridor(drawdownPct);
    if (riskPct.lt(corridor.min) || riskPct.gt(corridor.max)) {
      return {
        allowed: false,
        reason: `risk ${riskPct.toFixed(4)}% is outside the ${corridor.min.toFixed(2)}-${corridor.max.toFixed(2)}% corridor`,
        riskPct,
        maxLoss,
      };
    }

    const requiredMargin = this.computeRequiredMargin(intent.entryPrice, intent.quantity, leverage);
    if (requiredMargin.gt(balanceDec)) {
      return {
        allowed: false,
        reason: `insufficient margin: ${requiredMargin.toFixed(8)} > balance ${balanceDec.toFixed(8)}`,
        riskPct,
        maxLoss,
        requiredMargin,
      };
    }

    const rewardRiskRatio = this.computeRewardRiskRatio(intent);
    if (rewardRiskRatio === null) {
      return {
        allowed: false,
        reason: 'takeProfit is required and must define a valid R:R',
        riskPct,
        maxLoss,
        requiredMargin,
      };
    }
    if (rewardRiskRatio.lt(MIN_RR)) {
      return {
        allowed: false,
        reason: `R:R ${rewardRiskRatio.toFixed(2)} is below the minimum ${MIN_RR.toFixed(1)}`,
        riskPct,
        maxLoss,
        requiredMargin,
        rewardRiskRatio,
      };
    }

    return { allowed: true, riskPct, maxLoss, requiredMargin, rewardRiskRatio };
  }

  evaluateDrawdown(currentBalance: Decimalish, peakBalance: Decimalish): DrawdownEvaluation {
    const current = toDec(currentBalance);
    const peak = toDec(peakBalance);
    const newPeak = current.gt(peak) ? current : peak;
    const drawdownPct = newPeak.lte(0)
      ? new Prisma.Decimal(0)
      : newPeak.minus(current).div(newPeak).times(HUNDRED);
    const clamped = drawdownPct.lt(0) ? new Prisma.Decimal(0) : drawdownPct;
    return {
      peakBalance: newPeak,
      drawdownPct: clamped,
      killSwitch: clamped.gte(KILL_SWITCH_DRAWDOWN_PCT),
    };
  }

  async evaluateDailyLoss(
    accountId: string,
    balance: Decimalish,
    now: Date = new Date(),
  ): Promise<DailyLossState> {
    const riskState = await this.prisma.riskState.findUnique({
      where: { exchangeAccountId: accountId },
    });
    const resetAt = riskState?.dailyLimitResetAt ?? null;
    const dayStart = startOfUtcDay(now);
    // Only trades after the later of (UTC day start, manual reset) count.
    const since = resetAt && resetAt.getTime() > dayStart.getTime() ? resetAt : dayStart;

    // The block is persisted as a RiskIncident, so a server restart does not lift it.
    const existing = await this.prisma.riskIncident.findFirst({
      where: {
        exchangeAccountId: accountId,
        type: RiskIncidentType.DAILY_LOSS_LIMIT,
        occurredAt: { gte: since },
      },
    });
    if (existing) {
      return {
        blocked: true,
        blockedUntil: nextUtcMidnight(now),
        dailyLossPct: new Prisma.Decimal(0),
        consecutiveLosses: 0,
      };
    }

    const trades = await this.prisma.trade.findMany({
      where: { exchangeAccountId: accountId, closedAt: { gte: since } },
      orderBy: { closedAt: 'desc' },
    });
    const stats = computeDailyLoss(trades, balance, now);
    if (stats.dailyLossPct.gte(DAILY_LOSS_LIMIT_PCT) || stats.consecutiveLosses >= MAX_CONSECUTIVE_LOSSES) {
      const until = nextUtcMidnight(now);
      await this.prisma.riskIncident.create({
        data: {
          exchangeAccountId: accountId,
          type: RiskIncidentType.DAILY_LOSS_LIMIT,
          severity: Criticality.HIGH,
          message: `Daily loss limit hit: ${stats.dailyLossPct.toFixed(2)}% loss or ${stats.consecutiveLosses} consecutive stop-outs`,
          data: {
            dailyLossPct: stats.dailyLossPct.toFixed(4),
            consecutiveLosses: stats.consecutiveLosses,
          },
        },
      });
      void this.telegram?.send(
        `🚨 <b>Дневной лимит убытков</b>\n` +
          `Убыток: <b>${stats.dailyLossPct.toFixed(2)}%</b>${stats.consecutiveLosses >= MAX_CONSECUTIVE_LOSSES ? ` / ${stats.consecutiveLosses} стоп-аута подряд` : ''}.\n` +
          `Новые входы заблокированы до следующих суток (UTC).`,
      );
      return { blocked: true, blockedUntil: until, dailyLossPct: stats.dailyLossPct, consecutiveLosses: stats.consecutiveLosses };
    }
    return { blocked: false, blockedUntil: null, dailyLossPct: stats.dailyLossPct, consecutiveLosses: stats.consecutiveLosses };
  }

  async preTradeCheck(accountId: string, intent: TradeIntent): Promise<RiskEvaluation> {
    const account = await this.prisma.exchangeAccount.findUnique({ where: { id: accountId } });
    if (!account) {
      return { allowed: false, reason: 'account not found' };
    }
    const riskState = await this.prisma.riskState.findUnique({
      where: { exchangeAccountId: accountId },
    });
    if (riskState?.killSwitchActive) {
      return { allowed: false, reason: 'Kill-Switch active: all new trades are blocked' };
    }

    const daily = await this.evaluateDailyLoss(accountId, account.balance);
    if (daily.blocked) {
      return { allowed: false, reason: 'daily loss limit active: new entries blocked until next day' };
    }

    const evaluation = this.evaluateRisk(intent, account.balance, riskState?.drawdownPct ?? 0);
    if (!evaluation.allowed) {
      await this.prisma.riskIncident.create({
        data: {
          exchangeAccountId: accountId,
          riskStateId: riskState?.id ?? null,
          type: RiskIncidentType.MAX_RISK_EXCEEDED,
          severity: Criticality.HIGH,
          message: evaluation.reason ?? 'order rejected by risk guard',
          data: {
            side: intent.side,
            entryPrice: toDec(intent.entryPrice).toFixed(8),
            stopLoss: intent.stopLoss === null || intent.stopLoss === undefined ? null : toDec(intent.stopLoss).toFixed(8),
            quantity: toDec(intent.quantity).toFixed(8),
            leverage: toDec(intent.leverage ?? 1).toFixed(8),
            riskPct: evaluation.riskPct?.toFixed(4) ?? null,
            maxLoss: evaluation.maxLoss?.toFixed(8) ?? null,
            rewardRiskRatio: evaluation.rewardRiskRatio?.toFixed(2) ?? null,
          },
        },
      });
    }
    return evaluation;
  }

  async refreshRiskState(accountId: string, currentBalance: Decimalish): Promise<void> {
    const current = toDec(currentBalance);
    const existing = await this.prisma.riskState.findUnique({
      where: { exchangeAccountId: accountId },
    });
    const { peakBalance, drawdownPct, killSwitch } = this.evaluateDrawdown(
      current,
      existing ? existing.peakBalance : current,
    );

    // Kill-Switch is sticky: only a manual reset re-enables trading.
    const activate = killSwitch && !existing?.killSwitchActive;
    const reason = `drawdown ${drawdownPct.toFixed(2)}% >= 15%`;

    const state = await this.prisma.riskState.upsert({
      where: { exchangeAccountId: accountId },
      update: {
        peakBalance,
        currentEquity: current,
        drawdownPct,
        ...(activate
          ? { killSwitchActive: true, killSwitchActivatedAt: new Date(), killSwitchReason: reason }
          : {}),
      },
      create: {
        exchangeAccountId: accountId,
        peakBalance,
        currentEquity: current,
        drawdownPct,
        killSwitchActive: killSwitch,
        killSwitchActivatedAt: killSwitch ? new Date() : null,
        killSwitchReason: killSwitch ? reason : null,
      },
    });

    if (activate) {
      await this.prisma.riskIncident.create({
        data: {
          exchangeAccountId: accountId,
          riskStateId: state.id,
          type: RiskIncidentType.KILL_SWITCH,
          severity: Criticality.CRITICAL,
          message: `Kill-Switch activated: drawdown ${drawdownPct.toFixed(2)}% from peak balance ${peakBalance.toFixed(8)}`,
          data: {
            peakBalance: peakBalance.toFixed(8),
            currentEquity: current.toFixed(8),
            drawdownPct: drawdownPct.toFixed(4),
          },
        },
      });
      void this.telegram?.send(
        `🛑 <b>Kill-Switch активирован</b>\n` +
          `Просадка: <b>${drawdownPct.toFixed(2)}%</b> от пика ${peakBalance.toFixed(2)} USDT.\n` +
          `Торговля остановлена до ручного сброса.`,
      );
    }
  }
}
