import { acceptCandidate, clampParams, DEFAULT_TUNABLE, shouldTune } from './strategy-auto-tuner.service.js';

describe('clampParams', () => {
  it('clamps every parameter into its safe bounds', () => {
    const p = clampParams({
      adxTrendThreshold: 99,
      adxRangeThreshold: 0,
      rsiTrendMax: -5,
      rsiRangeMax: 99,
      tpAtrMultiplier: 9,
      slAtrMultiplier: 0,
    });
    expect(p.adxTrendThreshold).toBe(28);
    expect(p.adxRangeThreshold).toBe(16);
    expect(p.rsiTrendMax).toBe(62);
    expect(p.rsiRangeMax).toBe(38);
    expect(p.tpAtrMultiplier).toBe(5.0);
    expect(p.slAtrMultiplier).toBe(1.3);
  });

  it('defaults missing values', () => {
    expect(clampParams(null)).toEqual(DEFAULT_TUNABLE);
  });
});

describe('shouldTune', () => {
  it('tunes on a low win rate or a low profit factor', () => {
    expect(shouldTune(0.4, 2.0)).toBe(true);
    expect(shouldTune(0.5, 1.0)).toBe(true);
    expect(shouldTune(0.5, 1.5)).toBe(false);
  });
});

describe('acceptCandidate', () => {
  const current = { outOfSample: { profitFactor: 1.5 } };

  it('accepts a candidate that passed out-of-sample and beats the current profit factor', () => {
    expect(
      acceptCandidate(
        { passedOutOfSample: true, outOfSample: { profitFactor: 1.6, expectancy: 5 } },
        current,
      ),
    ).toBe(true);
  });

  it('rejects when out-of-sample was not passed', () => {
    expect(
      acceptCandidate(
        { passedOutOfSample: false, outOfSample: { profitFactor: 1.6, expectancy: 5 } },
        current,
      ),
    ).toBe(false);
  });

  it('rejects when profit factor or expectancy is too low', () => {
    expect(
      acceptCandidate(
        { passedOutOfSample: true, outOfSample: { profitFactor: 1.1, expectancy: 5 } },
        current,
      ),
    ).toBe(false);
    expect(
      acceptCandidate(
        { passedOutOfSample: true, outOfSample: { profitFactor: 1.6, expectancy: 0 } },
        current,
      ),
    ).toBe(false);
  });

  it('rejects when the candidate does not beat the current out-of-sample profit factor', () => {
    expect(
      acceptCandidate(
        { passedOutOfSample: true, outOfSample: { profitFactor: 1.4, expectancy: 5 } },
        current,
      ),
    ).toBe(false);
  });
});
