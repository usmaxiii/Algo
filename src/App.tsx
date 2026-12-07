import { useEffect, useRef, useState } from 'react';
import { PriceChart } from './components/PriceChart.tsx';
import { QuantMathPanel } from './components/QuantMathPanel.tsx';
import { RiskExecutionPanel } from './components/RiskExecutionPanel.tsx';
import { PositionsAndDeals } from './components/PositionsAndDeals.tsx';
import { WalkForwardPanel } from './components/WalkForwardPanel.tsx';
import type {
  BotStatusSnapshot,
  FastTickDelta,
  NySessionStatus,
  StrategyConfig,
  Timeframe,
  WalkForwardReport,
} from '../shared/types.ts';

type ActiveSection = 'terminal' | 'quant' | 'walkforward' | 'risk';

const CLIENT_PKT_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Karachi',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: true,
});

const CLIENT_PKT_DATE_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Karachi',
  weekday: 'short',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

const CLIENT_NY_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: true,
  timeZoneName: 'short',
});

export default function App() {
  const [state, setState] = useState<BotStatusSnapshot | null>(null);
  const [activeSection, setActiveSection] = useState<ActiveSection>('terminal');
  const [accountIdInput, setAccountIdInput] = useState('');
  const [discoveryHostInput, setDiscoveryHostInput] = useState('https://api.exness.com');
  const [busy, setBusy] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [clockTick, setClockTick] = useState<Date>(() => new Date());

  const [backtestReport, setBacktestReport] = useState<WalkForwardReport | null>(null);
  const [backtestLoading, setBacktestLoading] = useState(false);
  const [backtestError, setBacktestError] = useState<string | null>(null);

  const accountInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const id = setInterval(() => setClockTick(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const loadInitial = async () => {
      try {
        const res = await fetch('/api/state');
        if (!res.ok) return;
        const data = (await res.json()) as BotStatusSnapshot;
        if (active) {
          setState(data);
          if (data.accountId) setAccountIdInput(data.accountId);
          if (data.discoveryBaseUrl) setDiscoveryHostInput(data.discoveryBaseUrl);
        }
      } catch {
        // Handled by WebSocket retry
      }
    };

    const connectStream = () => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws/stream`);
      ws.onmessage = (ev) => {
        if (!active) return;
        try {
          const msg = JSON.parse(ev.data) as {
            type: string;
            data?: BotStatusSnapshot | FastTickDelta;
          };
          if (msg.type === 'snapshot' && msg.data) {
            setState(msg.data as BotStatusSnapshot);
          } else if (msg.type === 'tick_update' && msg.data) {
            const delta = msg.data as FastTickDelta;
            setState((prev) => {
              if (!prev) return prev;
              let nextCandles = prev.candles;
              if (delta.latestBar) {
                const len = prev.candles.length;
                if (len > 0 && prev.candles[len - 1].timestampMs === delta.latestBar.timestampMs) {
                  nextCandles = prev.candles.slice(0, len - 1).concat(delta.latestBar);
                } else if (len === 0 || delta.latestBar.timestampMs > prev.candles[len - 1].timestampMs) {
                  nextCandles = prev.candles.concat(delta.latestBar).slice(-360);
                }
              }
              return {
                ...prev,
                nySession: delta.nySession,
                latestTick: delta.latestTick,
                recentTicks: delta.recentTicks,
                account: delta.account,
                paper: delta.paper,
                positions: delta.positions,
                orders: delta.orders,
                sizingPreview: delta.sizingPreview,
                dailyDrawdownPercent: delta.dailyDrawdownPercent,
                autoTradingArmed: delta.autoTradingArmed,
                circuitBreakerTripped: delta.circuitBreakerTripped,
                circuitBreakerReason: delta.circuitBreakerReason,
                wsTicksConnected: delta.wsTicksConnected,
                wsEventsConnected: delta.wsEventsConnected,
                lastError: delta.lastError,
                candles: nextCandles,
                math: delta.math
                  ? {
                      ...delta.math,
                      chartOverlays: prev.math?.chartOverlays ?? [],
                    }
                  : prev.math,
              };
            });
          }
        } catch {
          // Ignore malformed frame
        }
      };
      ws.onclose = () => {
        if (active) {
          reconnectTimer = setTimeout(connectStream, 2000);
        }
      };
    };

    void loadInitial();
    connectStream();

    return () => {
      active = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) ws.close();
    };
  }, []);

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setBannerError(null);
    try {
      const res = await fetch('/api/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: accountIdInput.trim(),
          discoveryBaseUrl: discoveryHostInput.trim(),
        }),
      });
      const json = (await res.json()) as BotStatusSnapshot & { error?: string };
      if (!res.ok) {
        throw new Error(json.error ?? 'Failed to connect to Exness account.');
      }
      setState(json);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Connection failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    setBannerError(null);
    try {
      const res = await fetch('/api/disconnect', { method: 'POST' });
      const json = (await res.json()) as BotStatusSnapshot;
      setState(json);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleArm = async () => {
    if (!state) return;
    if (!state.connected) {
      setActiveSection('terminal');
      accountInputRef.current?.focus();
      return;
    }
    setBusy(true);
    setBannerError(null);
    try {
      const res = await fetch('/api/bot/arm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ armed: !state.autoTradingArmed }),
      });
      const json = (await res.json()) as BotStatusSnapshot & { error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Could not toggle auto-scalper.');
      setState(json);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to toggle auto-scalper.');
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateConfig = async (patch: Partial<StrategyConfig>) => {
    setBusy(true);
    setBannerError(null);
    try {
      const res = await fetch('/api/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const json = (await res.json()) as BotStatusSnapshot & { error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Failed to update configuration.');
      setState(json);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Config update failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleManualTrade = async (side: 'buy' | 'sell') => {
    setBusy(true);
    setBannerError(null);
    try {
      const res = await fetch('/api/trade/manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ side }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Order execution failed.');
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Manual trade failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleClosePosition = async (positionId: string) => {
    setBusy(true);
    setBannerError(null);
    try {
      const res = await fetch(`/api/positions/${encodeURIComponent(positionId)}/close`, {
        method: 'POST',
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Failed to close position.');
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Close position failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleEmergencyCloseAll = async () => {
    setBusy(true);
    setBannerError(null);
    try {
      const res = await fetch('/api/positions/close-all', { method: 'POST' });
      const json = (await res.json()) as BotStatusSnapshot & { error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Emergency close failed.');
      setState(json);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Emergency close failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleResetCircuitBreaker = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/bot/reset-circuit-breaker', { method: 'POST' });
      const json = (await res.json()) as BotStatusSnapshot;
      setState(json);
    } finally {
      setBusy(false);
    }
  };

  const handleResetPaper = async (initialEquity?: number) => {
    setBusy(true);
    setBannerError(null);
    try {
      const res = await fetch('/api/paper/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(initialEquity ? { initialEquity } : {}),
      });
      const json = (await res.json()) as BotStatusSnapshot & { error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Failed to reset paper ledger.');
      setState(json);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to reset paper ledger.');
    } finally {
      setBusy(false);
    }
  };

  const handleRunBacktest = async (tf: Timeframe) => {
    setBacktestLoading(true);
    setBacktestError(null);
    try {
      const res = await fetch('/api/backtest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeframe: tf }),
      });
      const json = (await res.json()) as WalkForwardReport & { error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Walk-forward evaluation failed.');
      setBacktestReport(json);
    } catch (err) {
      setBacktestError(err instanceof Error ? err.message : 'Walk-forward evaluation failed.');
    } finally {
      setBacktestLoading(false);
    }
  };

  const pointDigits = state?.instrumentConditions?.point_digits ?? 2;
  const account = state?.account ?? null;
  const livePktTime = `${CLIENT_PKT_FMT.format(clockTick)} PKT`;
  const livePktDate = CLIENT_PKT_DATE_FMT.format(clockTick);
  const liveNyTime = CLIENT_NY_FMT.format(clockTick);
  const nySession: NySessionStatus | null = state?.nySession ?? null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* Strict 3-Zone Top Bar */}
      <header className="border-b border-slate-800 bg-slate-950/95 sticky top-0 z-30">
        <div className="max-w-[1440px] mx-auto px-6 h-16 flex items-center justify-between gap-8">
          <a
            href="#terminal"
            onClick={(e) => {
              e.preventDefault();
              setActiveSection('terminal');
            }}
            className="text-lg font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
          >
            AurumQuant
          </a>

          <nav className="hidden md:flex items-center gap-7 text-sm font-medium">
            {(
              [
                ['terminal', 'Terminal'],
                ['quant', 'Quant Engine'],
                ['walkforward', 'Walk-Forward'],
                ['risk', 'Risk Rules'],
              ] as [ActiveSection, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setActiveSection(key)}
                className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  activeSection === key
                    ? 'text-amber-400 underline underline-offset-8 decoration-2'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className="shrink-0">
            <button
              type="button"
              disabled={busy}
              onClick={handleToggleArm}
              className={`px-4 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                state?.connected
                  ? state.autoTradingArmed
                    ? 'bg-rose-600 hover:bg-rose-500 text-white'
                    : state.config.tradingMode === 'paper'
                      ? 'bg-sky-500 hover:bg-sky-400 text-slate-950'
                      : 'bg-amber-500 hover:bg-amber-400 text-slate-950'
                  : 'bg-amber-500 hover:bg-amber-400 text-slate-950'
              }`}
            >
              {state?.connected
                ? state.autoTradingArmed
                  ? state.config.tradingMode === 'paper'
                    ? 'Pause Paper Auto-Scalper'
                    : 'Pause Auto-Scalper'
                  : state.config.tradingMode === 'paper'
                    ? 'Enable Paper Auto-Scalper'
                    : 'Enable Auto-Scalper'
                : 'Connect Account'}
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-[1440px] w-full mx-auto px-6 py-5 space-y-5">
        {/* New York Session PKT Clock & Mandate Bar */}
        <section className="border border-slate-800 bg-slate-900/80 rounded-lg px-5 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-6">
              <div>
                <div className="text-[11px] uppercase tracking-wider text-slate-400">
                  Pakistan Standard Time (PKT)
                </div>
                <div className="text-lg font-bold font-mono tabular-nums text-amber-400">
                  {livePktTime}{' '}
                  <span className="text-xs font-sans font-normal text-slate-400">
                    · {livePktDate}
                  </span>
                </div>
              </div>

              <div className="h-8 w-px bg-slate-800 hidden sm:block" />

              <div>
                <div className="text-[11px] uppercase tracking-wider text-slate-400">
                  NY Trading Hours in PKT (Mon–Fri)
                </div>
                <div className="text-sm font-semibold font-mono tabular-nums text-slate-100 mt-0.5">
                  {nySession?.pktWindowLabel ?? '06:00 PM – 03:00 AM PKT'}{' '}
                  <span className="text-xs font-normal text-sky-400">
                    · Peak Liquidity {nySession?.pktOverlapLabel ?? '06:00 PM – 10:00 PM PKT'}
                  </span>
                </div>
              </div>

              <div className="h-8 w-px bg-slate-800 hidden lg:block" />

              <div className="hidden lg:block">
                <div className="text-[11px] uppercase tracking-wider text-slate-400">
                  New York Clock & Target Spec
                </div>
                <div className="text-xs font-mono tabular-nums text-slate-300 mt-1">
                  {liveNyTime} · {state?.config.targetLots.toFixed(2) ?? '0.05'} Lot · +$
                  {state?.config.maxProfitTargetUsd.toFixed(2) ?? '5.00'} TP Cap · 1.00% Max Risk
                </div>
              </div>
            </div>

            <div className="text-right">
              <div
                className={`text-xs font-semibold font-mono uppercase tracking-wide ${
                  nySession?.isOpen
                    ? 'text-emerald-400'
                    : nySession?.exnessMarketOpen
                      ? 'text-sky-400'
                      : 'text-amber-400'
                }`}
              >
                {nySession?.isOpen
                  ? 'New York Session LIVE'
                  : nySession?.exnessMarketOpen
                    ? `Exness ${nySession.exnessInstrument} OPEN · Outside NY`
                    : nySession?.isWeekend
                      ? 'Weekend Closed'
                      : 'Exness Rollover Break'}
              </div>
              <div className="text-xs text-slate-400 mt-0.5">
                {nySession?.statusMessage ?? 'Synchronizing PKT/NY schedule...'}
              </div>
            </div>
          </div>
        </section>

        {/* Account & Connection Strip */}
        <section className="border border-slate-800 bg-slate-900/60 rounded-lg p-5">
          {!state ? (
            <div className="h-14 flex items-center text-xs text-slate-400">
              Loading Exness trading engine state...
            </div>
          ) : !state.configured ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h1 className="text-base font-semibold text-slate-100">
                  Server Credentials Required in Environment Secrets
                </h1>
                <span className="text-xs font-mono text-amber-400">
                  Missing: {state.missingEnv.join(', ')}
                </span>
              </div>
              <p className="text-xs text-slate-400 leading-relaxed max-w-4xl">
                For security, Exness API signing keys are never stored in browser code or entered in client forms. Add{' '}
                <code className="text-slate-200 font-mono">EXN_API_KEY</code>,{' '}
                <code className="text-slate-200 font-mono">EXN_PRIVATE_KEY</code>,{' '}
                <code className="text-slate-200 font-mono">EXN_ACCOUNT_ID</code>, and{' '}
                <code className="text-slate-200 font-mono">EXN_DISCOVERY_BASE_URL</code> in AI Studio{' '}
                <strong className="text-slate-200">Settings → Secrets</strong>, then reload the server to stream real XAU/USD quotes and execute 1%-risk scalps.
              </p>
            </div>
          ) : !state.connected ? (
            <form
              onSubmit={handleConnect}
              className="flex flex-wrap items-end justify-between gap-4"
            >
              <div className="space-y-1 max-w-md">
                <h1 className="text-base font-semibold text-slate-100">
                  Connect Exness Trading Account
                </h1>
                <p className="text-xs text-slate-400">
                  Server Ed25519 signing keys are loaded. Enter your trading Account ID and Gateway Host from Exness Key Management.
                </p>
              </div>
              <div className="flex flex-wrap items-end gap-3 flex-1 justify-end">
                <div className="min-w-[160px]">
                  <label className="block text-xs text-slate-400 mb-1">Account ID</label>
                  <input
                    ref={accountInputRef}
                    type="text"
                    required
                    placeholder="e.g. 16000753315"
                    value={accountIdInput}
                    onChange={(e) => setAccountIdInput(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono bg-slate-950 border border-slate-800 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                  />
                </div>
                <div className="min-w-[240px]">
                  <label className="block text-xs text-slate-400 mb-1">
                    Discovery Gateway Host
                  </label>
                  <input
                    type="url"
                    required
                    placeholder="https://api.exness.com"
                    value={discoveryHostInput}
                    onChange={(e) => setDiscoveryHostInput(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono bg-slate-950 border border-slate-800 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy}
                  className="px-5 py-2 text-xs font-semibold rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {busy ? 'Connecting...' : 'Connect Exness Account'}
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                  <span className="text-sm font-semibold text-slate-100">
                    {account?.accountName}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">ID {account?.accountId}</span>
                  <span aria-hidden="true">·</span>
                  <span>{account?.currency}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">Leverage {account?.leverage}</span>
                  <span aria-hidden="true">·</span>
                  <span className={state.wsTicksConnected ? 'text-emerald-400' : 'text-amber-400'}>
                    Ticks {state.wsTicksConnected ? 'Streaming' : 'Reconnecting'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className={state.wsEventsConnected ? 'text-emerald-400' : 'text-amber-400'}>
                    Events {state.wsEventsConnected ? 'Streaming' : 'Reconnecting'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span
                    className={
                      nySession?.exnessMarketOpen ? 'text-emerald-400' : 'text-amber-400'
                    }
                  >
                    {state.config.instrument}{' '}
                    {nySession?.exnessMarketOpen
                      ? 'Market Open'
                      : nySession?.isWeekend
                        ? 'Weekend Closed'
                        : 'Market Break'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <div className="inline-flex items-center p-0.5 bg-slate-950 border border-slate-800 rounded-md">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleUpdateConfig({ tradingMode: 'live' })}
                      className={`px-2.5 py-1 rounded text-xs font-medium cursor-pointer transition-colors ${
                        state.config.tradingMode === 'live'
                          ? 'bg-amber-500 text-slate-950 font-semibold'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Live Exness
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleUpdateConfig({ tradingMode: 'paper' })}
                      className={`px-2.5 py-1 rounded text-xs font-medium cursor-pointer transition-colors ${
                        state.config.tradingMode === 'paper'
                          ? 'bg-sky-500 text-slate-950 font-semibold'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Paper (Real Data)
                    </button>
                  </div>
                  <span
                    className={`font-semibold ${
                      state.autoTradingArmed
                        ? state.config.tradingMode === 'paper'
                          ? 'text-sky-400'
                          : 'text-emerald-400'
                        : 'text-slate-400'
                    }`}
                  >
                    {state.config.tradingMode === 'paper' ? 'Paper Bot:' : 'Auto-Scalper:'}{' '}
                    {state.autoTradingArmed
                      ? `ARMED (${state.config.targetLots.toFixed(2)}L / +$${state.config.maxProfitTargetUsd.toFixed(2)} TP)`
                      : 'Standby'}
                  </span>
                  <button
                    type="button"
                    onClick={handleDisconnect}
                    className="text-slate-400 hover:text-rose-400 transition-colors cursor-pointer"
                  >
                    Disconnect
                  </button>
                </div>
              </div>

              {/* 5-Column Account KPI Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4 font-mono tabular-nums">
                <div>
                  <div className="text-xs font-sans text-slate-400">
                    {state.config.tradingMode === 'paper' ? 'Paper Equity' : 'Account Equity'}
                  </div>
                  <div className="text-lg font-semibold text-slate-100 mt-0.5">
                    $
                    {state.config.tradingMode === 'paper'
                      ? state.paper.equity.toFixed(2)
                      : account
                        ? account.equity.toFixed(2)
                        : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-xs font-sans text-slate-400">
                    {state.config.tradingMode === 'paper' ? 'Paper Balance' : 'Realized Balance'}
                  </div>
                  <div className="text-lg font-semibold text-slate-200 mt-0.5">
                    $
                    {state.config.tradingMode === 'paper'
                      ? state.paper.balance.toFixed(2)
                      : account
                        ? account.balance.toFixed(2)
                        : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-xs font-sans text-slate-400">
                    {state.config.tradingMode === 'paper' ? 'Paper Accuracy (Win Rate)' : 'Free Margin'}
                  </div>
                  <div
                    className={`text-lg font-semibold mt-0.5 ${
                      state.config.tradingMode === 'paper' ? 'text-sky-400' : 'text-slate-200'
                    }`}
                  >
                    {state.config.tradingMode === 'paper'
                      ? state.paper.wins + state.paper.losses > 0
                        ? `${state.paper.accuracyPercent.toFixed(1)}% (${state.paper.wins}W/${state.paper.losses}L)`
                        : '— (0 closed)'
                      : account
                        ? `$${account.freeMargin.toFixed(2)}`
                        : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-xs font-sans text-slate-400">
                    {state.config.tradingMode === 'paper' ? 'Paper Net PnL (Real Feed)' : 'Floating PnL'}
                  </div>
                  <div
                    className={`text-lg font-semibold mt-0.5 ${
                      (state.config.tradingMode === 'paper'
                        ? state.paper.equity - state.paper.initialEquity
                        : (account?.floatingPnl ?? 0)) >= 0
                        ? 'text-emerald-400'
                        : 'text-rose-400'
                    }`}
                  >
                    {state.config.tradingMode === 'paper'
                      ? `${state.paper.equity - state.paper.initialEquity >= 0 ? '+' : ''}$${(
                          state.paper.equity - state.paper.initialEquity
                        ).toFixed(2)}`
                      : account
                        ? `${account.floatingPnl >= 0 ? '+' : ''}$${account.floatingPnl.toFixed(2)}`
                        : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-xs font-sans text-slate-400">
                    {state.config.tradingMode === 'paper'
                      ? 'PF / Expectancy / Max DD'
                      : '1% Max Risk / Daily DD'}
                  </div>
                  <div className="text-lg font-semibold text-amber-400 mt-0.5">
                    {state.config.tradingMode === 'paper' ? (
                      <span className="text-sm text-slate-200">
                        PF {state.paper.profitFactor.toFixed(2)} ·{' '}
                        {state.paper.expectancyR >= 0 ? '+' : ''}
                        {state.paper.expectancyR.toFixed(2)}R ·{' '}
                        <span className="text-amber-400">
                          {state.paper.maxDrawdownPercent.toFixed(2)}%
                        </span>
                      </span>
                    ) : (
                      <>
                        ${account ? (account.equity * (state.config.riskPercent / 100)).toFixed(2) : '—'}{' '}
                        <span className="text-xs text-slate-400 font-normal">
                          ({state.dailyDrawdownPercent.toFixed(2)}% DD)
                        </span>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {state.config.tradingMode === 'paper' && (
                <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-800/80 text-xs">
                  <div className="flex flex-wrap items-center gap-4 text-slate-300">
                    <span className="font-semibold text-sky-400">
                      PAPER TRADING ON REAL EXNESS QUOTES
                    </span>
                    <span className="text-slate-400">
                      Real-time bid/ask fills, spreads, partial TP & Kalman trailing run with zero live funds at risk. Live Exness balance: $
                      {account ? account.balance.toFixed(2) : '0.00'}.
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleResetPaper()}
                    className="px-3 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium cursor-pointer transition-colors whitespace-nowrap shrink-0"
                  >
                    Reset Paper Ledger (${state.paper.initialEquity.toFixed(0)})
                  </button>
                </div>
              )}
            </div>
          )}

          {(bannerError || state?.lastError) && (
            <div className="mt-3 px-3.5 py-2 rounded-md border border-rose-500/40 bg-rose-950/30 text-xs text-rose-300">
              {bannerError ?? state?.lastError}
            </div>
          )}
        </section>

        {/* Primary Section Views */}
        {activeSection === 'terminal' && state && (
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
            <div className="xl:col-span-8 space-y-6">
              <PriceChart
                instrument={state.config.instrument}
                timeframe={state.config.timeframe}
                executionMode={state.config.executionMode}
                candles={state.candles}
                latestTick={state.latestTick}
                math={state.math}
                sizing={state.sizingPreview}
                positions={state.positions}
                pointDigits={pointDigits}
                onTimeframeChange={(tf) => void handleUpdateConfig({ timeframe: tf })}
              />
              <QuantMathPanel
                math={state.math}
                recentTicks={state.recentTicks}
                pointDigits={pointDigits}
              />
              <PositionsAndDeals
                tradingMode={state.config.tradingMode}
                paper={state.paper}
                positions={state.positions}
                orders={state.orders}
                recentDeals={state.recentDeals}
                logs={state.logs}
                busy={busy}
                onClosePosition={handleClosePosition}
              />
            </div>

            <div className="xl:col-span-4">
              <RiskExecutionPanel
                connected={state.connected}
                autoTradingArmed={state.autoTradingArmed}
                circuitBreakerTripped={state.circuitBreakerTripped}
                circuitBreakerReason={state.circuitBreakerReason}
                availableGoldInstruments={state.availableGoldInstruments}
                nySession={state.nySession}
                config={state.config}
                sizing={state.sizingPreview}
                pointDigits={pointDigits}
                busy={busy}
                onUpdateConfig={handleUpdateConfig}
                onManualTrade={handleManualTrade}
                onEmergencyCloseAll={handleEmergencyCloseAll}
                onResetCircuitBreaker={handleResetCircuitBreaker}
              />
            </div>
          </div>
        )}

        {activeSection === 'quant' && state && (
          <QuantMathPanel
            math={state.math}
            recentTicks={state.recentTicks}
            pointDigits={pointDigits}
          />
        )}

        {activeSection === 'walkforward' && state && (
          <WalkForwardPanel
            connected={state.connected}
            timeframe={state.config.timeframe}
            report={backtestReport}
            loading={backtestLoading}
            error={backtestError}
            onRunBacktest={handleRunBacktest}
          />
        )}

        {activeSection === 'risk' && (
          <section className="border border-slate-800 bg-slate-900/60 rounded-lg p-6 space-y-5">
            <h2 className="text-base font-semibold text-slate-100 border-b border-slate-800 pb-3">
              Mathematical Architecture, PKT New York Session & Strict 1% Risk Rules
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-xs text-slate-300 leading-relaxed">
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-amber-400">
                  01. 0.05 Lot · $5.00 Profit Cap · 1.00% Equity Guard
                </h3>
                <p>
                  Trades target <code className="font-mono text-slate-200">0.05</code> lots with an exact{' '}
                  <code className="font-mono text-slate-200">+$5.00</code> max profit cap (=<code className="font-mono text-slate-200">$1.00</code> price move on 0.05 XAU/USD). Volume is always bounded below the strict 1.00% account equity stop-loss cap.
                </p>
                <pre className="p-3 bg-slate-950 border border-slate-800 rounded font-mono text-slate-200 overflow-x-auto">
                  {`RiskUSD = Equity * min(riskPercent, 1.00) / 100\nLots = floorToStep(min(targetLots, RiskUSD / (StopDist * ContractSize)))\nTP_Dist = min(ATR_14 * tpMult, MaxProfitUSD / (Lots * ContractSize))`}
                </pre>
              </div>
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-amber-400">
                  02. New York Session Gate in Pakistan Time (PKT)
                </h3>
                <p>
                  Execution is strictly locked to the New York institutional session (08:00 AM – 05:00 PM America/New_York, Mon–Fri), which equals{' '}
                  <code className="font-mono text-slate-200">06:00 PM – 03:00 AM PKT</code> in winter EST or{' '}
                  <code className="font-mono text-slate-200">05:00 PM – 02:00 AM PKT</code> in summer EDT, avoiding thin Asian spread chop.
                </p>
                <pre className="p-3 bg-slate-950 border border-slate-800 rounded font-mono text-slate-200 overflow-x-auto">
                  {`NY Open: 08:00 AM–05:00 PM NY  ->  06:00 PM–03:00 AM PKT (EST) | 05:00 PM–02:00 AM PKT (EDT)\nPeak Overlap: 06:00 PM–10:00 PM PKT (EST) | 05:00 PM–09:00 PM PKT (EDT)`}
                </pre>
              </div>
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-amber-400">
                  03. 2-Stage Partial TP (+$3.00) & Kalman Trailing Stop
                </h3>
                <p>
                  At <code className="font-mono text-slate-200">+60%</code> of target (<code className="font-mono text-slate-200">+$3.00</code>), the engine banks partial profit, locks stop-loss to break-even, and trails the remaining position dynamically behind the Kalman filtered curve (<code className="font-mono text-slate-200">p_t -/+ 0.45*ATR</code>).
                </p>
              </div>
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-amber-400">
                  04. Closed-Loop 3-Model Ensemble & Microstructure Guards
                </h3>
                <p>
                  Logistic SGD, Welford Gaussian Mahalanobis, and Ridge Expected-R require 3-way consensus, Hurst regime alignment, M5/M15 trend agreement, low <code className="font-mono text-slate-200">ATR5/ATR20</code> spike ratio, active tick velocity, and update online from every realized Exness deal.
                </p>
              </div>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
