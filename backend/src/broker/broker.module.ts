import { Module } from '@nestjs/common';
import { RiskModule } from '../risk/risk.module.js';
import { BinanceConnector } from './binance.connector.js';

@Module({
  imports: [RiskModule],
  providers: [BinanceConnector],
  exports: [BinanceConnector],
})
export class BrokerModule {}
