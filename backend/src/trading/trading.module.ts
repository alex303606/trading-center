import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module.js';
import { BrokerModule } from '../broker/broker.module.js';
import { NewsModule } from '../news/news.module.js';
import { RiskModule } from '../risk/risk.module.js';
import { MarketScreenerService } from './market-screener.service.js';
import { TradingCycleWorker } from './trading-cycle.worker.js';

@Module({
  imports: [BrokerModule, NewsModule, AgentsModule, RiskModule],
  providers: [TradingCycleWorker, MarketScreenerService],
  exports: [TradingCycleWorker, MarketScreenerService],
})
export class TradingModule {}
