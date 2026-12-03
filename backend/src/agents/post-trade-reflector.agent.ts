import { Injectable, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../database/prisma.service.js';
import { escapeHtml, TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import { LlmClient } from './llm.client.js';

export interface LessonResult {
  lesson: string;
  severity: string;
  appliesToSymbol: boolean;
}

export function normalizeLesson(raw: unknown): LessonResult {
  const r = (raw ?? {}) as Record<string, unknown>;
  const lesson = typeof r.lesson === 'string' && r.lesson.trim() ? r.lesson.trim() : 'Правило не извлечено';
  const severity = r.severity === 'WARNING' || r.severity === 'CRITICAL' ? r.severity : 'INFO';
  return { lesson, severity, appliesToSymbol: r.appliesToSymbol === true };
}

const REFLECTOR_SYSTEM =
  'You are a post-trade analyst. Given a closed trade and the entry decisions that led to it, ' +
  'extract one concise lesson for the future. Respond with JSON only: ' +
  '{"lesson":string,"severity":"INFO"|"WARNING"|"CRITICAL","appliesToSymbol":boolean}. ' +
  'All fields must be written in Russian.';

@Injectable()
export class PostTradeReflectorAgent {
  private readonly model = process.env.AI_PRO_MODEL ?? '';

  constructor(
    private readonly llm: LlmClient,
    private readonly prisma: PrismaService,
    @Optional() private readonly telegram?: TelegramNotificationService,
  ) {}

  @Cron('0 0 * * *')
  async dailyReflect(): Promise<void> {
    await this.reflectOnClosedTrades();
  }

  async reflectOnClosedTrades(): Promise<number> {
    // Reflect on every closed trade — winners and losers — to learn from both.
    const trades = await this.prisma.trade.findMany({
      orderBy: { closedAt: 'desc' },
      take: 10,
    });

    let created = 0;
    for (const trade of trades) {
      const reviewed = await this.prisma.agentLesson.findFirst({
        where: { sourceTradeId: trade.id },
      });
      if (reviewed) continue;

      const decisions = await this.prisma.agentDecisionLog.findMany({
        where: { symbol: trade.symbol },
        orderBy: { createdAt: 'desc' },
        take: 5,
      });

      const raw = await this.llm.completeJson<unknown>(this.model, [
        { role: 'system', content: REFLECTOR_SYSTEM },
        {
          role: 'user',
          content: JSON.stringify({
            trade: {
              symbol: trade.symbol,
              side: trade.side,
              entryPrice: trade.entryPrice.toString(),
              exitPrice: trade.exitPrice.toString(),
              netProfit: trade.netProfit.toString(),
              pnlPct: trade.pnlPct.toString(),
              openedAt: trade.openedAt,
              closedAt: trade.closedAt,
            },
            entryDecisions: decisions.map((d) => ({
              verdict: d.verdict,
              confidence: d.confidence,
              reasoning: d.reasoning,
            })),
          }),
        },
      ]);
      const { lesson, severity, appliesToSymbol } = normalizeLesson(raw);

      // De-duplicate identical rules for the same symbol (or the same general rule).
      const duplicate = await this.prisma.agentLesson.findFirst({
        where: { lesson, symbol: appliesToSymbol ? trade.symbol : null },
      });
      if (duplicate) continue;

      await this.prisma.agentLesson.create({
        data: {
          lesson,
          severity,
          symbol: appliesToSymbol ? trade.symbol : null,
          sourceTradeId: trade.id,
        },
      });
      void this.telegram?.send(
        `📚 <b>Новый урок ИИ</b>\n` +
          `[${severity}] ${escapeHtml(lesson)}\n` +
          `Монета: ${escapeHtml(appliesToSymbol ? trade.symbol : 'общий рынок')}`,
      );
      created += 1;
    }
    return created;
  }
}
