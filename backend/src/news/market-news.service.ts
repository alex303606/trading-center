import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import axios from 'axios';
import { XMLParser } from 'fast-xml-parser';
import { Criticality } from '@prisma/client';
import { PrismaService } from '../database/prisma.service.js';

export interface NewsItem {
  title: string;
  url: string;
  publishedAt: Date;
}

interface NewsSource {
  source: string;
  url: string;
}

const SOURCES: NewsSource[] = [
  { source: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { source: 'CoinTelegraph', url: 'https://cointelegraph.com/rss' },
  { source: 'ForkLog', url: 'https://forklog.com/feed/' },
];

const TICKERS = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'ADA', 'DOGE', 'AVAX', 'DOT', 'LINK', 'LTC', 'MATIC'];

const NAME_ALIASES: Record<string, string> = {
  bitcoin: 'BTC',
  ethereum: 'ETH',
  solana: 'SOL',
  binance: 'BNB',
  ripple: 'XRP',
  cardano: 'ADA',
  dogecoin: 'DOGE',
  avalanche: 'AVAX',
  polkadot: 'DOT',
  chainlink: 'LINK',
  litecoin: 'LTC',
  polygon: 'MATIC',
};

const CRITICAL_WORDS = ['hack', 'hacked', 'exploit', 'bankruptcy', 'collapse', 'crash', 'ban', 'delist', 'halt withdrawals'];
const HIGH_WORDS = ['lawsuit', 'sec', 'regulation', 'warning', 'liquidation', 'dump', 'fraud', 'probe'];
const MEDIUM_WORDS = ['volatile', 'sell-off', 'selloff', 'correction', 'whale'];

const word = (w: string) => new RegExp(`\\b${w}\\b`, 'i');

export function extractTickers(text: string): string[] {
  const found = new Set<string>();
  const lower = text.toLowerCase();
  for (const [name, ticker] of Object.entries(NAME_ALIASES)) {
    if (word(name).test(lower)) found.add(ticker);
  }
  for (const ticker of TICKERS) {
    if (word(ticker).test(lower)) found.add(ticker);
  }
  return [...found].sort();
}

export function classifyCriticality(text: string): Criticality {
  const lower = text.toLowerCase();
  if (CRITICAL_WORDS.some((w) => word(w).test(lower))) return Criticality.CRITICAL;
  if (HIGH_WORDS.some((w) => word(w).test(lower))) return Criticality.HIGH;
  if (MEDIUM_WORDS.some((w) => word(w).test(lower))) return Criticality.MEDIUM;
  return Criticality.LOW;
}

@Injectable()
export class MarketNewsService {
  constructor(private readonly prisma: PrismaService) {}

  @Cron('*/2 * * * *')
  async syncNews(): Promise<number> {
    let saved = 0;
    for (const { source, url } of SOURCES) {
      try {
        const items = await this.fetchRss(url);
        saved += await this.saveNews(source, items);
      } catch {
        // one broken feed must not stop the rest
      }
    }
    return saved;
  }

  async fetchRss(url: string): Promise<NewsItem[]> {
    const response = await axios.get<string>(url, {
      responseType: 'text',
      timeout: 10_000,
      headers: { 'User-Agent': 'trading-center/1.0' },
    });
    return parseRssItems(response.data);
  }

  async saveNews(source: string, items: NewsItem[]): Promise<number> {
    const seen = new Set<string>();
    const rows: {
      source: string;
      headline: string;
      url: string;
      tickers: string[];
      criticality: Criticality;
      sentiment: number | null;
      publishedAt: Date;
    }[] = [];

    for (const item of items) {
      if (!item.url || seen.has(item.url)) continue;
      seen.add(item.url);
      rows.push({
        source,
        headline: item.title,
        url: item.url,
        tickers: extractTickers(item.title),
        criticality: classifyCriticality(item.title),
        sentiment: null,
        publishedAt: item.publishedAt,
      });
    }
    if (rows.length === 0) return 0;

    const result = await this.prisma.marketNews.createMany({ data: rows, skipDuplicates: true });
    return result.count;
  }

  async getRecentNewsForTicker(ticker: string, hours = 4) {
    const since = new Date(Date.now() - hours * 60 * 60 * 1000);
    return this.prisma.marketNews.findMany({
      where: { tickers: { has: ticker.toUpperCase() }, publishedAt: { gte: since } },
      orderBy: { publishedAt: 'desc' },
    });
  }
}

const xmlParser = new XMLParser({ ignoreAttributes: false });

function extractText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    const text = (value as Record<string, unknown>)['#text'];
    if (typeof text === 'string') return text.trim();
  }
  return '';
}

function extractLink(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj['@_href'] === 'string') return obj['@_href'].trim();
    if (typeof obj['href'] === 'string') return obj['href'].trim();
    if (typeof obj['#text'] === 'string') return obj['#text'].trim();
  }
  return '';
}

export function parseRssItems(xml: string): NewsItem[] {
  const parsed = xmlParser.parse(xml) as { rss?: { channel?: { item?: unknown } } };
  const rawItems = parsed?.rss?.channel?.item ?? [];
  const list = Array.isArray(rawItems) ? rawItems : [rawItems];
  const items: NewsItem[] = [];

  for (const raw of list) {
    const item = (raw ?? {}) as Record<string, unknown>;
    const title = extractText(item.title);
    const url = extractLink(item.link);
    if (!title || !url) continue;
    const pubDate = extractText(item.pubDate);
    const parsed = pubDate ? new Date(pubDate) : new Date(0);
    items.push({ title, url, publishedAt: Number.isNaN(parsed.getTime()) ? new Date() : parsed });
  }
  return items;
}
