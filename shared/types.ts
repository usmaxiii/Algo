export type Timeframe = 'S15' | 'M1' | 'M5' | 'M15';

export type ExecutionMode = 'market' | 'limit_pullback';

export type TradingMode = 'live' | 'paper';

export interface NySessionStatus {
  isOpen: boolean;
  isWeekend: boolean;
  exnessMarketOpen: boolean;
  exnessTradeMode: string;
  exnessInstrument: string;
  pktNowFormatted: string;
  pktDateFormatted: string;
  nyNowFormatted: string;
  pktWindowLabel: string; // e.g. "06:00 PM – 03:00 AM PKT" (winter) or "05:00 PM – 02:00 AM PKT" (summer)
  pktOverlapLabel: string; // Peak London/NY overlap in PKT e.g. "06:00 PM – 10:00 PM PKT"
  nyDstActive: boolean;
  minutesRemainingOrUntilOpen: number;
  statusMessage: string;
}

export interface CandleBar {
  time: string;
  timestampMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  bidOpen?: number;
  bidHigh?: number;
  bidLow?: number;
  bidClose?: number;
  askOpen?: number;
  askHigh?: number;
  askLow?: number;
  askClose?: number;
  volume: number;
}

export interface LiveTick {
  instrument: string;
  bid: number;
  ask: number;
  mid: number;
  spread: number;
  spreadPoints: number;
  timestamp: string;
  receivedAtMs: number;
  direction?: 'up' | 'down' | 'flat';
}

export interface InstrumentTradeSession {
  trade_mode: string;
  week_start_time: string;
  week_end_time: string;
}

export interface InstrumentConditions {
  instrument: string;
  description?: string;
  category?: string;
  base_currency?: string;
  quote_currency?: string;
  margin_currency?: string;
  point_digits: number;
  calc_mode: string;
  exec_mode: string;
  margin_percent?: string | null;
  contract_size: string;
  volume_min: string;
  volume_max: string;
  volume_step: string;
  trade_mode?: string;
  trade_sessions?: InstrumentTradeSession[];
}

export interface AccountOverview {
  accountId: string;
  accountName: string;
  currency: string;
  leverage: string;
  marginCallLevel: string;
  stopOutLevel: string;
  balance: number;
  equity: number;
  usedMargin: number;
  freeMargin: number;
  marginLevel: number | null;
  floatingPnl: number;
  hmrActive: boolean;
  tradeMode: string;
  accessPoint: string;
}

export interface OpenPosition {
  position_id: string;
  direction: 'buy' | 'sell';
  instrument: string;
  initial_volume: string;
  volume: string;
  open_price: string;
  state: string;
  margin_rate?: string;
  create_time: string;
  commission: string;
  swap: string;
  stop_loss_price?: string | null;
  take_profit_price?: string | null;
  unrealizedPnl?: number;
}

export interface ActiveOrder {
  order_id: string;
  position_id?: string;
  order_type: string;
  state: string;
  direction?: 'buy' | 'sell';
  instrument?: string;
  price?: string;
  stop_loss_price?: string | null;
  take_profit_price?: string | null;
  volume?: string;
  create_time: string;
}

export interface HistoricalDeal {
  deal_id: string;
  order_id?: string;
  position_id?: string;
  instrument: string;
  direction?: 'buy' | 'sell';
  type: string;
  volume: string;
  price: string;
  profit?: string;
  commission?: string;
  swap?: string;
  event_time: string;
}

export interface PaperTradeRecord {
  tradeId: string;
  positionId: string;
  instrument: string;
  side: 'buy' | 'sell';
  volume: number;
  entryPrice: number;
  exitPrice: number;
  stopLoss: number;
  takeProfit: number;
  entryTime: string;
  exitTime: string;
  pnlUsd: number;
  returnR: number;
  outcome: 'WIN' | 'LOSS' | 'UNDECIDED';
  exitReason: 'TP' | 'PARTIAL+TRAILING' | 'SL' | 'BREAKEVEN' | 'MANUAL';
  probability: number;
}

export interface PaperAccountSummary {
  enabled: boolean;
  initialEquity: number;
  balance: number;
  equity: number;
  floatingPnl: number;
  realizedPnl: number;
  totalTrades: number;
  wins: number;
  losses: number;
  breakEvens: number;
  accuracyPercent: number;
  profitFactor: number;
  expectancyR: number;
  maxDrawdownPercent: number;
  closedTrades: PaperTradeRecord[];
}

export interface RiskSizingPreview {
  equity: number;
  riskPercent: number;
  maxRiskUsd: number;
  targetLots: number;
  maxProfitTargetUsd: number;
  entryPrice: number;
  limitPullbackPrice: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  stopDistancePrice: number;
  rewardDistancePrice: number;
  expectedProfitUsd: number;
  riskRewardRatio: number;
  rawLots: number;
  validatedLots: string;
  actualRiskUsd: number;
  actualRiskPercent: number;
  estimatedMarginUsd: number;
  freeMarginAfterUsd: number;
  marginApproved: boolean;
  rejectionReason: string | null;
}

export interface ChartOverlayPoint {
  time: string;
  kalman: number;
  ouUpper: number;
  ouLower: number;
  ema21: number;
}

export interface ConfidenceBucket {
  threshold: number;
  trades: number;
  winRatePercent: number;
}

