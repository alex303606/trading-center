import { Injectable, Optional } from '@nestjs/common';
import { Interval, OrderType, Side, Spot } from '@binance/connector-typescript';
import { RiskGuardService } from '../risk/risk-guard.service.js';
import type {
  BrokerBalance,
  BrokerCandle,
  BrokerOrder,
  BrokerPlaceOrderInput,
  BrokerPosition,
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

  async placeOrder(input: BrokerPlaceOrderInput): Promise<BrokerOrder> {
    // Risk gate is mandatory: no request reaches the exchange before this passes.
    const check = await this.riskGuard.preTradeCheck(input.accountId, {
      side: input.side,
      entryPrice: input.entryPrice,
      stopLoss: input.stopLoss,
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

    return {
      orderId: String(order.orderId),
      symbol: order.symbol,
      status: order.status ?? 'NEW',
    };
  }
}
