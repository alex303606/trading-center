import { Prisma } from '@prisma/client';
import type { PrismaService } from '../database/prisma.service.js';
import { ProfitSweepWorker } from './profit-sweep.worker.js';

const dec = (value: string | number) => new Prisma.Decimal(value);

function makeWorker() {
  const prisma = {
    trade: { findUnique: vi.fn() },
    profitSweepRecord: { findUnique: vi.fn(), create: vi.fn() },
  };
  return { worker: new ProfitSweepWorker(prisma as unknown as PrismaService), prisma };
}

describe('ProfitSweepWorker.computeSweepAmount', () => {
  const worker = new ProfitSweepWorker({} as unknown as PrismaService);

  it('cuts exactly 20% of the net profit', () => {
    expect(worker.computeSweepAmount(dec(100)).toFixed(8)).toBe('20.00000000');
  });

  it('is exact on fractional profit', () => {
    expect(worker.computeSweepAmount(dec('123.456')).toFixed(8)).toBe('24.69120000');
  });
});

describe('ProfitSweepWorker.sweepForTrade', () => {
  const tradeFixture = (netProfit: string) => ({
    id: 'trade-1',
    exchangeAccountId: 'acc1',
    netProfit: dec(netProfit),
    openedAt: new Date('2026-01-01T00:00:00Z'),
    closedAt: new Date('2026-01-02T00:00:00Z'),
  });

  it('records a PENDING sweep of exactly 20% for a profitable trade', async () => {
    const { worker, prisma } = makeWorker();
    prisma.trade.findUnique.mockResolvedValue(tradeFixture('100'));
    prisma.profitSweepRecord.findUnique.mockResolvedValue(null);
    prisma.profitSweepRecord.create.mockResolvedValue({});

    const amount = await worker.sweepForTrade('trade-1');

    expect(amount?.toFixed(8)).toBe('20.00000000');
    const create = prisma.profitSweepRecord.create.mock.calls[0][0];
    expect(create.data.tradeId).toBe('trade-1');
    expect(create.data.exchangeAccountId).toBe('acc1');
    expect(create.data.netProfit.toFixed(8)).toBe('100.00000000');
    expect(create.data.sweepPct.toFixed(4)).toBe('20.0000');
    expect(create.data.sweepAmount.toFixed(8)).toBe('20.00000000');
  });

  it('is exact on fractional profit', async () => {
    const { worker, prisma } = makeWorker();
    prisma.trade.findUnique.mockResolvedValue(tradeFixture('123.456'));
    prisma.profitSweepRecord.findUnique.mockResolvedValue(null);
    prisma.profitSweepRecord.create.mockResolvedValue({});

    const amount = await worker.sweepForTrade('trade-1');
    expect(amount?.toFixed(8)).toBe('24.69120000');
  });

  it('does nothing for zero or negative profit', async () => {
    const { worker, prisma } = makeWorker();
    prisma.profitSweepRecord.findUnique.mockResolvedValue(null);

    prisma.trade.findUnique.mockResolvedValue(tradeFixture('0'));
    expect(await worker.sweepForTrade('trade-1')).toBeNull();

    prisma.trade.findUnique.mockResolvedValue(tradeFixture('-10'));
    expect(await worker.sweepForTrade('trade-1')).toBeNull();

    expect(prisma.profitSweepRecord.create).not.toHaveBeenCalled();
  });

  it('never sweeps the same trade twice', async () => {
    const { worker, prisma } = makeWorker();
    prisma.trade.findUnique.mockResolvedValue(tradeFixture('100'));
    prisma.profitSweepRecord.findUnique.mockResolvedValue(null);
    prisma.profitSweepRecord.create.mockResolvedValue({});

    const first = await worker.sweepForTrade('trade-1');
    expect(first?.toFixed(8)).toBe('20.00000000');

    prisma.profitSweepRecord.findUnique.mockResolvedValue({ id: 'sweep-1' });
    const second = await worker.sweepForTrade('trade-1');
    expect(second).toBeNull();
    expect(prisma.profitSweepRecord.create).toHaveBeenCalledTimes(1);
  });

  it('returns null when the trade does not exist', async () => {
    const { worker, prisma } = makeWorker();
    prisma.trade.findUnique.mockResolvedValue(null);
    expect(await worker.sweepForTrade('missing')).toBeNull();
  });
});
