import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service.js';

export const PROFIT_SWEEP_PCT = new Prisma.Decimal(20);

@Injectable()
export class ProfitSweepWorker {
  constructor(private readonly prisma: PrismaService) {}

  computeSweepAmount(netProfit: Prisma.Decimal): Prisma.Decimal {
    return netProfit.times(PROFIT_SWEEP_PCT).div(100);
  }

  async sweepForTrade(tradeId: string): Promise<Prisma.Decimal | null> {
    const trade = await this.prisma.trade.findUnique({ where: { id: tradeId } });
    if (!trade || trade.netProfit.lte(0)) {
      return null;
    }

    // tradeId is unique on ProfitSweepRecord: double-sweep is impossible at the DB level.
    const existing = await this.prisma.profitSweepRecord.findUnique({ where: { tradeId } });
    if (existing) {
      return null;
    }

    const sweepAmount = this.computeSweepAmount(trade.netProfit);
    await this.prisma.profitSweepRecord.create({
      data: {
        exchangeAccountId: trade.exchangeAccountId,
        tradeId,
        periodStart: trade.openedAt,
        periodEnd: trade.closedAt,
        netProfit: trade.netProfit,
        sweepPct: PROFIT_SWEEP_PCT,
        sweepAmount,
      },
    });
    return sweepAmount;
  }
}
