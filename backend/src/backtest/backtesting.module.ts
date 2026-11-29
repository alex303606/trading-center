import { Module } from '@nestjs/common';
import { RiskModule } from '../risk/risk.module.js';
import { BacktestingEngine } from './backtesting.engine.js';

@Module({
  imports: [RiskModule],
  providers: [BacktestingEngine],
  exports: [BacktestingEngine],
})
export class BacktestingModule {}
