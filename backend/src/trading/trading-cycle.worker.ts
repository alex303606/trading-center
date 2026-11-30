import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { NewsSentimentAgent } from '../agents/news-sentiment.agent.js';
import { PortfolioOrchestratorAgent } from '../agents/portfolio-orchestrator.agent.js';
import { PostTradeReflectorAgent } from '../agents/post-trade-reflector.agent.js';
import { BinanceConnector } from '../broker/binance.connector.js';
import { PrismaService } from '../database/prisma.service.js';
import { MarketNewsService } from '../news/market-news.service.js';
import { TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import { breakevenStop, isTimeStop, RiskGuardService, TradeSide } from '../risk/risk-guard.service.js';
import { MarketScreenerService } from './market-screener.service.js';

export const MAX_OPEN_POSITIONS = 3;
export const MAX_PORTFOLIO_RISK_PCT = 4.5;
const MAIN_TIMEFRAME = '1h';
const TREND_TIMEFRAME = '4h';
const WATCHDOG_TIMEOUT_MS = 180_000;

export interface CycleResult {
  status: 'completed' | 'skipped' | 'failed';
  reason?: string;
  scanned?: number;
  entries?: number;
}

export function baseAsset(symbol: string): string {
  return symbol.endsWith('USDT') ? symbol.slice(0, -4) : symbol;
}

interface PositionLike {
  entryPrice: Prisma.Decimal;
  stopLoss: Prisma.Decimal;
  quantity: Prisma.Decimal;
}

interface DbPosition {
  id: string;
  symbol: string;
  side: string;
  quantity: Prisma.Decimal;
  entryPrice: Prisma.Decimal;
  stopLoss: Prisma.Decimal;
  takeProfit: Prisma.Decimal | null;
  openedAt: Date;
}

@Injectable()
export class TradingCycleWorker {
  private isRunning = false;
  private lastRunAt: Date | null = null;
  private startedAt: number | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly broker: BinanceConnector,
    private readonly newsService: MarketNewsService,
    private readonly newsAgent: NewsSentimentAgent,
    private readonly orchestrator: PortfolioOrchestratorAgent,
    private readonly riskGuard: RiskGuardService,
    private readonly screener: MarketScreenerService,
    private readonly reflector: PostTradeReflectorAgent,
    @Optional() private readonly telegram?: TelegramNotificationService,
  ) {}

  @Cron('*/5 * * * *')
  async onTick(): Promise<void> {
    await this.runCycle();
  }

  // Every minute: software stop-loss / take-profit and break-even, in case the exchange OCO was rejected.
  @Cron('0 * * * * *')
  async monitorOpenPositions(): Promise<void> {
    const account = await this.prisma.exchangeAccount.findFirst({ where: { isActive: true } });
    if (!account) return;
    const open = await this.prisma.position.findMany({
      where: { status: 'OPEN', exchangeAccountId: account.id },
    });
    let closed = 0;
    for (const position of open) {
      try {
        const current = (await this.broker.getTicker24h(position.symbol)).lastPrice;
        const stop = Number(position.stopLoss);
        const take = position.takeProfit ? Number(position.takeProfit) : null;
        const hitStop = current <= stop;
        const hitTake = take != null && current >= take;

        if (hitStop || hitTake) {
          const reason: 'STOP_LOSS' | 'TAKE_PROFIT' = hitStop ? 'STOP_LOSS' : 'TAKE_PROFIT';
          const order = await this.broker.safeSellPosition(position.symbol, Number(position.quantity));
          const fee = order.price * order.quantity * 0.001;
          await this.closePosition(account.id, position, order.price, fee, reason);
          closed += 1;
          continue;
        }

        const side: TradeSide = position.side === 'BUY' ? 'LONG' : 'SHORT';
        const newStop = breakevenStop(side, position.entryPrice, position.stopLoss, current);
        if (newStop) {
          await this.prisma.position.update({ where: { id: position.id }, data: { stopLoss: newStop } });
          void this.telegram?.send(
            `🛡 <b>Стоп-лосс в безубытке</b>\n` +
              `Пара: <b>${position.symbol}</b>\n` +
              `Стоп-лосс перенесён на <code>${newStop.toFixed(2)}</code> (покрытие комиссии).`,
          );
        }
      } catch {
        // one broken symbol must not stop the monitor
      }
    }
    if (closed > 0) {
      try {
        await this.reflector.reflectOnClosedTrades();
      } catch {
        // reflection is non-fatal
      }
    }
  }

  getStatus() {
    return { isRunning: this.isRunning, lastRunAt: this.lastRunAt?.toISOString() ?? null };
  }

  async runCycle(symbols?: string | string[]): Promise<CycleResult> {
    if (this.isRunning) {
      if (this.startedAt != null && Date.now() - this.startedAt > WATCHDOG_TIMEOUT_MS) {
        // A previous cycle hung (network/VPN blip): reset the flag and run a fresh one.
        Logger.warn('Trading cycle hung longer than 3 minutes — resetting the running flag');
        this.isRunning = false;
        this.startedAt = null;
      } else {
        return { status: 'skipped', reason: 'cycle already running' };
      }
    }
    this.isRunning = true;
    this.startedAt = Date.now();
    try {
      const account = await this.prisma.exchangeAccount.findFirst({ where: { isActive: true } });
      if (!account) {
        return { status: 'skipped', reason: 'no active account' };
      }

      const riskState = await this.prisma.riskState.findUnique({
        where: { exchangeAccountId: account.id },
      });
      if (riskState?.killSwitchActive) {
        return { status: 'skipped', reason: 'kill switch active' };
      }

      let reconciled = 0;
      try {
        reconciled = await this.reconcilePositions(account.id);
      } catch {
        // reconciliation is non-fatal
      }

      if (reconciled > 0) {
        try {
          await this.reflector.reflectOnClosedTrades();
        } catch {
          // reflection is non-fatal
        }
      }

      try {
        await this.newsService.syncNews();
        await this.newsAgent.analyzePending();
      } catch {
        // RSS or LLM failure is non-fatal
      }

      await this.manageOpenPositions(account.id);

      const daily = await this.riskGuard.evaluateDailyLoss(account.id, account.balance);
      let list: string[] | null = null;
      let entries = 0;
      if (!daily.blocked) {
        list =
          symbols == null
            ? await this.screener.pickSymbols()
            : Array.isArray(symbols)
              ? symbols
              : [symbols];
        entries = await this.scanSymbols(account.id, list, Number(account.balance));
      }

      await this.saveEquitySnapshot(account.id);

      return {
        status: 'completed',
        scanned: list?.length ?? 0,
        entries,
        reason: daily.blocked
          ? 'daily loss limit active, entries skipped'
          : reconciled > 0
            ? `${reconciled} position(s) reconciled`
            : undefined,
      };
    } catch (error) {
      return { status: 'failed', reason: error instanceof Error ? error.message : String(error) };
    } finally {
      this.isRunning = false;
      this.startedAt = null;
      this.lastRunAt = new Date();
    }
  }

  private async scanSymbols(accountId: string, symbols: string[], equity: number): Promise<number> {
    const balances = await this.broker.getBalance();
    const usdt = balances.find((b) => b.asset === 'USDT');
    const freeUsdt = usdt ? Number(usdt.free) : 0;

    let entries = 0;
    for (const symbol of symbols) {
      const open = await this.prisma.position.findMany({
        where: { status: 'OPEN', exchangeAccountId: accountId },
      });
      if (open.length >= MAX_OPEN_POSITIONS) break;
      if (this.portfolioRiskPct(open, equity) >= MAX_PORTFOLIO_RISK_PCT) break;

      const candles = await this.broker.getCandles(symbol, MAIN_TIMEFRAME, 100);
      const candles4h = await this.broker.getCandles(symbol, TREND_TIMEFRAME, 100);
      const decision = await this.orchestrator.decide({
        accountId,
        symbol,
        candles,
        candles4h,
        freeUsdt,
      });
      if (decision.orderPlaced) entries += 1;
    }
    return entries;
  }

  private portfolioRiskPct(positions: PositionLike[], equity: number): number {
    const risk = positions.reduce(
      (sum, p) => sum + Math.abs(Number(p.entryPrice) - Number(p.stopLoss)) * Number(p.quantity),
      0,
    );
    return equity > 0 ? (risk / equity) * 100 : 0;
  }

  private async reconcilePositions(accountId: string): Promise<number> {
    const balances = await this.broker.getBalance();
    const open = await this.prisma.position.findMany({
      where: { status: 'OPEN', exchangeAccountId: accountId },
    });
    let closed = 0;
    for (const position of open) {
      const balance = balances.find((b) => b.asset === baseAsset(position.symbol));
      const held = balance ? Number(balance.free) + Number(balance.locked) : 0;
      if (held > 0) continue;

      // the exchange no longer holds the asset: the position was closed by an OCO stop/take.
      // Prefer the actual fill price and commission from the trade history.
      let exitPrice: number | null = null;
      let commission = 0;
      try {
        const trades = await this.broker.getRecentTrades(position.symbol, position.openedAt.getTime());
        const exitTrades = trades.filter((t) => (position.side === 'BUY' ? !t.isBuyer : t.isBuyer));
        if (exitTrades.length > 0) {
          const totalQty = exitTrades.reduce((sum, t) => sum + t.quantity, 0);
          exitPrice = exitTrades.reduce((sum, t) => sum + t.price * t.quantity, 0) / totalQty;
          commission = exitTrades.reduce((sum, t) => sum + t.commission, 0);
        }
      } catch {
        // history unavailable — fall through to the candle fallback
      }
      if (exitPrice == null) {
        const candles = await this.broker.getCandles(position.symbol, '1h', 2);
        exitPrice = candles.length > 0 ? candles[candles.length - 1].close : Number(position.entryPrice);
      }
      await this.closePosition(accountId, position, exitPrice, commission);
      closed += 1;
    }
    return closed;
  }

  private async manageOpenPositions(accountId: string): Promise<void> {
    const open = await this.prisma.position.findMany({
      where: { status: 'OPEN', exchangeAccountId: accountId },
    });
    const now = new Date();
    for (const position of open) {
      const candles = await this.broker.getCandles(position.symbol, '1h', 2);
      const current = candles.length > 0 ? candles[candles.length - 1].close : null;
      if (current == null) continue;
      const side: TradeSide = position.side === 'BUY' ? 'LONG' : 'SHORT';

      if (isTimeStop(side, position.entryPrice, position.stopLoss, current, position.openedAt, now)) {
        const order = await this.broker.safeSellPosition(position.symbol, Number(position.quantity));
        const fee = order.price * order.quantity * 0.001;
        await this.closePosition(accountId, position, order.price, fee);
      }
    }
  }

  private async closePosition(
    accountId: string,
    position: DbPosition,
    exitPrice: number,
    commission = 0,
    reason?: 'STOP_LOSS' | 'TAKE_PROFIT',
  ): Promise<void> {
    const long = position.side === 'BUY';
    const qty = Number(position.quantity);
    const entry = Number(position.entryPrice);
    const gross = long ? (exitPrice - entry) * qty : (entry - exitPrice) * qty;
    const pnl = gross - commission;
    const pnlPct = entry > 0 && qty > 0 ? (pnl / (entry * qty)) * 100 : 0;
    const closedAt = new Date();
    const closed = await this.prisma.position.updateMany({
      where: { id: position.id, status: 'OPEN' },
      data: { status: 'CLOSED', closedAt },
    });
    if (closed.count === 0) {
      return; // another path already closed it — no double trade
    }
    await this.prisma.trade.create({
      data: {
        exchangeAccountId: accountId,
        symbol: position.symbol,
        side: long ? 'BUY' : 'SELL',
        quantity: position.quantity,
        entryPrice: position.entryPrice,
        exitPrice,
        stopLoss: position.stopLoss,
        takeProfit: position.takeProfit,
        fee: commission,
        netProfit: pnl,
        pnlPct,
        openedAt: position.openedAt,
        closedAt,
      },
    });

    const account = await this.prisma.exchangeAccount.findUnique({ where: { id: accountId } });
    if (account) {
      await this.prisma.exchangeAccount.update({
        where: { id: accountId },
        data: { balance: new Prisma.Decimal(account.balance).plus(pnl.toFixed(8)) },
      });
    }
    const balance = account ? (Number(account.balance) + pnl).toFixed(2) : '—';

    const headline =
      reason === 'STOP_LOSS'
        ? '🛑 <b>Стоп-лосс сработал</b>'
        : reason === 'TAKE_PROFIT'
          ? '🎯 <b>Тейк-профит достигнут</b>'
          : `${pnl >= 0 ? '🟢' : '🔴'} <b>Сделка закрыта</b>`;
    void this.telegram?.send(
      `${headline}\n` +
        `Пара: <b>${position.symbol}</b>\n` +
        `Результат: <b>${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}</b> USDT (${pnlPct.toFixed(2)}%)\n` +
        `Баланс: <code>${balance}</code> USDT`,
    );
  }

  private async saveEquitySnapshot(accountId: string): Promise<void> {
    const balances = await this.broker.getBalance();
    const usdt = balances.find((b) => b.asset === 'USDT');
    const usdtFree = usdt ? Number(usdt.free) : 0;
    const open = await this.prisma.position.findMany({
      where: { status: 'OPEN', exchangeAccountId: accountId },
    });
    let heldValue = 0;
    for (const position of open) {
      const candles = await this.broker.getCandles(position.symbol, '1h', 2);
      const price = candles.length > 0 ? candles[candles.length - 1].close : 0;
      heldValue += price * Number(position.quantity);
    }
    const equity = usdtFree + heldValue;
    await this.prisma.exchangeAccount.update({ where: { id: accountId }, data: { balance: equity } });
    await this.prisma.equitySnapshot.create({
      data: { exchangeAccountId: accountId, balance: usdtFree, equity },
    });
  }
}
