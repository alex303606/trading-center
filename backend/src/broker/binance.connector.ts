import { Injectable, Optional } from '@nestjs/common';
import { Interval, OrderListAboveBelowType, OrderType, Side, Spot } from '@binance/connector-typescript';
import { Prisma } from '@prisma/client';
import { RiskGuardService } from '../risk/risk-guard.service.js';
import type { Decimalish } from '../risk/risk-guard.service.js';
import type {
  BrokerBalance,
  BrokerCandle,
  BrokerOcoInput,
  BrokerOrder,
  BrokerPlaceOrderInput,
  BrokerPosition,
  BrokerTicker,
  BrokerTrade,
  IBrokerConnector,
} from './i-broker.connector.js';

const TESTNET_BASE_URL = 'https://testnet.binance.vision';
const PUBLIC_KLINES_URL = 'https://api.binance.com/api/v3/klines';
const FILTERS_TTL_MS = 60 * 60 * 1000;
const FALLBACK_STEP_SIZE = '0.001';
const FALLBACK_TICK_SIZE = '0.01';

export interface SymbolFilters {
  stepSize: Prisma.Decimal;
  tickSize: Prisma.Decimal;
}

export class OrderRejectedError extends Error {
  constructor(reason: string) {
    super(`order rejected by risk guard: ${reason}`);
    this.name = 'OrderRejectedError';
  }
}

// Round DOWN to the exchange step. Returns a number normally, or a fixed-point
// string when the value is < 1e-6 so `String(number)` never emits `1e-7`.
export function roundToStep(value: Decimalish, step: Prisma.Decimal): number | string {
  if (step.lte(0)) return Number(value);
  const rounded = new Prisma.Decimal(value).div(step).floor().times(step);
  const fixed = rounded.toFixed(step.decimalPlaces());
  const numeric = Number(fixed);
  return numeric !== 0 && Math.abs(numeric) < 1e-6 ? fixed : numeric;
}

function buildSpotClient(): Spot {
  const apiKey = process.env.BINANCE_API_KEY ?? '';
  const apiSecret = process.env.BINANCE_API_SECRET ?? '';
  const testnet = (process.env.BINANCE_TESTNET ?? 'true') === 'true';
  return new Spot(apiKey, apiSecret, testnet ? { baseURL: TESTNET_BASE_URL } : undefined);
}

@Injectable()
export class BinanceConnector implements IBrokerConnector {
  private readonly client: Spot;
  private readonly filtersCache = new Map<string, { at: number; filters: SymbolFilters }>();

  constructor(
    private readonly riskGuard: RiskGuardService,
    @Optional() client?: Spot,
  ) {
    this.client = client ?? buildSpotClient();
  }

  private baseAsset(symbol: string): string {
    return symbol.endsWith('USDT') ? symbol.slice(0, -4) : symbol;
  }

  async getSymbolFilters(symbol: string): Promise<SymbolFilters> {
    const cached = this.filtersCache.get(symbol);
    const now = Date.now();
    if (cached && now - cached.at < FILTERS_TTL_MS) {
      return cached.filters;
    }
    const filters = await this.loadSymbolFilters(symbol);
    this.filtersCache.set(symbol, { at: now, filters });
    return filters;
  }

  private async loadSymbolFilters(symbol: string): Promise<SymbolFilters> {
    try {
      const info = await this.client.exchangeInformation({ symbol });
      const entry = info.symbols?.find((s) => s.symbol === symbol) ?? info.symbols?.[0];
      const list = (entry?.filters ?? []) as {
        filterType?: string;
        stepSize?: string;
        tickSize?: string;
      }[];
      const lot = list.find((f) => f.filterType === 'LOT_SIZE');
      const price = list.find((f) => f.filterType === 'PRICE_FILTER');
      return {
        stepSize: new Prisma.Decimal(lot?.stepSize ?? FALLBACK_STEP_SIZE),
        tickSize: new Prisma.Decimal(price?.tickSize ?? FALLBACK_TICK_SIZE),
      };
    } catch {
      // exchangeInfo unavailable (offline/test) — safe defaults keep orders working.
      return {
        stepSize: new Prisma.Decimal(FALLBACK_STEP_SIZE),
        tickSize: new Prisma.Decimal(FALLBACK_TICK_SIZE),
      };
    }
  }

  async getBalance(asset?: string): Promise<BrokerBalance[]> {
    const account = await this.client.accountInformation({ omitZeroBalances: true });
    return account.balances
      .filter((b) => !asset || b.asset === asset.toUpperCase())
      .map((b) => ({ asset: b.asset, free: b.free, locked: b.locked }));
  }

