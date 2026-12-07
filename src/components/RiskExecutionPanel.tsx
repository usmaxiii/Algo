import { useEffect, useState } from 'react';
import type {
  NySessionStatus,
  RiskSizingPreview,
  StrategyConfig,
} from '../../shared/types.ts';

interface RiskExecutionPanelProps {
  connected: boolean;
  autoTradingArmed: boolean;
  circuitBreakerTripped: boolean;
  circuitBreakerReason: string | null;
  availableGoldInstruments: string[];
  nySession: NySessionStatus;
  config: StrategyConfig;
  sizing: RiskSizingPreview | null;
  pointDigits: number;
  busy: boolean;
  onUpdateConfig: (patch: Partial<StrategyConfig>) => Promise<void>;
  onManualTrade: (side: 'buy' | 'sell') => Promise<void>;
  onEmergencyCloseAll: () => Promise<void>;
  onResetCircuitBreaker: () => Promise<void>;
}

export function RiskExecutionPanel({
  connected,
  autoTradingArmed,
  circuitBreakerTripped,
  circuitBreakerReason,
  availableGoldInstruments,
  nySession,
  config,
  sizing,
  pointDigits,
  busy,
  onUpdateConfig,
  onManualTrade,
  onEmergencyCloseAll,
  onResetCircuitBreaker,
}: RiskExecutionPanelProps) {
  const [draft, setDraft] = useState<StrategyConfig>(config);
  useEffect(() => {
    setDraft(config);
  }, [config]);

  const digits = Math.max(2, pointDigits);
  const instruments =
    availableGoldInstruments.length > 0 ? availableGoldInstruments : [config.instrument];
  const isPaper = config.tradingMode === 'paper';
  const sessionLocked = config.nySessionOnly && !nySession.isOpen;
  const marketClosedForPaper = isPaper && !nySession.exnessMarketOpen;

  const handleSave = async () => {
    await onUpdateConfig({
      ...draft,
      riskPercent: Math.min(1.0, Math.max(0.1, draft.riskPercent)),
      targetLots: Math.min(5.0, Math.max(0.01, Number(draft.targetLots.toFixed(2)))),
      maxProfitTargetUsd: Math.min(250, Math.max(0.5, Number(draft.maxProfitTargetUsd.toFixed(2)))),
      paperInitialEquity: Math.min(
        1_000_000,
        Math.max(50, Number((draft.paperInitialEquity || 1000).toFixed(2))),
      ),
    });
  };

  return (
    <aside className="space-y-4">
      <section className="border border-slate-800 bg-slate-900/60 rounded-lg p-5">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3 mb-3.5">
          <h2 className="text-sm font-semibold text-slate-100">
            0.05 Lot · $5 TP · 1% Risk Sizer
          </h2>
          <span
            className={`text-xs font-mono tabular-nums ${
              isPaper ? 'text-sky-400' : 'text-amber-400'
            }`}
          >
            {isPaper ? 'PAPER' : 'LIVE'} · Cap {Math.min(1, config.riskPercent).toFixed(2)}%
          </span>
        </div>

        <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-950 border border-slate-800 rounded-md mb-3.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => void onUpdateConfig({ tradingMode: 'live' })}
            className={`py-1.5 rounded text-xs font-medium cursor-pointer transition-colors ${
              !isPaper
                ? 'bg-amber-500 text-slate-950 font-semibold'
                : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            Live Exness
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onUpdateConfig({ tradingMode: 'paper' })}
            className={`py-1.5 rounded text-xs font-medium cursor-pointer transition-colors ${
              isPaper
                ? 'bg-sky-500 text-slate-950 font-semibold'
                : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            Paper (Real Data)
          </button>
        </div>

        {!sizing ? (
          <p className="text-xs text-slate-400">
            Connect account to calculate lot sizing, $5.00 profit cap, and Exness margin requirements.
          </p>
        ) : (
          <div className="space-y-2 text-xs font-mono tabular-nums">
            <div className="flex justify-between">
              <span className="text-slate-400 font-sans">Target / Validated Volume</span>
              <span className="text-slate-100 font-semibold text-sm">
                {sizing.validatedLots} lots{' '}
                <span className="text-xs font-normal text-slate-400">
                  (target {sizing.targetLots.toFixed(2)})
                </span>
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400 font-sans">Profit Target Cap</span>
              <span className="text-emerald-400 font-semibold">
                +${sizing.expectedProfitUsd.toFixed(2)} (max ${sizing.maxProfitTargetUsd.toFixed(2)})
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400 font-sans">Max 1% Risk Budget</span>
              <span className="text-slate-200">${sizing.maxRiskUsd.toFixed(2)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400 font-sans">Actual Stop-Loss Risk</span>
              <span
                className={
                  sizing.actualRiskPercent <= 1.0 ? 'text-emerald-400' : 'text-rose-400'
                }
              >
                ${sizing.actualRiskUsd.toFixed(2)} ({sizing.actualRiskPercent.toFixed(2)}%)
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400 font-sans">
                {config.executionMode === 'limit_pullback' ? 'Limit / SL / TP' : 'Entry / SL / TP'}
              </span>
              <span className="text-slate-200">
                {(config.executionMode === 'limit_pullback'
                  ? sizing.limitPullbackPrice
                  : sizing.entryPrice
                ).toFixed(digits)}{' '}
                / {sizing.stopLossPrice.toFixed(digits)} / {sizing.takeProfitPrice.toFixed(digits)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400 font-sans">Reward : Risk / Margin</span>
              <span className="text-slate-200">
                1:{sizing.riskRewardRatio.toFixed(2)} · ${sizing.estimatedMarginUsd.toFixed(2)}
              </span>
            </div>
            <div className="flex justify-between border-t border-slate-800 pt-2 mt-2">
              <span className="text-slate-400 font-sans">Margin & Session Check</span>
              <span
                className={
                  sizing.marginApproved && !sessionLocked
                    ? 'text-emerald-400 font-semibold'
                    : 'text-amber-400 font-semibold'
                }
              >
                {sessionLocked
                  ? 'NY SESSION LOCKED'
                  : sizing.marginApproved
                    ? 'APPROVED'
                    : 'BLOCKED'}
              </span>
            </div>
            {sessionLocked && (
              <p className="text-xs font-sans text-amber-400 pt-1">
                Trading restricted to New York session ({nySession.pktWindowLabel}).
                {isPaper ? ' Uncheck "Trade New York Session Only" below to paper test immediately.' : ''}
              </p>
            )}
            {sizing.rejectionReason && (
              <p className="text-xs font-sans text-rose-400 pt-1">{sizing.rejectionReason}</p>
            )}
          </div>
        )}

        <div className="grid grid-cols-2 gap-2.5 mt-4">
          <button
            type="button"
            disabled={!connected || busy || !sizing?.marginApproved || sessionLocked || marketClosedForPaper}
            onClick={() => onManualTrade('buy')}
            className="px-3 py-2 text-xs font-semibold rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isPaper
              ? config.executionMode === 'limit_pullback'
                ? 'Paper Limit Buy'
                : 'Paper Buy (+$5)'
              : config.executionMode === 'limit_pullback'
                ? 'Limit Buy (0.05)'
                : 'Fast Buy (+$5 TP)'}
          </button>
          <button
            type="button"
            disabled={!connected || busy || !sizing?.marginApproved || sessionLocked || marketClosedForPaper}
            onClick={() => onManualTrade('sell')}
            className="px-3 py-2 text-xs font-semibold rounded-md bg-rose-600 hover:bg-rose-500 disabled:opacity-40 disabled:cursor-not-allowed text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isPaper
              ? config.executionMode === 'limit_pullback'
                ? 'Paper Limit Sell'
                : 'Paper Sell (+$5)'
              : config.executionMode === 'limit_pullback'
                ? 'Limit Sell (0.05)'
                : 'Fast Sell (+$5 TP)'}
          </button>
        </div>

        <button
          type="button"
          disabled={!connected || busy}
          onClick={onEmergencyCloseAll}
          className="w-full mt-2.5 px-3 py-2 text-xs font-medium rounded-md border border-rose-500/40 bg-rose-950/30 hover:bg-rose-950/60 text-rose-300 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
        >
          {isPaper ? 'Pause Bot & Close All Paper Positions' : 'Pause Bot & Close All Positions'}
        </button>

        {circuitBreakerTripped && (
          <div className="mt-3 p-3 rounded-md border border-rose-500/40 bg-rose-950/30 text-xs text-rose-200 space-y-2">
            <p className="font-medium">Circuit Breaker Active: {circuitBreakerReason}</p>
            <button
              type="button"
              onClick={onResetCircuitBreaker}
              className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white font-medium cursor-pointer"
            >
              Reset Drawdown Baseline
            </button>
          </div>
        )}
      </section>

      <section className="border border-slate-800 bg-slate-900/60 rounded-lg p-5">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3 mb-3.5">
          <h2 className="text-sm font-semibold text-slate-100">
            Scalper Precision Parameters
          </h2>
          <span className="text-xs text-slate-400">
            {autoTradingArmed ? 'Armed' : 'Standby'}
          </span>
        </div>

        <div className="space-y-3 text-xs">
          <div>
            <label className="block text-slate-400 mb-1">Gold Symbol</label>
            <select
              value={draft.instrument}
              onChange={(e) => setDraft({ ...draft, instrument: e.target.value })}
              className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-slate-100 font-mono focus:outline-none focus:border-amber-500"
            >
              {instruments.map((sym) => (
                <option key={sym} value={sym}>
                  {sym}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Execution Mode</label>
            <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-950 border border-slate-800 rounded-md">
              <button
                type="button"
                onClick={() => setDraft({ ...draft, executionMode: 'market' })}
                className={`py-1.5 rounded text-xs font-medium cursor-pointer transition-colors ${
                  draft.executionMode === 'market'
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                Instant Market
              </button>
              <button
                type="button"
                onClick={() => setDraft({ ...draft, executionMode: 'limit_pullback' })}
                className={`py-1.5 rounded text-xs font-medium cursor-pointer transition-colors ${
                  draft.executionMode === 'limit_pullback'
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                Kalman Limit
              </button>
            </div>
          </div>

          {draft.tradingMode === 'paper' && (
            <div>
              <label className="block text-slate-400 mb-1">Paper Starting Capital ($)</label>
              <input
                type="number"
                step="50"
                min="50"
                max="1000000"
                value={draft.paperInitialEquity}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    paperInitialEquity: Math.max(50, Number(e.target.value) || 1000),
                  })
                }
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-slate-100 font-mono tabular-nums focus:outline-none focus:border-sky-500"
              />
            </div>
          )}

          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="block text-slate-400 mb-1">Target Lot Size</label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                max="5.0"
                value={draft.targetLots}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    targetLots: Math.max(0.01, Number(e.target.value) || 0.05),
                  })
                }
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-slate-100 font-mono tabular-nums focus:outline-none focus:border-amber-500"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Max Profit / Trade ($)</label>
              <input
                type="number"
                step="0.5"
                min="0.5"
                max="250"
                value={draft.maxProfitTargetUsd}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    maxProfitTargetUsd: Math.max(0.5, Number(e.target.value) || 5.0),
                  })
                }
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-slate-100 font-mono tabular-nums focus:outline-none focus:border-amber-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="block text-slate-400 mb-1">Risk Cap (Max 1.0%)</label>
              <input
                type="number"
                step="0.05"
                min="0.1"
                max="1.0"
                value={draft.riskPercent}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    riskPercent: Math.min(1.0, Math.max(0.1, Number(e.target.value) || 0.1)),
                  })
                }
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-slate-100 font-mono tabular-nums focus:outline-none focus:border-amber-500"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Precision Gate (0.55–0.95)</label>
              <input
                type="number"
                step="0.01"
                min="0.55"
                max="0.95"
                value={draft.probabilityThreshold}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    probabilityThreshold: Number(e.target.value) || 0.7,
                  })
                }
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-slate-100 font-mono tabular-nums focus:outline-none focus:border-amber-500"
              />
            </div>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Min Gate Agreement % (Trade Trigger)</label>
            <input
              type="number"
              step="10"
              min="50"
              max="100"
              value={draft.minGateAgreementPercent ?? 70}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  minGateAgreementPercent: Math.min(
                    100,
                    Math.max(50, Number(e.target.value) || 70),
                  ),
                })
              }
              className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-slate-100 font-mono tabular-nums focus:outline-none focus:border-amber-500"
            />
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="block text-slate-400 mb-1">SL ATR Mult</label>
              <input
                type="number"
                step="0.05"
                min="0.6"
                max="3.5"
                value={draft.slAtrMultiplier}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    slAtrMultiplier: Number(e.target.value) || 1.25,
                  })
                }
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-slate-100 font-mono tabular-nums focus:outline-none focus:border-amber-500"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Max Spike (ATR5/20)</label>
              <input
                type="number"
                step="0.05"
                min="1.1"
                max="4.0"
                value={draft.maxVolatilitySpikeRatio}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    maxVolatilitySpikeRatio: Number(e.target.value) || 1.85,
                  })
                }
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-slate-100 font-mono tabular-nums focus:outline-none focus:border-amber-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="block text-slate-400 mb-1">Max Spread / ATR</label>
              <input
                type="number"
                step="0.02"
                min="0.05"
                max="1.0"
                value={draft.maxSpreadAtrRatio}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    maxSpreadAtrRatio: Number(e.target.value) || 0.3,
                  })
                }
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-slate-100 font-mono tabular-nums focus:outline-none focus:border-amber-500"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Min Ticks / 5s</label>
              <input
                type="number"
                step="1"
                min="0"
                max="25"
                value={draft.minTicksPer5Sec}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    minTicksPer5Sec: Math.max(0, Number(e.target.value) || 0),
                  })
                }
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-md text-slate-100 font-mono tabular-nums focus:outline-none focus:border-amber-500"
              />
            </div>
          </div>

          <label className="flex items-center justify-between pt-1 cursor-pointer">
            <span className="text-slate-300">Trade New York Session Only (PKT)</span>
            <input
              type="checkbox"
              checked={draft.nySessionOnly}
              onChange={(e) =>
                setDraft({ ...draft, nySessionOnly: e.target.checked })
              }
              className="accent-amber-500 h-4 w-4"
            />
          </label>

          <label className="flex items-center justify-between cursor-pointer">
            <span className="text-slate-300">Partial TP (+60%) + Break-Even</span>
            <input
              type="checkbox"
              checked={draft.enablePartialTakeProfit}
              onChange={(e) =>
                setDraft({ ...draft, enablePartialTakeProfit: e.target.checked })
              }
              className="accent-amber-500 h-4 w-4"
            />
          </label>

          <label className="flex items-center justify-between cursor-pointer">
            <span className="text-slate-300">Kalman Trailing Stop</span>
            <input
              type="checkbox"
              checked={draft.enableKalmanTrailing}
              onChange={(e) =>
                setDraft({ ...draft, enableKalmanTrailing: e.target.checked })
              }
              className="accent-amber-500 h-4 w-4"
            />
          </label>

          <label className="flex items-center justify-between cursor-pointer">
            <span className="text-slate-300">Require M5/M15 Trend Consensus</span>
            <input
              type="checkbox"
              checked={draft.requireMtfAlignment}
              onChange={(e) =>
                setDraft({ ...draft, requireMtfAlignment: e.target.checked })
              }
              className="accent-amber-500 h-4 w-4"
            />
          </label>

          <button
            type="button"
            disabled={busy}
            onClick={handleSave}
            className="w-full mt-2 px-4 py-2 text-xs font-semibold rounded-md bg-slate-800 hover:bg-slate-700 text-slate-100 transition-colors cursor-pointer"
          >
            Apply Strategy Parameters
          </button>
        </div>
      </section>
    </aside>
  );
}
