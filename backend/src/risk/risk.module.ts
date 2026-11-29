import { Module } from '@nestjs/common';
import { RiskGuardService } from './risk-guard.service.js';
import { ProfitSweepWorker } from './profit-sweep.worker.js';

@Module({
  providers: [RiskGuardService, ProfitSweepWorker],
  exports: [RiskGuardService, ProfitSweepWorker],
})
export class RiskModule {}
