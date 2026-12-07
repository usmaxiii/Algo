import type { LiveTick, MathematicalMetrics } from '../../shared/types.ts';

interface QuantMathPanelProps {
  math: MathematicalMetrics | null;
  recentTicks: LiveTick[];
  pointDigits: number;
}

export function QuantMathPanel({ math, recentTicks, pointDigits }: QuantMathPanelProps) {
  const digits = Math.max(2, pointDigits);

  if (!math) {
    return (
      <section className="border border-slate-800 bg-slate-900/60 rounded-lg p-5">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3 mb-4">
          <h2 className="text-base font-semibold text-slate-100">
            3-Model Quantitative Ensemble & 10-Gate Filter
          </h2>
          <span className="text-xs text-slate-500">Waiting for real Exness candle window</span>
        </div>
        <p className="text-xs text-slate-400 leading-relaxed">
          Once connected to your Exness account, this engine computes the 2-state Kalman Filter, Ornstein-Uhlenbeck equilibrium, Rescaled Range Hurst exponent, M5/M15 multi-timeframe consensus, volatility spike guard, live tick velocity, and closed-loop 3-model ensemble strictly from real Exness quotes.
        </p>
      </section>
    );
  }

  const signalTone =
    math.signal === 'BUY'
      ? 'text-emerald-400'
      : math.signal === 'SELL'
        ? 'text-rose-400'
        : 'text-amber-400';

  const gates = [
    { label: 'New York Session (PKT)', ok: math.gateChecks.nySessionGate },
    { label: 'High-Precision Ensemble Gate', ok: math.gateChecks.probabilityGate },
    { label: '3-Model Consensus (SGD + Gauss + Ridge)', ok: math.gateChecks.ensembleAgreementGate },
    { label: 'M5 / M15 Multi-Timeframe Alignment', ok: math.gateChecks.mtfConsensusGate },
    { label: 'Hurst & Algebraic Regime Alignment', ok: math.gateChecks.regimeGate },
    { label: 'Volatility Spike Guard (ATR5/ATR20)', ok: math.gateChecks.volatilitySpikeGate },
    { label: 'Live Tick Velocity (ticks/5s)', ok: math.gateChecks.tickVelocityGate },
    { label: 'Live Exness Spread / ATR Filter', ok: math.gateChecks.spreadGate },
    { label: 'Positive Expected Value (EV)', ok: math.gateChecks.expectancyGate },
    { label: 'Normal Margin Regime (No HMR)', ok: math.gateChecks.hmrGate },
  ];

  const maxAbsWeight = Math.max(0.25, ...math.onlineModelWeights.map((w) => Math.abs(w)));

  return (
    <section className="border border-slate-800 bg-slate-900/60 rounded-lg p-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3.5">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            3-Model Quantitative Ensemble & 10-Gate Matrix
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">{math.signalRationale}</p>
        </div>
        <div className="text-right font-mono tabular-nums">
          <div className={`text-sm font-semibold ${signalTone}`}>
            Signal: {math.signal}
          </div>
          <div className="text-xs text-slate-400">
            Ensemble {(math.ensembleConfidence * 100).toFixed(1)}% · EV{' '}
            {math.expectedValueR >= 0 ? '+' : ''}
            {math.expectedValueR.toFixed(2)}R
          </div>
        </div>
      </div>

      {/* Mathematical Equations Readout */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3.5">
        <div className="border border-slate-800/80 bg-slate-950/50 rounded-md p-3.5">
          <div className="text-xs font-medium text-slate-400">Kalman State-Space</div>
          <div className="text-base font-semibold font-mono tabular-nums text-slate-100 mt-1">
            ${math.kalmanPrice.toFixed(digits)}
          </div>
          <div className="mt-2 space-y-1 text-xs font-mono tabular-nums text-slate-400">
            <div className="flex justify-between">
              <span>Velocity v_t</span>
              <span className={math.kalmanVelocity >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                {math.kalmanVelocity >= 0 ? '+' : ''}
                {math.kalmanVelocity.toFixed(3)}
              </span>
            </div>
            <div className="flex justify-between">
              <span>Accel dv_t</span>
              <span className="text-slate-200">{math.kalmanAcceleration.toFixed(3)}</span>
            </div>
          </div>
        </div>

        <div className="border border-slate-800/80 bg-slate-950/50 rounded-md p-3.5">
          <div className="text-xs font-medium text-slate-400">Ornstein-Uhlenbeck</div>
          <div className="text-base font-semibold font-mono tabular-nums text-slate-100 mt-1">
            ${math.ouMean.toFixed(digits)}
          </div>
          <div className="mt-2 space-y-1 text-xs font-mono tabular-nums text-slate-400">
            <div className="flex justify-between">
              <span>Z_OU</span>
              <span className="text-sky-400">{math.ouZScore.toFixed(2)}σ</span>
            </div>
            <div className="flex justify-between">
              <span>Half-Life</span>
              <span className="text-slate-200">{math.ouHalfLifeBars.toFixed(1)} bars</span>
            </div>
          </div>
        </div>

        <div className="border border-slate-800/80 bg-slate-950/50 rounded-md p-3.5">
          <div className="text-xs font-medium text-slate-400">Hurst & Volatility</div>
          <div className="text-base font-semibold font-mono tabular-nums text-slate-100 mt-1">
            H = {math.hurstExponent.toFixed(3)}
          </div>
          <div className="mt-2 space-y-1 text-xs font-mono tabular-nums text-slate-400">
            <div className="flex justify-between">
              <span>Regime / MTF</span>
              <span className="text-amber-400">
                {math.regime.slice(0, 5)} · {math.mtfBias}
              </span>
            </div>
            <div className="flex justify-between">
              <span>Spike Ratio</span>
              <span className="text-slate-200">{math.volatilityRatio.toFixed(2)}x</span>
            </div>
          </div>
        </div>

        <div className="border border-slate-800/80 bg-slate-950/50 rounded-md p-3.5">
          <div className="text-xs font-medium text-slate-400">Closed-Loop Ensemble</div>
          <div className="text-base font-semibold font-mono tabular-nums text-slate-100 mt-1">
            {math.highConfidenceSamples > 0
              ? `${math.highConfidenceAccuracy.toFixed(1)}% Hi-Conf`
              : `${math.onlineTrainingAccuracy.toFixed(1)}% Base`}
          </div>
          <div className="mt-2 space-y-1 text-xs font-mono tabular-nums text-slate-400">
            <div className="flex justify-between">
              <span>Gaussian / Ridge</span>
              <span className="text-slate-200">
                {(math.gaussianLikelihoodUp * 100).toFixed(0)}% / {math.ridgeExpectedR >= 0 ? '+' : ''}
                {math.ridgeExpectedR.toFixed(2)}R
              </span>
            </div>
            <div className="flex justify-between">
              <span>Live Deals Learned</span>
              <span className="text-emerald-400">
                {math.closedLoopFeedbackCount > 0
                  ? `${math.closedLoopFeedbackCount} (${math.closedLoopWinRate.toFixed(0)}%)`
                  : '0 synced'}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Online Weights + 10-Gate Filter + Real Exness Tick Tape */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 pt-1">
        <div className="lg:col-span-5">
          <div className="flex items-center justify-between text-xs mb-2.5">
            <span className="font-medium text-slate-300">
              10-Feature Online SGD Weights
            </span>
            <span className="font-mono tabular-nums text-slate-400">
              {math.onlineSamplesTrained} bars · {math.highConfidenceSamples} hi-conf
            </span>
          </div>
          <div className="space-y-1.5">
            {math.featureNames.map((name, idx) => {
              const weight = math.onlineModelWeights[idx] ?? 0;
              const widthPct = Math.min(100, (Math.abs(weight) / maxAbsWeight) * 100);
              return (
                <div key={name} className="grid grid-cols-12 items-center gap-2 text-xs">
                  <span className="col-span-6 text-slate-400 truncate">{name}</span>
                  <div className="col-span-4 h-1.5 bg-slate-950 rounded overflow-hidden">
                    <div
                      className={`h-full ${weight >= 0 ? 'bg-emerald-500' : 'bg-rose-500'}`}
                      style={{ width: `${widthPct}%` }}
                    />
                  </div>
                  <span className="col-span-2 text-right font-mono tabular-nums text-slate-200">
                    {weight >= 0 ? '+' : ''}
                    {weight.toFixed(2)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        <div className="lg:col-span-4">
          <div className="flex items-center justify-between text-xs mb-2.5">
            <span className="font-medium text-slate-300">
              10-Gate Precision Filter{' '}
              <span
                className={`font-mono ${
                  math.gateAgreementPercent >= 70 ? 'text-emerald-400' : 'text-amber-400'
                }`}
              >
                ({math.gatesPassedCount}/{math.gatesTotalCount} · {math.gateAgreementPercent.toFixed(0)}%)
              </span>
            </span>
            <span className="font-mono tabular-nums text-slate-400">
              Up {(math.modelProbabilityUp * 100).toFixed(0)}% / Dn{' '}
              {(math.modelProbabilityDown * 100).toFixed(0)}%
            </span>
          </div>
          <div className="divide-y divide-slate-800/70 border border-slate-800/80 rounded-md bg-slate-950/40">
            {gates.map((g) => (
              <div
                key={g.label}
                className="flex items-center justify-between px-3 py-1.5 text-xs"
              >
                <span className="text-slate-300 truncate pr-2">{g.label}</span>
                <span
                  className={`font-mono font-medium shrink-0 ${
                    g.ok ? 'text-emerald-400' : 'text-slate-500'
                  }`}
                >
                  {g.ok ? 'PASS' : 'WAIT'}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="lg:col-span-3">
          <div className="flex items-center justify-between text-xs mb-2.5">
            <span className="font-medium text-slate-300">Live Exness Tick Tape</span>
            <span className="font-mono tabular-nums text-slate-400">
              {math.ticksPer5Sec}/5s · {math.tickImbalance >= 0 ? '+' : ''}
              {(math.tickImbalance * 100).toFixed(0)}%
            </span>
          </div>
          <div className="border border-slate-800/80 rounded-md bg-slate-950/40 divide-y divide-slate-800/60 max-h-[258px] overflow-y-auto font-mono tabular-nums text-xs">
            {recentTicks.length === 0 ? (
              <div className="py-8 px-3 text-center font-sans text-slate-500">
                Waiting for live ticks...
              </div>
            ) : (
              recentTicks.slice(0, 12).map((t, i) => (
                <div
                  key={`${t.receivedAtMs}-${i}`}
                  className="flex items-center justify-between px-2.5 py-1.5"
                >
                  <span className="text-slate-500">
                    {new Date(t.timestamp).toLocaleTimeString('en-US', {
                      timeZone: 'Asia/Karachi',
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                      hour12: true,
                    })}
                  </span>
                  <span
                    className={
                      t.direction === 'up'
                        ? 'text-emerald-400'
                        : t.direction === 'down'
                          ? 'text-rose-400'
                          : 'text-slate-300'
                    }
                  >
                    {t.bid.toFixed(digits)}
                  </span>
                  <span className="text-slate-400">{t.spreadPoints}p</span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
