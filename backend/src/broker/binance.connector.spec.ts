import type { Spot } from '@binance/connector-typescript';
import type { RiskGuardService } from '../risk/risk-guard.service.js';
import { BinanceConnector, OrderRejectedError } from './binance.connector.js';

const makeConnector = (riskGuard: Partial<RiskGuardService>, client: Partial<Spot>) =>
  new BinanceConnector(riskGuard as RiskGuardService, client as Spot);

describe('BinanceConnector.placeOrder (risk gate)', () => {
  it('does not send an order to the exchange when RiskGuard rejects', async () => {
    const newOrder = vi.fn();
    const client = { newOrder } as unknown as Spot;
    const preTradeCheck = vi.fn().mockResolvedValue({
      allowed: false,
      reason: 'risk 0.9% is outside the 1-2% corridor',
    });
    const connector = makeConnector({ preTradeCheck }, client);

    await expect(
      connector.placeOrder({
        accountId: 'acc1',
        symbol: 'BTCUSDT',
        side: 'LONG',
        type: 'MARKET',
        quantity: 1,
        entryPrice: 100,
        stopLoss: 99.1,
      }),
    ).rejects.toThrow(OrderRejectedError);

    expect(preTradeCheck).toHaveBeenCalledTimes(1);
    expect(newOrder).not.toHaveBeenCalled();
  });

  it('sends the order to the exchange when RiskGuard allows', async () => {
    const newOrder = vi.fn().mockResolvedValue({ orderId: 123, symbol: 'BTCUSDT', status: 'FILLED' });
    const client = { newOrder } as unknown as Spot;
    const connector = makeConnector({ preTradeCheck: vi.fn().mockResolvedValue({ allowed: true }) }, client);

    const order = await connector.placeOrder({
      accountId: 'acc1',
      symbol: 'BTCUSDT',
      side: 'LONG',
      type: 'MARKET',
      quantity: 1,
      entryPrice: 100,
      stopLoss: 99,
    });

    expect(newOrder).toHaveBeenCalledTimes(1);
    expect(order.orderId).toBe('123');
    expect(order.status).toBe('FILLED');
  });

  it('maps LONG to BUY and SHORT to SELL with LIMIT price', async () => {
    const newOrder = vi.fn().mockResolvedValue({ orderId: 1, symbol: 'BTCUSDT', status: 'NEW' });
    const client = { newOrder } as unknown as Spot;
    const connector = makeConnector({ preTradeCheck: vi.fn().mockResolvedValue({ allowed: true }) }, client);

    await connector.placeOrder({
      accountId: 'acc1',
      symbol: 'BTCUSDT',
      side: 'SHORT',
      type: 'LIMIT',
      quantity: 1,
      entryPrice: 100,
      stopLoss: 101,
    });

    expect(newOrder).toHaveBeenCalledWith(
      'BTCUSDT',
      'SELL',
      'LIMIT',
      expect.objectContaining({ price: 100, quantity: 1 }),
    );
  });

  it('passes the trade intent into preTradeCheck with stopLoss', async () => {
    const newOrder = vi.fn().mockResolvedValue({ orderId: 1, symbol: 'BTCUSDT', status: 'NEW' });
    const client = { newOrder } as unknown as Spot;
    const preTradeCheck = vi.fn().mockResolvedValue({ allowed: true });
    const connector = makeConnector({ preTradeCheck }, client);

    await connector.placeOrder({
      accountId: 'acc1',
      symbol: 'ETHUSDT',
      side: 'LONG',
      type: 'MARKET',
      quantity: 0.5,
      entryPrice: 3000,
      stopLoss: 2970,
      leverage: 2,
    });

    expect(preTradeCheck).toHaveBeenCalledWith('acc1', {
      side: 'LONG',
      entryPrice: 3000,
      stopLoss: 2970,
      takeProfit: undefined,
      quantity: 0.5,
      leverage: 2,
    });
  });

  it('attaches a protective OCO order after a successful entry', async () => {
    const newOrder = vi.fn().mockResolvedValue({ orderId: 1, symbol: 'BTCUSDT', status: 'FILLED' });
    const newOco = vi.fn().mockResolvedValue({ orderListId: 7 });
    const client = { newOrder, newOco } as unknown as Spot;
    const connector = makeConnector({ preTradeCheck: vi.fn().mockResolvedValue({ allowed: true }) }, client);

    const order = await connector.placeOrder({
      accountId: 'acc1',
      symbol: 'BTCUSDT',
      side: 'LONG',
      type: 'MARKET',
      quantity: 1,
      entryPrice: 100,
      stopLoss: 99,
      takeProfit: 103,
    });

    expect(order.ocoPlaced).toBe(true);
    expect(order.ocoError).toBeNull();
    expect(newOco).toHaveBeenCalledTimes(1);
    expect(newOco).toHaveBeenCalledWith(
      'BTCUSDT',
      'SELL',
      1,
      'LIMIT_MAKER',
      'STOP_LOSS_LIMIT',
      expect.objectContaining({ abovePrice: 103, belowStopPrice: 99 }),
    );
  });

  it('reports an OCO failure without throwing after the entry', async () => {
    const newOrder = vi.fn().mockResolvedValue({ orderId: 1, symbol: 'BTCUSDT', status: 'FILLED' });
    const newOco = vi.fn().mockRejectedValue(new Error('OCO rejected'));
    const client = { newOrder, newOco } as unknown as Spot;
    const connector = makeConnector({ preTradeCheck: vi.fn().mockResolvedValue({ allowed: true }) }, client);

    const order = await connector.placeOrder({
      accountId: 'acc1',
      symbol: 'BTCUSDT',
      side: 'LONG',
      type: 'MARKET',
      quantity: 1,
      entryPrice: 100,
      stopLoss: 99,
      takeProfit: 103,
    });

    expect(order.status).toBe('FILLED');
    expect(order.ocoPlaced).toBe(false);
    expect(order.ocoError).toContain('OCO rejected');
  });
});

