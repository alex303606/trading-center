import { Module } from '@nestjs/common';
import { TradingModule } from '../trading/trading.module.js';
import { DashboardController } from './dashboard.controller.js';

@Module({
  imports: [TradingModule],
  controllers: [DashboardController],
})
export class DashboardModule {}
