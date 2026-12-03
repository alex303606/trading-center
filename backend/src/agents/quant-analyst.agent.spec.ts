import type { LlmClient } from './llm.client.js';
import {
  applyFallingKnifeFilter,
  applyRangeFilter,
  applyRegimeFilter,
  applyRsiFilter,
  computeRegime,
  detectMarketRegime,
  isFallingKnife,
  QuantAnalystAgent,
  normalizeQuantReport,
} from './quant-analyst.agent.js';
import { CandleLike, computeAdx, computeAtr, computeEma, computeRsi } from './technical.js';

describe('normalizeQuantReport', () => {
  it('defaults an unknown action to HOLD', () => {
    expect(normalizeQuantReport({ action: 'MOON' }).action).toBe('HOLD');
    expect(normalizeQuantReport(null).action).toBe('HOLD');
    expect(normalizeQuantReport(undefined).action).toBe('HOLD');
  });

  it('clamps confidence to [0, 1]', () => {
    expect(normalizeQuantReport({ action: 'LONG', confidence: 5 }).confidence).toBe(1);
    expect(normalizeQuantReport({ action: 'LONG', confidence: -1 }).confidence).toBe(0);
  });

  it('coerces non-numeric prices to 0', () => {
    const report = normalizeQuantReport({ action: 'LONG', entryPrice: 'x', stopLoss: null });
    expect(report.entryPrice).toBe(0);
    expect(report.stopLoss).toBe(0);
  });

  it('clamps a LONG take-profit above +6% from the entry', () => {
    const report = normalizeQuantReport({
      action: 'LONG',
      entryPrice: 100,
      stopLoss: 98.5,
      takeProfit: 122,
    });
    expect(report.takeProfit).toBeCloseTo(106, 6);
  });

  it('leaves a realistic take-profit untouched', () => {
    const report = normalizeQuantReport({
      action: 'LONG',
      entryPrice: 100,
      stopLoss: 98.5,
      takeProfit: 104,
    });
    expect(report.takeProfit).toBe(104);
  });
});

describe('applyRsiFilter', () => {
  const long = { action: 'LONG' as const, entryPrice: 100, stopLoss: 99, takeProfit: 103, confidence: 0.8, reasoning: 'breakout' };

  it('holds a LONG when RSI is overbought (72)', () => {
    const result = applyRsiFilter(long, 72);
    expect(result.action).toBe('HOLD');
    expect(result.reasoning).toContain('Перекупленность');
  });

  it('keeps a LONG when RSI is not overbought (64)', () => {
    expect(applyRsiFilter(long, 64).action).toBe('LONG');
  });

  it('keeps a LONG at exactly the threshold (68)', () => {
    expect(applyRsiFilter(long, 68).action).toBe('LONG');
  });
});

describe('technical indicators', () => {
  it('computes a lagging EMA', () => {
    const ema = computeEma([1, 2, 3, 4, 5], 3);
    expect(ema).toBeGreaterThan(3);
    expect(ema).toBeLessThan(5);
  });

  it('computes RSI = 100 for a strictly rising series', () => {
    const closes = Array.from({ length: 15 }, (_, i) => i + 1);
    expect(computeRsi(closes, 14)).toBe(100);
  });

  it('computes ATR from high/low/close', () => {
    const candles: CandleLike[] = [
      { open: 10, high: 12, low: 8, close: 10 },
      { open: 10, high: 15, low: 9, close: 14 },
    ];
    // single true range: max(15-9, |15-10|, |9-10|) = 6
    expect(computeAtr(candles, 14)).toBe(6);
  });

  it('computes a high ADX in a strong trend and a low ADX in a flat market', () => {
    const trending: CandleLike[] = Array.from({ length: 60 }, (_, i) => ({
      open: 100 + i,
      high: 102 + i,
      low: 99 + i,
      close: 101 + i,
    }));
    const flat: CandleLike[] = Array.from({ length: 60 }, () => ({
      open: 100,
      high: 100,
      low: 100,
      close: 100,
    }));
    expect(computeAdx(trending, 14)).toBeGreaterThan(22);
    expect(computeAdx(flat, 14)).toBeLessThan(22);
  });
});

