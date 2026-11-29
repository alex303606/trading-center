-- CreateEnum
CREATE TYPE "ExchangeEnvironment" AS ENUM ('TESTNET', 'MAINNET');

-- CreateEnum
CREATE TYPE "OrderSide" AS ENUM ('BUY', 'SELL');

-- CreateEnum
CREATE TYPE "OrderType" AS ENUM ('MARKET', 'LIMIT', 'STOP_LOSS', 'TAKE_PROFIT');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('NEW', 'PARTIALLY_FILLED', 'FILLED', 'CANCELED', 'REJECTED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "PositionStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "StrategyStatus" AS ENUM ('ACTIVE', 'PAUSED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "BacktestStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "RiskIncidentType" AS ENUM ('DRAWDOWN', 'KILL_SWITCH', 'MAX_RISK_EXCEEDED', 'STOP_LOSS_MISSING', 'PROFIT_SWEEP', 'DAILY_LOSS_LIMIT');

-- CreateEnum
CREATE TYPE "ProfitSweepStatus" AS ENUM ('PENDING', 'EXECUTED', 'FAILED');

-- CreateEnum
CREATE TYPE "Criticality" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');

-- CreateEnum
CREATE TYPE "AgentRole" AS ENUM ('QUANT_ANALYST', 'NEWS_SENTIMENT', 'PORTFOLIO_ORCHESTRATOR');

-- CreateTable
CREATE TABLE "ExchangeAccount" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "exchange" TEXT NOT NULL DEFAULT 'BINANCE',
    "environment" "ExchangeEnvironment" NOT NULL,
    "apiKey" TEXT NOT NULL,
    "apiSecret" TEXT NOT NULL,
    "balance" DECIMAL(20,8) NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExchangeAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Candle" (
    "id" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "interval" TEXT NOT NULL,
    "openTime" TIMESTAMP(3) NOT NULL,
    "open" DOUBLE PRECISION NOT NULL,
    "high" DOUBLE PRECISION NOT NULL,
    "low" DOUBLE PRECISION NOT NULL,
    "close" DOUBLE PRECISION NOT NULL,
    "volume" DOUBLE PRECISION NOT NULL,
    "closeTime" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Candle_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MarketNews" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "headline" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "tickers" TEXT[],
    "sentiment" DOUBLE PRECISION,
    "veto" BOOLEAN NOT NULL DEFAULT false,
    "criticality" "Criticality" NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MarketNews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Strategy" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "symbol" TEXT,
    "parameters" JSONB NOT NULL DEFAULT '{}',
    "status" "StrategyStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Strategy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BacktestRun" (
    "id" TEXT NOT NULL,
    "strategyId" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "interval" TEXT NOT NULL,
    "startDate" TIMESTAMP(3) NOT NULL,
    "endDate" TIMESTAMP(3) NOT NULL,
    "initialBalance" DOUBLE PRECISION NOT NULL,
    "finalBalance" DOUBLE PRECISION,
    "totalReturnPct" DOUBLE PRECISION,
    "maxDrawdownPct" DOUBLE PRECISION,
    "winRate" DOUBLE PRECISION,
    "tradeCount" INTEGER NOT NULL DEFAULT 0,
    "status" "BacktestStatus" NOT NULL DEFAULT 'PENDING',
    "parametersSnapshot" JSONB NOT NULL DEFAULT '{}',
    "results" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "BacktestRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" TEXT NOT NULL,
    "externalId" TEXT,
    "exchangeAccountId" TEXT NOT NULL,
    "strategyId" TEXT,
    "positionId" TEXT,
    "symbol" TEXT NOT NULL,
    "side" "OrderSide" NOT NULL,
    "type" "OrderType" NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'NEW',
    "price" DECIMAL(20,8),
    "quantity" DECIMAL(20,8) NOT NULL,
    "executedQty" DECIMAL(20,8) NOT NULL DEFAULT 0,
    "stopLoss" DECIMAL(20,8) NOT NULL,
    "takeProfit" DECIMAL(20,8),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Position" (
    "id" TEXT NOT NULL,
    "exchangeAccountId" TEXT NOT NULL,
    "strategyId" TEXT,
    "symbol" TEXT NOT NULL,
    "side" "OrderSide" NOT NULL,
    "quantity" DECIMAL(20,8) NOT NULL,
    "entryPrice" DECIMAL(20,8) NOT NULL,
    "stopLoss" DECIMAL(20,8) NOT NULL,
    "takeProfit" DECIMAL(20,8),
    "status" "PositionStatus" NOT NULL DEFAULT 'OPEN',
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Position_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Trade" (
    "id" TEXT NOT NULL,
    "exchangeAccountId" TEXT NOT NULL,
    "strategyId" TEXT,
    "symbol" TEXT NOT NULL,
    "side" "OrderSide" NOT NULL,
    "quantity" DECIMAL(20,8) NOT NULL,
    "entryPrice" DECIMAL(20,8) NOT NULL,
    "exitPrice" DECIMAL(20,8) NOT NULL,
    "stopLoss" DECIMAL(20,8) NOT NULL,
    "takeProfit" DECIMAL(20,8),
    "fee" DECIMAL(20,8) NOT NULL DEFAULT 0,
    "netProfit" DECIMAL(20,8) NOT NULL,
    "pnlPct" DECIMAL(10,4) NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL,
    "closedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Trade_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RiskState" (
    "id" TEXT NOT NULL,
    "exchangeAccountId" TEXT NOT NULL,
    "peakBalance" DECIMAL(20,8) NOT NULL,
    "currentEquity" DECIMAL(20,8) NOT NULL,
    "drawdownPct" DECIMAL(10,4) NOT NULL DEFAULT 0,
    "killSwitchActive" BOOLEAN NOT NULL DEFAULT false,
    "killSwitchActivatedAt" TIMESTAMP(3),
    "killSwitchReason" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RiskState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RiskIncident" (
    "id" TEXT NOT NULL,
    "exchangeAccountId" TEXT NOT NULL,
    "riskStateId" TEXT,
    "type" "RiskIncidentType" NOT NULL,
    "severity" "Criticality" NOT NULL DEFAULT 'MEDIUM',
    "message" TEXT NOT NULL,
    "data" JSONB,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "RiskIncident_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProfitSweepRecord" (
    "id" TEXT NOT NULL,
    "exchangeAccountId" TEXT NOT NULL,
    "tradeId" TEXT,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "netProfit" DECIMAL(20,8) NOT NULL,
    "sweepPct" DECIMAL(10,4) NOT NULL DEFAULT 20,
    "sweepAmount" DECIMAL(20,8) NOT NULL,
    "status" "ProfitSweepStatus" NOT NULL DEFAULT 'PENDING',
    "executedAt" TIMESTAMP(3),
    "reference" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProfitSweepRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EquitySnapshot" (
    "id" TEXT NOT NULL,
    "exchangeAccountId" TEXT NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "balance" DECIMAL(20,8) NOT NULL,
    "equity" DECIMAL(20,8) NOT NULL,

    CONSTRAINT "EquitySnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentDecisionLog" (
    "id" TEXT NOT NULL,
    "agent" "AgentRole" NOT NULL,
    "verdict" TEXT NOT NULL,
    "symbol" TEXT,
    "tradeId" TEXT,
    "newsId" TEXT,
    "input" JSONB,
    "reasoning" TEXT,
    "output" JSONB,
    "confidence" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentDecisionLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Candle_symbol_interval_openTime_key" ON "Candle"("symbol", "interval", "openTime");

-- CreateIndex
CREATE INDEX "MarketNews_publishedAt_idx" ON "MarketNews"("publishedAt");

-- CreateIndex
CREATE UNIQUE INDEX "MarketNews_source_url_key" ON "MarketNews"("source", "url");

-- CreateIndex
CREATE INDEX "BacktestRun_strategyId_idx" ON "BacktestRun"("strategyId");

-- CreateIndex
CREATE UNIQUE INDEX "Order_externalId_key" ON "Order"("externalId");

-- CreateIndex
CREATE INDEX "Order_exchangeAccountId_idx" ON "Order"("exchangeAccountId");

-- CreateIndex
CREATE INDEX "Order_symbol_idx" ON "Order"("symbol");

-- CreateIndex
CREATE INDEX "Position_exchangeAccountId_symbol_idx" ON "Position"("exchangeAccountId", "symbol");

-- CreateIndex
CREATE INDEX "Trade_exchangeAccountId_idx" ON "Trade"("exchangeAccountId");

-- CreateIndex
CREATE INDEX "Trade_symbol_closedAt_idx" ON "Trade"("symbol", "closedAt");

-- CreateIndex
CREATE UNIQUE INDEX "RiskState_exchangeAccountId_key" ON "RiskState"("exchangeAccountId");

-- CreateIndex
CREATE INDEX "RiskIncident_exchangeAccountId_occurredAt_idx" ON "RiskIncident"("exchangeAccountId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "ProfitSweepRecord_tradeId_key" ON "ProfitSweepRecord"("tradeId");

-- CreateIndex
CREATE INDEX "ProfitSweepRecord_exchangeAccountId_createdAt_idx" ON "ProfitSweepRecord"("exchangeAccountId", "createdAt");

-- CreateIndex
CREATE INDEX "EquitySnapshot_exchangeAccountId_timestamp_idx" ON "EquitySnapshot"("exchangeAccountId", "timestamp");

-- CreateIndex
CREATE INDEX "AgentDecisionLog_agent_createdAt_idx" ON "AgentDecisionLog"("agent", "createdAt");

-- AddForeignKey
ALTER TABLE "BacktestRun" ADD CONSTRAINT "BacktestRun_strategyId_fkey" FOREIGN KEY ("strategyId") REFERENCES "Strategy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_exchangeAccountId_fkey" FOREIGN KEY ("exchangeAccountId") REFERENCES "ExchangeAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_strategyId_fkey" FOREIGN KEY ("strategyId") REFERENCES "Strategy"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_positionId_fkey" FOREIGN KEY ("positionId") REFERENCES "Position"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Position" ADD CONSTRAINT "Position_exchangeAccountId_fkey" FOREIGN KEY ("exchangeAccountId") REFERENCES "ExchangeAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Position" ADD CONSTRAINT "Position_strategyId_fkey" FOREIGN KEY ("strategyId") REFERENCES "Strategy"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trade" ADD CONSTRAINT "Trade_exchangeAccountId_fkey" FOREIGN KEY ("exchangeAccountId") REFERENCES "ExchangeAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trade" ADD CONSTRAINT "Trade_strategyId_fkey" FOREIGN KEY ("strategyId") REFERENCES "Strategy"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RiskState" ADD CONSTRAINT "RiskState_exchangeAccountId_fkey" FOREIGN KEY ("exchangeAccountId") REFERENCES "ExchangeAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RiskIncident" ADD CONSTRAINT "RiskIncident_exchangeAccountId_fkey" FOREIGN KEY ("exchangeAccountId") REFERENCES "ExchangeAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RiskIncident" ADD CONSTRAINT "RiskIncident_riskStateId_fkey" FOREIGN KEY ("riskStateId") REFERENCES "RiskState"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProfitSweepRecord" ADD CONSTRAINT "ProfitSweepRecord_exchangeAccountId_fkey" FOREIGN KEY ("exchangeAccountId") REFERENCES "ExchangeAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProfitSweepRecord" ADD CONSTRAINT "ProfitSweepRecord_tradeId_fkey" FOREIGN KEY ("tradeId") REFERENCES "Trade"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EquitySnapshot" ADD CONSTRAINT "EquitySnapshot_exchangeAccountId_fkey" FOREIGN KEY ("exchangeAccountId") REFERENCES "ExchangeAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentDecisionLog" ADD CONSTRAINT "AgentDecisionLog_tradeId_fkey" FOREIGN KEY ("tradeId") REFERENCES "Trade"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentDecisionLog" ADD CONSTRAINT "AgentDecisionLog_newsId_fkey" FOREIGN KEY ("newsId") REFERENCES "MarketNews"("id") ON DELETE SET NULL ON UPDATE CASCADE;
