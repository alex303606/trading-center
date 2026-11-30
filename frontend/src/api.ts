import type {
  Backtest,
  BacktestRunInput,
  Decision,
  EquityPoint,
  Lesson,
  NewsItem,
  PositionRow,
  Summary,
  Trade,
} from './types';

const BASE = `${import.meta.env.VITE_API_URL ?? ''}/api/dashboard`;
const ADMIN_TOKEN = import.meta.env.VITE_ADMIN_TOKEN as string | undefined;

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
export const fetchNews = () => get<NewsItem[]>('/news');
export const fetchLessons = () => get<Lesson[]>('/lessons');

async function post(path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(ADMIN_TOKEN ? { 'X-Admin-Token': ADMIN_TOKEN } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`API ${res.status} ${res.statusText}`);
  return res.json();
}

async function del(path: string): Promise<unknown> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'DELETE',
    headers: ADMIN_TOKEN ? { 'X-Admin-Token': ADMIN_TOKEN } : undefined,
  });
  if (!res.ok) throw new Error(`API ${res.status} ${res.statusText}`);
  return res.json();
}

export const triggerCycle = (symbol = 'BTCUSDT') => post('/cycle/trigger', { symbol });
export const resetKillSwitch = () => post('/kill-switch/reset');
export const runBacktest = (params: BacktestRunInput) => post('/backtests/run', params);
export const clearBacktests = () => del('/backtests');
export const closePosition = (id: string) => post(`/positions/${id}/close`);
