# Trading Control Center Architecture (AGENTS.md)

## Overview
A personal trading management system for Binance Spot, focusing on risk management, automated data collection, and AI-assisted analysis.

## Tech Stack
- **Monorepo**: NPM Workspaces or simple folder structure.
- **Backend**: NestJS (TypeScript)
- **Frontend**: Vite + React (TypeScript)
- **Database**: PostgreSQL + Prisma ORM
- **Infrastructure**: Docker Compose (PostgreSQL)
- **Broker Integration**: Binance API (Spot Testnet for MVP)
- **AI**: OpenAI SDK (pointing to local gateway `http://127.0.0.1:20128/v1`)

## Components

### 1. Backend (NestJS)
- **CoreModule**: Shared logic and config.
- **DatabaseModule**: Prisma client and database services.
- **BrokerModule**: 
    - `IBrokerConnector`: Abstract interface for market data and execution.
    - `BinanceConnector`: Implementation for Binance Spot API.
- **RiskGuardModule**: 
    - `RiskGuardService`: Validates trades against strict rules.
    - Rules:
        1. Max risk per trade: 1-2% of balance.
        2. Kill-Switch: Stop trading if drawdown > 15% from peak.
        3. ProfitSweep: Signal for profit withdrawal at +20% monthly gain.
- **AIModule**:
    - `NewsFilterService`: JSON-based news sentiment analysis.
    - `TradeAnalystService`: Daily journal analysis.
- **TradingModule**: Manages orders, positions, and equity snapshots.

### 2. Frontend (Vite + React)
- **Dashboard**: Real-time equity curve, active positions, and recent trades.
- **Risk Status**: Visual indicator of the Kill-Switch and risk limits.
- **AI Journal**: Displaying daily AI trade reviews.

### 3. Data Schema (Prisma)
- `Candle`: OHLCV data.
- `Order`: Executed and pending orders.
- `Position`: Aggregated position data.
- `EquitySnapshot`: Daily/hourly equity tracking for drawdown calculation.

## Roadmap
- [x] Phase 1: MVP (Structure, DB, Binance Connector, Risk Guard, AI Layer).
- [ ] Phase 2: Real-time WebSockets integration.
- [ ] Phase 3: Strategy backtesting module.
