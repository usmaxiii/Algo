import { useMemo, useState } from 'react';
import type {
  CandleBar,
  ExecutionMode,
  LiveTick,
  MathematicalMetrics,
  OpenPosition,
  RiskSizingPreview,
  Timeframe,
} from '../../shared/types.ts';

interface PriceChartProps {
  instrument: string;
  timeframe: Timeframe;
  executionMode: ExecutionMode;
  candles: CandleBar[];
  latestTick: LiveTick | null;
  math: MathematicalMetrics | null;
  sizing: RiskSizingPreview | null;
  positions: OpenPosition[];
  pointDigits: number;
  onTimeframeChange: (tf: Timeframe) => void;
}

export function PriceChart({
  instrument,
  timeframe,
  executionMode,
  candles,
  latestTick,
  math,
  sizing,
  positions,
  pointDigits,
  onTimeframeChange,
}: PriceChartProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [barCount, setBarCount] = useState<60 | 90 | 120>(90);
  const [showBands, setShowBands] = useState(true);

  const visibleCandles = useMemo(() => candles.slice(-barCount), [candles, barCount]);

  const overlayMap = useMemo(() => {
    const map = new Map<
      string,
      { kalman: number; ouUpper: number; ouLower: number; ema21: number }
    >();
    if (math?.chartOverlays) {
      for (const pt of math.chartOverlays) {
        map.set(pt.time, pt);
      }
    }
    return map;
  }, [math?.chartOverlays]);

  const bounds = useMemo(() => {
    if (visibleCandles.length === 0) {
      return { min: 0, max: 1, range: 1, maxVol: 1 };
    }
    let min = Infinity;
    let max = -Infinity;
    let maxVol = 1;
    for (const c of visibleCandles) {
      if (c.low < min) min = c.low;
      if (c.high > max) max = c.high;
      if (c.volume > maxVol) maxVol = c.volume;
      if (showBands) {
        const ov = overlayMap.get(c.time);
        if (ov) {
          if (ov.ouLower < min) min = ov.ouLower;
          if (ov.ouUpper > max) max = ov.ouUpper;
        }
      }
    }
    if (sizing && sizing.entryPrice > 0) {
      min = Math.min(min, sizing.stopLossPrice, sizing.takeProfitPrice, sizing.limitPullbackPrice);
      max = Math.max(max, sizing.stopLossPrice, sizing.takeProfitPrice, sizing.limitPullbackPrice);
    }
    for (const p of positions) {
      const op = Number(p.open_price);
      if (Number.isFinite(op) && op > 0) {
        min = Math.min(min, op);
        max = Math.max(max, op);
      }
    }
    const pad = Math.max((max - min) * 0.06, 0.3);
    return { min: min - pad, max: max + pad, range: max - min + pad * 2, maxVol };
  }, [visibleCandles, overlayMap, showBands, sizing, positions]);

  const width = 940;
  const height = 400;
  const padLeft = 12;
  const padRight = 82;
  const padTop = 18;
  const padBottom = 52;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const priceToY = (price: number) =>
    padTop + ((bounds.max - price) / bounds.range) * plotH;

  const yTicks = useMemo(() => {
    const count = 6;
    const arr: number[] = [];
    for (let i = 0; i < count; i++) {
      arr.push(bounds.min + (bounds.range * i) / (count - 1));
    }
    return arr.reverse();
  }, [bounds]);

  const { kalmanPoints, ouUpperPoints, ouLowerPoints, ema21Points } = useMemo(() => {
    const step = plotW / Math.max(1, visibleCandles.length);
    const kPts: string[] = [];
    const uPts: string[] = [];
    const lPts: string[] = [];
    const ePts: string[] = [];

    for (let i = 0; i < visibleCandles.length; i++) {
      const ov = overlayMap.get(visibleCandles[i].time);
      if (!ov) continue;
      const cx = (padLeft + i * step + step / 2).toFixed(1);
      kPts.push(`${cx},${(padTop + ((bounds.max - ov.kalman) / bounds.range) * plotH).toFixed(1)}`);
      uPts.push(`${cx},${(padTop + ((bounds.max - ov.ouUpper) / bounds.range) * plotH).toFixed(1)}`);
      lPts.push(`${cx},${(padTop + ((bounds.max - ov.ouLower) / bounds.range) * plotH).toFixed(1)}`);
      ePts.push(`${cx},${(padTop + ((bounds.max - ov.ema21) / bounds.range) * plotH).toFixed(1)}`);
    }
    return {
      kalmanPoints: kPts.join(' '),
      ouUpperPoints: uPts.join(' '),
      ouLowerPoints: lPts.join(' '),
      ema21Points: ePts.join(' '),
    };
  }, [visibleCandles, overlayMap, bounds, plotW, plotH]);

  const hoveredCandle =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < visibleCandles.length
      ? visibleCandles[hoverIdx]
      : visibleCandles[visibleCandles.length - 1] ?? null;

  const digits = Math.max(2, pointDigits);

  return (
    <section className="border border-slate-800 bg-slate-900/60 rounded-lg overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-3 border-b border-slate-800">
        <div className="flex flex-wrap items-baseline gap-3">
          <h2 className="text-base font-semibold text-slate-100 tracking-tight">
            {instrument}
          </h2>
          {latestTick ? (
            <div className="flex flex-wrap items-center gap-3 text-xs font-mono tabular-nums">
              <span className="text-slate-300">
                Bid <strong className="text-slate-100">{latestTick.bid.toFixed(digits)}</strong>
              </span>
              <span className="text-slate-600" aria-hidden="true">·</span>
              <span className="text-slate-300">
                Ask <strong className="text-slate-100">{latestTick.ask.toFixed(digits)}</strong>
              </span>
              <span className="text-slate-600" aria-hidden="true">·</span>
              <span className="text-amber-400">
                Spread {latestTick.spread.toFixed(digits)} ({latestTick.spreadPoints} pts)
              </span>
            </div>
          ) : (
            <span className="text-xs text-slate-400">Awaiting live Exness tick stream</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowBands((v) => !v)}
            className={`px-2.5 py-1 text-xs font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              showBands
                ? 'border-amber-500/50 bg-amber-500/10 text-amber-300'
                : 'border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200'
            }`}
          >
            Kalman + OU Bands
          </button>

          <div className="flex items-center gap-1 p-1 bg-slate-950 border border-slate-800 rounded-md">
            {([60, 90, 120] as const).map((cnt) => (
              <button
                key={cnt}
                type="button"
                onClick={() => setBarCount(cnt)}
                className={`px-2 py-0.5 text-xs font-mono rounded transition-colors cursor-pointer ${
                  barCount === cnt
                    ? 'bg-slate-800 text-slate-100'
                    : 'text-slate-500 hover:text-slate-200'
                }`}
              >
                {cnt}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-950 border border-slate-800 rounded-md">
            {(['S15', 'M1', 'M5', 'M15'] as Timeframe[]).map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => onTimeframeChange(tf)}
                className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  timeframe === tf
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                {tf}
              </button>
            ))}
          </div>
        </div>
      </div>

      {visibleCandles.length === 0 ? (
        <div className="h-[400px] flex flex-col items-center justify-center px-6 text-center">
          <p className="text-sm font-medium text-slate-300">No real Exness candle data loaded</p>
          <p className="text-xs text-slate-500 mt-1 max-w-md">
            Connect your Exness account to stream live XAU/USD ticks and load historical OHLCV bars directly from your assigned Exness Access Point.
          </p>
        </div>
      ) : (
        <div className="relative p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2 text-xs font-mono tabular-nums text-slate-400">
            {hoveredCandle ? (
              <div className="flex flex-wrap items-center gap-3">
                <span>
                  {new Date(hoveredCandle.time).toLocaleTimeString('en-US', {
                    timeZone: 'Asia/Karachi',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: true,
                  })}{' '}
                  PKT
                </span>
                <span>O {hoveredCandle.open.toFixed(digits)}</span>
                <span>H {hoveredCandle.high.toFixed(digits)}</span>
                <span>L {hoveredCandle.low.toFixed(digits)}</span>
                <span className="text-slate-200">C {hoveredCandle.close.toFixed(digits)}</span>
                <span>Vol {hoveredCandle.volume}</span>
              </div>
            ) : (
              <span />
            )}
            {math && (
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-amber-400">Kalman {math.kalmanPrice.toFixed(digits)}</span>
                <span className="text-sky-400">OU μ {math.ouMean.toFixed(digits)}</span>
                <span className="text-slate-400">
                  ATR14 {math.atr14.toFixed(digits)} · Spike {math.volatilityRatio.toFixed(2)}x
                </span>
              </div>
            )}
          </div>

          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="w-full h-auto select-none"
            onMouseLeave={() => setHoverIdx(null)}
          >
            {yTicks.map((val, i) => {
              const y = priceToY(val);
              return (
                <g key={i}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={width - padRight}
                    y2={y}
                    stroke="rgba(148, 163, 184, 0.09)"
                    strokeWidth={1}
                  />
                  <text
                    x={width - padRight + 8}
                    y={y + 4}
                    fill="#94a3b8"
                    fontSize="11"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {val.toFixed(digits)}
                  </text>
                </g>
              );
            })}

            {showBands && (
              <>
                {ouUpperPoints && (
                  <polyline
                    fill="none"
                    stroke="rgba(56, 189, 248, 0.35)"
                    strokeWidth={1}
                    strokeDasharray="4 4"
                    points={ouUpperPoints}
                  />
                )}
                {ouLowerPoints && (
                  <polyline
                    fill="none"
                    stroke="rgba(56, 189, 248, 0.35)"
                    strokeWidth={1}
                    strokeDasharray="4 4"
                    points={ouLowerPoints}
                  />
                )}
                {ema21Points && (
                  <polyline
                    fill="none"
                    stroke="rgba(168, 85, 247, 0.55)"
                    strokeWidth={1.2}
                    points={ema21Points}
                  />
                )}
                {kalmanPoints && (
                  <polyline
                    fill="none"
                    stroke="rgba(245, 158, 11, 0.85)"
                    strokeWidth={1.6}
                    points={kalmanPoints}
                  />
                )}
              </>
            )}

            {/* Proposed 1% Risk SL / $5.00 TP / Optional Limit Pullback */}
            {sizing && sizing.entryPrice > 0 && (
              <>
                <line
                  x1={padLeft}
                  y1={priceToY(sizing.stopLossPrice)}
                  x2={width - padRight}
                  y2={priceToY(sizing.stopLossPrice)}
                  stroke="rgba(220, 38, 38, 0.55)"
                  strokeWidth={1}
                  strokeDasharray="3 3"
                />
                <text
                  x={padLeft + 6}
                  y={priceToY(sizing.stopLossPrice) - 4}
                  fill="#f87171"
                  fontSize="10"
                  fontFamily="JetBrains Mono, monospace"
                >
                  SL {sizing.stopLossPrice.toFixed(digits)} (-{sizing.actualRiskPercent.toFixed(2)}%)
                </text>
                <line
                  x1={padLeft}
                  y1={priceToY(sizing.takeProfitPrice)}
                  x2={width - padRight}
                  y2={priceToY(sizing.takeProfitPrice)}
                  stroke="rgba(22, 163, 74, 0.6)"
                  strokeWidth={1}
                  strokeDasharray="3 3"
                />
                <text
                  x={padLeft + 6}
                  y={priceToY(sizing.takeProfitPrice) - 4}
                  fill="#4ade80"
                  fontSize="10"
                  fontFamily="JetBrains Mono, monospace"
                >
                  TP {sizing.takeProfitPrice.toFixed(digits)} (+${sizing.expectedProfitUsd.toFixed(2)} cap)
                </text>
                {executionMode === 'limit_pullback' && (
                  <>
                    <line
                      x1={padLeft}
                      y1={priceToY(sizing.limitPullbackPrice)}
                      x2={width - padRight}
                      y2={priceToY(sizing.limitPullbackPrice)}
                      stroke="rgba(56, 189, 248, 0.65)"
                      strokeWidth={1}
                      strokeDasharray="2 3"
                    />
                    <text
                      x={padLeft + 6}
                      y={priceToY(sizing.limitPullbackPrice) - 4}
                      fill="#38bdf8"
                      fontSize="10"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      Limit Pullback {sizing.limitPullbackPrice.toFixed(digits)}
                    </text>
                  </>
                )}
              </>
            )}

            {positions.map((pos) => {
              const openP = Number(pos.open_price);
              if (!Number.isFinite(openP)) return null;
              const y = priceToY(openP);
              const isBuy = pos.direction === 'buy';
              return (
                <g key={pos.position_id}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={width - padRight}
                    y2={y}
                    stroke={isBuy ? '#22c55e' : '#ef4444'}
                    strokeWidth={1.5}
                  />
                  <rect
                    x={width - padRight + 2}
                    y={y - 9}
                    width={76}
                    height={18}
                    rx={3}
                    fill={isBuy ? '#16a34a' : '#dc2626'}
                  />
                  <text
                    x={width - padRight + 6}
                    y={y + 3}
                    fill="#ffffff"
                    fontSize="10"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {openP.toFixed(digits)}
                  </text>
                </g>
              );
            })}

            {visibleCandles.map((c, i) => {
              const step = plotW / visibleCandles.length;
              const cx = padLeft + i * step + step / 2;
              const candleW = Math.max(2, Math.min(8, step * 0.65));
              const isUp = c.close >= c.open;
              const color = isUp ? '#22c55e' : '#ef4444';
              const yHigh = priceToY(c.high);
              const yLow = priceToY(c.low);
              const yOpen = priceToY(c.open);
              const yClose = priceToY(c.close);
              const bodyTop = Math.min(yOpen, yClose);
              const bodyH = Math.max(1.5, Math.abs(yOpen - yClose));

              const volH = (c.volume / Math.max(1, bounds.maxVol)) * 34;
              const volY = height - 16 - volH;

              return (
                <g
                  key={c.time}
                  onMouseEnter={() => setHoverIdx(i)}
                  className="cursor-crosshair"
                >
                  <rect
                    x={padLeft + i * step}
                    y={padTop}
                    width={step}
                    height={plotH}
                    fill={hoverIdx === i ? 'rgba(148,163,184,0.06)' : 'transparent'}
                  />
                  <rect
                    x={cx - candleW / 2}
                    y={volY}
                    width={candleW}
                    height={Math.max(1, volH)}
                    fill={isUp ? 'rgba(34, 197, 94, 0.25)' : 'rgba(239, 68, 68, 0.25)'}
                  />
                  <line x1={cx} y1={yHigh} x2={cx} y2={yLow} stroke={color} strokeWidth={1.2} />
                  <rect
                    x={cx - candleW / 2}
                    y={bodyTop}
                    width={candleW}
                    height={bodyH}
                    fill={color}
                  />
                </g>
              );
            })}

            {(latestTick?.mid ?? visibleCandles[visibleCandles.length - 1]?.close) &&
              (() => {
                const liveP = latestTick?.mid ?? visibleCandles[visibleCandles.length - 1].close;
                const y = priceToY(liveP);
                return (
                  <g>
                    <line
                      x1={padLeft}
                      y1={y}
                      x2={width - padRight}
                      y2={y}
                      stroke="rgba(245, 158, 11, 0.75)"
                      strokeWidth={1}
                    />
                    <rect
                      x={width - padRight + 2}
                      y={y - 9}
                      width={76}
                      height={18}
                      rx={3}
                      fill="#f59e0b"
                    />
                    <text
                      x={width - padRight + 6}
                      y={y + 3}
                      fill="#090d14"
                      fontSize="10"
                      fontWeight="700"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {liveP.toFixed(digits)}
                    </text>
                  </g>
                );
              })()}
          </svg>
        </div>
      )}
    </section>
  );
}
