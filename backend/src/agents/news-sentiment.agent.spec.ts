import { Criticality } from '@prisma/client';
import type { PrismaService } from '../database/prisma.service.js';
import type { LlmClient } from './llm.client.js';
import { NewsSentimentAgent, normalizeSentiment } from './news-sentiment.agent.js';

const makeAgent = () => {
  const prisma = {
    marketNews: { findMany: vi.fn(), update: vi.fn(), count: vi.fn() },
  };
  const llm = { completeJson: vi.fn() };
  return {
    agent: new NewsSentimentAgent(llm as unknown as LlmClient, prisma as unknown as PrismaService),
    prisma,
    llm,
  };
};

describe('normalizeSentiment', () => {
  it('clamps sentiment to [-1, 1]', () => {
    expect(normalizeSentiment({ sentiment: 5 }).sentiment).toBe(1);
    expect(normalizeSentiment({ sentiment: -3 }).sentiment).toBe(-1);
    expect(normalizeSentiment({ sentiment: 0.4 }).sentiment).toBe(0.4);
  });

  it('defaults a non-numeric sentiment to 0', () => {
    expect(normalizeSentiment({ sentiment: 'bad' }).sentiment).toBe(0);
    expect(normalizeSentiment(null).sentiment).toBe(0);
  });
});

describe('NewsSentimentAgent.analyzeUnanalyzed', () => {
  it('updates sentiment and sets veto on CRITICAL negative news', async () => {
    const { agent, prisma, llm } = makeAgent();
    prisma.marketNews.findMany.mockResolvedValue([
      { id: 'n1', headline: 'Major exchange hacked', source: 'CoinDesk', criticality: Criticality.CRITICAL },
      { id: 'n2', headline: 'Bitcoin ETF approved', source: 'CoinTelegraph', criticality: Criticality.LOW },
    ]);
    llm.completeJson
      .mockResolvedValueOnce({ sentiment: -0.9, reasoning: 'panic' })
      .mockResolvedValueOnce({ sentiment: 0.6, reasoning: 'bullish' });

    const processed = await agent.analyzeUnanalyzed();

    expect(processed).toBe(2);
    expect(prisma.marketNews.update).toHaveBeenCalledTimes(2);
    expect(prisma.marketNews.update.mock.calls[0][0].data).toEqual({ sentiment: -0.9, veto: true });
    expect(prisma.marketNews.update.mock.calls[1][0].data).toEqual({ sentiment: 0.6, veto: false });
  });

  it('does not veto CRITICAL news when sentiment is not negative', async () => {
    const { agent, prisma, llm } = makeAgent();
    prisma.marketNews.findMany.mockResolvedValue([
      { id: 'n1', headline: 'Exchange hacked but insured', source: 'X', criticality: Criticality.CRITICAL },
    ]);
    llm.completeJson.mockResolvedValueOnce({ sentiment: 0.1, reasoning: 'contained' });

    await agent.analyzeUnanalyzed();

    expect(prisma.marketNews.update.mock.calls[0][0].data).toEqual({ sentiment: 0.1, veto: false });
  });
});

describe('NewsSentimentAgent.hasVeto', () => {
  it('returns true when a recent vetoed news exists', async () => {
    const { agent, prisma } = makeAgent();
    prisma.marketNews.count.mockResolvedValue(1);

    expect(await agent.hasVeto(4)).toBe(true);
    expect(prisma.marketNews.count.mock.calls[0][0].where.veto).toBe(true);
    expect(prisma.marketNews.count.mock.calls[0][0].where.publishedAt.gte).toBeInstanceOf(Date);
  });

  it('returns false when no vetoed news exists', async () => {
    const { agent, prisma } = makeAgent();
    prisma.marketNews.count.mockResolvedValue(0);
    expect(await agent.hasVeto()).toBe(false);
  });
});
