import type { Backtest, Decision, EquityPoint, PositionRow, Summary, Trade } from './types';

const BASE = '/api/dashboard';

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`);
  if (!res.ok) throw new Error(`API ${res.status} ${res.statusText}`);
  return res.json() as Promise<T>;
}

export const fetchSummary = () => get<Summary>('/summary');
export const fetchEquity = () => get<EquityPoint[]>('/equity');
export const fetchPositions = () => get<{ positions: PositionRow[]; trades: Trade[] }>('/positions');
export const fetchDecisions = () => get<Decision[]>('/decisions');
export const fetchBacktests = () => get<Backtest[]>('/backtests');

async function post(path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`API ${res.status} ${res.statusText}`);
  return res.json();
}

export const triggerCycle = (symbol = 'BTCUSDT') => post('/cycle/trigger', { symbol });
export const resetKillSwitch = () => post('/kill-switch/reset');
