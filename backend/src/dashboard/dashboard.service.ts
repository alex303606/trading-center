import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Position } from '@prisma/client';
import { BinanceConnector } from '../broker/binance.connector.js';
import { PrismaService } from '../database/prisma.service.js';
import { TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import { baseAsset } from '../trading/trading-cycle.worker.js';

export interface Holding {
  asset: string;
  amount: string;
  priceUsdt: string;
  valueUsdt: string;
  sharePct: string;
}

export interface BalanceBreakdown {
  freeUsdt: string;
  holdings: Holding[];
}

export type EnrichedPosition = Position & {
  currentPrice: string;
  unrealizedPnlUsdt: string;
  unrealizedPnlPct: string;
};

export interface WatchedPair {
  symbol: string;
  price: number;
}

const MIN_HOLDING_VALUE_USDT = 1;
const PRICE_TIMEOUT_MS = 3000;
const CACHE_TTL_MS = 15_000;
const POSITIONS_CACHE_TTL_MS = 10_000;

function formatAmount(value: number): string {
  return value.toFixed(6).replace(/\.?0+$/, '');
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

@Injectable()
export class DashboardService {
  private cached: { at: number; value: BalanceBreakdown } | null = null;
  private positionsCache: { at: number; value: EnrichedPosition[] } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly broker?: BinanceConnector,
    @Optional() private readonly telegram?: TelegramNotificationService,
  ) {}

  async getBalanceBreakdown(): Promise<BalanceBreakdown> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < CACHE_TTL_MS) {
      return this.cached.value;
    }
    const value = await this.computeBreakdown();
    this.cached = { at: now, value };
    return value;
  }

  private async computeBreakdown(): Promise<BalanceBreakdown> {
    const account = await this.prisma.exchangeAccount.findFirst({ where: { isActive: true } });
    const balance = Number(account?.balance ?? 0);
    const holdings: Holding[] = [];

    try {
      const positions = await this.prisma.position.findMany({
        where: { status: 'OPEN' },
        orderBy: { openedAt: 'desc' },
      });
      const broker = this.broker;
      if (broker && positions.length > 0) {
        // Each price is fetched independently: an unknown/test token (no *USDT pair)
        // resolves to null and is skipped, never crashing the whole balance request.
        const prices = await Promise.all(
          positions.map((p) =>
            withTimeout(broker.getTickerPrice(p.symbol), PRICE_TIMEOUT_MS).catch(() => null),
          ),
        );
        positions.forEach((position, index) => {
          const price = prices[index];
          if (price == null || !Number.isFinite(price) || price <= 0) return;
          const amount = Number(position.quantity);
          const valueUsdt = amount * price;
          if (valueUsdt > MIN_HOLDING_VALUE_USDT) {
            holdings.push({
              asset: baseAsset(position.symbol),
              amount: formatAmount(amount),
              priceUsdt: price.toFixed(2),
              valueUsdt: valueUsdt.toFixed(2),
              sharePct: balance > 0 ? ((valueUsdt / balance) * 100).toFixed(1) : '0.0',
            });
          }
        });
      }
    } catch {
      // a broken token or broker hiccup must not zero the whole account balance
    }

    // Free cash is derived from the equity so that free + holdings = capital, to the cent.
    const holdingsTotal = holdings.reduce((sum, h) => sum + Number(h.valueUsdt), 0);
    const free = Math.max(0, Math.round((balance - holdingsTotal) * 100) / 100);
    return { freeUsdt: free.toFixed(2), holdings };
  }

  async getWatchedPairs(symbols: string[]): Promise<WatchedPair[]> {
    const broker = this.broker;
    if (!broker) return symbols.map((symbol) => ({ symbol, price: 0 }));
    return Promise.all(
      symbols.map(async (symbol) => {
        const tickerPrice = await withTimeout(broker.getTickerPrice(symbol), PRICE_TIMEOUT_MS).catch(
          () => null,
        );
        if (tickerPrice != null) return { symbol, price: tickerPrice };
        try {
          const candles = await broker.getCandles(symbol, '1h', 1);
          return { symbol, price: candles.length > 0 ? candles[0].close : 0 };
        } catch {
          return { symbol, price: 0 };
        }
      }),
    );
  }

  async getOpenPositions(): Promise<EnrichedPosition[]> {
    const now = Date.now();
    if (this.positionsCache && now - this.positionsCache.at < POSITIONS_CACHE_TTL_MS) {
      return this.positionsCache.value;
    }
    const value = await this.computeOpenPositions();
    this.positionsCache = { at: now, value };
    return value;
  }

  private async computeOpenPositions(): Promise<EnrichedPosition[]> {
    const positions = await this.prisma.position.findMany({
      where: { status: 'OPEN' },
      orderBy: { openedAt: 'desc' },
    });
    const broker = this.broker;
    const unavailable = (position: Position): EnrichedPosition => ({
      ...position,
      currentPrice: '—',
      unrealizedPnlUsdt: '—',
      unrealizedPnlPct: '—',
    });
    if (!broker || positions.length === 0) {
      return positions.map(unavailable);
    }

    const prices = await Promise.allSettled(
      positions.map((p) => withTimeout(broker.getTicker24h(p.symbol), PRICE_TIMEOUT_MS)),
    );
    return positions.map((position, index) => {
      const result = prices[index];
      if (result.status !== 'fulfilled') return unavailable(position);
      const current = result.value.lastPrice;
      const entry = Number(position.entryPrice);
      const quantity = Number(position.quantity);
      const pnl = (current - entry) * quantity;
      const pnlPct = entry > 0 ? ((current - entry) / entry) * 100 : 0;
      return {
        ...position,
        currentPrice: current.toString(),
        unrealizedPnlUsdt: pnl.toFixed(2),
        unrealizedPnlPct: pnlPct.toFixed(2),
      };
    });
  }

  async closePositionManually(
    positionId: string,
  ): Promise<{ status: 'closed'; positionId: string; exitPrice: number; realizedPnl: number }> {
    const position = await this.prisma.position.findFirst({
      where: { id: positionId, status: 'OPEN' },
    });
    if (!position) {
      throw new NotFoundException('Открытая позиция не найдена');
    }
    const broker = this.broker;
    if (!broker) {
      throw new BadRequestException('Биржа недоступна');
    }

    // Release the protective OCO/stop and sell the actual free balance (floor to stepSize).
    const order = await broker.safeSellPosition(position.symbol, Number(position.quantity));
    const exitPrice = order.price;
    const entry = Number(position.entryPrice);
    const quantity = order.quantity;
    const fee = entry * quantity * 0.001 + exitPrice * quantity * 0.001;
    const realizedPnl = (exitPrice - entry) * quantity - fee;
    const pnlPct = entry > 0 && quantity > 0 ? (realizedPnl / (entry * quantity)) * 100 : 0;
    const closedAt = new Date();

    const closed = await this.prisma.position.updateMany({
      where: { id: position.id, status: 'OPEN' },
      data: { status: 'CLOSED', closedAt },
    });
    if (closed.count === 0) {
      throw new BadRequestException('Позиция уже закрыта');
    }
    await this.prisma.trade.create({
      data: {
        exchangeAccountId: position.exchangeAccountId,
        symbol: position.symbol,
        side: position.side,
        quantity: position.quantity,
        entryPrice: position.entryPrice,
        exitPrice,
        stopLoss: position.stopLoss,
        takeProfit: position.takeProfit,
        fee,
        netProfit: realizedPnl,
        pnlPct,
        openedAt: position.openedAt,
        closedAt,
      },
    });

    const account = await this.prisma.exchangeAccount.findUnique({
      where: { id: position.exchangeAccountId },
    });
    if (account) {
      await this.prisma.exchangeAccount.update({
        where: { id: account.id },
        data: { balance: new Prisma.Decimal(account.balance).plus(realizedPnl.toFixed(8)) },
      });
    }

    void this.telegram?.send(
      `🔴 <b>Позиция закрыта вручную</b>\n` +
        `Пара: <b>${position.symbol}</b>\n` +
        `Цена выхода: <code>${exitPrice}</code>\n` +
        `PnL: <b>${realizedPnl >= 0 ? '+' : ''}${realizedPnl.toFixed(2)}</b> USDT (${pnlPct.toFixed(2)}%)`,
    );

    return { status: 'closed', positionId: position.id, exitPrice, realizedPnl };
  }
}
