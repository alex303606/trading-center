import type { Spot } from '@binance/connector-typescript';
import type { RiskGuardService } from '../risk/risk-guard.service.js';
import { BinanceConnector, OrderRejectedError, roundToStep } from './binance.connector.js';
import { Prisma } from '@prisma/client';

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

  it('falls back to public klines when the client returns fewer candles than requested', async () => {
    const uiklines = vi.fn().mockResolvedValue([]);
    const client = { uiklines } as unknown as Spot;
    const connector = makeConnector({}, client);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        [1700000000000, '100', '110', '120', '105', '50', 1700003600000],
        [1700003600000, '105', '115', '125', '110', '60', 1700007200000],
      ],
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const candles = await connector.getCandles('BTCUSDT', '1h', 1000);
      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=1000',
      );
      expect(candles).toHaveLength(2);
      expect(candles[0]).toMatchObject({ symbol: 'BTCUSDT', open: 100, close: 105 });
    } finally {
      vi.unstubAllGlobals();
    }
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

const step = (value: string) => new Prisma.Decimal(value);

const filtersResponse = (symbol: string, stepSize: string, tickSize: string) => ({
  symbols: [
    {
      symbol,
      filters: [
        { filterType: 'LOT_SIZE', minQty: stepSize, maxQty: '1000000', stepSize },
        { filterType: 'PRICE_FILTER', minPrice: tickSize, maxPrice: '1000000', tickSize },
      ],
    },
  ],
});

describe('roundToStep', () => {
  it('floors a quantity down to the step size', () => {
    expect(roundToStep(0.1234567, step('0.001'))).toBe(0.123);
    expect(roundToStep(1.999, step('0.01'))).toBe(1.99);
  });

  it('keeps exact multiples unchanged', () => {
    expect(roundToStep(1, step('0.001'))).toBe(1);
    expect(roundToStep(100.5, step('0.01'))).toBe(100.5);
  });

  it('returns a plain string instead of 1e-7 notation for tiny values', () => {
    expect(roundToStep(0.00000015, step('0.0000001'))).toBe('0.0000001');
  });
});

describe('BinanceConnector.getSymbolFilters', () => {
  it('reads LOT_SIZE.stepSize and PRICE_FILTER.tickSize from exchangeInformation', async () => {
    const exchangeInformation = vi.fn().mockResolvedValue(filtersResponse('BTCUSDT', '0.00001', '0.1'));
    const client = { exchangeInformation } as unknown as Spot;
    const connector = makeConnector({}, client);

    const filters = await connector.getSymbolFilters('BTCUSDT');

    expect(exchangeInformation).toHaveBeenCalledWith({ symbol: 'BTCUSDT' });
    expect(filters.stepSize.toString()).toBe('0.00001');
    expect(filters.tickSize.toString()).toBe('0.1');
  });

  it('caches filters for an hour', async () => {
    const exchangeInformation = vi.fn().mockResolvedValue(filtersResponse('BTCUSDT', '0.001', '0.01'));
    const client = { exchangeInformation } as unknown as Spot;
    const connector = makeConnector({}, client);

    await connector.getSymbolFilters('BTCUSDT');
    await connector.getSymbolFilters('BTCUSDT');

    expect(exchangeInformation).toHaveBeenCalledTimes(1);
  });

  it('falls back to 0.001/0.01 when exchangeInformation is unavailable', async () => {
    const client = {} as unknown as Spot;
    const connector = makeConnector({}, client);

    const filters = await connector.getSymbolFilters('BTCUSDT');

    expect(filters.stepSize.toString()).toBe('0.001');
    expect(filters.tickSize.toString()).toBe('0.01');
  });
});

