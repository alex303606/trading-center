import { Module } from '@nestjs/common';
import { BrokerModule } from '../broker/broker.module.js';
import { LlmClient } from './llm.client.js';
import { NewsSentimentAgent } from './news-sentiment.agent.js';
import { PortfolioOrchestratorAgent } from './portfolio-orchestrator.agent.js';
import { PostTradeReflectorAgent } from './post-trade-reflector.agent.js';
import { QuantAnalystAgent } from './quant-analyst.agent.js';

@Module({
  imports: [BrokerModule],
  providers: [
    LlmClient,
    QuantAnalystAgent,
    NewsSentimentAgent,
    PortfolioOrchestratorAgent,
    PostTradeReflectorAgent,
  ],
  exports: [
    LlmClient,
    QuantAnalystAgent,
    NewsSentimentAgent,
    PortfolioOrchestratorAgent,
    PostTradeReflectorAgent,
  ],
})
export class AgentsModule {}
