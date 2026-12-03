import { Injectable } from '@nestjs/common';
import { LlmClient } from './llm.client.js';
import { aggregateCandles, bollingerBands, CandleLike, computeAdx, computeAtr, computeEma, computeRsi } from './technical.js';

export type TradeAction = 'LONG' | 'SHORT' | 'HOLD';
export type MarketMode = 'TREND' | 'RANGE';

export const MIN_ADX = 22;
export const ADX_RANGE_MAX = 20;
/** Spot LONG: a realistic 1h target never sits above +6% from the entry. */
export const MAX_TAKE_PROFIT_PCT = 0.06;
/** Do not open a LONG when RSI(14) is above this level (overbought). */
export const RSI_OVERBOUGHT = 68;
/** Mean-reversion LONG only when RSI(14) is oversold. */
export const RSI_RANGE_OVERSOLD = 35;

export interface LessonHint {
  lesson: string;
  severity: string;
  symbol: string | null;
}

export interface QuantReport {
  action: TradeAction;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  confidence: number;
  reasoning: string;
  rsi14?: number;
  mode?: MarketMode;
}

export interface MarketRegime {
  adx14: number;
  trend4h: 'UP' | 'DOWN' | 'UNKNOWN';
  blocksLong: boolean;
  mode: MarketMode;
  reason?: string;
}

const QUANT_SYSTEM =
  'You are a quantitative trading analyst for Binance Spot. Given 1h OHLCV candles, technical metrics, ' +
  'a market regime (TREND or RANGE) and past lessons, find a trade setup. ' +
  'TREND mode: LONG on a confirmed bullish setup, stopLoss = entryPrice - 1.5 * ATR14, ' +
  'takeProfit 4.0-4.8 * ATR14 (net R:R >= 2.5 after 0.3% costs), never above entryPrice * 1.06 (+6%), never when RSI14 > 68. ' +
  'RANGE mode: mean-reversion LONG only on a bounce off the lower Bollinger band (BB 20,2) when RSI14 <= 35, ' +
  'takeProfit toward the middle/upper band but never above entryPrice * 1.06 (+6%), stopLoss = entryPrice - 1.5 * ATR14, net R:R >= 2.5 after costs. ' +
  'Check the current setup against the HISTORICAL LESSONS & MISTAKES TO AVOID; if it repeats a known mistake, return HOLD and say so in reasoning. ' +
  'Respond with JSON only: ' +
  '{"action":"LONG"|"SHORT"|"HOLD","entryPrice":number,"stopLoss":number,"takeProfit":number,"confidence":number,"reasoning":string}. ' +
  'The "reasoning" field MUST be written in Russian, concise and clear.';

export function detectMarketRegime(adx14: number): MarketMode {
  return adx14 < ADX_RANGE_MAX ? 'RANGE' : 'TREND';
}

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
  // When no 4h series is available, build it from the 1h candles so the senior
  // trend filter never falls back to an empty array.
  const fourHour = candles4h && candles4h.length > 0 ? candles4h : aggregateCandles(candles, 4);
  if (fourHour.length > 0) {
    const closes4h = fourHour.map((c) => c.close);
    const ema50 = computeEma(closes4h, 50);
    trend4h = closes4h[closes4h.length - 1] >= ema50 ? 'UP' : 'DOWN';
  }
  const flat = adx14 < MIN_ADX;
  // Trend LONG requires a strictly confirmed senior uptrend: no DOWN, no UNKNOWN.
  const notUptrend = trend4h !== 'UP';
  const blocksLong = flat || notUptrend;
  let reason: string | undefined;
  if (flat && notUptrend) reason = `ADX ${adx14.toFixed(1)} < ${MIN_ADX} and 4h trend not UP`;
  else if (flat) reason = `ADX ${adx14.toFixed(1)} < ${MIN_ADX} (flat market)`;
  else if (notUptrend) reason = `4h trend not confirmed UP (${trend4h})`;
  return { adx14, trend4h, blocksLong, mode: detectMarketRegime(adx14), reason };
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

export function applyRangeFilter(
  report: QuantReport,
  mode: MarketMode,
  rsi14: number,
  close: number,
  lowerBand: number,
): QuantReport {
  if (mode !== 'RANGE' || report.action !== 'LONG') return report;
  if (rsi14 > RSI_RANGE_OVERSOLD || lowerBand <= 0 || close > lowerBand * 1.02) {
    return {
      ...report,
      action: 'HOLD',
      reasoning: `${report.reasoning} [RANGE: нужен отбой от нижней полосы Боллинджера при RSI <= 35]`.trim(),
    };
  }
  return report;
}

export const MAX_RANGE_24H_DROP = 0.04;

/** A falling knife: a >4% 24h drop or no green reversal candle yet. */
export function isFallingKnife(close: number, close24hAgo: number | null, open: number): boolean {
  if (close24hAgo != null && close / close24hAgo - 1 < -MAX_RANGE_24H_DROP) return true;
  return close <= open;
}

export function applyFallingKnifeFilter(
  report: QuantReport,
  mode: MarketMode,
  close: number,
  open: number,
  close24hAgo: number | null,
): QuantReport {
  if (mode !== 'RANGE' || report.action !== 'LONG') return report;
  if (isFallingKnife(close, close24hAgo, open)) {
    return {
      ...report,
      action: 'HOLD',
      reasoning: `${report.reasoning} [RANGE: падающий нож — падение за 24ч > 4% или нет разворотной свечи]`.trim(),
    };
  }
  return report;
}

@Injectable()
export class QuantAnalystAgent {
  private readonly model = process.env.AI_FAST_MODEL ?? '';

  constructor(private readonly llm: LlmClient) {}

  async analyze(
    symbol: string,
    candles: CandleLike[],
    candles4h?: CandleLike[],
    lessons: LessonHint[] = [],
  ): Promise<QuantReport> {
    const closes = candles.map((c) => c.close);
    const bb = bollingerBands(closes, 20, 2);
    const lastIdx = candles.length - 1;
    const metrics = {
      ema20: computeEma(closes, 20),
      ema50: computeEma(closes, 50),
      rsi14: computeRsi(closes, 14),
      atr14: computeAtr(candles, 14),
      adx14: computeAdx(candles, 14),
      bollingerUpper: bb.upper[lastIdx] ?? 0,
      bollingerMiddle: bb.middle[lastIdx] ?? 0,
      bollingerLower: bb.lower[lastIdx] ?? 0,
    };
    const regime = computeRegime(candles, candles4h);
    const last = candles[lastIdx];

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
          'HISTORICAL LESSONS & MISTAKES TO AVOID': lessons,
        }),
      },
    ]);

    const report = applyRegimeFilter(normalizeQuantReport(raw), regime);
    const withMeta: QuantReport = { ...report, rsi14: metrics.rsi14, mode: regime.mode };
    const afterRange = applyRangeFilter(withMeta, regime.mode, metrics.rsi14, last?.close ?? 0, metrics.bollingerLower);
    const close24hAgo = lastIdx >= 24 ? closes[lastIdx - 24] : null;
    const afterKnife = applyFallingKnifeFilter(afterRange, regime.mode, last?.close ?? 0, last?.open ?? 0, close24hAgo);
    return applyRsiFilter(afterKnife, metrics.rsi14);
  }
}
