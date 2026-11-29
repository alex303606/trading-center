import { Injectable } from '@nestjs/common';
import { LlmClient } from './llm.client.js';
import { CandleLike, computeAtr, computeEma, computeRsi } from './technical.js';

export type TradeAction = 'LONG' | 'SHORT' | 'HOLD';

export interface QuantReport {
  action: TradeAction;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  confidence: number;
  reasoning: string;
}

const QUANT_SYSTEM =
  'You are a quantitative trading analyst. Given OHLCV candles and technical metrics, ' +
  'find a trade setup. Respond with JSON only: ' +
  '{"action":"LONG"|"SHORT"|"HOLD","entryPrice":number,"stopLoss":number,"takeProfit":number,"confidence":number,"reasoning":string}';

export function normalizeQuantReport(raw: unknown): QuantReport {
  const r = (raw ?? {}) as Record<string, unknown>;
  const action: TradeAction = r.action === 'LONG' || r.action === 'SHORT' ? r.action : 'HOLD';
  const num = (value: unknown, fallback = 0): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return {
    action,
    entryPrice: num(r.entryPrice),
    stopLoss: num(r.stopLoss),
    takeProfit: num(r.takeProfit),
    confidence: Math.min(1, Math.max(0, num(r.confidence, 0))),
    reasoning: typeof r.reasoning === 'string' ? r.reasoning : '',
  };
}

@Injectable()
export class QuantAnalystAgent {
  private readonly model = process.env.AI_FAST_MODEL ?? '';

  constructor(private readonly llm: LlmClient) {}

  async analyze(symbol: string, candles: CandleLike[]): Promise<QuantReport> {
    const closes = candles.map((c) => c.close);
    const metrics = {
      ema20: computeEma(closes, 20),
      ema50: computeEma(closes, 50),
      rsi14: computeRsi(closes, 14),
      atr14: computeAtr(candles, 14),
    };
    const last = candles[candles.length - 1];

    const raw = await this.llm.completeJson<unknown>(this.model, [
      { role: 'system', content: QUANT_SYSTEM },
      {
        role: 'user',
        content: JSON.stringify({
          symbol,
          lastClose: last?.close ?? null,
          metrics,
          recentCloses: closes.slice(-50),
        }),
      },
    ]);
    return normalizeQuantReport(raw);
  }
}
