# Trading Control Center Architecture & Agent Rules (`AGENTS.md`)

## Overview
Personal automated trading & risk management system for Binance Spot (`NestJS` + `Prisma 7` + `PostgreSQL` + `Vite/React`), managed via PM2 (`trading-api`, `trading-ui`, `keep-awake`).

## Current Production Rules & Architecture (Up to Stage 24)
- **Active Whitelist:** `BTCUSDT`, `ETHUSDT`, `BNBUSDT` (do NOT modify `TRADING_WHITELIST` without explicit user request).
- **Position Sizing & Risk (`RiskGuardService`):**
  - Max 3 concurrent slots (`33.33%` of total equity per slot), max risk per trade `1.5%`, min `R:R >= 2.5` net of `0.2%` round-trip fees.
  - Hard take-profit cap: `+6%` above entry (`MAX_TAKE_PROFIT_PCT`), realistic ATR targets (`4.0–4.8 × ATR` TP, `1.5 × ATR` SL).
  - Overbought entry filter: block `LONG` entries when `RSI(14) > 68` (live + backtester).
  - Protection layers: Exchange OCO orders + 1-min breakeven monitor (`+1.5R`) + 24h time-stop + News VETO shield + `20%` ProfitSweep reserve.
  - Kill-Switch (`15%` drawdown) & Daily Loss Guard (`3.5%` daily loss or `3` consecutive losses since `max(UTC day start, dailyLimitResetAt)`).

## Mandatory Agent Workflow (DSH)
1. **Conventions & Graph:**
   - Follow `CLAUDE.md` and `Ponytail` coding conventions strictly (strict TypeScript, no `any`, clean modular NestJS/React).
   - Use the connected `graphify` MCP server (or `graphify-out/graph.json`) to locate files and dependencies instead of blind directory scans.
2. **Real Edits & Verification:**
   - Always apply real file edits via tools; never stop at describing code in chat.
   - After `backend/` changes, run: `npm test`, `npx tsc --noEmit`, `npx oxlint`, `npm run build`.
   - After `frontend/` changes, run: `npx tsc --noEmit` and `VITE_API_URL="http://localhost:3000" npm run build`.
   - After structural module changes, run: `/Users/aleksejostrikov/.local/bin/graphify update .`
3. **Safety:**
   - Never run `git commit`, `git push`, or `prisma migrate` unless explicitly instructed by the user.
