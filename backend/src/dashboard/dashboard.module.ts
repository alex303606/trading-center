import { Module } from '@nestjs/common';
import { BacktestingModule } from '../backtest/backtesting.module.js';
import { BrokerModule } from '../broker/broker.module.js';
import { TradingModule } from '../trading/trading.module.js';
import { DashboardController } from './dashboard.controller.js';
import { DashboardService } from './dashboard.service.js';

@Module({
  imports: [TradingModule, BacktestingModule, BrokerModule],
  controllers: [DashboardController],
  providers: [DashboardService],
})
export class DashboardModule {}
