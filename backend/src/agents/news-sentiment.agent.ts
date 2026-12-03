import { Injectable, Optional } from '@nestjs/common';
import { Criticality } from '@prisma/client';
import { PrismaService } from '../database/prisma.service.js';
import { escapeHtml, TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import { LlmClient } from './llm.client.js';

export interface NewsSentimentResult {
  sentiment: number;
  reasoning: string;
}

export function normalizeSentiment(raw: unknown): NewsSentimentResult {
  const r = (raw ?? {}) as Record<string, unknown>;
  const rawSentiment =
    typeof r.sentiment === 'number' && Number.isFinite(r.sentiment) ? r.sentiment : 0;
  return {
    sentiment: Math.min(1, Math.max(-1, rawSentiment)),
    reasoning: typeof r.reasoning === 'string' ? r.reasoning : '',
  };
}

const NEWS_SYSTEM =
  'You are a crypto news sentiment analyst. Score the market impact of a headline. ' +
  'Respond with JSON only: {"sentiment":number,"reasoning":string} where sentiment is -1.0 (very bearish) to +1.0 (very bullish).';

@Injectable()
export class NewsSentimentAgent {
  private readonly model = process.env.AI_FAST_MODEL ?? '';

  constructor(
    private readonly llm: LlmClient,
    private readonly prisma: PrismaService,
    @Optional() private readonly telegram?: TelegramNotificationService,
  ) {}

  async analyzePending(limit = 20): Promise<number> {
    const unanalyzed = await this.prisma.marketNews.findMany({
      where: { sentiment: null },
      take: limit,
      orderBy: { publishedAt: 'desc' },
    });

    let processed = 0;
    for (const news of unanalyzed) {
      const raw = await this.llm.completeJson<unknown>(this.model, [
        { role: 'system', content: NEWS_SYSTEM },
        {
          role: 'user',
          content: JSON.stringify({
            headline: news.headline,
            source: news.source,
            criticality: news.criticality,
          }),
        },
      ]);
      const { sentiment } = normalizeSentiment(raw);
      const veto = news.criticality === Criticality.CRITICAL && sentiment < 0;
      await this.prisma.marketNews.update({
        where: { id: news.id },
        data: { sentiment, veto },
      });
      if (veto) {
        void this.telegram?.send(
          `⚠️ <b>Новостной VETO</b>\n` +
            `${escapeHtml(news.headline)}\n` +
            `Источник: ${escapeHtml(news.source)}, сентимент: <b>${sentiment.toFixed(2)}</b>.\n` +
            `Торговля заблокирована.`,
        );
      }
      processed += 1;
    }
    return processed;
  }

  // Veto is strict: only a vetoed news published within the last 60 minutes blocks entries.
  async hasVeto(windowMinutes = 60): Promise<boolean> {
    const since = new Date(Date.now() - windowMinutes * 60 * 1000);
    const count = await this.prisma.marketNews.count({
      where: { veto: true, publishedAt: { gte: since } },
    });
    return count > 0;
  }
}
