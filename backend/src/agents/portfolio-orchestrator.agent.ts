import { Injectable, Optional } from '@nestjs/common';
import { AgentRole, Prisma } from '@prisma/client';
import { BinanceConnector } from '../broker/binance.connector.js';
import { PrismaService } from '../database/prisma.service.js';
import { escapeHtml, TelegramNotificationService } from '../notifications/telegram-notification.service.js';
import { LlmClient } from './llm.client.js';
import { NewsSentimentAgent } from './news-sentiment.agent.js';
import { applyRsiFilter, LessonHint, QuantAnalystAgent, normalizeQuantReport, QuantReport } from './quant-analyst.agent.js';
import { CandleLike } from './technical.js';

const DEFAULT_RISK_PCT = 1.5;
const MAX_SLOTS = 3;
const SLOT_BUFFER = 0.998; // 0.2% reserve: 0.1% spot fee + LOT_SIZE rounding

export interface OrchestratorInput {
  accountId: string;
  symbol: string;
  candles: CandleLike[];
  candles4h?: CandleLike[];
  freeUsdt?: number;
}

export interface OrchestratorDecision extends QuantReport {
  vetoed: boolean;
  orderPlaced: boolean;
  orderError: string | null;
}

const ORCH_SYSTEM =
  'You are the portfolio orchestrator. Trading is SPOT ONLY (no margin, no short selling): ' +
  'you may decide LONG (buy on a confirmed bullish setup with R:R >= 2.5) or HOLD. ' +
  'SHORT is strictly forbidden. Consider the "lessons" (past-trade rules) when deciding. ' +
  'Up to 3 concurrent LONG positions are allowed, including another entry in a symbol that already has an open position. ' +
  'Respond with JSON only: ' +
  '{"action":"LONG"|"HOLD","entryPrice":number,"stopLoss":number,"takeProfit":number,"confidence":number,"reasoning":string}. ' +
  'The "reasoning" field MUST be written in Russian, concise and clear.';

export function enforceSpotOnly(report: QuantReport): QuantReport {
  if (report.action === 'SHORT') {
    return {
      ...report,
      action: 'HOLD',
      reasoning: `${report.reasoning} [Короткие позиции (SHORT) отключены в режиме Spot]`.trim(),
    };
  }
  return report;
}

export function sizePosition(
  balance: number,
  entryPrice: number,
  stopLoss: number,
  freeUsdt?: number,
): number {
  const perUnit = Math.abs(entryPrice - stopLoss);
  if (!Number.isFinite(perUnit) || perUnit <= 0) return 0;
  let quantity = (balance * (DEFAULT_RISK_PCT / 100)) / perUnit;

  const maxSlotNotional = (balance / MAX_SLOTS) * SLOT_BUFFER;
  const effectiveMaxNotional =
    freeUsdt != null ? Math.min(maxSlotNotional, freeUsdt * SLOT_BUFFER) : maxSlotNotional;

  if (entryPrice > 0 && quantity * entryPrice > effectiveMaxNotional) {
    quantity = effectiveMaxNotional / entryPrice;
  }
  return quantity;
}

@Injectable()
export class PortfolioOrchestratorAgent {
  private readonly model = process.env.AI_PRO_MODEL ?? '';

  constructor(
    private readonly llm: LlmClient,
    private readonly prisma: PrismaService,
    private readonly quant: QuantAnalystAgent,
    private readonly news: NewsSentimentAgent,
    private readonly broker: BinanceConnector,
    @Optional() private readonly telegram?: TelegramNotificationService,
  ) {}

