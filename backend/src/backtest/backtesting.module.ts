import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module.js';
import { BrokerModule } from '../broker/broker.module.js';
import { RiskModule } from '../risk/risk.module.js';
import { BacktestingEngine } from './backtesting.engine.js';
import { StrategyAutoTunerService } from './strategy-auto-tuner.service.js';

@Module({
  imports: [RiskModule, BrokerModule, AgentsModule],
  providers: [BacktestingEngine, StrategyAutoTunerService],
  exports: [BacktestingEngine],
})
export class BacktestingModule {}