  async getCandles(symbol: string, interval: string, limit = 100): Promise<BrokerCandle[]> {
    // Market data is public and keyless; the testnet Spot client carries almost no
    // history, so fall back to the public REST klines to get a full window.
    try {
      const klines = await this.client.uiklines(symbol, interval as Interval, { limit });
      if (klines.length >= limit) {
        return klines.map((k) => this.mapKline(symbol, interval, k));
      }
    } catch {
      // fall through to the public endpoint
    }
    return this.fetchPublicKlines(symbol, interval, limit);
  }

  private mapKline(symbol: string, interval: string, k: (number | string)[]): BrokerCandle {
    return {
      symbol,
      interval,
      openTime: Number(k[0]),
      open: Number(k[1]),
      high: Number(k[2]),
      low: Number(k[3]),
      close: Number(k[4]),
      volume: Number(k[5]),
      closeTime: Number(k[6]),
    };
  }

  private async fetchPublicKlines(symbol: string, interval: string, limit: number): Promise<BrokerCandle[]> {
    const url = `${PUBLIC_KLINES_URL}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`public klines ${res.status} for ${symbol} ${interval}`);
    }
    const data = (await res.json()) as (number | string)[][];
    return data.map((k) => this.mapKline(symbol, interval, k));
  }

  async getOpenPositions(): Promise<BrokerPosition[]> {
    const balances = await this.getBalance();
    return balances.map((b) => ({ symbol: b.asset, quantity: Number(b.free) + Number(b.locked) }));
  }

  async getRecentTrades(symbol: string, startTime?: number): Promise<BrokerTrade[]> {
    const trades = await this.client.accountTradeList(
      symbol,
      startTime != null ? { startTime } : undefined,
    );
    return trades.map((t) => ({
      price: Number(t.price),
      quantity: Number(t.qty),
      commission: Number(t.commission),
      commissionAsset: t.commissionAsset,
      time: t.time,
      isBuyer: t.isBuyer,
    }));
  }

  async getTicker24h(symbol: string): Promise<BrokerTicker> {
    const ticker = await this.client.ticker24hr({ symbol });
    const item = Array.isArray(ticker) ? ticker[0] : ticker;
    return { symbol, quoteVolume: Number(item.quoteVolume), lastPrice: Number(item.lastPrice) };
  }

  // Safe price: a token without a *USDT pair (or a failed call) yields null, never an exception.
  async getTickerPrice(symbol: string): Promise<number | null> {
    try {
      return (await this.getTicker24h(symbol)).lastPrice;
    } catch {
      return null;
    }
  }

  async placeOrder(input: BrokerPlaceOrderInput): Promise<BrokerOrder> {
    // Risk gate is mandatory: no request reaches the exchange before this passes.
    const check = await this.riskGuard.preTradeCheck(input.accountId, {
      side: input.side,
      entryPrice: input.entryPrice,
      stopLoss: input.stopLoss,
      takeProfit: input.takeProfit,
      quantity: input.quantity,
      leverage: input.leverage,
    });
    if (!check.allowed) {
      throw new OrderRejectedError(check.reason ?? 'order rejected');
    }

    const filters = await this.getSymbolFilters(input.symbol);
    const side = input.side === 'LONG' ? Side.BUY : Side.SELL;
    const type = input.type === 'MARKET' ? OrderType.MARKET : OrderType.LIMIT;
    // Values are sent as strings where needed to avoid `1e-7` notation (SDK builds a query string).
    const order = await this.client.newOrder(input.symbol, side, type, {
      quantity: roundToStep(input.quantity, filters.stepSize),
      ...(input.type === 'LIMIT' ? { price: roundToStep(input.entryPrice, filters.tickSize) } : {}),
    } as never);

    // A spot MARKET BUY keeps its 0.1% fee in the bought coin, so the sellable
    // balance is smaller than the sized amount. Use the actual free balance.
    let quantity = Number(roundToStep(input.quantity, filters.stepSize));
    if (input.type === 'MARKET') {
      try {
        const balances = await this.getBalance(this.baseAsset(input.symbol));
        if (balances.length > 0) {
          quantity = Number(roundToStep(balances[0].free, filters.stepSize));
        }
      } catch {
        // keep the sized quantity
      }
    }

    // Attach a protective OCO (stop-loss + take-profit) on the exchange side.
    // Best effort: the entry is already live, a failure is reported, not thrown.
    let ocoPlaced = false;
    let ocoError: string | null = null;
    if (input.takeProfit !== null && input.takeProfit !== undefined && input.stopLoss !== null && input.stopLoss !== undefined) {
      try {
        await this.placeOcoOrder({
          symbol: input.symbol,
          side: input.side,
          quantity,
          stopLoss: input.stopLoss,
          takeProfit: input.takeProfit,
        });
        ocoPlaced = true;
      } catch (error) {
        ocoError = error instanceof Error ? error.message : String(error);
      }
    }

    return {
      orderId: String(order.orderId),
      symbol: order.symbol,
      status: order.status ?? 'NEW',
      quantity,
      ocoPlaced,
      ocoError,
    };
  }

  async placeOcoOrder(input: BrokerOcoInput): Promise<unknown> {
    const filters = await this.getSymbolFilters(input.symbol);
    const side = input.side === 'LONG' ? Side.SELL : Side.BUY;
    const aboveType =
      input.side === 'LONG' ? OrderListAboveBelowType.LIMIT_MAKER : OrderListAboveBelowType.STOP_LOSS_LIMIT;
    const belowType =
      input.side === 'LONG' ? OrderListAboveBelowType.STOP_LOSS_LIMIT : OrderListAboveBelowType.LIMIT_MAKER;

    const quantity = roundToStep(input.quantity, filters.stepSize);
    const stopLoss = roundToStep(input.stopLoss, filters.tickSize);
    const takeProfit = roundToStep(input.takeProfit, filters.tickSize);
    // SELL stop-limit must sit strictly below its trigger, else Binance rejects it.
    const stopLimitPrice = roundToStep(new Prisma.Decimal(input.stopLoss).times(0.998), filters.tickSize);
    const options =
      input.side === 'LONG'
        ? { abovePrice: takeProfit, belowStopPrice: stopLoss, belowPrice: stopLimitPrice }
        : { aboveStopPrice: stopLoss, abovePrice: stopLoss, belowPrice: takeProfit };

    return this.client.newOco(input.symbol, side, quantity as never, aboveType, belowType, options as never);
  }

  // Cancel every protective order on the symbol so the base asset is no longer locked.
  async cancelOpenOrders(symbol: string): Promise<number> {
    const cancelled = await this.client.cancelAllOpenOrdersOnASymbol(symbol);
    return Array.isArray(cancelled) ? cancelled.length : 0;
  }

  // Market exit that bypasses the risk gate: closing an existing position is not a new entry.
  async placeMarketOrder(
    symbol: string,
    side: 'BUY' | 'SELL',
    quantity: Decimalish,
  ): Promise<{ orderId: string; price: number; quantity: number }> {
    const filters = await this.getSymbolFilters(symbol);
    const rounded = roundToStep(quantity, filters.stepSize);
    const order = await this.client.newOrder(
      symbol,
      side === 'BUY' ? Side.BUY : Side.SELL,
      OrderType.MARKET,
      { quantity: rounded } as never,
    );

    const fills = order.fills ?? [];
    const filledQty = fills.reduce((sum, f) => sum + Number(f.qty), 0);
    const filledQuote = fills.reduce((sum, f) => sum + Number(f.price) * Number(f.qty), 0);
    let price = filledQty > 0 ? filledQuote / filledQty : 0;
    if (!price) {
      const executed = Number(order.executedQty ?? 0);
      const quote = Number(order.cummulativeQuoteQty ?? 0);
      price = executed > 0 && quote > 0 ? quote / executed : 0;
    }
    if (!price) {
      price = (await this.getTicker24h(symbol)).lastPrice;
    }

    return { orderId: String(order.orderId), price, quantity: Number(rounded) };
  }

  // Sell everything we can for a position: release the protective OCO, wait out a
  // possible 1ms lock, then market-sell the actual free balance (floor to stepSize).
  async safeSellPosition(
    symbol: string,
    fallbackQty: number,
  ): Promise<{ orderId: string; price: number; quantity: number }> {
    const base = this.baseAsset(symbol);
    const baseBalance = async () => {
      const balances = await this.getBalance(base);
      return balances[0] ?? null;
    };

    await this.cancelOpenOrders(symbol).catch(() => undefined);
    let balance = await baseBalance();
    if (balance && Number(balance.locked) > 0) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await this.cancelOpenOrders(symbol).catch(() => undefined);
      balance = await baseBalance();
    }

    const filters = await this.getSymbolFilters(symbol);
    const free = balance ? Number(balance.free) : 0;
    const quantity = Number(roundToStep(free > 0 ? free : fallbackQty, filters.stepSize));
    return this.placeMarketOrder(symbol, 'SELL', quantity);
  }
}
