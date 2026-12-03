import { AgentRole, Prisma } from '@prisma/client';
import type { BinanceConnector } from '../broker/binance.connector.js';
import type { PrismaService } from '../database/prisma.service.js';
import type { LlmClient } from './llm.client.js';
import type { NewsSentimentAgent } from './news-sentiment.agent.js';
import type { QuantAnalystAgent } from './quant-analyst.agent.js';
import type { TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import { enforceSpotOnly, PortfolioOrchestratorAgent, sizePosition } from './portfolio-orchestrator.agent.js';

const CANDLES = [{ open: 100, high: 101, low: 99, close: 100.5, volume: 1 }];

const makeOrchestrator = () => {
  const prisma = {
    position: { findFirst: vi.fn(), create: vi.fn() },
    exchangeAccount: { findUnique: vi.fn() },
    agentDecisionLog: { create: vi.fn() },
    agentLesson: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const llm = { completeJson: vi.fn() };
  const quant = { analyze: vi.fn() };
  const news = { hasVeto: vi.fn() };
  const broker = { placeOrder: vi.fn() };
  const telegram = { send: vi.fn() };
  const agent = new PortfolioOrchestratorAgent(
    llm as unknown as LlmClient,
    prisma as unknown as PrismaService,
    quant as unknown as QuantAnalystAgent,
    news as unknown as NewsSentimentAgent,
    broker as unknown as BinanceConnector,
    telegram as unknown as TelegramNotificationService,
  );
  return { agent, prisma, llm, quant, news, broker, telegram };
};

describe('enforceSpotOnly', () => {
  it('converts SHORT to HOLD with a marker', () => {
    const report = enforceSpotOnly({
      action: 'SHORT',
      entryPrice: 100,
      stopLoss: 101,
      takeProfit: 97,
      confidence: 0.9,
      reasoning: 'downtrend',
    });
    expect(report.action).toBe('HOLD');
    expect(report.reasoning).toContain('Короткие позиции (SHORT) отключены в режиме Spot');
  });

  it('leaves LONG and HOLD unchanged', () => {
    expect(
      enforceSpotOnly({ action: 'LONG', entryPrice: 1, stopLoss: 0, takeProfit: 2, confidence: 0.5, reasoning: 'x' }).action,
    ).toBe('LONG');
    expect(
      enforceSpotOnly({ action: 'HOLD', entryPrice: 0, stopLoss: 0, takeProfit: 0, confidence: 0, reasoning: 'x' }).action,
    ).toBe('HOLD');
  });
});

describe('PortfolioOrchestratorAgent.decide', () => {
  it('forces SHORT to HOLD in Spot mode and places no order', async () => {
    const { agent, prisma, llm, quant, news, broker } = makeOrchestrator();
    quant.analyze.mockResolvedValue({ action: 'SHORT', entryPrice: 100, stopLoss: 101, takeProfit: 97, confidence: 0.9, reasoning: 'downtrend' });
    news.hasVeto.mockResolvedValue(false);
    prisma.position.findFirst.mockResolvedValue(null);
    prisma.exchangeAccount.findUnique.mockResolvedValue({ balance: new Prisma.Decimal(1000) });
    llm.completeJson.mockResolvedValue({ action: 'SHORT', entryPrice: 100, stopLoss: 101, takeProfit: 97, confidence: 0.9, reasoning: 'downtrend' });

    const decision = await agent.decide({ accountId: 'acc1', symbol: 'BTCUSDT', candles: CANDLES });

    expect(decision.action).toBe('HOLD');
    expect(decision.reasoning).toContain('Короткие позиции (SHORT) отключены в режиме Spot');
    expect(decision.orderPlaced).toBe(false);
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });

  it('passes active lessons into the orchestrator prompt', async () => {
    const { agent, prisma, llm, quant, news } = makeOrchestrator();
    quant.analyze.mockResolvedValue({ action: 'HOLD', entryPrice: 0, stopLoss: 0, takeProfit: 0, confidence: 0.2, reasoning: 'wait' });
    news.hasVeto.mockResolvedValue(false);
    prisma.position.findFirst.mockResolvedValue(null);
    prisma.exchangeAccount.findUnique.mockResolvedValue({ balance: new Prisma.Decimal(1000) });
    prisma.agentLesson.findMany
      .mockResolvedValueOnce([{ lesson: 'Не входить в боковик', severity: 'WARNING', symbol: 'BTCUSDT' }])
      .mockResolvedValueOnce([{ lesson: 'Держать стоп строго', severity: 'CRITICAL', symbol: null }]);
    llm.completeJson.mockResolvedValue({ action: 'HOLD', entryPrice: 0, stopLoss: 0, takeProfit: 0, confidence: 0.2, reasoning: 'wait' });

    await agent.decide({ accountId: 'acc1', symbol: 'BTCUSDT', candles: CANDLES });

    const userPayload = JSON.parse(llm.completeJson.mock.calls[0][1][1].content);
    const lessons = userPayload['HISTORICAL LESSONS & MISTAKES TO AVOID'];
    expect(lessons).toHaveLength(2);
    expect(lessons[0].lesson).toBe('Не входить в боковик');
    expect(lessons[1].lesson).toBe('Держать стоп строго');
    expect(prisma.agentLesson.findMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ where: { isActive: true, symbol: 'BTCUSDT' }, take: 7 }),
    );
    expect(prisma.agentLesson.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ where: { isActive: true, symbol: null }, take: 8 }),
    );
  });

  it('logs every decision to AgentDecisionLog', async () => {
    const { agent, prisma, llm, quant, news, broker } = makeOrchestrator();
    quant.analyze.mockResolvedValue({ action: 'HOLD', entryPrice: 0, stopLoss: 0, takeProfit: 0, confidence: 0.2, reasoning: 'wait' });
    news.hasVeto.mockResolvedValue(false);
    prisma.position.findFirst.mockResolvedValue(null);
    prisma.exchangeAccount.findUnique.mockResolvedValue({ balance: new Prisma.Decimal(1000) });
    llm.completeJson.mockResolvedValue({ action: 'HOLD', entryPrice: 0, stopLoss: 0, takeProfit: 0, confidence: 0.2, reasoning: 'wait' });

    const decision = await agent.decide({ accountId: 'acc1', symbol: 'BTCUSDT', candles: CANDLES });

    expect(decision.action).toBe('HOLD');
    expect(decision.orderPlaced).toBe(false);
    expect(broker.placeOrder).not.toHaveBeenCalled();

    expect(prisma.agentDecisionLog.create).toHaveBeenCalledTimes(1);
    const call = prisma.agentDecisionLog.create.mock.calls[0][0];
    expect(call.data.agent).toBe(AgentRole.PORTFOLIO_ORCHESTRATOR);
    expect(call.data.verdict).toBe('HOLD');
    expect(call.data.symbol).toBe('BTCUSDT');
  });

  it('blocks new entries when news veto is active', async () => {
    const { agent, prisma, llm, quant, news, broker } = makeOrchestrator();
    quant.analyze.mockResolvedValue({ action: 'LONG', entryPrice: 100, stopLoss: 98.5, takeProfit: 103, confidence: 0.8, reasoning: 'breakout' });
    news.hasVeto.mockResolvedValue(true);
    prisma.position.findFirst.mockResolvedValue(null);
    prisma.exchangeAccount.findUnique.mockResolvedValue({ balance: new Prisma.Decimal(1000) });
    llm.completeJson.mockResolvedValue({ action: 'LONG', entryPrice: 100, stopLoss: 98.5, takeProfit: 103, confidence: 0.8, reasoning: 'breakout' });

    const decision = await agent.decide({ accountId: 'acc1', symbol: 'BTCUSDT', candles: CANDLES });

    expect(decision.vetoed).toBe(true);
    expect(decision.orderPlaced).toBe(false);
    expect(broker.placeOrder).not.toHaveBeenCalled();
  });

  it('places a slot-capped LONG order via BinanceConnector', async () => {
    const { agent, prisma, llm, quant, news, broker, telegram } = makeOrchestrator();
    quant.analyze.mockResolvedValue({ action: 'LONG', entryPrice: 100, stopLoss: 98.5, takeProfit: 103, confidence: 0.8, reasoning: 'breakout' });
    news.hasVeto.mockResolvedValue(false);
    prisma.position.findFirst.mockResolvedValue(null);
    prisma.exchangeAccount.findUnique.mockResolvedValue({ balance: new Prisma.Decimal(1000) });
    llm.completeJson.mockResolvedValue({ action: 'LONG', entryPrice: 100, stopLoss: 98.5, takeProfit: 103, confidence: 0.8, reasoning: 'breakout' });
    broker.placeOrder.mockResolvedValue({ orderId: '1', symbol: 'BTCUSDT', status: 'FILLED' });

    const decision = await agent.decide({ accountId: 'acc1', symbol: 'BTCUSDT', candles: CANDLES });

    expect(decision.orderPlaced).toBe(true);
    expect(broker.placeOrder).toHaveBeenCalledTimes(1);

    const order = broker.placeOrder.mock.calls[0][0];
    expect(order.symbol).toBe('BTCUSDT');
    expect(order.side).toBe('LONG');
    expect(order.type).toBe('MARKET');
    expect(order.stopLoss).toBe(98.5);
    // risk size (10 units) exceeds the 1/3 slot (332.67 USDT) → capped to ~3.3267 units
    expect(order.quantity).toBeCloseTo(3.3267, 4);

    expect(prisma.position.create).toHaveBeenCalledTimes(1);
    const position = prisma.position.create.mock.calls[0][0].data;
    expect(position.symbol).toBe('BTCUSDT');
    expect(position.side).toBe('BUY');
    expect(position.status).toBe('OPEN');
    expect(position.stopLoss).toBe(98.5);
    expect(telegram.send).toHaveBeenCalledWith(expect.stringContaining('Открыта позиция LONG'));
  });

  it('allows a re-entry when the same symbol already has an open position', async () => {
    const { agent, prisma, llm, quant, news, broker } = makeOrchestrator();
    quant.analyze.mockResolvedValue({ action: 'LONG', entryPrice: 100, stopLoss: 98.5, takeProfit: 103, confidence: 0.8, reasoning: 'breakout' });
    news.hasVeto.mockResolvedValue(false);
    prisma.position.findFirst.mockResolvedValue({ id: 'p1' });
    prisma.exchangeAccount.findUnique.mockResolvedValue({ balance: new Prisma.Decimal(1000) });
    llm.completeJson.mockResolvedValue({ action: 'LONG', entryPrice: 100, stopLoss: 98.5, takeProfit: 103, confidence: 0.8, reasoning: 'breakout' });
    broker.placeOrder.mockResolvedValue({ orderId: '1', symbol: 'BTCUSDT', status: 'FILLED' });

    const decision = await agent.decide({ accountId: 'acc1', symbol: 'BTCUSDT', candles: CANDLES });

    expect(decision.orderPlaced).toBe(true);
    expect(broker.placeOrder).toHaveBeenCalledTimes(1);
    expect(prisma.position.create).toHaveBeenCalledTimes(1);
  });

  it('captures a RiskGuard rejection without throwing', async () => {
    const { agent, prisma, llm, quant, news, broker } = makeOrchestrator();
    quant.analyze.mockResolvedValue({ action: 'LONG', entryPrice: 100, stopLoss: 99.9, takeProfit: 101, confidence: 0.8, reasoning: 'breakout' });
    news.hasVeto.mockResolvedValue(false);
    prisma.position.findFirst.mockResolvedValue(null);
    prisma.exchangeAccount.findUnique.mockResolvedValue({ balance: new Prisma.Decimal(1000) });
    llm.completeJson.mockResolvedValue({ action: 'LONG', entryPrice: 100, stopLoss: 99.9, takeProfit: 101, confidence: 0.8, reasoning: 'breakout' });
    broker.placeOrder.mockRejectedValue(new Error('order rejected by risk guard: risk 0.1% is outside the 1-2% corridor'));

    const decision = await agent.decide({ accountId: 'acc1', symbol: 'BTCUSDT', candles: CANDLES });

    expect(decision.orderPlaced).toBe(false);
    expect(decision.orderError).toContain('order rejected by risk guard');
    expect(prisma.agentDecisionLog.create).toHaveBeenCalled();
  });

  it('clamps an over-ambitious take-profit to +6%', async () => {
    const { agent, prisma, llm, quant, news, broker } = makeOrchestrator();
    quant.analyze.mockResolvedValue({ action: 'LONG', entryPrice: 100, stopLoss: 98.5, takeProfit: 122, confidence: 0.8, reasoning: 'moon' });
    news.hasVeto.mockResolvedValue(false);
    prisma.position.findFirst.mockResolvedValue(null);
    prisma.exchangeAccount.findUnique.mockResolvedValue({ balance: new Prisma.Decimal(1000) });
    llm.completeJson.mockResolvedValue({ action: 'LONG', entryPrice: 100, stopLoss: 98.5, takeProfit: 122, confidence: 0.8, reasoning: 'moon' });
    broker.placeOrder.mockResolvedValue({ orderId: '1', symbol: 'BTCUSDT', status: 'FILLED' });

    await agent.decide({ accountId: 'acc1', symbol: 'BTCUSDT', candles: CANDLES });

    const order = broker.placeOrder.mock.calls[0][0];
    expect(order.takeProfit).toBeCloseTo(106, 6);
    expect(prisma.position.create.mock.calls[0][0].data.takeProfit).toBeCloseTo(106, 6);
  });
});

