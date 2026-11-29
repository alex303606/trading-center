import { useEffect, useState } from 'react';
import {
  fetchBacktests,
  fetchDecisions,
  fetchEquity,
  fetchPositions,
  fetchSummary,
  resetKillSwitch,
  triggerCycle,
} from './api';
import type { Backtest, Decision, EquityPoint, PositionRow, Summary, Trade } from './types';

const fmt = (value: string | number | null | undefined, digits = 2): string => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n.toFixed(digits) : '—';
};

function EquityChart({ points }: { points: EquityPoint[] }) {
  if (points.length < 2) {
    return <div className="muted">Нет точек капитала — запустите торговый цикл.</div>;
  }
  const width = 720;
  const height = 220;
  const pad = 12;
  const values = points.map((p) => Number(p.equity));
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const step = width / (points.length - 1);
  const coords = points
    .map((p, i) => {
      const x = pad + i * step;
      const y = height - pad - ((Number(p.equity) - min) / range) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="chart" role="img" aria-label="Equity curve">
      <polyline points={coords} fill="none" stroke="#22c55e" strokeWidth="2" />
    </svg>
  );
}

export default function App() {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [equity, setEquity] = useState<EquityPoint[]>([]);
  const [positions, setPositions] = useState<PositionRow[]>([]);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [backtests, setBacktests] = useState<Backtest[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const [s, e, p, d, b] = await Promise.all([
        fetchSummary(),
        fetchEquity(),
        fetchPositions(),
        fetchDecisions(),
        fetchBacktests(),
      ]);
      setSummary(s);
      setEquity(e);
      setPositions(p.positions);
      setTrades(p.trades);
      setDecisions(d);
      setBacktests(b);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 12000);
    return () => clearInterval(id);
  }, []);

  const onRunCycle = async () => {
    setBusy(true);
    try {
      await triggerCycle();
      await load();
    } finally {
      setBusy(false);
    }
  };

  const onResetKillSwitch = async () => {
    setBusy(true);
    try {
      await resetKillSwitch();
      await load();
    } finally {
      setBusy(false);
    }
  };

  const drawdown = Number(summary?.risk.drawdownPct ?? 0);
  const drawdownPct = Math.min(100, Math.max(0, (drawdown / 15) * 100));
  const dailyLoss = Number(summary?.dailyLossPct ?? 0);
  const dailyLossPct = Math.min(100, Math.max(0, (dailyLoss / 3.5) * 100));

  return (
    <main className="app">
      <header className="header">
        <h1>Trading Control Center</h1>
        {error ? <div className="error">Бэкенд недоступен: {error}</div> : null}
      </header>

      <section className="panel status">
        <div className="stat">
          <span className="label">Баланс</span>
          <span className="value">{fmt(summary?.balance)} USDT</span>
        </div>
        <div className="stat">
          <span className="label">Просадка</span>
          <span className="value">
            {fmt(drawdown, 2)}% / {summary?.risk.thresholdPct ?? '15'}%
          </span>
          <div className="bar">
            <div className="fill" style={{ width: `${drawdownPct}%` }} />
          </div>
        </div>
        <div className="stat">
          <span className="label">Дневной убыток</span>
          <span className="value">{fmt(dailyLoss, 2)}% / 3.5%</span>
          <div className="bar">
            <div className="fill" style={{ width: `${dailyLossPct}%` }} />
          </div>
        </div>
        <div className={`stat badge ${summary?.activeRiskMultiplier === 0.5 ? 'warn' : 'ok'}`}>
          <span className="label">Риск на сделку</span>
          <span className="value">{summary?.activeRiskMultiplier === 0.5 ? '0.5× (снижен)' : '1×'}</span>
        </div>
        <div className={`stat badge ${summary?.risk.killSwitchActive ? 'danger' : 'ok'}`}>
          <span className="label">Kill-Switch</span>
          <span className="value">{summary?.risk.killSwitchActive ? 'АКТИВЕН' : 'выключен'}</span>
        </div>
        <div className={`stat badge ${summary?.newsVetoActive ? 'warn' : 'ok'}`}>
          <span className="label">News veto</span>
          <span className="value">{summary?.newsVetoActive ? 'ЗАПРЕТ' : 'чисто'}</span>
        </div>
        <div className="stat">
          <span className="label">Позиции</span>
          <span className="value">
            {summary?.openPositionsCount ?? 0} / {summary?.maxPositions ?? 3}
          </span>
        </div>
        <div className="stat">
          <span className="label">Воркер</span>
          <span className="value">{summary?.worker.isRunning ? 'работает…' : 'idle'}</span>
          <span className="muted">
            {summary?.worker.lastRunAt
              ? new Date(summary.worker.lastRunAt).toLocaleTimeString()
              : 'ещё не запускался'}
          </span>
        </div>
        <div className="stat">
          <span className="label">Пары</span>
          <span className="muted">{(summary?.watchedSymbols ?? []).join(', ') || '—'}</span>
        </div>
        <div className="actions">
          <button onClick={onRunCycle} disabled={busy}>
            Запустить цикл
          </button>
          <button onClick={onResetKillSwitch} disabled={busy}>
            Сбросить Kill-Switch
          </button>
        </div>
      </section>

      <section className="grid">
        <div className="panel">
          <h2>Equity Curve</h2>
          <EquityChart points={equity} />
        </div>
        <div className="panel">
          <h2>Открытые позиции</h2>
          {positions.length === 0 ? (
            <div className="muted">Нет открытых позиций</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Symbol</th>
                  <th>Side</th>
                  <th>Qty</th>
                  <th>Entry</th>
                  <th>Stop</th>
                  <th>Take</th>
                </tr>
              </thead>
              <tbody>
                {positions.map((p) => (
                  <tr key={p.id}>
                    <td>{p.symbol}</td>
                    <td className={p.side === 'BUY' ? 'long' : 'short'}>{p.side}</td>
                    <td>{fmt(p.quantity, 6)}</td>
                    <td>{fmt(p.entryPrice)}</td>
                    <td>{fmt(p.stopLoss)}</td>
                    <td>{fmt(p.takeProfit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h3>Последние сделки</h3>
          {trades.length === 0 ? (
            <div className="muted">Нет закрытых сделок</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Symbol</th>
                  <th>Side</th>
                  <th>PnL</th>
                  <th>PnL %</th>
                  <th>Closed</th>
                </tr>
              </thead>
              <tbody>
                {trades.map((t) => (
                  <tr key={t.id}>
                    <td>{t.symbol}</td>
                    <td className={t.side === 'BUY' ? 'long' : 'short'}>{t.side}</td>
                    <td className={Number(t.netProfit) >= 0 ? 'pos' : 'neg'}>{fmt(t.netProfit)}</td>
                    <td className={Number(t.pnlPct) >= 0 ? 'pos' : 'neg'}>{fmt(t.pnlPct)}%</td>
                    <td>{new Date(t.closedAt).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="panel">
        <h2>AI Trading Journal</h2>
        {decisions.length === 0 ? (
          <div className="muted">Пока нет решений ИИ</div>
        ) : (
          <ul className="journal">
            {decisions.map((d) => (
              <li key={d.id} className="entry">
                <div className="head">
                  <span className={`verdict ${d.verdict.toLowerCase()}`}>{d.verdict}</span>
                  <span className="symbol">{d.symbol ?? '—'}</span>
                  <span className="agent">{d.agent}</span>
                  <span className="conf">
                    conf {d.confidence != null ? `${fmt(d.confidence * 100, 0)}%` : '—'}
                  </span>
                  <span className="time">{new Date(d.createdAt).toLocaleString()}</span>
                </div>
                {d.output?.orderError ? (
                  <div className="order-error">⚠ {d.output.orderError}</div>
                ) : null}
                <details>
                  <summary>reasoning</summary>
                  <p className="muted">{d.reasoning ?? '—'}</p>
                </details>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel">
        <h2>Backtests</h2>
        {backtests.length === 0 ? (
          <div className="muted">Нет прогонов бэктеста</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Symbol</th>
                <th>Trades</th>
                <th>WinRate</th>
                <th>Profit Factor</th>
                <th>Max DD</th>
                <th>Net Profit</th>
              </tr>
            </thead>
            <tbody>
              {backtests.map((b) => (
                <tr key={b.id}>
                  <td>{b.symbol}</td>
                  <td>{b.tradeCount}</td>
                  <td>{b.winRate != null ? `${fmt(b.winRate * 100, 1)}%` : '—'}</td>
                  <td>{b.results?.profitFactor != null ? fmt(b.results.profitFactor, 2) : '—'}</td>
                  <td>{b.maxDrawdownPct != null ? `${fmt(b.maxDrawdownPct, 2)}%` : '—'}</td>
                  <td
                    className={
                      b.results?.netProfit != null && b.results.netProfit >= 0 ? 'pos' : 'neg'
                    }
                  >
                    {b.results?.netProfit != null ? fmt(b.results.netProfit, 2) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
