import { Prisma } from '@prisma/client';
import type { PrismaService } from '../database/prisma.service.js';
import type { TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import type { LlmClient } from './llm.client.js';
import { normalizeLesson, PostTradeReflectorAgent } from './post-trade-reflector.agent.js';

const dec = (value: string | number) => new Prisma.Decimal(value);

const makeAgent = () => {
  const prisma = {
    trade: { findMany: vi.fn() },
    agentLesson: { findFirst: vi.fn(), create: vi.fn() },
    agentDecisionLog: { findMany: vi.fn() },
  };
  const llm = { completeJson: vi.fn() };
  const telegram = { send: vi.fn() };
  const agent = new PostTradeReflectorAgent(
    llm as unknown as LlmClient,
    prisma as unknown as PrismaService,
    telegram as unknown as TelegramNotificationService,
  );
  return { agent, prisma, llm, telegram };
};

describe('normalizeLesson', () => {
  it('keeps a valid lesson and its severity', () => {
    expect(normalizeLesson({ lesson: 'Не входить в боковик', severity: 'CRITICAL', appliesToSymbol: true })).toEqual({
      lesson: 'Не входить в боковик',
      severity: 'CRITICAL',
      appliesToSymbol: true,
    });
  });

  it('defaults an unknown severity to INFO', () => {
    expect(normalizeLesson({ lesson: 'x', severity: 'NOPE', appliesToSymbol: false }).severity).toBe('INFO');
  });

  it('falls back to a placeholder when the lesson is empty', () => {
    expect(normalizeLesson(null).lesson).toBe('Правило не извлечено');
  });
});

describe('PostTradeReflectorAgent.reflectOnClosedTrades', () => {
  const tradeFixture = {
    id: 't1',
    symbol: 'BTCUSDT',
    side: 'BUY',
    entryPrice: dec(100),
    exitPrice: dec(99),
    netProfit: dec(-1),
    pnlPct: dec(-1),
    openedAt: new Date(),
    closedAt: new Date(),
  };

  it('generates and saves a lesson for a losing trade', async () => {
    const { agent, prisma, llm, telegram } = makeAgent();
    prisma.trade.findMany.mockResolvedValue([tradeFixture]);
    prisma.agentLesson.findFirst.mockResolvedValue(null);
    prisma.agentDecisionLog.findMany.mockResolvedValue([{ verdict: 'LONG', confidence: 0.8, reasoning: 'пробой' }]);
    llm.completeJson.mockResolvedValue({ lesson: 'Не входить без подтверждения', severity: 'WARNING', appliesToSymbol: true });

    const created = await agent.reflectOnClosedTrades();

    expect(created).toBe(1);
    const data = prisma.agentLesson.create.mock.calls[0][0].data;
    expect(data.lesson).toBe('Не входить без подтверждения');
    expect(data.severity).toBe('WARNING');
    expect(data.symbol).toBe('BTCUSDT');
    expect(data.sourceTradeId).toBe('t1');
    expect(telegram.send).toHaveBeenCalledWith(expect.stringContaining('Новый урок ИИ'));
  });

  it('skips trades that were already reviewed', async () => {
    const { agent, prisma, llm } = makeAgent();
    prisma.trade.findMany.mockResolvedValue([tradeFixture]);
    prisma.agentLesson.findFirst.mockResolvedValue({ id: 'l1' });

    const created = await agent.reflectOnClosedTrades();

    expect(created).toBe(0);
    expect(llm.completeJson).not.toHaveBeenCalled();
    expect(prisma.agentLesson.create).not.toHaveBeenCalled();
  });
});
