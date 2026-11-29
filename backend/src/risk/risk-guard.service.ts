import { Injectable } from '@nestjs/common';
import { Criticality, Prisma, RiskIncidentType } from '@prisma/client';
import { PrismaService } from '../database/prisma.service.js';

export type TradeSide = 'LONG' | 'SHORT';
export type Decimalish = Prisma.Decimal | number | string;

export const MIN_RISK_PCT = new Prisma.Decimal(1);
export const MAX_RISK_PCT = new Prisma.Decimal(2);
export const KILL_SWITCH_DRAWDOWN_PCT = new Prisma.Decimal(15);

const HUNDRED = new Prisma.Decimal(100);

const toDec = (value: Decimalish): Prisma.Decimal => new Prisma.Decimal(value);

export interface TradeIntent {
  side: TradeSide;
  entryPrice: Decimalish;
  stopLoss: Decimalish | null | undefined;
  quantity: Decimalish;
  leverage?: Decimalish;
}

export interface RiskEvaluation {
  allowed: boolean;
  reason?: string;
  riskPct?: Prisma.Decimal;
  maxLoss?: Prisma.Decimal;
  requiredMargin?: Prisma.Decimal;
}

export interface DrawdownEvaluation {
  peakBalance: Prisma.Decimal;
  drawdownPct: Prisma.Decimal;
  killSwitch: boolean;
}

@Injectable()
export class RiskGuardService {
  constructor(private readonly prisma: PrismaService) {}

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

  isRiskInCorridor(riskPct: Decimalish): boolean {
    const pct = toDec(riskPct);
    return pct.gte(MIN_RISK_PCT) && pct.lte(MAX_RISK_PCT);
  }

  evaluateRisk(intent: TradeIntent, balance: Decimalish): RiskEvaluation {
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
    if (!this.isRiskInCorridor(riskPct)) {
      return {
        allowed: false,
        reason: `risk ${riskPct.toFixed(4)}% is outside the 1-2% corridor`,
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

    return { allowed: true, riskPct, maxLoss, requiredMargin };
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

    const evaluation = this.evaluateRisk(intent, account.balance);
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
    }
  }
}
