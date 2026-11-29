import type { Decimalish, TradeSide } from '../risk/risk-guard.service.js';

export interface BrokerBalance {
  asset: string;
  free: string;
  locked: string;
}

export interface BrokerCandle {
  symbol: string;
  interval: string;
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
}

export interface BrokerPosition {
  symbol: string;
  quantity: number;
}

export interface BrokerPlaceOrderInput {
  accountId: string;
  symbol: string;
  side: TradeSide;
  type: 'MARKET' | 'LIMIT';
  quantity: Decimalish;
  entryPrice: Decimalish;
  stopLoss: Decimalish | null | undefined;
  takeProfit?: Decimalish;
  leverage?: Decimalish;
}

export interface BrokerOrder {
  orderId: string;
  symbol: string;
  status: string;
}

export interface IBrokerConnector {
  getBalance(asset?: string): Promise<BrokerBalance[]>;
  getCandles(symbol: string, interval: string, limit?: number): Promise<BrokerCandle[]>;
  getOpenPositions(): Promise<BrokerPosition[]>;
  placeOrder(input: BrokerPlaceOrderInput): Promise<BrokerOrder>;
}
