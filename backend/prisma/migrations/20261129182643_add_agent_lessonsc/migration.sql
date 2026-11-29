-- AlterTable
ALTER TABLE "BacktestRun" ALTER COLUMN "strategyId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "AgentLesson" (
    "id" TEXT NOT NULL,
    "symbol" TEXT,
    "lesson" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "sourceTradeId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentLesson_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentLesson_isActive_createdAt_idx" ON "AgentLesson"("isActive", "createdAt");