describe('BinanceConnector rounds order values to exchange filters', () => {
  it('rounds quantity to stepSize and price to tickSize on a LIMIT order', async () => {
    const newOrder = vi.fn().mockResolvedValue({ orderId: 1, symbol: 'BTCUSDT', status: 'NEW' });
    const exchangeInformation = vi.fn().mockResolvedValue(filtersResponse('BTCUSDT', '0.001', '0.01'));
    const client = { newOrder, exchangeInformation } as unknown as Spot;
    const connector = makeConnector({ preTradeCheck: vi.fn().mockResolvedValue({ allowed: true }) }, client);

    await connector.placeOrder({
      accountId: 'acc1',
      symbol: 'BTCUSDT',
      side: 'LONG',
      type: 'LIMIT',
      quantity: 0.1234567,
      entryPrice: 100.005,
      stopLoss: 99,
      takeProfit: 103,
    });

    expect(newOrder).toHaveBeenCalledWith('BTCUSDT', 'BUY', 'LIMIT', {
      quantity: 0.123,
      price: 100,
    });
  });

  it('rounds OCO quantity and prices to the symbols filters', async () => {
    const newOco = vi.fn().mockResolvedValue({ orderListId: 7 });
    const exchangeInformation = vi.fn().mockResolvedValue(filtersResponse('BTCUSDT', '0.001', '0.01'));
    const client = { newOco, exchangeInformation } as unknown as Spot;
    const connector = makeConnector({}, client);

    await connector.placeOcoOrder({
      symbol: 'BTCUSDT',
      side: 'LONG',
      quantity: 1.23456,
      stopLoss: 99.999,
      takeProfit: 103.333,
    });

    expect(newOco).toHaveBeenCalledWith(
      'BTCUSDT',
      'SELL',
      1.234,
      'LIMIT_MAKER',
      'STOP_LOSS_LIMIT',
      { abovePrice: 103.33, belowStopPrice: 99.99, belowPrice: 99.79 },
    );
  });
});

describe('BinanceConnector.placeOrder actual post-fee quantity', () => {
  it('places the OCO on the actual free balance after a MARKET BUY', async () => {
    const newOrder = vi.fn().mockResolvedValue({ orderId: 1, symbol: 'BTCUSDT', status: 'FILLED' });
    const newOco = vi.fn().mockResolvedValue({ orderListId: 7 });
    const accountInformation = vi
      .fn()
      .mockResolvedValue({ balances: [{ asset: 'BTC', free: '0.998', locked: '0' }] });
    const client = { newOrder, newOco, accountInformation } as unknown as Spot;
    const connector = makeConnector(
      { preTradeCheck: vi.fn().mockResolvedValue({ allowed: true }) },
      client,
    );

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

    // 0.1% fee was taken from the bought coin → the sellable balance is 0.998
    expect(order.quantity).toBeCloseTo(0.998, 3);
    expect(newOco).toHaveBeenCalledWith(
      'BTCUSDT',
      'SELL',
      0.998,
      'LIMIT_MAKER',
      'STOP_LOSS_LIMIT',
      expect.anything(),
    );
  });
});

describe('BinanceConnector.safeSellPosition', () => {
  it('waits out a lock and re-cancels before selling the free balance', async () => {
    const newOrder = vi.fn().mockResolvedValue({
      orderId: 9,
      symbol: 'BTCUSDT',
      status: 'FILLED',
      fills: [{ price: '98', qty: '0.998', commission: '0', commissionAsset: 'BTC' }],
    });
    const cancelAllOpenOrdersOnASymbol = vi.fn().mockResolvedValue([]);
    const accountInformation = vi
      .fn()
      .mockResolvedValueOnce({ balances: [{ asset: 'BTC', free: '0', locked: '1' }] })
      .mockResolvedValueOnce({ balances: [{ asset: 'BTC', free: '0.998', locked: '0' }] });
    const client = { newOrder, cancelAllOpenOrdersOnASymbol, accountInformation } as unknown as Spot;
    const connector = makeConnector({}, client);

    const result = await connector.safeSellPosition('BTCUSDT', 1);

    expect(cancelAllOpenOrdersOnASymbol).toHaveBeenCalledTimes(2);
    expect(newOrder).toHaveBeenCalledWith('BTCUSDT', 'SELL', 'MARKET', { quantity: 0.998 });
    expect(result.quantity).toBeCloseTo(0.998, 3);
  });
});