describe('QuantAnalystAgent regime filter', () => {
  const report = {
    action: 'LONG' as const,
    entryPrice: 100,
    stopLoss: 99,
    takeProfit: 103,
    confidence: 0.8,
    reasoning: 'breakout',
  };

  it('blocks LONG when ADX is below 22 (flat market)', () => {
    const flat: CandleLike[] = Array.from({ length: 60 }, () => ({
      open: 100,
      high: 100,
      low: 100,
      close: 100,
    }));
    const regime = computeRegime(flat);
    expect(regime.blocksLong).toBe(true);

    const filtered = applyRegimeFilter(report, regime);
    expect(filtered.action).toBe('HOLD');
    expect(filtered.reasoning).toContain('blocked');
  });

  it('blocks LONG when the 4h close is below EMA50', () => {
    const trending: CandleLike[] = Array.from({ length: 60 }, (_, i) => ({
      open: 100 + i,
      high: 102 + i,
      low: 99 + i,
      close: 101 + i,
    }));
    const declining4h: CandleLike[] = Array.from({ length: 60 }, (_, i) => ({
      open: 200 - i,
      high: 200 - i,
      low: 199 - i,
      close: 199.5 - i,
    }));
    const regime = computeRegime(trending, declining4h);
    expect(regime.trend4h).toBe('DOWN');
    expect(regime.blocksLong).toBe(true);

    const filtered = applyRegimeFilter(report, regime);
    expect(filtered.action).toBe('HOLD');
  });

  it('blocks LONG when the 4h trend is UNKNOWN (too few candles to aggregate)', () => {
    const tooFew: CandleLike[] = Array.from({ length: 3 }, (_, i) => ({
      open: 100 + i,
      high: 102 + i,
      low: 99 + i,
      close: 101 + i,
    }));
    const regime = computeRegime(tooFew); // 3 candles → cannot build a 4h series
    expect(regime.trend4h).toBe('UNKNOWN');
    expect(regime.blocksLong).toBe(true);

    const filtered = applyRegimeFilter(report, regime);
    expect(filtered.action).toBe('HOLD');
  });

  it('derives the 4h trend from the 1h candles when no 4h series is supplied', () => {
    const trending: CandleLike[] = Array.from({ length: 60 }, (_, i) => ({
      open: 100 + i,
      high: 102 + i,
      low: 99 + i,
      close: 101 + i,
    }));
    const regime = computeRegime(trending); // no candles4h → aggregated from 1h
    expect(regime.trend4h).toBe('UP');
    expect(regime.blocksLong).toBe(false);
  });

  it('keeps LONG when the trend is strong and the 4h is above EMA50', () => {
    const trending: CandleLike[] = Array.from({ length: 60 }, (_, i) => ({
      open: 100 + i,
      high: 102 + i,
      low: 99 + i,
      close: 101 + i,
    }));
    const rising4h: CandleLike[] = Array.from({ length: 60 }, (_, i) => ({
      open: 100 + i,
      high: 102 + i,
      low: 99 + i,
      close: 101 + i,
    }));
    const regime = computeRegime(trending, rising4h);
    expect(regime.blocksLong).toBe(false);

    const filtered = applyRegimeFilter(report, regime);
    expect(filtered.action).toBe('LONG');
  });
});

