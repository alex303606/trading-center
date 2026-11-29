import { Module } from '@nestjs/common';
import { BacktestingModule } from '../backtest/backtesting.module.js';
import { TradingModule } from '../trading/trading.module.js';
import { DashboardController } from './dashboard.controller.js';

@Module({
  imports: [TradingModule, BacktestingModule],
  controllers: [DashboardController],
})
export class DashboardModule {}
