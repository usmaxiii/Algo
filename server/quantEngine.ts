import { getNySessionStatus } from './sessionUtils.ts';
import type {
  CandleBar,
  ChartOverlayPoint,
  ConfidenceBucket,
  LiveTick,
  MathematicalMetrics,
  NySessionStatus,
  StrategyConfig,
  Timeframe,
  WalkForwardReport,
  WalkForwardTrade,
} from '../shared/types.ts';

const FEATURE_NAMES = [
  'Kalman Velocity / ATR',
  'Kalman Acceleration',
  'OU Stationary Z-Score',
  'Hurst Offset (H - 0.5)',
  'Spread / ATR Friction',
  'Log-Return Momentum Z',
  'Normalized RSI-14',
  'Candle Flow Imbalance',
  'EMA-21 Slope / ATR',
  'Volatility Expansion',
];

export interface ClosedLoopFeedbackItem {
  vector: number[];
  label: 0 | 1;
  returnR: number;
  pnlUsd: number;
}

export interface TrainedQuantContext {
  trainedBarCount: number;
  lastBarTimestampMs: number;
  atr14: number[];
  atr5: number[];
  atr20: number[];
  rsi14: number[];
  ema21: number[];
  kalman: {
    prices: number[];
    velocities: number[];
    accelerations: number[];
    innovationZ: number[];
  };
  mtfBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  m5KalmanSlope: number;
  m15TrendZ: number;
  model: QuantEnsembleModel;
  chartOverlays: ChartOverlayPoint[];
  closedLoopFeedbackCount: number;
  closedLoopWinRate: number;
}

