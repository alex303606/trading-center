import { Criticality } from '@prisma/client';
import type { PrismaService } from '../database/prisma.service.js';
import { MarketNewsService, classifyCriticality, extractTickers, parseRssItems } from './market-news.service.js';

const makeService = () => {
  const prisma = { marketNews: { createMany: vi.fn(), findMany: vi.fn() } };
  return { service: new MarketNewsService(prisma as unknown as PrismaService), prisma };
};

describe('parseRssItems', () => {
  it('parses RSS items including CDATA', () => {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
      <item>
        <title><![CDATA[Bitcoin price hits <a record> high]]></title>
        <link>https://example.com/btc-high</link>
        <pubDate>Mon, 30 Nov 2026 12:00:00 GMT</pubDate>
      </item>
      <item>
        <title>Second item</title>
        <link>https://example.com/second</link>
      </item>
    </channel></rss>`;

    const items = parseRssItems(xml);
    expect(items).toHaveLength(2);
    expect(items[0].title).toBe('Bitcoin price hits <a record> high');
    expect(items[0].url).toBe('https://example.com/btc-high');
    expect(items[1].title).toBe('Second item');
  });
});

describe('MarketNewsService.ticker detection', () => {
  it('extracts symbols and full names from a headline', () => {
    expect(extractTickers('Bitcoin price surges while BTC ETF inflows rise')).toEqual(['BTC']);
    expect(extractTickers('Ethereum and Solana rally as ETH breaks $4k')).toEqual(['ETH', 'SOL']);
    expect(extractTickers('A quiet day in markets')).toEqual([]);
  });

  it('classifies criticality from keywords', () => {
    expect(classifyCriticality('Major exchange hacked, funds stolen')).toBe(Criticality.CRITICAL);
    expect(classifyCriticality('SEC sues exchange over regulation')).toBe(Criticality.HIGH);
    expect(classifyCriticality('Bitcoin price update for today')).toBe(Criticality.LOW);
  });
});

describe('MarketNewsService.saveNews', () => {
  it('deduplicates items by url before insert', async () => {
    const { service, prisma } = makeService();
    prisma.marketNews.createMany.mockResolvedValue({ count: 2 });

    const now = new Date();
    const count = await service.saveNews('CoinDesk', [
      { title: 'A', url: 'https://x/1', publishedAt: now },
      { title: 'B', url: 'https://x/2', publishedAt: now },
      { title: 'A duplicate', url: 'https://x/1', publishedAt: now },
    ]);

    expect(count).toBe(2);
    const call = prisma.marketNews.createMany.mock.calls[0][0];
    expect(call.skipDuplicates).toBe(true);
    expect(call.data).toHaveLength(2);
    expect(call.data.map((r: { url: string }) => r.url)).toEqual(['https://x/1', 'https://x/2']);
  });

  it('skips items without a url', async () => {
    const { service, prisma } = makeService();
    prisma.marketNews.createMany.mockResolvedValue({ count: 1 });

    const count = await service.saveNews('CoinDesk', [
      { title: 'A', url: '', publishedAt: new Date() },
      { title: 'B', url: 'https://x/2', publishedAt: new Date() },
    ]);

    expect(count).toBe(1);
    expect(prisma.marketNews.createMany.mock.calls[0][0].data[0].url).toBe('https://x/2');
  });
});

describe('MarketNewsService.getRecentNewsForTicker', () => {
  it('filters by uppercased ticker and time window', async () => {
    const { service, prisma } = makeService();
    const rows = [{ id: '1', headline: 'x' }];
    prisma.marketNews.findMany.mockResolvedValue(rows);

    const result = await service.getRecentNewsForTicker('btc', 4);

    expect(result).toBe(rows);
    const where = prisma.marketNews.findMany.mock.calls[0][0].where;
    expect(where.tickers).toEqual({ has: 'BTC' });
    expect(where.publishedAt.gte).toBeInstanceOf(Date);
    expect(prisma.marketNews.findMany.mock.calls[0][0].orderBy).toEqual({ publishedAt: 'desc' });
  });
});

describe('MarketNewsService.syncNews', () => {
  it('syncs all sources and survives a broken feed', async () => {
    const { service, prisma } = makeService();
    prisma.marketNews.createMany.mockResolvedValue({ count: 1 });

    const fetchSpy = vi
      .spyOn(service, 'fetchRss')
      .mockResolvedValueOnce([{ title: 'ok1', url: 'u1', publishedAt: new Date() }])
      .mockRejectedValueOnce(new Error('feed down'))
      .mockResolvedValueOnce([{ title: 'ok2', url: 'u2', publishedAt: new Date() }]);

    const saved = await service.syncNews();

    expect(saved).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(prisma.marketNews.createMany).toHaveBeenCalledTimes(2);
  });
});
