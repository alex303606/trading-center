export interface Holding {
  asset: string;
  amount: string;
  priceUsdt: string;
  valueUsdt: string;
  sharePct: string;
}

export interface WatchedPair {
  symbol: string;
  price: number;
}

export interface Summary {
  balance: string;
  freeUsdt: string;
  holdings: Holding[];
  risk: { drawdownPct: string; thresholdPct: string; killSwitchActive: boolean };
  dailyLossPct: string;
  activeRiskMultiplier: number;
  openPositionsCount: number;
  maxPositions: number;
  watchedSymbols: string[];
  pairs: WatchedPair[];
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
  currentPrice?: string;
  unrealizedPnlUsdt?: string;
  unrealizedPnlPct?: string;
}

export interface Trade {
  id: string;
  symbol: string;
  side: string;
  entryPrice: string;
  exitPrice: string;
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
  results: {
    netProfit?: number;
    profitFactor?: number;
    sharpeRatio?: number;
    expectancy?: number;
    passedOutOfSample?: boolean;
  } | null;
  createdAt: string;
}

export interface NewsItem {
  id: string;
  source: string;
  headline: string;
  url: string;
  tickers: string[];
  sentiment: number | null;
  veto: boolean;
  criticality: string;
  publishedAt: string;
}

export interface Lesson {
  id: string;
  symbol: string | null;
  lesson: string;
  severity: string;
  sourceTradeId: string | null;
  isActive: boolean;
  createdAt: string;
}

export interface BacktestRunInput {
  symbol: string;
  interval: string;
  fastEma: number;
  slowEma: number;
  atrStopMultiplier: number;
  atrTakeMultiplier: number;
  minAdx: number;
  initialBalance: number;
}