describe('BinanceConnector.market data', () => {
  it('maps myTrades to recent trades', async () => {
    const accountTradeList = vi.fn().mockResolvedValue([
      { price: '110', qty: '1', commission: '0.11', commissionAsset: 'USDT', time: 123, isBuyer: false },
    ]);
    const client = { accountTradeList } as unknown as Spot;
    const connector = makeConnector({}, client);

    const trades = await connector.getRecentTrades('BTCUSDT', 100);

    expect(accountTradeList).toHaveBeenCalledWith('BTCUSDT', { startTime: 100 });
    expect(trades[0]).toMatchObject({ price: 110, quantity: 1, commission: 0.11, isBuyer: false });
  });

  it('maps the 24h ticker to quote volume and last price', async () => {
    const ticker24hr = vi.fn().mockResolvedValue({
      symbol: 'BTCUSDT',
      quoteVolume: '123456789',
      lastPrice: '50000',
    });
    const client = { ticker24hr } as unknown as Spot;
    const connector = makeConnector({}, client);

    const ticker = await connector.getTicker24h('BTCUSDT');

    expect(ticker24hr).toHaveBeenCalledWith({ symbol: 'BTCUSDT' });
    expect(ticker).toEqual({ symbol: 'BTCUSDT', quoteVolume: 123456789, lastPrice: 50000 });
  });

  it('maps raw klines to OHLCV candles', async () => {
    const uiklines = vi.fn().mockResolvedValue([
      [1700000000000, '100', '110', '120', '105', '50', 1700003600000],
    ]);
    const client = { uiklines } as unknown as Spot;
    const connector = makeConnector({}, client);

    const candles = await connector.getCandles('BTCUSDT', '1h', 1);

    expect(uiklines).toHaveBeenCalledWith('BTCUSDT', '1h', { limit: 1 });
    expect(candles[0]).toMatchObject({
      symbol: 'BTCUSDT',
      interval: '1h',
      open: 100,
      high: 110,
      low: 120,
      close: 105,
      volume: 50,
    });
  });

  it('maps account balances and filters by asset', async () => {
    const accountInformation = vi.fn().mockResolvedValue({
      balances: [
        { asset: 'BTC', free: '0.1', locked: '0.05' },
        { asset: 'USDT', free: '1000', locked: '0' },
      ],
    });
    const client = { accountInformation } as unknown as Spot;
    const connector = makeConnector({}, client);

    const btc = await connector.getBalance('btc');
    expect(btc).toEqual([{ asset: 'BTC', free: '0.1', locked: '0.05' }]);

    const all = await connector.getBalance();
    expect(all).toHaveLength(2);
  });

  it('derives open positions from non-zero balances', async () => {
    const accountInformation = vi.fn().mockResolvedValue({
      balances: [{ asset: 'BTC', free: '0.1', locked: '0.05' }],
    });
    const client = { accountInformation } as unknown as Spot;
    const connector = makeConnector({}, client);

    const positions = await connector.getOpenPositions();
    expect(positions).toHaveLength(1);
    expect(positions[0].symbol).toBe('BTC');
    expect(positions[0].quantity).toBeCloseTo(0.15);
  });
});
