import { useEffect, useState } from 'react';
import {
  clearBacktests,
  closePosition,
  fetchBacktests,
  fetchDecisions,
  fetchEquity,
  fetchLessons,
  fetchNews,
  fetchPositions,
  fetchSummary,
  resetKillSwitch,
  runBacktest,
  triggerCycle,
} from './api';
import type {
  Backtest,
  BacktestRunInput,
  Decision,
  EquityPoint,
  Lesson,
  NewsItem,
  PositionRow,
  Summary,
  Trade,
} from './types';
import { CoinIcon } from './components/CoinIcon';

const fmt = (value: string | number | null | undefined, digits = 2): string => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n.toFixed(digits) : '—';
};

const fmtTime = (iso: string): string => {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const fmtPrice = (value: string | number | null | undefined): string => {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const digits = n >= 1 ? 2 : n >= 0.01 ? 4 : 8;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
};

const CRIT_LABELS: Record<string, string> = {
  CRITICAL: 'КРИТИЧНО',
  HIGH: 'ВЫСОКАЯ',
  MEDIUM: 'СРЕДНЯЯ',
  LOW: 'НИЗКАЯ',
};

const VERDICT_LABELS: Record<string, string> = {
  LONG: 'ПОКУПКА (LONG)',
  SHORT: 'ШОРТ (SHORT)',
  HOLD: 'ОЖИДАНИЕ (HOLD)',
};

const SIDE_LABELS: Record<string, string> = {
  BUY: 'ПОКУПКА',
  SELL: 'ПРОДАЖА',
};

const AGENT_LABELS: Record<string, string> = {
  PORTFOLIO_ORCHESTRATOR: 'Оркестратор портфеля',
  QUANT_ANALYST: 'Квант-аналитик',
  NEWS_SENTIMENT: 'Сентимент новостей',
};

const SEVERITY_LABELS: Record<string, string> = {
  INFO: 'ИНФО',
  WARNING: 'ПРЕДУПРЕЖДЕНИЕ',
  CRITICAL: 'КРИТИЧНО',
};

const ORDER_ERROR_TRANSLATIONS: [RegExp | string, string][] = [
  [/R:R ([0-9.]+) is below the minimum 2\.5/, 'соотношение R:R ($1) ниже минимума 2.5'],
  [/risk ([0-9.]+)% is outside the ([0-9.]+)-([0-9.]+)% corridor/, 'риск $1% вне коридора $2–$3%'],
  [/insufficient margin: ([0-9.]+) > balance ([0-9.]+)/, 'недостаточно маржи: $1 > баланс $2'],
  [/daily loss limit active.*/, 'активен дневной лимит убытков'],
  [/Kill-Switch active.*/, 'активен Kill-Switch: новые сделки заблокированы'],
  ['stopLoss is required', 'стоп-лосс обязателен'],
  ['stopLoss must be positive', 'стоп-лосс должен быть положительным'],
  ['LONG stopLoss must be strictly below entry price', 'для ПОКУПКИ стоп-лосс строго ниже цены входа'],
  ['SHORT stopLoss must be strictly above entry price', 'для ШОРТА стоп-лосс строго выше цены входа'],
  ['account balance must be positive', 'баланс должен быть положительным'],
  ['leverage must be positive', 'плечо должно быть положительным'],
  ['takeProfit is required and must define a valid R:R', 'тейк-профит обязателен'],
  ['account not found', 'аккаунт не найден'],
];

function translateOrderError(message: string | null | undefined): string {
  if (!message) return '';
  if (!message.startsWith('order rejected by risk guard:')) return message;
  let text = message.slice('order rejected by risk guard:'.length).trim();
  for (const [re, repl] of ORDER_ERROR_TRANSLATIONS) text = text.replace(re, repl);
  return `Заявка отклонена риск-менеджером: ${text}`;
}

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
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="chart"
      preserveAspectRatio="none"
      role="img"
      aria-label="Кривая капитала"
    >
      <defs>
        <linearGradient id="equityFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#22c55e" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#22c55e" stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={`${pad},${height - pad} ${coords} ${width - pad},${height - pad}`} fill="url(#equityFill)" />
      <polyline
        points={coords}
        fill="none"
        stroke="#22c55e"
        strokeWidth="2"
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
      />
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
  const [news, setNews] = useState<NewsItem[]>([]);
  const [lessons, setLessons] = useState<Lesson[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [isTriggering, setIsTriggering] = useState(false);
  const [runningBacktest, setRunningBacktest] = useState(false);
  const [clearingBacktests, setClearingBacktests] = useState(false);
  const [closingPositionId, setClosingPositionId] = useState<string | null>(null);
  const [form, setForm] = useState({
    symbol: 'BTCUSDT',
    interval: '1h',
    fastEma: '20',
    slowEma: '50',
    atrStop: '1.5',
    atrTake: '4.0',
    minAdx: '22',
    initialBalance: '10000',
  });

  const load = async () => {
    try {
      const [s, e, p, d, b, n, l] = await Promise.all([
        fetchSummary(),
        fetchEquity(),
        fetchPositions(),
        fetchDecisions(),
        fetchBacktests(),
        fetchNews(),
        fetchLessons(),
      ]);
      setSummary(s);
      setEquity(e);
      setPositions(p.positions);
      setTrades(p.trades);
      setDecisions(d);
      setBacktests(b);
      setNews(n);
      setLessons(l);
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
    setIsTriggering(true);
    try {
      await triggerCycle();
      await load();
    } finally {
      setIsTriggering(false);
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

  const onSubmitBacktest = async () => {
    setRunningBacktest(true);
    try {
      const params: BacktestRunInput = {
        symbol: form.symbol,
        interval: form.interval,
        fastEma: Number(form.fastEma),
        slowEma: Number(form.slowEma),
        atrStopMultiplier: Number(form.atrStop),
        atrTakeMultiplier: Number(form.atrTake),
        minAdx: Number(form.minAdx),
        initialBalance: Number(form.initialBalance),
      };
      await runBacktest(params);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningBacktest(false);
    }
  };

  const onClearBacktests = async () => {
    setClearingBacktests(true);
    try {
      await clearBacktests();
      setBacktests([]);
    } finally {
      setClearingBacktests(false);
    }
  };

  const onSellNow = async (position: PositionRow) => {
    const ok = window.confirm(`Продать ${position.symbol} по текущей рыночной цене?`);
    if (!ok) return;
    setClosingPositionId(position.id);
    try {
      await closePosition(position.id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setClosingPositionId(null);
    }
  };

  const drawdown = Number(summary?.risk.drawdownPct ?? 0);
  const drawdownPct = Math.min(100, Math.max(0, (drawdown / 15) * 100));
  const dailyLoss = Number(summary?.dailyLossPct ?? 0);
  const dailyLossPct = Math.min(100, Math.max(0, (dailyLoss / 3.5) * 100));
  const freeUsdt = Number(summary?.freeUsdt ?? 0).toFixed(2);
  const holdings = [...(summary?.holdings ?? [])].sort(
    (a, b) => Number(b.valueUsdt) - Number(a.valueUsdt),
  );
  const sortedBacktests = [...backtests].sort(
    (a, b) => (b.results?.netProfit ?? 0) - (a.results?.netProfit ?? 0),
  );

  return (
    <main className="app">
      <header className="header">
        <h1>Центр управления трейдингом</h1>
        {error ? <div className="error">Бэкенд недоступен: {error}</div> : null}
      </header>

      <section className="panel status">
        <div className="stat">
          <span className="label">Капитал счёта</span>
          <span className="value">{fmt(summary?.balance)} USDT</span>
          <span className="muted">Свободный кэш: {freeUsdt} USDT</span>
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
          <span className="label">Новостной фильтр</span>
          <span className="value">{summary?.newsVetoActive ? 'ЗАПРЕТ (VETO)' : 'чисто'}</span>
        </div>
        <div className="stat">
          <span className="label">Позиции</span>
          <span className="value">
            {summary?.openPositionsCount ?? 0} / {summary?.maxPositions ?? 3}
          </span>
        </div>
        <div className="stat">
          <span className="label">Воркер</span>
          <span className="value">{summary?.worker.isRunning ? 'работает…' : 'ожидание'}</span>
          <span className="muted">
            {summary?.worker.lastRunAt
              ? new Date(summary.worker.lastRunAt).toLocaleTimeString()
              : 'ещё не запускался'}
          </span>
        </div>
        <div className="stat">
          <span className="label">Пары</span>
          {summary?.pairs?.length ? (
            <ul className="pairs-list">
              {summary.pairs.map(({ symbol, price }) => (
                <li key={symbol} className="pair-row">
                  <span className="pair-id">
                    <CoinIcon symbol={symbol} size={16} />
                    {symbol}
                  </span>
                  <span className="pair-price">{fmtPrice(price)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <span className="muted">—</span>
          )}
        </div>
        <div className="actions">
          <button
            onClick={onRunCycle}
            disabled={isTriggering || summary?.worker?.isRunning}
          >
            {isTriggering ? 'Цикл выполняется...' : 'Запустить цикл'}
          </button>
          <button onClick={onResetKillSwitch} disabled={busy}>
            Сбросить Kill-Switch
          </button>
        </div>
      </section>

      <div className="equity-assets-grid">
        <section className="card">
          <h2>Кривая капитала</h2>
          <EquityChart points={equity} />
        </section>

        <section className="card">
          <h2>В монетах</h2>
          {holdings.length === 0 ? (
            <div className="muted">Нет купленных монет</div>
          ) : (
            <div className="table-scroll">
              <table className="positions-table">
                <thead>
                  <tr>
                    <th>Монета</th>
                    <th>Количество</th>
                    <th>Курс</th>
                    <th>Стоимость (USDT)</th>
                    <th>Доля</th>
                  </tr>
                </thead>
                <tbody>
                  {holdings.map((h) => (
                    <tr key={h.asset}>
                      <td className="symbol-cell">
                        <CoinIcon symbol={h.asset} />
                        {h.asset}
                      </td>
                      <td>{h.amount}</td>
                      <td>{h.priceUsdt}</td>
                      <td>{h.valueUsdt}</td>
                      <td>{h.sharePct}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <section className="panel">
          <h2>Открытые позиции</h2>
          {positions.length === 0 ? (
            <div className="muted">Нет открытых позиций</div>
          ) : (
            <div className="table-scroll">
              <table className="positions-table">
                <thead>
                  <tr>
                    <th>Пара</th>
                    <th>Сторона</th>
                    <th>Кол-во</th>
                    <th>Вход</th>
                    <th>Текущая</th>
                    <th>Стоп-лосс</th>
                    <th>Тейк-профит</th>
                    <th>PnL</th>
                    <th>Действие</th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map((p) => (
                    <tr key={p.id}>
                      <td className="symbol-cell">
                        <CoinIcon symbol={p.symbol} />
                        {p.symbol}
                      </td>
                      <td className={p.side === 'BUY' ? 'long' : 'short'}>
                        {SIDE_LABELS[p.side] ?? p.side}
                      </td>
                      <td>{fmt(p.quantity, 6)}</td>
                      <td>{fmt(p.entryPrice)}</td>
                      <td>{p.currentPrice ?? '—'}</td>
                      <td>{fmt(p.stopLoss)}</td>
                      <td>{fmt(p.takeProfit)}</td>
                      <td className={Number(p.unrealizedPnlUsdt) >= 0 ? 'pos' : 'neg'}>
                        {fmt(p.unrealizedPnlUsdt)} USDT{' '}
                        <span className="pnl-pct">({fmt(p.unrealizedPnlPct)}%)</span>
                      </td>
                      <td>
                        <button
                          className="sell-now"
                          onClick={() => onSellNow(p)}
                          disabled={closingPositionId === p.id}
                        >
                          {closingPositionId === p.id ? 'Продаём...' : 'Продать сейчас'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </section>

      <section className="panel">
        <h2>Последние сделки</h2>
        {trades.length === 0 ? (
          <div className="muted">Нет закрытых сделок</div>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Пара</th>
                  <th>Куплено по</th>
                  <th>Продано по</th>
                  <th>PnL</th>
                  <th>PnL %</th>
                  <th>Закрыта</th>
                </tr>
              </thead>
              <tbody>
                {trades.map((t) => (
                  <tr key={t.id}>
                    <td className="symbol-cell">
                      <CoinIcon symbol={t.symbol} />
                      {t.symbol}
                    </td>
                    <td>{fmtPrice(t.entryPrice)}</td>
                    <td>{fmtPrice(t.exitPrice)}</td>
                    <td className={Number(t.netProfit) >= 0 ? 'pos' : 'neg'}>{fmt(t.netProfit)}</td>
                    <td className={Number(t.pnlPct) >= 0 ? 'pos' : 'neg'}>{fmt(t.pnlPct)}%</td>
                    <td>{new Date(t.closedAt).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <h2>Журнал решений ИИ</h2>
        {decisions.length === 0 ? (
          <div className="muted">Пока нет решений ИИ</div>
        ) : (
          <ul className="journal">
            {decisions.map((d) => (
              <li key={d.id} className="entry">
                <div className="head">
                  <span className={`verdict ${d.verdict.toLowerCase()}`}>
                    {VERDICT_LABELS[d.verdict] ?? d.verdict}
                  </span>
                  <span className="symbol">{d.symbol ?? '—'}</span>
                  <span className="agent">{AGENT_LABELS[d.agent] ?? d.agent}</span>
                  <span className="conf">
                    уверенность {d.confidence != null ? `${fmt(d.confidence * 100, 0)}%` : '—'}
                  </span>
                  <span className="time">{new Date(d.createdAt).toLocaleString()}</span>
                </div>
                {d.output?.orderError ? (
                  <div className="order-error">⚠ {translateOrderError(d.output.orderError)}</div>
                ) : null}
                <details>
                  <summary>обоснование</summary>
                  <p className="muted">{d.reasoning ?? '—'}</p>
                </details>
              </li>
            ))}
          </ul>
        )}

      </section>

      <section className="card">
        <h2>Уроки самообучения ИИ</h2>
        {lessons.length === 0 ? (
          <div className="muted">Пока нет уроков — рефлексия запустится после первых закрытых сделок</div>
        ) : (
          <div className="lessons-scroll">
            <ul className="lessons">
              {lessons.map((l) => (
                <li key={l.id} className={`lesson sev-${l.severity.toLowerCase()}`}>
                  <span className="sev">{SEVERITY_LABELS[l.severity] ?? l.severity}</span>
                  <span className="lesson-text">{l.lesson}</span>
                  <span className="lesson-meta">
                    <span className="lesson-date">{new Date(l.createdAt).toLocaleDateString()}</span>
                    <span className={`lesson-symbol${l.symbol ? '' : ' lesson-symbol--muted'}`}>
                      {l.symbol ? <CoinIcon symbol={l.symbol} size={18} /> : null}
                      {l.symbol ?? 'общий рынок'}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <section className="panel">
        <h2>Тесты стратегий</h2>
        <div className="strategy-form">
          <div className="select-coin-wrapper">
            <CoinIcon symbol={form.symbol} size={22} />
            <select className="symbol-select" value={form.symbol} onChange={(e) => setForm({ ...form, symbol: e.target.value })}>
              {['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT', 'AVAXUSDT', 'SUIUSDT', 'LINKUSDT', 'DOGEUSDT', 'ADAUSDT'].map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          </div>
          <select value={form.interval} onChange={(e) => setForm({ ...form, interval: e.target.value })}>
            {['15m', '1h', '4h'].map((i) => (
              <option key={i} value={i}>{i}</option>
            ))}
          </select>
          <label>
            Быстрая EMA
            <input type="number" value={form.fastEma} onChange={(e) => setForm({ ...form, fastEma: e.target.value })} />
          </label>
          <label>
            Медленная EMA
            <input type="number" value={form.slowEma} onChange={(e) => setForm({ ...form, slowEma: e.target.value })} />
          </label>
          <label>
            Стоп (× ATR)
            <input type="number" step="0.1" value={form.atrStop} onChange={(e) => setForm({ ...form, atrStop: e.target.value })} />
          </label>
          <label>
            Тейк (× ATR)
            <input type="number" step="0.1" value={form.atrTake} onChange={(e) => setForm({ ...form, atrTake: e.target.value })} />
          </label>
          <label>
            Мин. сила тренда (ADX)
            <input type="number" value={form.minAdx} onChange={(e) => setForm({ ...form, minAdx: e.target.value })} />
          </label>
          <label>
            Депозит
            <input type="number" value={form.initialBalance} onChange={(e) => setForm({ ...form, initialBalance: e.target.value })} />
          </label>
          <div className="strategy-actions">
            <button onClick={onSubmitBacktest} disabled={runningBacktest}>
              {runningBacktest ? 'Тестируем…' : 'Запустить тест'}
            </button>
            <button
              className="danger"
              onClick={onClearBacktests}
              disabled={backtests.length === 0 || clearingBacktests}
            >
              {clearingBacktests ? 'Очищаем…' : 'Очистить'}
            </button>
          </div>
        </div>
        {backtests.length === 0 ? (
          <div className="muted">Нет прогонов бэктеста</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Пара</th>
                <th>Сделки</th>
                <th>Винрейт</th>
                <th>Профит-фактор</th>
                <th>Макс. просадка</th>
                <th>Чистая прибыль</th>
                <th>OOS экзамен</th>
                <th>Sharpe</th>
                <th>Expectancy</th>
              </tr>
            </thead>
            <tbody>
              {sortedBacktests.map((b) => (
                <tr key={b.id}>
                  <td className="symbol-cell">
                    <CoinIcon symbol={b.symbol} />
                    {b.symbol}
                  </td>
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
                  <td>
                    {b.results?.passedOutOfSample === true ? (
                      <span className="oos-pass">Пройден</span>
                    ) : b.results?.passedOutOfSample === false ? (
                      <span className="oos-fail">Не пройден</span>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td>{b.results?.sharpeRatio != null ? fmt(b.results.sharpeRatio, 2) : '—'}</td>
                  <td className={b.results?.expectancy != null && b.results.expectancy >= 0 ? 'pos' : 'neg'}>
                    {b.results?.expectancy != null
                      ? `${b.results.expectancy >= 0 ? '+' : '-'}$${Math.abs(b.results.expectancy).toFixed(2)}`
                      : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="panel">
        <h2>Лента новостей рынка</h2>
        {news.length === 0 ? (
          <div className="muted">Нет новостей</div>
        ) : (
          <ul className="news-list">
            {news.slice(0, 20).map((item) => {
              const s = item.sentiment;
              const sentCls = s == null || s === 0 ? 'neutral' : s > 0 ? 'pos' : 'neg';
              return (
                <li key={item.id} className="news-item">
                  <span className="news-time">{fmtTime(item.publishedAt)}</span>
                  <span className={`crit crit-${item.criticality.toLowerCase()}`}>
                    {CRIT_LABELS[item.criticality] ?? item.criticality}
                  </span>
                  {item.veto ? <span className="veto-badge">ЗАПРЕТ (VETO)</span> : null}
                  <span className={`sent ${sentCls}`}>
                    {s == null ? '—' : `${s > 0 ? '+' : ''}${s.toFixed(2)}`}
                  </span>
                  <a href={item.url} target="_blank" rel="noopener noreferrer">
                    {item.headline}
                  </a>
                  <span className="news-tickers">{item.tickers.join(', ')}</span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </main>
  );
}
