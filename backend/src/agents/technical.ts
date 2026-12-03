export interface CandleLike {
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
  openTime?: number;
}

export function emaSeries(values: number[], period: number): number[] {
  if (period <= 0) return [...values];
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function computeEma(values: number[], period: number): number {
  if (values.length === 0) return 0;
  const series = emaSeries(values, period);
  return series[series.length - 1];
}

export function rsiSeries(values: number[], period = 14): number[] {
  const n = values.length;
  const out: number[] = Array.from({ length: n }, () => 50);
  if (n < period + 1) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];
    if (diff >= 0) gain += diff;
    else loss -= diff;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < n; i++) {
    const diff = values[i] - values[i - 1];
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function computeRsi(values: number[], period = 14): number {
  if (values.length === 0) return 50;
  return rsiSeries(values, period)[values.length - 1];
}

export interface BollingerBands {
  upper: number[];
  middle: number[];
  lower: number[];
}

export function bollingerBands(values: number[], period = 20, mult = 2): BollingerBands {
  const n = values.length;
  const upper: number[] = Array.from({ length: n }, () => 0);
  const middle: number[] = Array.from({ length: n }, () => 0);
  const lower: number[] = Array.from({ length: n }, () => 0);
  for (let i = period - 1; i < n; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += values[j];
    const mean = sum / period;
    let variance = 0;
    for (let j = i - period + 1; j <= i; j++) variance += (values[j] - mean) ** 2;
    const std = Math.sqrt(variance / period);
    middle[i] = mean;
    upper[i] = mean + mult * std;
    lower[i] = mean - mult * std;
  }
  return { upper, middle, lower };
}

export function atrSeries(candles: CandleLike[], period = 14): number[] {
  const n = candles.length;
  const out: number[] = Array.from({ length: n }, () => 0);
  let sum = 0;
  for (let i = 1; i < n; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    const tr = Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    sum += tr;
    if (i > period) sum -= previousTr(candles, i - period);
    const count = Math.min(i, period);
    out[i] = count > 0 ? sum / count : 0;
  }
  return out;
}

function previousTr(candles: CandleLike[], index: number): number {
  const c = candles[index];
  const p = candles[index - 1];
  return Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
}

export function computeAtr(candles: CandleLike[], period = 14): number {
  const series = atrSeries(candles, period);
  return series.length > 0 ? series[series.length - 1] : 0;
}

export function adxSeries(candles: CandleLike[], period = 14): number[] {
  const n = candles.length;
  const out: number[] = Array.from({ length: n }, () => 0);
  if (n < period + 2) return out;

  const trs: number[] = Array.from({ length: n }, () => 0);
  const plusDm: number[] = Array.from({ length: n }, () => 0);
  const minusDm: number[] = Array.from({ length: n }, () => 0);
  for (let i = 1; i < n; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    trs[i] = Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    const up = c.high - p.high;
    const down = p.low - c.low;
    plusDm[i] = up > down && up > 0 ? up : 0;
    minusDm[i] = down > up && down > 0 ? down : 0;
  }

  let trSum = 0;
  let plusSum = 0;
  let minusSum = 0;
  let adx = 0;
  let dxCount = 0;
  for (let i = 1; i < n; i++) {
    trSum += trs[i];
    plusSum += plusDm[i];
    minusSum += minusDm[i];
    if (i > period) {
      trSum -= trs[i - period];
      plusSum -= plusDm[i - period];
      minusSum -= minusDm[i - period];
    }
    if (i >= period) {
      const plusDi = trSum > 0 ? (plusSum / trSum) * 100 : 0;
      const minusDi = trSum > 0 ? (minusSum / trSum) * 100 : 0;
      const sumDi = plusDi + minusDi;
      const dx = sumDi > 0 ? (Math.abs(plusDi - minusDi) / sumDi) * 100 : 0;
      if (dxCount === 0) adx = dx;
      else adx = (adx * (period - 1) + dx) / period;
      dxCount += 1;
      out[i] = adx;
    }
  }
  return out;
}

export function computeAdx(candles: CandleLike[], period = 14): number {
  const series = adxSeries(candles, period);
  return series.length > 0 ? series[series.length - 1] : 0;
}

/** Roll a lower timeframe up into a higher one (e.g. 1h → 4h). */
export function aggregateCandles(candles: CandleLike[], groupSize: number): CandleLike[] {
  const out: CandleLike[] = [];
  for (let i = 0; i + groupSize <= candles.length; i += groupSize) {
    const group = candles.slice(i, i + groupSize);
    out.push({
      open: group[0].open,
      high: Math.max(...group.map((c) => c.high)),
      low: Math.min(...group.map((c) => c.low)),
      close: group[group.length - 1].close,
      volume: group.reduce((sum, c) => sum + (c.volume ?? 0), 0),
      openTime: group[0].openTime,
    });
  }
  return out;
}
