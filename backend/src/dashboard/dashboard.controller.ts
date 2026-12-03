import { Body, Controller, Delete, Get, NotFoundException, Optional, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Criticality, RiskIncidentType } from '@prisma/client';
import { BacktestingEngine } from '../backtest/backtesting.engine.js';
import type { BacktestParams } from '../backtest/backtesting.engine.js';
import { PrismaService } from '../database/prisma.service.js';
import { TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import { computeDailyLoss } from '../risk/risk-guard.service.js';
import { MarketScreenerService } from '../trading/market-screener.service.js';
import { MAX_OPEN_POSITIONS, TradingCycleWorker } from '../trading/trading-cycle.worker.js';
import { AdminGuard } from './admin.guard.js';
import { DashboardService } from './dashboard.service.js';

@Controller('api/dashboard')
export class DashboardController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly worker: TradingCycleWorker,
    private readonly screener: MarketScreenerService,
    private readonly backtestEngine: BacktestingEngine,
    private readonly dashboardService: DashboardService,
    @Optional() private readonly telegram?: TelegramNotificationService,
  ) {}

  @Get('summary')
  async summary() {
    const account = await this.prisma.exchangeAccount.findFirst({ where: { isActive: true } });
    const riskState = account
      ? await this.prisma.riskState.findUnique({ where: { exchangeAccountId: account.id } })
      : null;
    const vetoSince = new Date(Date.now() - 60 * 60 * 1000);
    const vetoCount = await this.prisma.marketNews.count({
      where: { veto: true, publishedAt: { gte: vetoSince } },
    });

    let dailyLossPct = '0';
    if (account) {
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const trades = await this.prisma.trade.findMany({
        where: { exchangeAccountId: account.id, closedAt: { gte: since } },
        orderBy: { closedAt: 'desc' },
      });
      dailyLossPct = computeDailyLoss(trades, account.balance).dailyLossPct.toFixed(4);
    }
    const openPositionsCount = await this.prisma.position.count({ where: { status: 'OPEN' } });
    const drawdown = Number(riskState?.drawdownPct ?? 0);
    const breakdown = await this.dashboardService.getBalanceBreakdown();
    const watchedSymbols = await this.screener.pickSymbols();

    return {
      balance: account?.balance?.toString() ?? '0',
      freeUsdt: breakdown.freeUsdt,
      holdings: breakdown.holdings,
      risk: {
        drawdownPct: riskState?.drawdownPct?.toString() ?? '0',
        thresholdPct: '15',
        killSwitchActive: riskState?.killSwitchActive ?? false,
      },
      dailyLossPct,
      activeRiskMultiplier: drawdown > 5 ? 0.5 : 1,
      openPositionsCount,
      maxPositions: MAX_OPEN_POSITIONS,
      watchedSymbols,
      pairs: await this.dashboardService.getWatchedPairs(watchedSymbols),
      newsVetoActive: vetoCount > 0,
      worker: this.worker.getStatus(),
    };
  }

  @Get('news')
  async news(@Query('limit') limit?: string) {
    const take = Math.min(Math.max(Number(limit) || 20, 1), 100);
    return this.prisma.marketNews.findMany({
      orderBy: { publishedAt: 'desc' },
      take,
      select: {
        id: true,
        source: true,
        headline: true,
        url: true,
        tickers: true,
        sentiment: true,
        veto: true,
        criticality: true,
        publishedAt: true,
      },
    });
  }

  @Get('equity')
  async equity() {
    return this.prisma.equitySnapshot.findMany({
      orderBy: { timestamp: 'asc' },
      take: 500,
    });
  }

  @Get('positions')
  async positions() {
    const [positions, trades] = await Promise.all([
      this.dashboardService.getOpenPositions(),
      this.prisma.trade.findMany({ orderBy: { closedAt: 'desc' }, take: 20 }),
    ]);
    return { positions, trades };
  }

  @UseGuards(AdminGuard)
  @Post('positions/:id/close')
  async closePosition(@Param('id') id: string) {
    return this.dashboardService.closePositionManually(id);
  }

  @Get('decisions')
  async decisions() {
    return this.prisma.agentDecisionLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  @Get('backtests')
  async backtests() {
    return this.prisma.backtestRun.findMany({
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  @Get('lessons')
  async lessons() {
    return this.prisma.agentLesson.findMany({
      where: { isActive: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  @UseGuards(AdminGuard)
  @Post('backtests/run')
  async runBacktest(@Body() body: BacktestParams) {
    return this.backtestEngine.run(body);
  }

  @UseGuards(AdminGuard)
  @Post('telegram/test')
  async testTelegram() {
    await this.telegram?.send('✅ Связь с Центром управления трейдингом установлена');
    return { ok: true };
  }

  @UseGuards(AdminGuard)
  @Delete('backtests')
  async clearBacktests() {
    const result = await this.prisma.backtestRun.deleteMany({});
    return { deleted: result.count };
  }

  @UseGuards(AdminGuard)
  @Post('cycle/trigger')
  async triggerCycle(@Body() body?: { symbol?: string }) {
    return this.worker.runCycle(body?.symbol ?? 'BTCUSDT');
  }

  @UseGuards(AdminGuard)
  @Post('kill-switch/reset')
  async resetKillSwitch() {
    const account = await this.prisma.exchangeAccount.findFirst({ where: { isActive: true } });
    if (!account) {
      throw new NotFoundException('no active account');
    }
    const now = new Date();
    await this.prisma.riskState.upsert({
      where: { exchangeAccountId: account.id },
      update: {
        killSwitchActive: false,
        killSwitchActivatedAt: null,
        killSwitchReason: null,
        dailyLimitResetAt: now,
      },
      create: {
        exchangeAccountId: account.id,
        peakBalance: account.balance,
        currentEquity: account.balance,
        killSwitchActive: false,
        dailyLimitResetAt: now,
      },
    });
    await this.prisma.riskIncident.create({
      data: {
        exchangeAccountId: account.id,
        type: RiskIncidentType.KILL_SWITCH,
        severity: Criticality.MEDIUM,
        message: 'Kill-Switch and daily loss limit manually reset from dashboard',
      },
    });
    return { ok: true };
  }
}