  async decide(input: OrchestratorInput): Promise<OrchestratorDecision> {
    const newsVeto = await this.news.hasVeto();
    const position = await this.prisma.position.findFirst({
      where: { symbol: input.symbol, status: 'OPEN' },
    });
    const account = await this.prisma.exchangeAccount.findUnique({ where: { id: input.accountId } });
    const balance = account?.balance?.toString() ?? '0';

    // Up to 7 recent symbol-specific + 8 general lessons → up to 15 relevant lessons.
    const [symbolLessons, generalLessons] = await Promise.all([
      this.prisma.agentLesson.findMany({
        where: { isActive: true, symbol: input.symbol },
        orderBy: { createdAt: 'desc' },
        take: 7,
      }),
      this.prisma.agentLesson.findMany({
        where: { isActive: true, symbol: null },
        orderBy: { createdAt: 'desc' },
        take: 8,
      }),
    ]);
    const lessons: LessonHint[] = [...symbolLessons, ...generalLessons].map((l) => ({
      lesson: l.lesson,
      severity: l.severity,
      symbol: l.symbol,
    }));

    const quantReport = await this.quant.analyze(input.symbol, input.candles, input.candles4h, lessons);

    const raw = await this.llm.completeJson<unknown>(this.model, [
      { role: 'system', content: ORCH_SYSTEM },
      {
        role: 'user',
        content: JSON.stringify({
          symbol: input.symbol,
          quantReport,
          newsVeto,
          hasOpenPosition: Boolean(position),
          balance,
          'HISTORICAL LESSONS & MISTAKES TO AVOID': lessons,
        }),
      },
    ]);
    let decision = enforceSpotOnly(normalizeQuantReport(raw));
    decision = applyRsiFilter(decision, quantReport.rsi14 ?? 0);

    let orderPlaced = false;
    let orderError: string | null = null;
    // Re-entries are allowed: the total position cap lives in the TradingCycleWorker, not per symbol.
    if (!newsVeto && decision.action !== 'HOLD') {
      const quantity = sizePosition(
        Number(balance),
        decision.entryPrice,
        decision.stopLoss,
        input.freeUsdt,
      );
      try {
        const order = await this.broker.placeOrder({
          accountId: input.accountId,
          symbol: input.symbol,
          side: decision.action,
          type: 'MARKET',
          quantity,
          entryPrice: decision.entryPrice,
          stopLoss: decision.stopLoss,
          takeProfit: decision.takeProfit,
        });
        orderPlaced = true;
        const actualQuantity = order.quantity ?? quantity;
        await this.prisma.position.create({
          data: {
            exchangeAccountId: input.accountId,
            symbol: input.symbol,
            side: decision.action === 'LONG' ? 'BUY' : 'SELL',
            quantity: actualQuantity,
            entryPrice: decision.entryPrice,
            stopLoss: decision.stopLoss,
            takeProfit: decision.takeProfit,
            status: 'OPEN',
          },
        });
        const risk = Math.abs(decision.entryPrice - decision.stopLoss);
        const reward = Math.abs(decision.takeProfit - decision.entryPrice) - decision.entryPrice * 0.003;
        const rr = risk > 0 ? (reward / risk).toFixed(2) : '—';
        void this.telegram?.send(
          `🟢 <b>Открыта позиция LONG</b>\n` +
            `Пара: <b>${input.symbol}</b>\n` +
            `Сумма входа: <b>${(actualQuantity * decision.entryPrice).toFixed(2)}</b> USDT\n` +
            `Цена входа: <code>${decision.entryPrice}</code>\n` +
            `Стоп-лосс: <code>${decision.stopLoss}</code>\n` +
            `Тейк-профит: <code>${decision.takeProfit}</code>\n` +
            `R:R: <b>${rr}</b>\n` +
            `Обоснование: ${escapeHtml(decision.reasoning || '—')}`,
        );
      } catch (error) {
        orderError = error instanceof Error ? error.message : String(error);
      }
    }

    const output = { ...decision, vetoed: newsVeto, orderPlaced, orderError };
    await this.prisma.agentDecisionLog.create({
      data: {
        agent: AgentRole.PORTFOLIO_ORCHESTRATOR,
        verdict: decision.action,
        symbol: input.symbol,
        input: {
          quantReport,
          newsVeto,
          hasOpenPosition: Boolean(position),
          balance,
          mode: quantReport.mode ?? null,
        } as unknown as Prisma.InputJsonValue,
        reasoning: decision.reasoning,
        output: output as unknown as Prisma.InputJsonValue,
        confidence: decision.confidence,
      },
    });

    return { ...decision, vetoed: newsVeto, orderPlaced, orderError };
  }
}