describe('QuantAnalystAgent.analyze', () => {
  it('passes metrics to the LLM and returns a normalized report', async () => {
    const completeJson = vi.fn().mockResolvedValue({
      action: 'LONG',
      entryPrice: 100,
      stopLoss: 99,
      takeProfit: 103,
      confidence: 0.7,
      reasoning: 'uptrend',
    });
    const llm = { completeJson } as unknown as LlmClient;
    const agent = new QuantAnalystAgent(llm);

    const candles: CandleLike[] = Array.from({ length: 60 }, (_, i) => ({
      open: 100 + i,
      high: 101 + i,
      low: 99 + i,
      close: 100.5 + i,
      volume: 1,
    }));

    const rising4h: CandleLike[] = Array.from({ length: 60 }, (_, i) => ({
      open: 100 + i,
      high: 101 + i,
      low: 99 + i,
      close: 100.5 + i,
      volume: 1,
    }));

    const report = await agent.analyze('BTCUSDT', candles, rising4h);

    expect(report.action).toBe('HOLD'); // pure uptrend → RSI 100 > 68
    expect(report.reasoning).toContain('Перекупленность');
    expect(report.entryPrice).toBe(100);
    expect(report.confidence).toBe(0.7);
    expect(completeJson).toHaveBeenCalledTimes(1);

    const messages = completeJson.mock.calls[0][1];
    const userPayload = JSON.parse(messages[1].content);
    expect(userPayload.symbol).toBe('BTCUSDT');
    expect(userPayload.metrics).toHaveProperty('ema20');
    expect(userPayload.metrics).toHaveProperty('ema50');
    expect(userPayload.metrics).toHaveProperty('rsi14');
    expect(userPayload.metrics).toHaveProperty('atr14');
  });
});

describe('detectMarketRegime', () => {
  it('returns RANGE when ADX < 20 and TREND otherwise', () => {
    expect(detectMarketRegime(19)).toBe('RANGE');
    expect(detectMarketRegime(20)).toBe('TREND');
    expect(detectMarketRegime(22)).toBe('TREND');
  });
});

describe('applyRangeFilter', () => {
  const long = { action: 'LONG' as const, entryPrice: 100, stopLoss: 99, takeProfit: 103, confidence: 0.8, reasoning: 'x' };

  it('holds a LONG in RANGE when RSI is not oversold', () => {
    expect(applyRangeFilter(long, 'RANGE', 50, 100, 98).action).toBe('HOLD');
  });

  it('keeps a LONG in RANGE when RSI <= 35 and the close sits near the lower band', () => {
    expect(applyRangeFilter(long, 'RANGE', 30, 98.5, 98).action).toBe('LONG');
  });

  it('does nothing in TREND mode', () => {
    expect(applyRangeFilter(long, 'TREND', 70, 100, 98).action).toBe('LONG');
  });
});

describe('isFallingKnife', () => {
  it('detects a >4% 24h drop even with a green candle', () => {
    expect(isFallingKnife(95, 100, 96)).toBe(true);
  });

  it('detects a red candle without a reversal', () => {
    expect(isFallingKnife(100, 100, 101)).toBe(true);
  });

  it('allows a green reversal candle without a big 24h drop', () => {
    expect(isFallingKnife(98, 100, 97)).toBe(false);
  });

  it('allows a green candle when there is no 24h history', () => {
    expect(isFallingKnife(98, null, 97)).toBe(false);
  });
});

describe('applyFallingKnifeFilter', () => {
  const long = { action: 'LONG' as const, entryPrice: 100, stopLoss: 99, takeProfit: 103, confidence: 0.8, reasoning: 'x' };

  it('holds a RANGE LONG that is a falling knife', () => {
    expect(applyFallingKnifeFilter(long, 'RANGE', 95, 96, 100).action).toBe('HOLD');
  });

  it('keeps a RANGE LONG on a reversal candle', () => {
    expect(applyFallingKnifeFilter(long, 'RANGE', 98, 97, 100).action).toBe('LONG');
  });

  it('does nothing in TREND mode', () => {
    expect(applyFallingKnifeFilter(long, 'TREND', 95, 96, 100).action).toBe('LONG');
  });
});
