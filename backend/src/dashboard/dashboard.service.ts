import { Injectable, Optional } from '@nestjs/common';
import { BinanceConnector } from '../broker/binance.connector.js';
import { PrismaService } from '../database/prisma.service.js';
import { whitelistSymbols } from '../trading/market-screener.service.js';
import { baseAsset } from '../trading/trading-cycle.worker.js';

export interface Holding {
  asset: string;
  amount: string;
  valueUsdt: string;
}

export interface BalanceBreakdown {
  freeUsdt: string;
  holdings: Holding[];
}

const MIN_HOLDING_VALUE_USDT = 1;
const PRICE_TIMEOUT_MS = 3000;
const CACHE_TTL_MS = 15_000;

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

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly broker?: BinanceConnector,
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
    const broker = this.broker;
    if (!broker) {
      return { freeUsdt: '0', holdings: [] };
    }
    try {
      const [balances, openPositions] = await Promise.all([
        broker.getBalance(),
        this.prisma.position.findMany({ where: { status: 'OPEN' }, select: { symbol: true } }),
      ]);
      const usdt = balances.find((b) => b.asset === 'USDT');
      const freeUsdt = usdt ? Number(usdt.free) : 0;

      // Only value assets we actually trade (whitelist) or currently hold — the
      // testnet account is full of dust coins we must not query one by one.
      const allowed = this.allowedAssets(openPositions.map((p) => p.symbol));
      const candidates = balances.filter((b) => {
        if (b.asset === 'USDT') return false;
        if (Number(b.free) + Number(b.locked) <= 0) return false;
        return allowed.has(b.asset.toUpperCase());
      });

      const prices = await Promise.allSettled(
        candidates.map((b) => withTimeout(broker.getTicker24h(`${b.asset}USDT`), PRICE_TIMEOUT_MS)),
      );

      const holdings: Holding[] = [];
      candidates.forEach((balance, index) => {
        const result = prices[index];
        if (result.status !== 'fulfilled') return;
        const amount = Number(balance.free) + Number(balance.locked);
        const valueUsdt = amount * result.value.lastPrice;
        if (valueUsdt > MIN_HOLDING_VALUE_USDT) {
          holdings.push({
            asset: balance.asset,
            amount: formatAmount(amount),
            valueUsdt: valueUsdt.toFixed(2),
          });
        }
      });
      return { freeUsdt: freeUsdt.toString(), holdings };
    } catch {
      return { freeUsdt: '0', holdings: [] };
    }
  }

  private allowedAssets(openSymbols: string[]): Set<string> {
    const allowed = new Set<string>();
    for (const entry of whitelistSymbols()) {
      allowed.add(entry);
      allowed.add(baseAsset(entry));
    }
    for (const symbol of openSymbols) {
      allowed.add(baseAsset(symbol));
    }
    return allowed;
  }
}
