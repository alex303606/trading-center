import { Injectable, Optional } from '@nestjs/common';
import { Interval, OrderListAboveBelowType, OrderType, Side, Spot } from '@binance/connector-typescript';
import { RiskGuardService } from '../risk/risk-guard.service.js';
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

export class OrderRejectedError extends Error {
  constructor(reason: string) {
    super(`order rejected by risk guard: ${reason}`);
    this.name = 'OrderRejectedError';
  }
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

  constructor(
    private readonly riskGuard: RiskGuardService,
    @Optional() client?: Spot,
  ) {
    this.client = client ?? buildSpotClient();
  }

  async getBalance(asset?: string): Promise<BrokerBalance[]> {
    const account = await this.client.accountInformation({ omitZeroBalances: true });
    return account.balances
      .filter((b) => !asset || b.asset === asset.toUpperCase())
      .map((b) => ({ asset: b.asset, free: b.free, locked: b.locked }));
  }

  async getCandles(symbol: string, interval: string, limit = 100): Promise<BrokerCandle[]> {
    const klines = await this.client.uiklines(symbol, interval as Interval, { limit });
    return klines.map((k) => ({
      symbol,
      interval,
      openTime: Number(k[0]),
      open: Number(k[1]),
      high: Number(k[2]),
      low: Number(k[3]),
      close: Number(k[4]),
      volume: Number(k[5]),
      closeTime: Number(k[6]),
    }));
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

    const side = input.side === 'LONG' ? Side.BUY : Side.SELL;
    const type = input.type === 'MARKET' ? OrderType.MARKET : OrderType.LIMIT;
    const order = await this.client.newOrder(input.symbol, side, type, {
      quantity: Number(input.quantity),
      ...(input.type === 'LIMIT' ? { price: Number(input.entryPrice) } : {}),
    });

    // Attach a protective OCO (stop-loss + take-profit) on the exchange side.
    // Best effort: the entry is already live, a failure is reported, not thrown.
    let ocoPlaced = false;
    let ocoError: string | null = null;
    if (input.takeProfit !== null && input.takeProfit !== undefined && input.stopLoss !== null && input.stopLoss !== undefined) {
      try {
        await this.placeOcoOrder({
          symbol: input.symbol,
          side: input.side,
          quantity: Number(input.quantity),
          stopLoss: Number(input.stopLoss),
          takeProfit: Number(input.takeProfit),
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
      ocoPlaced,
      ocoError,
    };
  }

  async placeOcoOrder(input: BrokerOcoInput): Promise<unknown> {
    const side = input.side === 'LONG' ? Side.SELL : Side.BUY;
    const aboveType =
      input.side === 'LONG' ? OrderListAboveBelowType.LIMIT_MAKER : OrderListAboveBelowType.STOP_LOSS_LIMIT;
    const belowType =
      input.side === 'LONG' ? OrderListAboveBelowType.STOP_LOSS_LIMIT : OrderListAboveBelowType.LIMIT_MAKER;
    const options =
      input.side === 'LONG'
        ? { abovePrice: input.takeProfit, belowStopPrice: input.stopLoss, belowPrice: input.stopLoss }
        : { aboveStopPrice: input.stopLoss, abovePrice: input.stopLoss, belowPrice: input.takeProfit };
    return this.client.newOco(input.symbol, side, input.quantity, aboveType, belowType, options);
  }
}