describe('sizePosition (1/3 slot allocation)', () => {
  it('caps a single trade at ~1/3 of the capital', () => {
    const quantity = sizePosition(10_000, 100, 98.5, 10_000);
    expect(quantity * 100).toBeCloseTo(3326.67, 1);
    expect(quantity * 100).toBeLessThanOrEqual(10_000 / 3);
  });

  it('respects the smaller of the slot and free cash', () => {
    // slot is 3326.67, but free cash 500*0.998 = 499 wins
    const quantity = sizePosition(10_000, 100, 98.5, 500);
    expect(quantity * 100).toBeCloseTo(499, 1);
  });

  it('caps by the slot even without freeUsdt', () => {
    const quantity = sizePosition(10_000, 100, 98.5);
    expect(quantity * 100).toBeCloseTo(3326.67, 1);
  });

  it('keeps the risk-based size when it fits the slot', () => {
    // risk 1.5% with a 5% stop → 30 units → 3000 USDT < 3326.67 slot
    expect(sizePosition(10_000, 100, 95, 10_000)).toBeCloseTo(30, 4);
  });

  it('fits three trades into the total balance', () => {
    const quantity = sizePosition(10_000, 100, 98.5, 10_000);
    expect(3 * quantity * 100).toBeLessThanOrEqual(10_000);
  });
});
