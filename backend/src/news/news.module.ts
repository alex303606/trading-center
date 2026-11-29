import { Module } from '@nestjs/common';
import { MarketNewsService } from './market-news.service.js';

@Module({
  providers: [MarketNewsService],
  exports: [MarketNewsService],
})
export class NewsModule {}
