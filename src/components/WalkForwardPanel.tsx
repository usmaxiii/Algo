import type { Timeframe, WalkForwardReport } from '../../shared/types.ts';

interface WalkForwardPanelProps {
  connected: boolean;
  timeframe: Timeframe;
  report: WalkForwardReport | null;
  loading: boolean;
  error: string | null;
  onRunBacktest: (tf: Timeframe) => Promise<void>;
}

export function WalkForwardPanel({
  connected,
  timeframe,
  report,
  loading,
  error,
  onRunBacktest,
}: WalkForwardPanelProps) {
  const curve = report?.equityCurve ?? [];
  const minEq = curve.length > 0 ? Math.min(...curve.map((p) => p.equity)) : 0;
  const maxEq = curve.length > 0 ? Math.max(...curve.map((p) => p.equity)) : 1;
  const eqRange = Math.max(1, maxEq - minEq);

  const svgPoints = curve
    .map((pt, idx) => {
      const x = curve.length > 1 ? (idx / (curve.length - 1)) * 780 + 10 : 400;
      const y = 170 - ((pt.equity - minEq) / eqRange) * 150;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <section className="border border-slate-800 bg-slate-900/60 rounded-lg p-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-3.5">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            Out-of-Sample Walk-Forward Verification (1,000 Real Exness Candles)
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Tests the 3-model ensemble causally across the latest 1,000 real Exness bars with NY session filtering, 0.05 lot / $5 TP cap, strict 1% equity risk, and 2-stage partial + Kalman trailing protection.
          </p>
        </div>

        <button
          type="button"
          disabled={!connected || loading}
          onClick={() => onRunBacktest(timeframe)}
          className="px-4 py-2 text-xs font-semibold rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          {loading ? 'Running 1,000-Bar Test...' : `Run ${timeframe} Walk-Forward (1,000 Bars)`}
        </button>
      </div>

      {error && (
        <div className="p-3 rounded-md border border-rose-500/40 bg-rose-950/30 text-xs text-rose-300">
          {error}
        </div>
      )}

      {!report ? (
        <div className="py-10 text-center text-xs text-slate-400">
          {connected
            ? 'Run a 1,000-bar walk-forward verification to inspect actual out-of-sample win rate and probability calibration on real Exness XAU/USD candles.'
            : 'Connect your Exness account first to fetch real historical candles for walk-forward evaluation.'}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-6 gap-3 font-mono tabular-nums">
            <div className="border border-slate-800 bg-slate-950/50 rounded-md p-3">
              <div className="text-xs font-sans text-slate-400">Win + BE Rate</div>
              <div className="text-base font-semibold text-emerald-400 mt-0.5">
                {report.winRatePercent.toFixed(1)}%
              </div>
              <div className="text-xs text-slate-500">
                {report.wins}W · {report.breakEvens}BE · {report.losses}L
              </div>
            </div>
            <div className="border border-slate-800 bg-slate-950/50 rounded-md p-3">
              <div className="text-xs font-sans text-slate-400">Profit Factor</div>
              <div className="text-base font-semibold text-slate-100 mt-0.5">
                {report.profitFactor.toFixed(2)}
              </div>
              <div className="text-xs text-slate-500">{report.totalTrades} trades</div>
            </div>
            <div className="border border-slate-800 bg-slate-950/50 rounded-md p-3">
              <div className="text-xs font-sans text-slate-400">Expectancy</div>
              <div className="text-base font-semibold text-amber-400 mt-0.5">
                {report.expectancyR >= 0 ? '+' : ''}
                {report.expectancyR.toFixed(2)}R
              </div>
              <div className="text-xs text-slate-500">per trade</div>
            </div>
            <div className="border border-slate-800 bg-slate-950/50 rounded-md p-3">
              <div className="text-xs font-sans text-slate-400">Net Return</div>
              <div
                className={`text-base font-semibold mt-0.5 ${
                  report.netReturnPercent >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {report.netReturnPercent >= 0 ? '+' : ''}
                {report.netReturnPercent.toFixed(2)}%
              </div>
              <div className="text-xs text-slate-500">
                ${report.finalEquity.toFixed(2)}
              </div>
            </div>
            <div className="border border-slate-800 bg-slate-950/50 rounded-md p-3">
              <div className="text-xs font-sans text-slate-400">Max Drawdown</div>
              <div className="text-base font-semibold text-rose-400 mt-0.5">
                {report.maxDrawdownPercent.toFixed(2)}%
              </div>
              <div className="text-xs text-slate-500">peak-to-trough</div>
            </div>
            <div className="border border-slate-800 bg-slate-950/50 rounded-md p-3">
              <div className="text-xs font-sans text-slate-400">Sharpe Ratio</div>
              <div className="text-base font-semibold text-slate-100 mt-0.5">
                {report.sharpeRatio.toFixed(2)}
              </div>
              <div className="text-xs text-slate-500">{report.candleCount} bars</div>
            </div>
          </div>

          {/* Empirical Confidence Calibration Strip */}
          <div className="border border-slate-800 bg-slate-950/50 rounded-md p-4">
            <div className="text-xs font-medium text-slate-300 mb-2.5">
              Empirical Win Rate by Confidence Threshold
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 font-mono tabular-nums text-xs">
              {report.confidenceCalibration.map((b) => (
                <div key={b.threshold} className="border border-slate-800/80 rounded p-2.5 bg-slate-900/40">
                  <div className="text-slate-400">Prob &ge; {(b.threshold * 100).toFixed(0)}%</div>
                  <div className="text-sm font-semibold text-emerald-400 mt-0.5">
                    {b.trades > 0 ? `${b.winRatePercent.toFixed(1)}%` : '—'}
                  </div>
                  <div className="text-slate-500">{b.trades} trades</div>
                </div>
              ))}
            </div>
          </div>

          {curve.length > 1 && (
            <div className="border border-slate-800 bg-slate-950/60 rounded-md p-4">
              <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
                <span>Walk-Forward Equity Trajectory</span>
                <span className="font-mono tabular-nums">
                  ${report.initialEquity.toFixed(2)} → ${report.finalEquity.toFixed(2)}
                </span>
              </div>
              <svg viewBox="0 0 800 180" className="w-full h-44">
                <polyline
                  fill="none"
                  stroke="#f59e0b"
                  strokeWidth="2"
                  points={svgPoints}
                />
              </svg>
            </div>
          )}

          {report.trades.length > 0 && (
            <div className="overflow-x-auto border border-slate-800 rounded-md">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400 bg-slate-950/50">
                    <th className="py-2 px-3 font-medium">Entry Time</th>
                    <th className="py-2 px-3 font-medium">Side</th>
                    <th className="py-2 px-3 font-medium">Regime</th>
                    <th className="py-2 px-3 font-medium text-right">Prob</th>
                    <th className="py-2 px-3 font-medium text-right">Lots</th>
                    <th className="py-2 px-3 font-medium text-right">Entry</th>
                    <th className="py-2 px-3 font-medium text-right">Exit</th>
                    <th className="py-2 px-3 font-medium text-right">Reason</th>
                    <th className="py-2 px-3 font-medium text-right">PnL ($)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
                  {report.trades.map((t, i) => (
                    <tr key={`${t.entryTime}-${i}`} className="hover:bg-slate-800/30">
                      <td className="py-2 px-3 text-slate-400">
                        {t.entryTime.replace('T', ' ').slice(0, 16)}
                      </td>
                      <td
                        className={`py-2 px-3 font-semibold ${
                          t.side === 'buy' ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {t.side.toUpperCase()}
                      </td>
                      <td className="py-2 px-3 text-slate-300">{t.regime}</td>
                      <td className="py-2 px-3 text-right text-slate-200">
                        {(t.probability * 100).toFixed(1)}%
                      </td>
                      <td className="py-2 px-3 text-right text-slate-200">{t.lots.toFixed(2)}</td>
                      <td className="py-2 px-3 text-right text-slate-200">
                        {t.entryPrice.toFixed(2)}
                      </td>
                      <td className="py-2 px-3 text-right text-slate-200">
                        {t.exitPrice.toFixed(2)}
                      </td>
                      <td className="py-2 px-3 text-right text-slate-400">{t.exitReason}</td>
                      <td
                        className={`py-2 px-3 text-right font-semibold ${
                          t.pnlUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {t.pnlUsd >= 0 ? '+' : ''}
                        ${t.pnlUsd.toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