export interface MathematicalMetrics {
  timestamp: string;
  currentPrice: number;
  kalmanPrice: number;
  kalmanVelocity: number;
  kalmanAcceleration: number;
  kalmanInnovationZ: number;
  ouMean: number;
  ouTheta: number;
  ouHalfLifeBars: number;
  ouZScore: number;
  hurstExponent: number;
  regime: 'TRENDING' | 'MEAN_REVERTING' | 'RANDOM_WALK';
  mtfBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  m5KalmanSlope: number;
  m15TrendZ: number;
  tickImbalance: number;
  ticksPer5Sec: number;
  atr14: number;
  atr5: number;
  volatilityRatio: number;
  rsi14: number;
  logMomentumZ: number;
  spreadAtrRatio: number;
  modelProbabilityUp: number;
  modelProbabilityDown: number;
  gaussianLikelihoodUp: number;
  ridgeExpectedR: number;
  ensembleConfidence: number;
  directionalConfidence: number;
  expectedValueR: number;
  gateAgreementPercent: number;
  gatesPassedCount: number;
  gatesTotalCount: number;
  signal: 'BUY' | 'SELL' | 'HOLD';
  signalRationale: string;
  gateChecks: {
    nySessionGate: boolean;
    probabilityGate: boolean;
    ensembleAgreementGate: boolean;
    mtfConsensusGate: boolean;
    regimeGate: boolean;
    volatilitySpikeGate: boolean;
    tickVelocityGate: boolean;
    spreadGate: boolean;
    expectancyGate: boolean;
    hmrGate: boolean;
  };
  onlineModelWeights: number[];
  onlineSamplesTrained: number;
  onlineTrainingAccuracy: number;
  highConfidenceAccuracy: number;
  highConfidenceSamples: number;
  closedLoopFeedbackCount: number;
  closedLoopWinRate: number;
  featureNames: string[];
  chartOverlays: ChartOverlayPoint[];
}

export interface WalkForwardTrade {
  entryTime: string;
  exitTime: string;
  side: 'buy' | 'sell';
  entryPrice: number;
  exitPrice: number;
  stopLoss: number;
  takeProfit: number;
  lots: number;
  pnlUsd: number;
  returnR: number;
  equityAfter: number;
  probability: number;
  regime: string;
  exitReason: 'TP' | 'PARTIAL+TRAILING' | 'SL' | 'BREAKEVEN' | 'TIMEOUT';
}

export interface WalkForwardReport {
  instrument: string;
  timeframe: Timeframe;
  candleCount: number;
  startTime: string;
  endTime: string;
  initialEquity: number;
  finalEquity: number;
  netReturnPercent: number;
  totalTrades: number;
  wins: number;
  losses: number;
  breakEvens: number;
  winRatePercent: number;
  profitFactor: number;
  expectancyR: number;
  maxDrawdownPercent: number;
  sharpeRatio: number;
  confidenceCalibration: ConfidenceBucket[];
  trades: WalkForwardTrade[];
  equityCurve: { time: string; equity: number }[];
}

export interface ExecutionEventLog {
  id: string;
  time: string;
  type: 'SIGNAL' | 'ORDER_ACK' | 'EXECUTION' | 'RISK_GUARD' | 'MODEL_UPDATE' | 'CONNECTION' | 'ERROR';
  message: string;
  operationId?: string;
  status?: string;
}

export interface StrategyConfig {
  instrument: string;
  timeframe: Timeframe;
  tradingMode: TradingMode;
  paperInitialEquity: number;
  targetLots: number; // Fixed user target e.g. 0.05 lots
  maxProfitTargetUsd: number; // Max profit cap per trade e.g. $5.00
  riskPercent: number; // Hard-capped <= 1.0% on server
  executionMode: ExecutionMode;
  nySessionOnly: boolean;
  probabilityThreshold: number;
  minGateAgreementPercent: number;
  slAtrMultiplier: number;
  tpAtrMultiplier: number;
  maxSpreadAtrRatio: number;
  maxVolatilitySpikeRatio: number;
  minTicksPer5Sec: number;
  maxConcurrentPositions: number;
  dailyMaxDrawdownPercent: number;
  enableBreakEvenLock: boolean;
  enablePartialTakeProfit: boolean;
  enableKalmanTrailing: boolean;
  requireMtfAlignment: boolean;
  learningRate: number;
  l2Regularization: number;
}

export interface FastTickDelta {
  nySession: NySessionStatus;
  latestTick: LiveTick | null;
  recentTicks: LiveTick[];
  account: AccountOverview | null;
  paper: PaperAccountSummary;
  positions: OpenPosition[];
  orders: ActiveOrder[];
  math: Omit<MathematicalMetrics, 'chartOverlays'> | null;
  sizingPreview: RiskSizingPreview | null;
  dailyDrawdownPercent: number;
  autoTradingArmed: boolean;
  circuitBreakerTripped: boolean;
  circuitBreakerReason: string | null;
  wsTicksConnected: boolean;
  wsEventsConnected: boolean;
  lastError: string | null;
  latestBar?: CandleBar;
}

export interface BotStatusSnapshot {
  configured: boolean;
  missingEnv: string[];
  accountId: string | null;
  discoveryBaseUrl: string;
  connected: boolean;
  wsTicksConnected: boolean;
  wsEventsConnected: boolean;
  autoTradingArmed: boolean;
  circuitBreakerTripped: boolean;
  circuitBreakerReason: string | null;
  dailyStartEquity: number | null;
  dailyDrawdownPercent: number;
  lastError: string | null;
  nySession: NySessionStatus;
  account: AccountOverview | null;
  paper: PaperAccountSummary;
  instrumentConditions: InstrumentConditions | null;
  availableGoldInstruments: string[];
  latestTick: LiveTick | null;
  recentTicks: LiveTick[];
  candles: CandleBar[];
  positions: OpenPosition[];
  orders: ActiveOrder[];
  recentDeals: HistoricalDeal[];
  math: MathematicalMetrics | null;
  sizingPreview: RiskSizingPreview | null;
  config: StrategyConfig;
  logs: ExecutionEventLog[];
}
