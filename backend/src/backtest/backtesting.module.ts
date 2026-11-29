import { Module } from '@nestjs/common';
import { BrokerModule } from '../broker/broker.module.js';
import { RiskModule } from '../risk/risk.module.js';
import { BacktestingEngine } from './backtesting.engine.js';

@Module({
  imports: [RiskModule, BrokerModule],
  providers: [BacktestingEngine],
  exports: [BacktestingEngine],
})
export class BacktestingModule {}