function sigmoid(z: number): number {
  const clamped = Math.max(-20, Math.min(20, z));
  return 1 / (1 + Math.exp(-clamped));
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function computeEmaSeries(values: number[], period: number): number[] {
  const n = values.length;
  const ema = new Array<number>(n).fill(0);
  if (n === 0) return ema;
  const k = 2 / (period + 1);
  ema[0] = values[0];
  for (let i = 1; i < n; i++) {
    ema[i] = values[i] * k + ema[i - 1] * (1 - k);
  }
  return ema;
}

function computeAtrSeries(candles: CandleBar[], period: number): number[] {
  const n = candles.length;
  const atr = new Array<number>(n).fill(0);
  if (n === 0) return atr;

  const tr = new Array<number>(n).fill(0);
  tr[0] = candles[0].high - candles[0].low;
  for (let i = 1; i < n; i++) {
    const hl = candles[i].high - candles[i].low;
    const hc = Math.abs(candles[i].high - candles[i - 1].close);
    const lc = Math.abs(candles[i].low - candles[i - 1].close);
    tr[i] = Math.max(hl, hc, lc);
  }

  let sum = 0;
  for (let i = 0; i < Math.min(period, n); i++) {
    sum += tr[i];
    atr[i] = sum / (i + 1);
  }
  for (let i = period; i < n; i++) {
    atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
  }
  return atr;
}

function computeRsiSeries(closes: number[], period = 14): number[] {
  const n = closes.length;
  const rsi = new Array<number>(n).fill(50);
  if (n <= period) return rsi;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  rsi[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < n; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    rsi[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return rsi;
}

function computeKalmanSeries(closes: number[], atr14: number[]): {
  prices: number[];
  velocities: number[];
  accelerations: number[];
  innovationZ: number[];
} {
  const n = closes.length;
  const prices = new Array<number>(n).fill(0);
  const velocities = new Array<number>(n).fill(0);
  const accelerations = new Array<number>(n).fill(0);
  const innovationZ = new Array<number>(n).fill(0);
  if (n === 0) return { prices, velocities, accelerations, innovationZ };

  let x0 = closes[0];
  let x1 = 0;
  let p00 = 1.0;
  let p01 = 0.0;
  let p10 = 0.0;
  let p11 = 1.0;
  const lambda = 0.85;

  for (let i = 0; i < n; i++) {
    const scale = Math.max(atr14[i] || 0.5, 0.05);
    const q00 = 0.08 * scale * scale;
    const q11 = 0.04 * scale * scale;
    const r = 0.35 * scale * scale;

    const xPred0 = x0 + x1;
    const xPred1 = lambda * x1;

    const fp00 = p00 + p10;
    const fp01 = p01 + p11;
    const fp10 = lambda * p10;
    const fp11 = lambda * p11;

    const pPred00 = fp00 + fp01 + q00;
    const pPred01 = fp01 * lambda;
    const pPred10 = fp10 + fp11;
    const pPred11 = fp11 * lambda + q11;

    const y = closes[i] - xPred0;
    const S = pPred00 + r;
    const k0 = pPred00 / S;
    const k1 = pPred10 / S;

    const prevVel = x1;
    x0 = xPred0 + k0 * y;
    x1 = xPred1 + k1 * y;

    p00 = (1 - k0) * pPred00;
    p01 = (1 - k0) * pPred01;
    p10 = pPred10 - k1 * pPred00;
    p11 = pPred11 - k1 * pPred01;

    prices[i] = x0;
    velocities[i] = x1;
    accelerations[i] = x1 - prevVel;
    innovationZ[i] = S > 0 ? y / Math.sqrt(S) : 0;
  }

  return { prices, velocities, accelerations, innovationZ };
}

function computeOrnsteinUhlenbeck(windowCloses: number[]): {
  mean: number;
  theta: number;
  halfLifeBars: number;
  sigmaEq: number;
  zScore: number;
} {
  const m = windowCloses.length;
  if (m < 12) {
    const last = windowCloses[m - 1] ?? 0;
    return { mean: last, theta: 0.05, halfLifeBars: 14, sigmaEq: 1, zScore: 0 };
  }

  const n = m - 1;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;

  for (let i = 0; i < n; i++) {
    const x = windowCloses[i];
    const y = windowCloses[i + 1] - windowCloses[i];
    sumX += x;
    sumY += y;
    sumXX += x * x;
    sumXY += x * y;
  }

  const denom = n * sumXX - sumX * sumX;
  let beta = denom !== 0 ? (n * sumXY - sumX * sumY) / denom : -0.05;
  beta = clamp(beta, -0.85, -0.005);
  const alpha = (sumY - beta * sumX) / n;

  const phi = clamp(1 + beta, 0.05, 0.995);
  const theta = -Math.log(phi);
  const halfLifeBars = Math.log(2) / theta;
  const mu = -alpha / beta;

  let sse = 0;
  for (let i = 0; i < n; i++) {
    const x = windowCloses[i];
    const y = windowCloses[i + 1] - windowCloses[i];
    const err = y - (alpha + beta * x);
    sse += err * err;
  }
  const sigmaEps = Math.sqrt(sse / Math.max(1, n - 2));
  const sigmaEq = Math.max(1e-6, sigmaEps / Math.sqrt(Math.max(1e-8, 1 - phi * phi)));
  const current = windowCloses[m - 1];
  const zScore = clamp((current - mu) / sigmaEq, -5, 5);

  return { mean: mu, theta, halfLifeBars, sigmaEq, zScore };
}

function computeHurstExponent(closes: number[]): number {
  const n = closes.length;
  if (n < 36) return 0.5;

  const returns: number[] = [];
  for (let i = 1; i < n; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) {
      returns.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  if (returns.length < 32) return 0.5;

  const scales = [8, 12, 16, 24, 32].filter((s) => s <= returns.length);
  if (scales.length < 2) return 0.5;

  const logN: number[] = [];
  const logRS: number[] = [];

  for (const size of scales) {
    const chunks = Math.floor(returns.length / size);
    let rsSum = 0;
    let validChunks = 0;

    for (let c = 0; c < chunks; c++) {
      const slice = returns.slice(c * size, (c + 1) * size);
      const mean = slice.reduce((acc, v) => acc + v, 0) / size;

      let cum = 0;
      let minCum = 0;
      let maxCum = 0;
      let sqDiff = 0;

      for (let j = 0; j < size; j++) {
        const dev = slice[j] - mean;
        cum += dev;
        if (cum < minCum) minCum = cum;
        if (cum > maxCum) maxCum = cum;
        sqDiff += dev * dev;
      }

      const range = maxCum - minCum;
      const std = Math.sqrt(sqDiff / size);
      if (std > 1e-10 && range > 0) {
        rsSum += range / std;
        validChunks++;
      }
    }

    if (validChunks > 0) {
      logN.push(Math.log(size));
      logRS.push(Math.log(rsSum / validChunks));
    }
  }

  if (logN.length < 2) return 0.5;
  const k = logN.length;
  const meanX = logN.reduce((a, b) => a + b, 0) / k;
  const meanY = logRS.reduce((a, b) => a + b, 0) / k;
  let num = 0;
  let den = 0;
  for (let i = 0; i < k; i++) {
    num += (logN[i] - meanX) * (logRS[i] - meanY);
    den += (logN[i] - meanX) * (logN[i] - meanX);
  }
  if (den <= 1e-12) return 0.5;
  return clamp(num / den, 0.1, 0.9);
}

interface BarFeatures {
  vector: number[];
  kalmanPrice: number;
  kalmanVelocity: number;
  kalmanAcceleration: number;
  kalmanInnovationZ: number;
  ouMean: number;
  ouTheta: number;
  ouHalfLifeBars: number;
  ouSigmaEq: number;
  ouZScore: number;
  hurstExponent: number;
  regime: 'TRENDING' | 'MEAN_REVERTING' | 'RANDOM_WALK';
  atr14: number;
  atr5: number;
  volatilityRatio: number;
  rsi14: number;
  logMomentumZ: number;
  spreadAtrRatio: number;
}

export function extractLatestFeatureVector(
  candles: CandleBar[],
  liveSpread?: number,
): number[] | null {
  if (candles.length < 40) return null;
  const closes = candles.map((c) => c.close);
  const atr14 = computeAtrSeries(candles, 14);
  const atr5 = computeAtrSeries(candles, 5);
  const atr20 = computeAtrSeries(candles, 20);
  const rsi14 = computeRsiSeries(closes, 14);
  const ema21 = computeEmaSeries(closes, 21);
  const kalman = computeKalmanSeries(closes, atr14);
  return extractBarFeaturesAt(
    candles,
    candles.length - 1,
    atr14,
    atr5,
    atr20,
    rsi14,
    ema21,
    kalman,
    liveSpread,
  ).vector;
}

function extractBarFeaturesAt(
  candles: CandleBar[],
  idx: number,
  atr14: number[],
  atr5: number[],
  atr20: number[],
  rsi14: number[],
  ema21: number[],
  kalman: { prices: number[]; velocities: number[]; accelerations: number[]; innovationZ: number[] },
  liveSpread?: number,
  livePriceOverride?: number,
): BarFeatures {
  const closes = candles.slice(Math.max(0, idx - 44), idx + 1).map((c) => c.close);
  if (livePriceOverride !== undefined && closes.length > 0) {
    closes[closes.length - 1] = livePriceOverride;
  }
  const ou = computeOrnsteinUhlenbeck(closes);
  const hurst = computeHurstExponent(closes);

  const curAtr14 = Math.max(atr14[idx] || 0.5, 0.05);
  const curAtr5 = Math.max(atr5[idx] || 0.5, 0.05);
  const curAtr20 = Math.max(atr20[idx] || 0.5, 0.05);
  const volRatio = curAtr5 / curAtr20 - 1;

  const refClose = livePriceOverride ?? candles[idx].close;
  const prevClose3 = candles[Math.max(0, idx - 3)].close;
  const logRet3 = prevClose3 > 0 ? Math.log(refClose / prevClose3) : 0;
  const logMomentumZ = clamp((logRet3 * refClose) / curAtr14, -4, 4);

  const barSpread =
    liveSpread !== undefined && idx === candles.length - 1
      ? liveSpread
      : candles[idx].askClose !== undefined && candles[idx].bidClose !== undefined
        ? Math.max(0, candles[idx].askClose! - candles[idx].bidClose!)
        : 0.25;

  const spreadAtrRatio = barSpread / curAtr14;
  const kalmanVelNorm = clamp(kalman.velocities[idx] / curAtr14, -3, 3);
  const kalmanAccelNorm = clamp(kalman.accelerations[idx] / curAtr14, -3, 3);
  const rsiNorm = (rsi14[idx] - 50) / 50;
  const hurstOffset = hurst - 0.5;

  const bar = candles[idx];
  const highEff = livePriceOverride !== undefined ? Math.max(bar.high, livePriceOverride) : bar.high;
  const lowEff = livePriceOverride !== undefined ? Math.min(bar.low, livePriceOverride) : bar.low;
  const barRange = Math.max(1e-6, highEff - lowEff);
  const candleImbalance = clamp((2 * (refClose - lowEff)) / barRange - 1, -1, 1);
  const prevEma = ema21[Math.max(0, idx - 3)];
  const emaSlope = clamp((ema21[idx] - prevEma) / curAtr14, -3, 3);

  const regime: 'TRENDING' | 'MEAN_REVERTING' | 'RANDOM_WALK' =
    hurst > 0.54 ? 'TRENDING' : hurst < 0.46 ? 'MEAN_REVERTING' : 'RANDOM_WALK';

  const vector = [
    kalmanVelNorm,
    kalmanAccelNorm,
    clamp(ou.zScore / 2.5, -2.5, 2.5),
    hurstOffset * 4,
    -clamp(spreadAtrRatio, 0, 1.5),
    logMomentumZ,
    rsiNorm,
    candleImbalance,
    emaSlope,
    clamp(volRatio, -1.5, 1.5),
  ];

  return {
    vector,
    kalmanPrice: kalman.prices[idx],
    kalmanVelocity: kalman.velocities[idx],
    kalmanAcceleration: kalman.accelerations[idx],
    kalmanInnovationZ: kalman.innovationZ[idx],
    ouMean: ou.mean,
    ouTheta: ou.theta,
    ouHalfLifeBars: ou.halfLifeBars,
    ouSigmaEq: ou.sigmaEq,
    ouZScore: ou.zScore,
    hurstExponent: hurst,
    regime,
    atr14: curAtr14,
    atr5: curAtr5,
    volatilityRatio: curAtr5 / curAtr20,
    rsi14: rsi14[idx],
    logMomentumZ,
    spreadAtrRatio,
  };
}

function tripleBarrierOutcome(
  candles: CandleBar[],
  entryIdx: number,
  atr: number,
  slMult: number,
  tpMult: number,
  enableBreakEven: boolean,
  horizon = 12,
): { label: 0 | 1; returnR: number } | null {
  if (entryIdx + horizon >= candles.length) return null;
  const entry = candles[entryIdx].close;
  const slDist = atr * slMult;
  const tpDist = atr * tpMult;
  const tp = entry + tpDist;
  let sl = entry - slDist;
  let beMoved = false;

  for (let k = entryIdx + 1; k <= entryIdx + horizon; k++) {
    const bar = candles[k];
    if (bar.low <= sl && bar.high >= tp) return null;
    if (bar.low <= sl) {
      return beMoved ? { label: 1, returnR: 0.05 } : { label: 0, returnR: -1.0 };
    }
    if (bar.high >= tp) {
      return { label: 1, returnR: tpDist / Math.max(1e-6, slDist) };
    }
    if (enableBreakEven && !beMoved && bar.high >= entry + 0.65 * slDist) {
      sl = entry + 0.05 * slDist;
      beMoved = true;
    }
  }
  const finalRet = (candles[entryIdx + horizon].close - entry) / Math.max(1e-6, slDist);
  return { label: finalRet > 0 ? 1 : 0, returnR: clamp(finalRet, -1.5, 2.5) };
}

class QuantEnsembleModel {
  weights: number[];
  bias = 0;

  posCount = 1;
  negCount = 1;
  posMean: number[];
  negMean: number[];
  posM2: number[];
  negM2: number[];

  ridgeWeights: number[];
  ridgeBias = 0;

  samplesTrained = 0;
  correctCount = 0;
  highConfCount = 0;
  highConfCorrect = 0;

  constructor(dim: number) {
    this.weights = new Array<number>(dim).fill(0);
    this.posMean = new Array<number>(dim).fill(0);
    this.negMean = new Array<number>(dim).fill(0);
    this.posM2 = new Array<number>(dim).fill(1);
    this.negM2 = new Array<number>(dim).fill(1);
    this.ridgeWeights = new Array<number>(dim).fill(0);
  }

  predictSgd(features: number[]): number {
    let z = this.bias;
    for (let i = 0; i < this.weights.length; i++) {
      z += this.weights[i] * (features[i] ?? 0);
    }
    return sigmoid(z);
  }

  predictGaussian(features: number[]): number {
    let logOdds = Math.log((this.posCount + 1) / (this.negCount + 1));
    for (let i = 0; i < features.length; i++) {
      const x = features[i] ?? 0;
      const vPos = Math.max(0.15, this.posM2[i] / Math.max(1, this.posCount));
      const vNeg = Math.max(0.15, this.negM2[i] / Math.max(1, this.negCount));
      const dPos = (x - this.posMean[i]) ** 2 / vPos + Math.log(vPos);
      const dNeg = (x - this.negMean[i]) ** 2 / vNeg + Math.log(vNeg);
      logOdds += 0.35 * (dNeg - dPos);
    }
    return sigmoid(clamp(logOdds, -8, 8));
  }

  predictRidgeR(features: number[]): number {
    let r = this.ridgeBias;
    for (let i = 0; i < this.ridgeWeights.length; i++) {
      r += this.ridgeWeights[i] * (features[i] ?? 0);
    }
    return clamp(r, -2.0, 2.5);
  }

  predictEnsemble(features: number[], highConfThreshold: number): {
    probSgd: number;
    probGauss: number;
    probEnsembleUp: number;
    ridgeExpectedR: number;
    ensembleAgreementUp: boolean;
    ensembleAgreementDown: boolean;
  } {
    const probSgd = this.predictSgd(features);
    const probGauss = this.predictGaussian(features);
    const probEnsembleUp = 0.55 * probSgd + 0.45 * probGauss;
    const ridgeExpectedR = this.predictRidgeR(features);

    const ensembleAgreementUp =
      probSgd >= Math.max(0.55, highConfThreshold - 0.05) &&
      probGauss >= 0.54 &&
      ridgeExpectedR > 0.06;
    const ensembleAgreementDown =
      1 - probSgd >= Math.max(0.55, highConfThreshold - 0.05) &&
      1 - probGauss >= 0.54 &&
      ridgeExpectedR < -0.06;

    return {
      probSgd,
      probGauss,
      probEnsembleUp,
      ridgeExpectedR,
      ensembleAgreementUp,
      ensembleAgreementDown,
    };
  }

  update(
    features: number[],
    label: 0 | 1,
    realizedR: number,
    lr: number,
    l2: number,
    highConfThreshold: number,
  ): void {
    const { probEnsembleUp } = this.predictEnsemble(features, highConfThreshold);
    const predDir = probEnsembleUp >= 0.5 ? 1 : 0;
    if (predDir === label) this.correctCount++;
    this.samplesTrained++;

    const conf = Math.max(probEnsembleUp, 1 - probEnsembleUp);
    if (conf >= highConfThreshold) {
      this.highConfCount++;
      if (predDir === label) this.highConfCorrect++;
    }

    const predSgd = this.predictSgd(features);
    const errSgd = predSgd - label;
    for (let i = 0; i < this.weights.length; i++) {
      const grad = errSgd * (features[i] ?? 0) + l2 * this.weights[i];
      this.weights[i] = clamp(this.weights[i] - lr * grad, -4, 4);
    }
    this.bias = clamp(this.bias - lr * errSgd, -3, 3);

    if (label === 1) {
      this.posCount++;
      for (let i = 0; i < features.length; i++) {
        const x = features[i] ?? 0;
        const delta = x - this.posMean[i];
        this.posMean[i] += delta / this.posCount;
        this.posM2[i] += delta * (x - this.posMean[i]);
      }
    } else {
      this.negCount++;
      for (let i = 0; i < features.length; i++) {
        const x = features[i] ?? 0;
        const delta = x - this.negMean[i];
        this.negMean[i] += delta / this.negCount;
        this.negM2[i] += delta * (x - this.negMean[i]);
      }
    }

    const predR = this.predictRidgeR(features);
    const errR = predR - realizedR;
    const ridgeLr = lr * 0.5;
    for (let i = 0; i < this.ridgeWeights.length; i++) {
      const grad = errR * (features[i] ?? 0) + l2 * this.ridgeWeights[i];
      this.ridgeWeights[i] = clamp(this.ridgeWeights[i] - ridgeLr * grad, -3, 3);
    }
    this.ridgeBias = clamp(this.ridgeBias - ridgeLr * errR, -2, 2);
  }

  get accuracy(): number {
    return this.samplesTrained > 0 ? (this.correctCount / this.samplesTrained) * 100 : 0;
  }

  get highConfAccuracy(): number {
    return this.highConfCount > 0 ? (this.highConfCorrect / this.highConfCount) * 100 : 0;
  }
}

function evaluateHigherTimeframeContext(
  m5Candles: CandleBar[],
  m15Candles: CandleBar[],
): {
  mtfBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  m5KalmanSlope: number;
  m15TrendZ: number;
} {
  let m5Slope = 0;
  if (m5Candles.length >= 25) {
    const closes = m5Candles.map((c) => c.close);
    const atr = computeAtrSeries(m5Candles, 14);
    const kal = computeKalmanSeries(closes, atr);
    const last = closes.length - 1;
    m5Slope = kal.velocities[last] / Math.max(0.05, atr[last]);
  }

  let m15Z = 0;
  if (m15Candles.length >= 30) {
    const closes = m15Candles.map((c) => c.close);
    const atr = computeAtrSeries(m15Candles, 14);
    const ema21 = computeEmaSeries(closes, 21);
    const ema50 = computeEmaSeries(closes, 50);
    const last = closes.length - 1;
    m15Z = (ema21[last] - ema50[last]) / Math.max(0.05, atr[last]);
  }

  let mtfBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  if (m5Slope > 0.04 && m15Z >= -0.15) mtfBias = 'BULLISH';
  else if (m5Slope < -0.04 && m15Z <= 0.15) mtfBias = 'BEARISH';

  return { mtfBias, m5KalmanSlope: m5Slope, m15TrendZ: m15Z };
}

export function trainQuantContext(params: {
  candles: CandleBar[];
  m5Candles?: CandleBar[];
  m15Candles?: CandleBar[];
  config: StrategyConfig;
  closedLoopOutcomes?: ClosedLoopFeedbackItem[];
}): TrainedQuantContext | null {
  const { candles, m5Candles = [], m15Candles = [], config, closedLoopOutcomes = [] } = params;
  if (candles.length < 40) return null;

  const closes = candles.map((c) => c.close);
  const atr14 = computeAtrSeries(candles, 14);
  const atr5 = computeAtrSeries(candles, 5);
  const atr20 = computeAtrSeries(candles, 20);
  const rsi14 = computeRsiSeries(closes, 14);
  const ema21 = computeEmaSeries(closes, 21);
  const kalman = computeKalmanSeries(closes, atr14);

  const model = new QuantEnsembleModel(FEATURE_NAMES.length);
  const startIdx = 35;
  const horizon = 12;
  const overlays: ChartOverlayPoint[] = [];

  for (let i = startIdx; i < candles.length - horizon; i++) {
    const feat = extractBarFeaturesAt(candles, i, atr14, atr5, atr20, rsi14, ema21, kalman);
    const outcome = tripleBarrierOutcome(
      candles,
      i,
      feat.atr14,
      config.slAtrMultiplier,
      config.tpAtrMultiplier,
      config.enableBreakEvenLock,
      horizon,
    );
    if (outcome !== null) {
      model.update(
        feat.vector,
        outcome.label,
        outcome.returnR,
        config.learningRate,
        config.l2Regularization,
        config.probabilityThreshold,
      );
    }
  }

  // Closed-loop online SGD reinforcement from live Exness realized deals
  let feedbackWins = 0;
  for (const item of closedLoopOutcomes) {
    if (item.pnlUsd >= 0) feedbackWins++;
    if (item.vector.length === FEATURE_NAMES.length) {
      model.update(
        item.vector,
        item.label,
        item.returnR,
        config.learningRate * 1.5,
        config.l2Regularization,
        config.probabilityThreshold,
      );
    }
  }

  const overlayStart = Math.max(35, candles.length - 120);
  for (let i = overlayStart; i < candles.length; i++) {
    const slice = closes.slice(Math.max(0, i - 44), i + 1);
    const ou = computeOrnsteinUhlenbeck(slice);
    overlays.push({
      time: candles[i].time,
      kalman: kalman.prices[i],
      ouUpper: ou.mean + 2 * ou.sigmaEq,
      ouLower: ou.mean - 2 * ou.sigmaEq,
      ema21: ema21[i],
    });
  }

  const { mtfBias, m5KalmanSlope, m15TrendZ } = evaluateHigherTimeframeContext(
    m5Candles,
    m15Candles,
  );

  return {
    trainedBarCount: candles.length,
    lastBarTimestampMs: candles[candles.length - 1].timestampMs,
    atr14,
    atr5,
    atr20,
    rsi14,
    ema21,
    kalman,
    mtfBias,
    m5KalmanSlope,
    m15TrendZ,
    model,
    chartOverlays: overlays,
    closedLoopFeedbackCount: closedLoopOutcomes.length,
    closedLoopWinRate:
      closedLoopOutcomes.length > 0 ? (feedbackWins / closedLoopOutcomes.length) * 100 : 0,
  };
}

export function evaluateFastTickState(
  ctx: TrainedQuantContext,
  params: {
    candles: CandleBar[];
    recentTicks: LiveTick[];
    latestTick: LiveTick | null;
    ticksPer5Sec?: number;
    config: StrategyConfig;
    contractSize: number;
    hmrActive: boolean;
    nySession: NySessionStatus;
  },
): MathematicalMetrics {
  const { candles, recentTicks, latestTick, config, contractSize, hmrActive, nySession } = params;
  const lastIdx = candles.length - 1;
  const liveSpread = latestTick ? latestTick.spread : undefined;
  const currentPrice = latestTick ? latestTick.mid : candles[lastIdx].close;

  const currentFeat = extractBarFeaturesAt(
    candles,
    lastIdx,
    ctx.atr14,
    ctx.atr5,
    ctx.atr20,
    ctx.rsi14,
    ctx.ema21,
    ctx.kalman,
    liveSpread,
    latestTick ? latestTick.mid : undefined,
  );

  const ens = ctx.model.predictEnsemble(currentFeat.vector, config.probabilityThreshold);
  const probUp = ens.probEnsembleUp;
  const probDown = 1 - probUp;
  const directionalConfidence = Math.max(probUp, probDown);
  const candidateSide: 'BUY' | 'SELL' = probUp >= probDown ? 'BUY' : 'SELL';

  // Account for $5.00 profit cap at targetLots in Expectancy R calculation
  const lotsRef = Math.max(0.01, config.targetLots || 0.05);
  const profitCapDist = config.maxProfitTargetUsd / (lotsRef * Math.max(1, contractSize));
  const slDist = Math.max(0.05, currentFeat.atr14 * config.slAtrMultiplier);
  const tpDist = Math.min(currentFeat.atr14 * config.tpAtrMultiplier, profitCapDist);
  const rewardRatio = tpDist / slDist;
  const expectedValueR = directionalConfidence * rewardRatio - (1 - directionalConfidence);

  let upTicks = 0;
  let downTicks = 0;
  const nowMs = latestTick?.receivedAtMs ?? Date.now();
  let computedTicks5s = 0;
  for (const t of recentTicks) {
    if (t.direction === 'up') upTicks++;
    else if (t.direction === 'down') downTicks++;
    if (nowMs - t.receivedAtMs <= 5000) computedTicks5s++;
  }
  const tickImbalance =
    upTicks + downTicks > 0 ? (upTicks - downTicks) / (upTicks + downTicks) : 0;
  const ticksPer5Sec = params.ticksPer5Sec ?? computedTicks5s;

  const nySessionGate = !config.nySessionOnly || nySession.isOpen;
  const probabilityGate = directionalConfidence >= config.probabilityThreshold;
  const ensembleAgreementGate =
    candidateSide === 'BUY' ? ens.ensembleAgreementUp : ens.ensembleAgreementDown;
  const mtfConsensusGate =
    !config.requireMtfAlignment ||
    ctx.mtfBias === 'NEUTRAL' ||
    (candidateSide === 'BUY' && ctx.mtfBias === 'BULLISH') ||
    (candidateSide === 'SELL' && ctx.mtfBias === 'BEARISH');
  const volatilitySpikeGate = currentFeat.volatilityRatio <= config.maxVolatilitySpikeRatio;
  const tickVelocityGate = ticksPer5Sec >= config.minTicksPer5Sec;
  const spreadGate = currentFeat.spreadAtrRatio <= config.maxSpreadAtrRatio;
  const expectancyGate = expectedValueR > 0.12;
  const hmrGate = !hmrActive;

  let regimeGate = false;
  let rationale = '';
  if (currentFeat.regime === 'TRENDING') {
    const velAligned =
      candidateSide === 'BUY' ? currentFeat.kalmanVelocity > 0 : currentFeat.kalmanVelocity < 0;
    const momAligned =
      candidateSide === 'BUY' ? currentFeat.logMomentumZ > 0 : currentFeat.logMomentumZ < 0;
    regimeGate = velAligned && momAligned;
    rationale = regimeGate
      ? `Hurst ${currentFeat.hurstExponent.toFixed(2)} trend + Kalman velocity & 3-model ensemble confirmed (${nySession.pktWindowLabel}).`
      : `Trending regime (H=${currentFeat.hurstExponent.toFixed(2)}), awaiting Kalman velocity + momentum alignment.`;
  } else if (currentFeat.regime === 'MEAN_REVERTING') {
    const reversionAligned =
      candidateSide === 'BUY' ? currentFeat.ouZScore < -1.35 : currentFeat.ouZScore > 1.35;
    regimeGate = reversionAligned;
    rationale = regimeGate
      ? `OU stationary Z=${currentFeat.ouZScore.toFixed(2)} reverting toward $${currentFeat.ouMean.toFixed(2)} (half-life ${currentFeat.ouHalfLifeBars.toFixed(1)} bars).`
      : `Mean-reverting regime (H=${currentFeat.hurstExponent.toFixed(2)}), OU Z=${currentFeat.ouZScore.toFixed(2)} inside neutral zone.`;
  } else {
    regimeGate = false;
    rationale = `Hurst ${currentFeat.hurstExponent.toFixed(2)} shows random-walk noise; skipping low-edge chop.`;
  }

  const gatesList = [
    nySessionGate,
    probabilityGate,
    ensembleAgreementGate,
    mtfConsensusGate,
    regimeGate,
    volatilitySpikeGate,
    tickVelocityGate,
    spreadGate,
    expectancyGate,
    hmrGate,
  ];
  const gatesPassedCount = gatesList.filter(Boolean).length;
  const gatesTotalCount = gatesList.length;
  const gateAgreementPercent = (gatesPassedCount / gatesTotalCount) * 100;
  const minAgreePct = Math.min(100, Math.max(50, config.minGateAgreementPercent ?? 70));

  let signal: 'BUY' | 'SELL' | 'HOLD' = 'HOLD';
  const hardSafetyPass = nySessionGate && hmrGate && spreadGate && volatilitySpikeGate;
  if (hardSafetyPass && directionalConfidence >= 0.55 && gateAgreementPercent >= minAgreePct) {
    signal = candidateSide;
    if (gatesPassedCount < gatesTotalCount) {
      rationale = `${gatesPassedCount}/${gatesTotalCount} gates (${gateAgreementPercent.toFixed(0)}%) agree >= ${minAgreePct.toFixed(0)}% threshold · ${candidateSide} triggered (Conf ${(directionalConfidence * 100).toFixed(1)}%).`;
    }
  } else if (!nySessionGate) {
    rationale = `Outside New York trading window (${nySession.pktWindowLabel}); entries locked until NY open (${nySession.pktNowFormatted}).`;
  } else if (!hmrGate) {
    rationale = 'High Margin Requirement (HMR) period active; entries paused.';
  } else if (!volatilitySpikeGate) {
    rationale = `Volatility spike guard triggered: ATR5/ATR20 ratio ${currentFeat.volatilityRatio.toFixed(2)}x exceeds ${config.maxVolatilitySpikeRatio.toFixed(2)}x limit.`;
  } else if (!spreadGate) {
    rationale = `Real Exness spread (${(currentFeat.spreadAtrRatio * 100).toFixed(1)}% of ATR) exceeds ${(config.maxSpreadAtrRatio * 100).toFixed(0)}% cap.`;
  } else if (gateAgreementPercent < minAgreePct) {
    rationale = `${gatesPassedCount}/${gatesTotalCount} gates (${gateAgreementPercent.toFixed(0)}%) agree — awaiting ${minAgreePct.toFixed(0)}% consensus (${Math.ceil((minAgreePct / 100) * gatesTotalCount)}/${gatesTotalCount} gates).`;
  } else if (directionalConfidence < 0.55) {
    rationale = `Ensemble directional bias ${(directionalConfidence * 100).toFixed(1)}% too neutral (<55%).`;
  }

  return {
    timestamp: latestTick?.timestamp ?? candles[lastIdx].time,
    currentPrice,
    kalmanPrice: currentFeat.kalmanPrice,
    kalmanVelocity: currentFeat.kalmanVelocity,
    kalmanAcceleration: currentFeat.kalmanAcceleration,
    kalmanInnovationZ: currentFeat.kalmanInnovationZ,
    ouMean: currentFeat.ouMean,
    ouTheta: currentFeat.ouTheta,
    ouHalfLifeBars: currentFeat.ouHalfLifeBars,
    ouZScore: currentFeat.ouZScore,
    hurstExponent: currentFeat.hurstExponent,
    regime: currentFeat.regime,
    mtfBias: ctx.mtfBias,
    m5KalmanSlope: ctx.m5KalmanSlope,
    m15TrendZ: ctx.m15TrendZ,
    tickImbalance,
    ticksPer5Sec,
    atr14: currentFeat.atr14,
    atr5: currentFeat.atr5,
    volatilityRatio: currentFeat.volatilityRatio,
    rsi14: currentFeat.rsi14,
    logMomentumZ: currentFeat.logMomentumZ,
    spreadAtrRatio: currentFeat.spreadAtrRatio,
    modelProbabilityUp: probUp,
    modelProbabilityDown: probDown,
    gaussianLikelihoodUp: ens.probGauss,
    ridgeExpectedR: ens.ridgeExpectedR,
    ensembleConfidence: directionalConfidence,
    directionalConfidence,
    expectedValueR,
    gateAgreementPercent,
    gatesPassedCount,
    gatesTotalCount,
    signal,
    signalRationale: rationale,
    gateChecks: {
      nySessionGate,
      probabilityGate,
      ensembleAgreementGate,
      mtfConsensusGate,
      regimeGate,
      volatilitySpikeGate,
      tickVelocityGate,
      spreadGate,
      expectancyGate,
      hmrGate,
    },
    onlineModelWeights: ctx.model.weights,
    onlineSamplesTrained: ctx.model.samplesTrained,
    onlineTrainingAccuracy: ctx.model.accuracy,
    highConfidenceAccuracy: ctx.model.highConfAccuracy,
    highConfidenceSamples: ctx.model.highConfCount,
    closedLoopFeedbackCount: ctx.closedLoopFeedbackCount,
    closedLoopWinRate: ctx.closedLoopWinRate,
    featureNames: FEATURE_NAMES,
    chartOverlays: ctx.chartOverlays,
  };
}

export function evaluateQuantMarketState(params: {
  candles: CandleBar[];
  m5Candles?: CandleBar[];
  m15Candles?: CandleBar[];
  recentTicks?: LiveTick[];
  latestTick: LiveTick | null;
  ticksPer5Sec?: number;
  config: StrategyConfig;
  contractSize?: number;
  hmrActive: boolean;
  nySession?: NySessionStatus;
  closedLoopOutcomes?: ClosedLoopFeedbackItem[];
}): MathematicalMetrics | null {
  const ctx = trainQuantContext({
    candles: params.candles,
    m5Candles: params.m5Candles,
    m15Candles: params.m15Candles,
    config: params.config,
    closedLoopOutcomes: params.closedLoopOutcomes,
  });
  if (!ctx) return null;

  return evaluateFastTickState(ctx, {
    candles: params.candles,
    recentTicks: params.recentTicks ?? [],
    latestTick: params.latestTick,
    ticksPer5Sec: params.ticksPer5Sec,
    config: params.config,
    contractSize: params.contractSize ?? 100,
    hmrActive: params.hmrActive,
    nySession: params.nySession ?? getNySessionStatus(),
  });
}

export function runWalkForwardBacktest(params: {
  candles: CandleBar[];
  config: StrategyConfig;
  initialEquity: number;
  contractSize: number;
  instrument: string;
  timeframe: Timeframe;
}): WalkForwardReport {
  const { candles, config, initialEquity, contractSize, instrument, timeframe } = params;
  if (candles.length < 80) {
    throw new Error('At least 80 real historical Exness candles are required for walk-forward verification.');
  }

  const closes = candles.map((c) => c.close);
  const atr14 = computeAtrSeries(candles, 14);
  const atr5 = computeAtrSeries(candles, 5);
  const atr20 = computeAtrSeries(candles, 20);
  const rsi14 = computeRsiSeries(closes, 14);
  const ema21 = computeEmaSeries(closes, 21);
  const kalman = computeKalmanSeries(closes, atr14);

  const model = new QuantEnsembleModel(FEATURE_NAMES.length);
  const riskPct = Math.min(1.0, Math.max(0.05, config.riskPercent));
  const horizon = 12;
  const warmupEnd = Math.min(120, Math.floor(candles.length * 0.3));

  for (let i = 35; i < warmupEnd - horizon; i++) {
    const feat = extractBarFeaturesAt(candles, i, atr14, atr5, atr20, rsi14, ema21, kalman);
    const out = tripleBarrierOutcome(
      candles,
      i,
      feat.atr14,
      config.slAtrMultiplier,
      config.tpAtrMultiplier,
      config.enableBreakEvenLock,
      horizon,
    );
    if (out !== null) {
      model.update(
        feat.vector,
        out.label,
        out.returnR,
        config.learningRate,
        config.l2Regularization,
        config.probabilityThreshold,
      );
    }
  }

  let equity = initialEquity;
  let peakEquity = initialEquity;
  let maxDd = 0;
  const trades: WalkForwardTrade[] = [];
  const allCandidateOutcomes: { prob: number; won: boolean }[] = [];
  const equityCurve: { time: string; equity: number }[] = [
    { time: candles[warmupEnd].time, equity },
  ];

  let idx = warmupEnd;
  while (idx < candles.length - 2) {
    const resolvedIdx = idx - horizon;
    if (resolvedIdx >= 35) {
      const prevFeat = extractBarFeaturesAt(candles, resolvedIdx, atr14, atr5, atr20, rsi14, ema21, kalman);
      const out = tripleBarrierOutcome(
        candles,
        resolvedIdx,
        prevFeat.atr14,
        config.slAtrMultiplier,
        config.tpAtrMultiplier,
        config.enableBreakEvenLock,
        horizon,
      );
      if (out !== null) {
        model.update(
          prevFeat.vector,
          out.label,
          out.returnR,
          config.learningRate,
          config.l2Regularization,
          config.probabilityThreshold,
        );
      }
    }

    const entryBar = candles[idx];
    const barNyOpen = !config.nySessionOnly || getNySessionStatus(new Date(entryBar.timestampMs || Date.parse(entryBar.time))).isOpen;

    const feat = extractBarFeaturesAt(candles, idx, atr14, atr5, atr20, rsi14, ema21, kalman);
    const ens = model.predictEnsemble(feat.vector, config.probabilityThreshold);
    const probUp = ens.probEnsembleUp;
    const conf = Math.max(probUp, 1 - probUp);
    const side: 'buy' | 'sell' = probUp >= 0.5 ? 'buy' : 'sell';

    let regimeOk = false;
    if (feat.regime === 'TRENDING') {
      regimeOk =
        side === 'buy'
          ? feat.kalmanVelocity > 0 && feat.logMomentumZ > 0
          : feat.kalmanVelocity < 0 && feat.logMomentumZ < 0;
    } else if (feat.regime === 'MEAN_REVERTING') {
      regimeOk = side === 'buy' ? feat.ouZScore < -1.35 : feat.ouZScore > 1.35;
    }

    const targetLots = Math.max(0.01, Math.round((config.targetLots || 0.05) * 100) / 100);
    const lots = targetLots;
    const riskUsd = equity * (riskPct / 100);
    const max1PctStopDist = riskUsd / Math.max(1e-6, lots * contractSize);
    const slDist = Math.min(feat.atr14 * config.slAtrMultiplier, max1PctStopDist);

    const profitCapDist = config.maxProfitTargetUsd / Math.max(1e-6, lots * contractSize);
    const tpDist = Math.min(feat.atr14 * config.tpAtrMultiplier, profitCapDist);
    const rewardRatio = tpDist / Math.max(1e-6, slDist);
    const ev = conf * rewardRatio - (1 - conf);
    const agree = side === 'buy' ? ens.ensembleAgreementUp : ens.ensembleAgreementDown;
    const spikeOk = feat.volatilityRatio <= config.maxVolatilitySpikeRatio;
    const spreadOk = feat.spreadAtrRatio <= config.maxSpreadAtrRatio;
    const wfGates = [
      barNyOpen,
      conf >= config.probabilityThreshold,
      agree,
      true,
      regimeOk,
      spikeOk,
      true,
      spreadOk,
      ev > 0.12,
      true,
    ];
    const wfAgreePct = (wfGates.filter(Boolean).length / wfGates.length) * 100;
    const wfMinAgreePct = Math.min(100, Math.max(50, config.minGateAgreementPercent ?? 70));

    if (slDist >= 0.25 && barNyOpen && spikeOk && spreadOk && conf >= 0.55 && wfAgreePct >= wfMinAgreePct) {
      const spread =
        entryBar.askClose !== undefined && entryBar.bidClose !== undefined
          ? Math.max(0, entryBar.askClose - entryBar.bidClose)
          : 0.25;
      const entryPrice = side === 'buy' ? entryBar.close + spread / 2 : entryBar.close - spread / 2;
      let sl = side === 'buy' ? entryPrice - slDist : entryPrice + slDist;
      const tp = side === 'buy' ? entryPrice + tpDist : entryPrice - tpDist;
      let beLocked = false;
      let partialTaken = false;
      let partialPnl = 0;
      let remainingLots = lots;

      const partialTriggerDist = tpDist * 0.6; // +$3.00 trigger on $5.00 max target

      let exitPrice = entryPrice;
      let exitReason: WalkForwardTrade['exitReason'] = 'TIMEOUT';
      let exitIdx = Math.min(candles.length - 1, idx + horizon * 2);

      for (let k = idx + 1; k <= Math.min(candles.length - 1, idx + horizon * 2); k++) {
        const b = candles[k];
        if (side === 'buy') {
          if (b.low <= sl) {
            exitPrice = sl;
            exitReason = partialTaken ? 'PARTIAL+TRAILING' : beLocked ? 'BREAKEVEN' : 'SL';
            exitIdx = k;
            break;
          }
          if (
            config.enablePartialTakeProfit &&
            !partialTaken &&
            remainingLots >= 0.02 &&
            b.high >= entryPrice + partialTriggerDist
          ) {
            const partialLots = Math.max(0.01, Math.floor(remainingLots * 0.6 * 100) / 100);
            if (remainingLots - partialLots >= 0.01) {
              partialPnl += partialTriggerDist * partialLots * contractSize;
              remainingLots = Math.round((remainingLots - partialLots) * 100) / 100;
              partialTaken = true;
              sl = Math.max(sl, entryPrice + spread * 0.5);
              beLocked = true;
            }
          }
          if (b.high >= tp) {
            exitPrice = tp;
            exitReason = partialTaken ? 'PARTIAL+TRAILING' : 'TP';
            exitIdx = k;
            break;
          }
          if (config.enableBreakEvenLock && !beLocked && b.high >= entryPrice + 0.65 * slDist) {
            sl = entryPrice + spread * 0.5;
            beLocked = true;
          }
          if (config.enableKalmanTrailing && partialTaken) {
            const trail = kalman.prices[k] - 0.45 * atr14[k];
            if (trail > sl && trail < b.close) {
              sl = trail;
            }
          }
        } else {
          if (b.high >= sl) {
            exitPrice = sl;
            exitReason = partialTaken ? 'PARTIAL+TRAILING' : beLocked ? 'BREAKEVEN' : 'SL';
            exitIdx = k;
            break;
          }
          if (
            config.enablePartialTakeProfit &&
            !partialTaken &&
            remainingLots >= 0.02 &&
            b.low <= entryPrice - partialTriggerDist
          ) {
            const partialLots = Math.max(0.01, Math.floor(remainingLots * 0.6 * 100) / 100);
            if (remainingLots - partialLots >= 0.01) {
              partialPnl += partialTriggerDist * partialLots * contractSize;
              remainingLots = Math.round((remainingLots - partialLots) * 100) / 100;
              partialTaken = true;
              sl = Math.min(sl, entryPrice - spread * 0.5);
              beLocked = true;
            }
          }
          if (b.low <= tp) {
            exitPrice = tp;
            exitReason = partialTaken ? 'PARTIAL+TRAILING' : 'TP';
            exitIdx = k;
            break;
          }
          if (config.enableBreakEvenLock && !beLocked && b.low <= entryPrice - 0.65 * slDist) {
            sl = entryPrice - spread * 0.5;
            beLocked = true;
          }
          if (config.enableKalmanTrailing && partialTaken) {
            const trail = kalman.prices[k] + 0.45 * atr14[k];
            if (trail < sl && trail > b.close) {
              sl = trail;
            }
          }
        }
        if (k === Math.min(candles.length - 1, idx + horizon * 2)) {
          exitPrice = b.close;
          exitReason = partialTaken ? 'PARTIAL+TRAILING' : 'TIMEOUT';
          exitIdx = k;
        }
      }

      const priceDiff = side === 'buy' ? exitPrice - entryPrice : entryPrice - exitPrice;
      const pnlUsd = partialPnl + priceDiff * remainingLots * contractSize;
      const actualRisk = lots * slDist * contractSize;
      const returnR = actualRisk > 0 ? pnlUsd / actualRisk : 0;

      if (exitReason === 'TP' || exitReason === 'SL') {
        allCandidateOutcomes.push({ prob: conf, won: exitReason === 'TP' });
      }

      equity += pnlUsd;
      if (equity > peakEquity) peakEquity = equity;
      const dd = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
      if (dd > maxDd) maxDd = dd;

      trades.push({
        entryTime: entryBar.time,
        exitTime: candles[exitIdx].time,
        side,
        entryPrice,
        exitPrice,
        stopLoss: sl,
        takeProfit: tp,
        lots,
        pnlUsd,
        returnR,
        equityAfter: equity,
        probability: conf,
        regime: feat.regime,
        exitReason,
      });

      equityCurve.push({ time: candles[exitIdx].time, equity });
      idx = exitIdx + 1;
    } else {
      idx++;
    }
  }

  const wins = trades.filter((t) => t.exitReason === 'TP');
  const losses = trades.filter((t) => t.exitReason === 'SL');
  const breakEvens = trades.filter((t) => t.exitReason !== 'TP' && t.exitReason !== 'SL');
  const grossProfit = trades.filter((t) => t.pnlUsd > 0).reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pnlUsd < 0).reduce((s, t) => s + t.pnlUsd, 0));
  const totalTrades = trades.length;
  const decidedCount = wins.length + losses.length;
  const winRatePercent = decidedCount > 0 ? (wins.length / decidedCount) * 100 : 0;
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99 : 0;
  const expectancyR =
    totalTrades > 0 ? trades.reduce((s, t) => s + t.returnR, 0) / totalTrades : 0;

  let sharpeRatio = 0;
  if (totalTrades >= 2) {
    const returnsR = trades.map((t) => t.returnR);
    const meanR = returnsR.reduce((a, b) => a + b, 0) / totalTrades;
    const varR =
      returnsR.reduce((a, b) => a + (b - meanR) * (b - meanR), 0) / (totalTrades - 1);
    const stdR = Math.sqrt(varR);
    sharpeRatio = stdR > 0 ? (meanR / stdR) * Math.sqrt(totalTrades) : 0;
  }

  const thresholds = [0.6, 0.7, 0.78, 0.85, 0.9];
  const confidenceCalibration: ConfidenceBucket[] = thresholds.map((th) => {
    const matching = allCandidateOutcomes.filter((o) => o.prob >= th);
    const won = matching.filter((o) => o.won).length;
    return {
      threshold: th,
      trades: matching.length,
      winRatePercent: matching.length > 0 ? (won / matching.length) * 100 : 0,
    };
  });

  return {
    instrument,
    timeframe,
    candleCount: candles.length,
    startTime: candles[warmupEnd].time,
    endTime: candles[candles.length - 1].time,
    initialEquity,
    finalEquity: equity,
    netReturnPercent: initialEquity > 0 ? ((equity - initialEquity) / initialEquity) * 100 : 0,
    totalTrades,
    wins: wins.length,
    losses: losses.length,
    breakEvens: breakEvens.length,
    winRatePercent,
    profitFactor,
    expectancyR,
    maxDrawdownPercent: maxDd,
    sharpeRatio,
    confidenceCalibration,
    trades: trades.slice(-50).reverse(),
    equityCurve,
  };
}
