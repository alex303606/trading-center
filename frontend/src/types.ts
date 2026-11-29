export interface Summary {
  balance: string;
  risk: { drawdownPct: string; thresholdPct: string; killSwitchActive: boolean };
  dailyLossPct: string;
  activeRiskMultiplier: number;
  openPositionsCount: number;
  maxPositions: number;
  watchedSymbols: string[];
  newsVetoActive: boolean;
  worker: { isRunning: boolean; lastRunAt: string | null };
}

export interface EquityPoint {
  id: string;
  timestamp: string;
  balance: string;
  equity: string;
}

export interface PositionRow {
  id: string;
  symbol: string;
  side: string;
  quantity: string;
  entryPrice: string;
  stopLoss: string;
  takeProfit: string | null;
  openedAt: string;
}

export interface Trade {
  id: string;
  symbol: string;
  side: string;
  netProfit: string;
  pnlPct: string;
  closedAt: string;
}

export interface Decision {
  id: string;
  agent: string;
  verdict: string;
  symbol: string | null;
  confidence: number | null;
  reasoning: string | null;
  output: { orderPlaced?: boolean; orderError?: string | null; vetoed?: boolean } | null;
  createdAt: string;
}

export interface Backtest {
  id: string;
  symbol: string;
  tradeCount: number;
  winRate: number | null;
  maxDrawdownPct: number | null;
  results: { netProfit?: number; profitFactor?: number } | null;
  createdAt: string;
}
