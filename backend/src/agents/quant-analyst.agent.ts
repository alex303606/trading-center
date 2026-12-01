import { Injectable } from '@nestjs/common';
import { LlmClient } from './llm.client.js';
import { CandleLike, computeAdx, computeAtr, computeEma, computeRsi } from './technical.js';

export type TradeAction = 'LONG' | 'SHORT' | 'HOLD';

export const MIN_ADX = 22;
/** Spot LONG: a realistic 1h target never sits above +6% from the entry. */
export const MAX_TAKE_PROFIT_PCT = 0.06;
/** Do not open a LONG when RSI(14) is above this level (overbought). */
export const RSI_OVERBOUGHT = 68;

export interface QuantReport {
  action: TradeAction;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  confidence: number;
  reasoning: string;
  rsi14?: number;
}

export interface MarketRegime {
  adx14: number;
  trend4h: 'UP' | 'DOWN' | 'UNKNOWN';
  blocksLong: boolean;
  reason?: string;
}

const QUANT_SYSTEM =
  'You are a quantitative trading analyst. Given 1h OHLCV candles and technical metrics ' +
  '(with a 4h trend regime for confirmation), find a trade setup. For a LONG: base stopLoss on entryPrice - 1.5 * ATR14 and ' +
  'target takeProfit within 4.0-4.8 * ATR14 (R:R 2.67-3.20 before fees, above 2.5 after the 0.2% fees), never multi-week moves and never above entryPrice * 1.06 (+6%). ' +
  'Never propose LONG when RSI14 > 68 (overbought); wait for a pullback instead. ' +
  'Respond with JSON only: ' +
  '{"action":"LONG"|"SHORT"|"HOLD","entryPrice":number,"stopLoss":number,"takeProfit":number,"confidence":number,"reasoning":string}. ' +
  'The "reasoning" field MUST be written in Russian, concise and clear.';

export function normalizeQuantReport(raw: unknown): QuantReport {
  const r = (raw ?? {}) as Record<string, unknown>;
  const action: TradeAction = r.action === 'LONG' || r.action === 'SHORT' ? r.action : 'HOLD';
  const num = (value: unknown, fallback = 0): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const entryPrice = num(r.entryPrice);
  let takeProfit = num(r.takeProfit);
  if (action === 'LONG' && entryPrice > 0 && takeProfit > entryPrice * (1 + MAX_TAKE_PROFIT_PCT)) {
    takeProfit = entryPrice * (1 + MAX_TAKE_PROFIT_PCT);
  }
  return {
    action,
    entryPrice,
    stopLoss: num(r.stopLoss),
    takeProfit,
    confidence: Math.min(1, Math.max(0, num(r.confidence, 0))),
    reasoning: typeof r.reasoning === 'string' ? r.reasoning : '',
  };
}

export function computeRegime(candles: CandleLike[], candles4h?: CandleLike[]): MarketRegime {
  const adx14 = computeAdx(candles, 14);
  let trend4h: MarketRegime['trend4h'] = 'UNKNOWN';
  if (candles4h && candles4h.length > 0) {
    const closes4h = candles4h.map((c) => c.close);
    const ema50 = computeEma(closes4h, 50);
    trend4h = closes4h[closes4h.length - 1] >= ema50 ? 'UP' : 'DOWN';
  }
  const flat = adx14 < MIN_ADX;
  const downtrend = trend4h === 'DOWN';
  const blocksLong = flat || downtrend;
  let reason: string | undefined;
  if (flat && downtrend) reason = `ADX ${adx14.toFixed(1)} < ${MIN_ADX} and 4h close below EMA50`;
  else if (flat) reason = `ADX ${adx14.toFixed(1)} < ${MIN_ADX} (flat market)`;
  else if (downtrend) reason = '4h close below EMA50';
  return { adx14, trend4h, blocksLong, reason };
}

export function applyRegimeFilter(report: QuantReport, regime: MarketRegime): QuantReport {
  if (report.action === 'LONG' && regime.blocksLong) {
    return {
      ...report,
      action: 'HOLD',
      reasoning: `${report.reasoning} [blocked: ${regime.reason ?? 'market regime'}]`.trim(),
    };
  }
  return report;
}

export function applyRsiFilter(report: QuantReport, rsi14: number): QuantReport {
  if (report.action === 'LONG' && rsi14 > RSI_OVERBOUGHT) {
    return {
      ...report,
      action: 'HOLD',
      reasoning: `${report.reasoning} [Перекупленность: RSI > 68, ждём откат]`.trim(),
    };
  }
  return report;
}

@Injectable()
export class QuantAnalystAgent {
  private readonly model = process.env.AI_FAST_MODEL ?? '';

  constructor(private readonly llm: LlmClient) {}

  async analyze(symbol: string, candles: CandleLike[], candles4h?: CandleLike[]): Promise<QuantReport> {
    const closes = candles.map((c) => c.close);
    const metrics = {
      ema20: computeEma(closes, 20),
      ema50: computeEma(closes, 50),
      rsi14: computeRsi(closes, 14),
      atr14: computeAtr(candles, 14),
      adx14: computeAdx(candles, 14),
    };
    const regime = computeRegime(candles, candles4h);
    const last = candles[candles.length - 1];

    const raw = await this.llm.completeJson<unknown>(this.model, [
      { role: 'system', content: QUANT_SYSTEM },
      {
        role: 'user',
        content: JSON.stringify({
          symbol,
          lastClose: last?.close ?? null,
          metrics,
          regime,
          recentCloses: closes.slice(-50),
        }),
      },
    ]);
    const report = applyRegimeFilter(normalizeQuantReport(raw), regime);
    return applyRsiFilter({ ...report, rsi14: metrics.rsi14 }, metrics.rsi14);
  }
}
