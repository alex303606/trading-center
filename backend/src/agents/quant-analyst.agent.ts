import { Injectable } from '@nestjs/common';
import { LlmClient } from './llm.client.js';
import { CandleLike, computeAdx, computeAtr, computeEma, computeRsi } from './technical.js';

export type TradeAction = 'LONG' | 'SHORT' | 'HOLD';

export const MIN_ADX = 22;

export interface QuantReport {
  action: TradeAction;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  confidence: number;
  reasoning: string;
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
  'takeProfit no closer than entryPrice + 4.0 * ATR14 (so the net R:R after fees stays above 2.5). ' +
  'Respond with JSON only: ' +
  '{"action":"LONG"|"SHORT"|"HOLD","entryPrice":number,"stopLoss":number,"takeProfit":number,"confidence":number,"reasoning":string}. ' +
  'The "reasoning" field MUST be written in Russian, concise and clear.';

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
    return applyRegimeFilter(normalizeQuantReport(raw), regime);
  }
}
