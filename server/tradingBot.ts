import type WebSocket from 'ws';
import {
  ExnessApiError,
  ExnessClient,
  createIdempotencyKey,
  validateAccountId,
  validateHttpsOrigin,
  validateInstrument,
} from './exnessClient.ts';
import type { ExnessTransactionEvent } from './exnessClient.ts';
import {
  evaluateFastTickState,
  extractLatestFeatureVector,
  runWalkForwardBacktest,
  trainQuantContext,
} from './quantEngine.ts';
import type { ClosedLoopFeedbackItem, TrainedQuantContext } from './quantEngine.ts';
import { calculateStrictOnePercentSizing, formatDecimalFixed } from './riskEngine.ts';
import { PaperTradingEngine } from './paperEngine.ts';
import { evaluateExnessTradeSessionsAt, getNySessionStatus } from './sessionUtils.ts';
import type {
  AccountOverview,
  ActiveOrder,
  BotStatusSnapshot,
  CandleBar,
  ExecutionEventLog,
  FastTickDelta,
  HistoricalDeal,
  InstrumentConditions,
  LiveTick,
  MathematicalMetrics,
  NySessionStatus,
  OpenPosition,
  PaperAccountSummary,
  RiskSizingPreview,
  StrategyConfig,
  Timeframe,
  WalkForwardReport,
} from '../shared/types.ts';

function timeframeMs(tf: Timeframe): number {
  switch (tf) {
    case 'S15':
      return 15_000;
    case 'M1':
      return 60_000;
    case 'M5':
      return 5 * 60_000;
    case 'M15':
      return 15 * 60_000;
  }
}

export class TradingBotOrchestrator {
  private client: ExnessClient | null = null;
  private accountId: string | null = process.env.EXN_ACCOUNT_ID?.trim() || null;
  private discoveryBaseUrl: string =
    process.env.EXN_DISCOVERY_BASE_URL?.trim() || 'https://api.exness.com';

  private connected = false;
  private wsTicksConnected = false;
  private wsEventsConnected = false;
  private ticksSocket: WebSocket | null = null;
  private eventsSocket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private txSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private pollInFlight = false;
  private lastSnapshotSyncMs = 0;
  private lastPrimaryCandleSyncMs = 0;
  private lastM5SyncMs = 0;
  private lastM15SyncMs = 0;
  private lastDealsSyncMs = 0;
  private lastConditionsSyncMs = 0;
  private lastRateLimitLogMs = 0;
  private autoSwitchedTo247 = false;

  private autoTradingArmed = false;
  private circuitBreakerTripped = false;
  private circuitBreakerReason: string | null = null;
  private dailyStartEquity: number | null = null;
  private dailyResetDate = new Date().toISOString().slice(0, 10);
  private lastError: string | null = null;

  private account: AccountOverview | null = null;
  private availableGoldInstruments: string[] = [];
  private instrumentConditions: InstrumentConditions | null = null;
  private latestTick: LiveTick | null = null;
  private recentTicks: LiveTick[] = [];
  private tickTimestampsMs: number[] = [];
  private candles: CandleBar[] = [];
  private m5Candles: CandleBar[] = [];
  private m15Candles: CandleBar[] = [];
  private positions: OpenPosition[] = [];
  private orders: ActiveOrder[] = [];
  private recentDeals: HistoricalDeal[] = [];
  private math: MathematicalMetrics | null = null;
  private sizingPreview: RiskSizingPreview | null = null;
  private logs: ExecutionEventLog[] = [];

  private trainedQuant: TrainedQuantContext | null = null;
  private lastRetrainMs = 0;
  private lastTickEmitMs = 0;

  private orderInFlight = false;
  private lastExecutionAtMs = 0;
  private breakEvenMovedPositionIds = new Set<string>();
  private partialTakenPositionIds = new Set<string>();
  private manualClosingPositionIds = new Set<string>();
  private positionModifyInFlight = new Set<string>();
  private lastTrailedSlByPosition = new Map<string, { price: number; atMs: number }>();

  private activeEntryVectors = new Map<string, { vector: number[]; riskUsd: number }>();
  private lastSubmittedVector: { vector: number[]; riskUsd: number; atMs: number } | null = null;
  private seenDealIds = new Set<string>();
  private closedLoopOutcomes: ClosedLoopFeedbackItem[] = [];

  private snapshotSubscribers = new Set<(snapshot: BotStatusSnapshot) => void>();
  private tickSubscribers = new Set<(delta: FastTickDelta) => void>();
  private paperEngine = new PaperTradingEngine(1000);

  private config: StrategyConfig = {
    instrument: 'XAUUSD',
    timeframe: 'M1',
    tradingMode: 'live',
    paperInitialEquity: 1000,
    targetLots: 0.05,
    maxProfitTargetUsd: 5.0,
    riskPercent: 1.0,
    executionMode: 'market',
    nySessionOnly: true,
    probabilityThreshold: 0.7,
    minGateAgreementPercent: 70,
    slAtrMultiplier: 1.25,
    tpAtrMultiplier: 1.9,
    maxSpreadAtrRatio: 0.3,
    maxVolatilitySpikeRatio: 1.85,
    minTicksPer5Sec: 1,
    maxConcurrentPositions: 1,
    dailyMaxDrawdownPercent: 3.0,
    enableBreakEvenLock: false,
    enablePartialTakeProfit: false,
    enableKalmanTrailing: false,
    requireMtfAlignment: true,
    learningRate: 0.045,
    l2Regularization: 0.002,
  };

  constructor() {
    this.initClientFromEnv();
  }

  private getMissingEnv(): string[] {
    const missing: string[] = [];
    if (!process.env.EXN_API_KEY?.trim()) missing.push('EXN_API_KEY');
    if (!process.env.EXN_PRIVATE_KEY?.trim()) missing.push('EXN_PRIVATE_KEY');
    if (!this.accountId) missing.push('EXN_ACCOUNT_ID');
    return missing;
  }

  private initClientFromEnv(): void {
    const apiKey = process.env.EXN_API_KEY?.trim();
    const privateKeyRaw = process.env.EXN_PRIVATE_KEY?.trim();
    if (!apiKey || !privateKeyRaw) {
      this.client = null;
      return;
    }
    try {
      this.client = new ExnessClient({
        apiKey,
        privateKeyRaw,
        discoveryBaseUrl: this.discoveryBaseUrl,
      });
    } catch (err) {
      this.client = null;
      this.lastError = err instanceof Error ? err.message : 'Failed to initialize Exness signing client.';
    }
  }

  subscribeSnapshots(listener: (snapshot: BotStatusSnapshot) => void): () => void {
    this.snapshotSubscribers.add(listener);
    return () => {
      this.snapshotSubscribers.delete(listener);
    };
  }

  subscribeTicks(listener: (delta: FastTickDelta) => void): () => void {
    this.tickSubscribers.add(listener);
    return () => {
      this.tickSubscribers.delete(listener);
    };
  }

  private emitState(): void {
    const snap = this.getSnapshot();
    for (const listener of this.snapshotSubscribers) {
      listener(snap);
    }
  }

  private emitFastTickDelta(latestBar?: CandleBar): void {
    const now = Date.now();
    if (now - this.lastTickEmitMs < 40) return;
    this.lastTickEmitMs = now;

    const delta = this.getFastTickDelta(latestBar);
    for (const listener of this.tickSubscribers) {
      listener(delta);
    }
  }

  private getEffectiveContractSize(): number {
    return Number(this.instrumentConditions?.contract_size ?? '100') || 100;
  }

  private getEffectivePointDigits(): number {
    return this.instrumentConditions?.point_digits ?? 2;
  }

  private getEffectiveSizingAccount(): AccountOverview | null {
    if (this.config.tradingMode === 'paper') {
      return this.paperEngine.getSizingAccountView(
        this.account,
        this.latestTick,
        this.instrumentConditions,
      );
    }
    return this.account;
  }

  private getDisplayedPositions(): OpenPosition[] {
    if (this.config.tradingMode === 'paper') {
      return this.paperEngine.getOpenPositions(
        this.latestTick,
        this.getEffectiveContractSize(),
        this.getEffectivePointDigits(),
      );
    }
    return this.positions;
  }

  private getDisplayedOrders(): ActiveOrder[] {
    if (this.config.tradingMode === 'paper') {
      return this.paperEngine.getActiveOrders(this.getEffectivePointDigits());
    }
    return this.orders;
  }

  private getPaperSummary(): PaperAccountSummary {
    return this.paperEngine.getSummary(
      this.config.tradingMode === 'paper',
      this.latestTick,
      this.getEffectiveContractSize(),
    );
  }

  private getDailyDrawdownPercent(): number {
    if (this.config.tradingMode === 'paper') {
      return this.getPaperSummary().maxDrawdownPercent;
    }
    const equity = this.account?.equity ?? 0;
    return this.dailyStartEquity && this.dailyStartEquity > 0 && equity > 0
      ? Math.max(0, ((this.dailyStartEquity - equity) / this.dailyStartEquity) * 100)
      : 0;
  }

  private getCurrentNySessionStatus(): NySessionStatus {
    const serverNow = this.client?.getServerNow() ?? new Date();
    const lastTickAgeMs = this.latestTick ? Math.max(0, Date.now() - this.latestTick.receivedAtMs) : null;
    return getNySessionStatus(serverNow, {
      instrument: this.config.instrument,
      tradeMode: this.instrumentConditions?.trade_mode,
      tradeSessions: this.instrumentConditions?.trade_sessions,
      lastTickAgeMs,
    });
  }

  getFastTickDelta(latestBar?: CandleBar): FastTickDelta {
    let mathNoOverlays: FastTickDelta['math'] = null;
    if (this.math) {
      const { chartOverlays: _omit, ...rest } = this.math;
      mathNoOverlays = rest;
    }
    return {
      nySession: this.getCurrentNySessionStatus(),
      latestTick: this.latestTick,
      recentTicks: this.recentTicks,
      account: this.account,
      paper: this.getPaperSummary(),
      positions: this.getDisplayedPositions(),
      orders: this.getDisplayedOrders(),
      math: mathNoOverlays,
      sizingPreview: this.sizingPreview,
      dailyDrawdownPercent: this.getDailyDrawdownPercent(),
      autoTradingArmed: this.autoTradingArmed,
      circuitBreakerTripped: this.circuitBreakerTripped,
      circuitBreakerReason: this.circuitBreakerReason,
      wsTicksConnected: this.wsTicksConnected,
      wsEventsConnected: this.wsEventsConnected,
      lastError: this.lastError,
      latestBar,
    };
  }

  private addLog(
    type: ExecutionEventLog['type'],
    message: string,
    extra?: { operationId?: string; status?: string },
  ): void {
    this.logs.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      time: new Date().toISOString(),
      type,
      message,
      operationId: extra?.operationId,
      status: extra?.status,
    });
    if (this.logs.length > 100) {
      this.logs.length = 100;
    }
  }

  getSnapshot(): BotStatusSnapshot {
    const missingEnv = this.getMissingEnv();
    const configured = Boolean(process.env.EXN_API_KEY?.trim() && process.env.EXN_PRIVATE_KEY?.trim());

    return {
      configured,
      missingEnv,
      accountId: this.accountId,
      discoveryBaseUrl: this.discoveryBaseUrl,
      connected: this.connected,
      wsTicksConnected: this.wsTicksConnected,
      wsEventsConnected: this.wsEventsConnected,
      autoTradingArmed: this.autoTradingArmed,
      circuitBreakerTripped: this.circuitBreakerTripped,
      circuitBreakerReason: this.circuitBreakerReason,
      dailyStartEquity: this.dailyStartEquity,
      dailyDrawdownPercent: this.getDailyDrawdownPercent(),
      lastError: this.lastError,
      nySession: this.getCurrentNySessionStatus(),
      account: this.account,
      paper: this.getPaperSummary(),
      instrumentConditions: this.instrumentConditions,
      availableGoldInstruments: this.availableGoldInstruments,
      latestTick: this.latestTick,
      recentTicks: this.recentTicks,
      candles: this.candles,
      positions: this.getDisplayedPositions(),
      orders: this.getDisplayedOrders(),
      recentDeals: this.recentDeals,
      math: this.math,
      sizingPreview: this.sizingPreview,
      config: { ...this.config },
      logs: this.logs,
    };
  }

  async autoConnectIfReady(): Promise<void> {
    if (this.client && this.accountId && !this.connected) {
      try {
        await this.connect(this.accountId, this.discoveryBaseUrl);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : 'Auto-connect failed.';
        this.addLog('ERROR', this.lastError);
        this.emitState();
      }
    }
  }

  async connect(accountIdInput: string, discoveryBaseUrlInput?: string): Promise<BotStatusSnapshot> {
    const validAccountId = validateAccountId(accountIdInput);
    const validDiscovery = validateHttpsOrigin(
      discoveryBaseUrlInput?.trim() || this.discoveryBaseUrl || 'https://api.exness.com',
    );

    this.accountId = validAccountId;
    this.discoveryBaseUrl = validDiscovery;
    this.initClientFromEnv();

    if (!this.client) {
      throw new Error(
        'Server Exness API credentials (EXN_API_KEY and EXN_PRIVATE_KEY) are not configured in environment secrets.',
      );
    }

    this.disconnectStreams();
    this.lastError = null;
    this.recentTicks = [];
    this.tickTimestampsMs = [];
    this.latestTick = null;
    this.trainedQuant = null;

    const accessPoint = await this.client.discoverAccessPoint(validAccountId, true);
    await this.client.getLimits(validAccountId).catch(() => ({}));
    const details = await this.client.getAccountDetails(validAccountId);
    const snapshot = await this.client.getTradingSnapshot(validAccountId);
    const instruments = await this.client.getAvailableInstruments(validAccountId);
    this.lastSnapshotSyncMs = Date.now();

    const goldSymbols = instruments.filter((sym) => sym.toUpperCase().includes('XAU'));
    this.availableGoldInstruments = goldSymbols;
    if (goldSymbols.length > 0 && !goldSymbols.includes(this.config.instrument)) {
      const preferred =
        goldSymbols.find((s) => /^XAUUSD[m|c]?$/i.test(s)) ?? goldSymbols[0];
      this.config.instrument = preferred;
    }

    this.autoSwitchedTo247 = false;
    let conditions = await this.client.getInstrumentCondition(
      validAccountId,
      this.config.instrument,
    );
    if (conditions.trade_mode === 'trading_disabled' && goldSymbols.includes('XAUUSD247')) {
      const cond247 = await this.client.getInstrumentCondition(validAccountId, 'XAUUSD247');
      if (cond247.trade_mode === 'enabled') {
        this.config.instrument = 'XAUUSD247';
        this.autoSwitchedTo247 = true;
        conditions = cond247;
        this.addLog(
          'CONNECTION',
          'Standard XAUUSD session is closed; switched to live 24/7 XAUUSD247 feed.',
        );
      }
    }
    this.instrumentConditions = conditions;
    this.lastConditionsSyncMs = Date.now();

    this.updateAccountAndPositions(details, snapshot, accessPoint);
    await this.refreshCandlesAndDeals(true);

    this.connected = true;
    this.reconnectAttempts = 0;
    this.addLog(
      'CONNECTION',
      `Connected to Exness account ${validAccountId} (${this.config.instrument}) via ${accessPoint}`,
    );

    await this.startStreams();
    this.startPollingLoop();
    this.recomputeQuantAndSizing(true);
    this.emitState();
    return this.getSnapshot();
  }

  disconnect(): void {
    this.autoTradingArmed = false;
    this.connected = false;
    this.disconnectStreams();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.txSyncTimer) {
      clearTimeout(this.txSyncTimer);
      this.txSyncTimer = null;
    }
    this.addLog('CONNECTION', 'Disconnected from Exness account.');
    this.emitState();
  }

  private disconnectStreams(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.txSyncTimer) {
      clearTimeout(this.txSyncTimer);
      this.txSyncTimer = null;
    }
    if (this.ticksSocket) {
      this.ticksSocket.removeAllListeners();
      this.ticksSocket.close();
      this.ticksSocket = null;
    }
    if (this.eventsSocket) {
      this.eventsSocket.removeAllListeners();
      this.eventsSocket.close();
      this.eventsSocket = null;
    }
    this.wsTicksConnected = false;
    this.wsEventsConnected = false;
  }

  private updateAccountAndPositions(
    details: Awaited<ReturnType<ExnessClient['getAccountDetails']>>,
    snapshot: Awaited<ReturnType<ExnessClient['getTradingSnapshot']>>,
    accessPoint: string,
  ): void {
    const balance = Number(snapshot.account_state?.balance ?? 0);
    const equity = Number(snapshot.account_state?.equity ?? balance);
    const usedMargin = Number(snapshot.account_state?.used_margin ?? 0);
    const freeMargin = equity - usedMargin;
    const marginLevel = usedMargin > 0 ? (equity / usedMargin) * 100 : null;
    const floatingPnl = equity - balance;

    const today = new Date().toISOString().slice(0, 10);
    if (this.dailyStartEquity === null || this.dailyResetDate !== today) {
      this.dailyStartEquity = equity;
      this.dailyResetDate = today;
      this.circuitBreakerTripped = false;
      this.circuitBreakerReason = null;
    }

    const currency = details.settings?.currency ?? details.currency ?? 'USD';
    const leverage = details.settings?.leverage ?? details.leverage ?? '2000';
    const marginCallLevel =
      details.settings?.margin_call_level ?? details.margin_call_level ?? '60';
    const stopOutLevel =
      details.settings?.stopout_level ?? details.settings?.stop_out_level ?? details.stop_out_level ?? '0';
    const tradeMode = details.settings?.trade_mode ?? 'enabled';

    this.account = {
      accountId: String(details.account_id),
      accountName: details.account_name ?? 'Exness Account',
      currency,
      leverage,
      marginCallLevel,
      stopOutLevel,
      balance,
      equity,
      usedMargin,
      freeMargin,
      marginLevel,
      floatingPnl,
      hmrActive: this.account?.hmrActive ?? false,
      tradeMode,
      accessPoint,
    };

    this.orders = Array.isArray(snapshot.orders) ? snapshot.orders : [];
    const rawPositions = Array.isArray(snapshot.positions) ? snapshot.positions : [];
    this.positions = rawPositions.map((pos) => this.enrichPositionWithSlTpAndPnl(pos));
  }

  private enrichPositionWithSlTpAndPnl(pos: OpenPosition): OpenPosition {
    const sltpOrder = this.orders.find(
      (o) => o.position_id === pos.position_id && o.order_type === 'sltp',
    );
    let unrealizedPnl: number | undefined;
    if (this.latestTick && this.latestTick.instrument === pos.instrument) {
      const openPrice = Number(pos.open_price);
      const vol = Number(pos.volume);
      const contractSize = Number(this.instrumentConditions?.contract_size ?? '100');
      if (Number.isFinite(openPrice) && Number.isFinite(vol) && Number.isFinite(contractSize)) {
        const closePrice = pos.direction === 'buy' ? this.latestTick.bid : this.latestTick.ask;
        const diff = pos.direction === 'buy' ? closePrice - openPrice : openPrice - closePrice;
        unrealizedPnl = diff * vol * contractSize;
      }
    }
    return {
      ...pos,
      stop_loss_price: sltpOrder?.stop_loss_price ?? pos.stop_loss_price ?? null,
      take_profit_price: sltpOrder?.take_profit_price ?? pos.take_profit_price ?? null,
      unrealizedPnl,
    };
  }

  private ingestNewClosedDeals(deals: HistoricalDeal[], initialSeed: boolean): boolean {
    let addedFeedback = false;
    for (const d of deals) {
      if (this.seenDealIds.has(d.deal_id)) continue;
      this.seenDealIds.add(d.deal_id);

      if (initialSeed) continue;

      const profitNum = Number(d.profit ?? 0);
      const commNum = Number(d.commission ?? 0);
      const swapNum = Number(d.swap ?? 0);
      const netUsd = profitNum + commNum + swapNum;

      if (!Number.isFinite(profitNum) || profitNum === 0) continue;

      if (
        d.position_id &&
        (this.manualClosingPositionIds.has(d.position_id) ||
          this.partialTakenPositionIds.has(d.position_id) ||
          this.breakEvenMovedPositionIds.has(d.position_id) ||
          this.lastTrailedSlByPosition.has(d.position_id))
      ) {
        this.manualClosingPositionIds.delete(d.position_id);
        this.partialTakenPositionIds.delete(d.position_id);
        this.breakEvenMovedPositionIds.delete(d.position_id);
        this.lastTrailedSlByPosition.delete(d.position_id);
        this.activeEntryVectors.delete(d.position_id);
        continue;
      }

      const ctx = d.position_id ? this.activeEntryVectors.get(d.position_id) : undefined;
      const vector = ctx?.vector ?? extractLatestFeatureVector(this.candles, this.latestTick?.spread);
      const riskUsd = Math.max(
        0.5,
        ctx?.riskUsd ?? (this.account ? this.account.equity * (this.config.riskPercent / 100) : 5.0),
      );
      if (d.position_id) {
        this.activeEntryVectors.delete(d.position_id);
      }
      if (vector && vector.length === 10) {
        this.closedLoopOutcomes.push({
          vector,
          label: netUsd >= 0 ? 1 : 0,
          returnR: Math.max(-2, Math.min(3, netUsd / riskUsd)),
          pnlUsd: netUsd,
        });
        if (this.closedLoopOutcomes.length > 100) {
          this.closedLoopOutcomes.shift();
        }
        addedFeedback = true;
        this.addLog(
          'MODEL_UPDATE',
          `Closed-loop SGD update from deal #${d.deal_id}: ${netUsd >= 0 ? '+' : ''}$${netUsd.toFixed(2)} (${(netUsd / riskUsd).toFixed(2)}R).`,
        );
      }
    }
    return addedFeedback;
  }

  private mergeCandles(existing: CandleBar[], incoming: CandleBar[], maxBars: number): CandleBar[] {
    if (incoming.length === 0) return existing;
    const byTime = new Map<number, CandleBar>();
    for (const c of existing) byTime.set(c.timestampMs, c);
    for (const c of incoming) byTime.set(c.timestampMs, c);
    return Array.from(byTime.values())
      .sort((a, b) => a.timestampMs - b.timestampMs)
      .slice(-maxBars);
  }

  private updateCandleSeriesWithTick(
    series: CandleBar[],
    tfMs: number,
    tick: LiveTick,
    nowMs: number,
    maxBars: number,
  ): { openedNew: boolean; latestBar?: CandleBar } {
    if (series.length === 0) return { openedNew: false };
    const tickTimeMs = Date.parse(tick.timestamp) || nowMs;
    const barBucketMs = Math.floor(tickTimeMs / tfMs) * tfMs;
    const last = series[series.length - 1];

    if (barBucketMs > last.timestampMs) {
      const freshBar: CandleBar = {
        time: new Date(barBucketMs).toISOString(),
        timestampMs: barBucketMs,
        open: tick.mid,
        high: tick.mid,
        low: tick.mid,
        close: tick.mid,
        bidClose: tick.bid,
        askClose: tick.ask,
        volume: 1,
      };
      series.push(freshBar);
      if (series.length > maxBars) {
        series.shift();
      }
      return { openedNew: true, latestBar: freshBar };
    }

    last.high = Math.max(last.high, tick.mid);
    last.low = Math.min(last.low, tick.mid);
    last.close = tick.mid;
    last.bidClose = tick.bid;
    last.askClose = tick.ask;
    last.volume += 1;
    return { openedNew: false, latestBar: last };
  }

  private async refreshCandlesAndDeals(initialSeed = false): Promise<void> {
    if (!this.client || !this.accountId) return;
    const now = new Date();
    const nowIso = now.toISOString();
    const dealsFromIso = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

    const candles = await this.client.getCandleHistory(this.accountId, {
      instrument: this.config.instrument,
      timeframe: this.config.timeframe,
      from: nowIso,
      count: -360,
      priceType: 'both',
    });
    this.lastPrimaryCandleSyncMs = Date.now();
    if (candles.length > 0) this.candles = candles;

    const m5Candles = await this.client
      .getCandleHistory(this.accountId, {
        instrument: this.config.instrument,
        timeframe: 'M5',
        from: nowIso,
        count: -120,
        priceType: 'both',
      })
      .catch(() => [] as CandleBar[]);
    this.lastM5SyncMs = Date.now();
    if (m5Candles.length > 0) this.m5Candles = m5Candles;

    const m15Candles = await this.client
      .getCandleHistory(this.accountId, {
        instrument: this.config.instrument,
        timeframe: 'M15',
        from: nowIso,
        count: -90,
        priceType: 'both',
      })
      .catch(() => [] as CandleBar[]);
    this.lastM15SyncMs = Date.now();
    if (m15Candles.length > 0) this.m15Candles = m15Candles;

    const deals = await this.client
      .getDealsHistory(this.accountId, {
        from: dealsFromIso,
        to: nowIso,
        limit: 50,
      })
      .catch(() => [] as HistoricalDeal[]);
    this.lastDealsSyncMs = Date.now();
    if (deals.length > 0) {
      this.recentDeals = deals.slice().reverse();
      this.ingestNewClosedDeals(deals, initialSeed);
    }
  }

  private async startStreams(): Promise<void> {
    if (!this.client || !this.accountId) return;
    const pointDigits = this.instrumentConditions?.point_digits ?? 2;

    try {
      this.ticksSocket = await this.client.connectTicksStream(
        this.accountId,
        [this.config.instrument],
        pointDigits,
        {
          onTick: (tick) => this.handleIncomingTick(tick),
          onStatusChange: (isOpen, detail) => {
            this.wsTicksConnected = isOpen;
            if (isOpen) {
              this.reconnectAttempts = 0;
            } else if (this.connected) {
              this.lastError = detail ?? 'Ticks stream disconnected.';
              this.scheduleReconnect();
            }
            this.emitState();
          },
        },
      );

      this.eventsSocket = await this.client.connectEventsStream(
        this.accountId,
        [this.config.instrument],
        {
          onEvent: (ev) => this.handleServerEvent(ev),
          onStatusChange: (isOpen, detail) => {
            this.wsEventsConnected = isOpen;
            if (isOpen) {
              this.reconnectAttempts = 0;
            } else if (this.connected) {
              this.lastError = detail ?? 'Events stream disconnected.';
              this.scheduleReconnect();
            }
            this.emitState();
          },
        },
      );
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'WebSocket connection failed.';
      this.addLog('ERROR', this.lastError);
    }
  }

  private scheduleReconnect(): void {
    if (!this.connected || this.reconnectTimer) return;
    const delayMs = Math.min(30_000, 5000 * Math.pow(2, Math.min(3, this.reconnectAttempts)));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (!this.connected || !this.client || !this.accountId) return;
      try {
        this.disconnectStreams();
        await this.startStreams();
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : 'Stream reconnect failed.';
      }
    }, delayMs);
  }

  private handleRateLimitInBackground(err: unknown): boolean {
    if (err instanceof ExnessApiError && (err.status === 429 || err.code === 3015)) {
      const now = Date.now();
      if (now - this.lastRateLimitLogMs > 30_000) {
        this.lastRateLimitLogMs = now;
        const waitSec = Math.ceil((err.retryAfterMs ?? 8000) / 1000);
        this.addLog(
          'RISK_GUARD',
          `Exness quota cooldown (${waitSec}s); pausing background REST sync while WebSocket streams remain live.`,
        );
      }
      return true;
    }
    return false;
  }

  private startPollingLoop(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(async () => {
      if (!this.connected || !this.client || !this.accountId || this.pollInFlight) return;
      if (this.client.getRateLimitCooldownMs() > 0) return;

      this.pollInFlight = true;
      try {
        const nowMs = Date.now();
        const now = new Date(nowMs);
        const nowIso = now.toISOString();
        let didSync = false;

        // 1. Account & position snapshot reconciliation every 25s (WS events update real-time)
        if (nowMs - this.lastSnapshotSyncMs >= 25_000) {
          const snapshot = await this.client.getTradingSnapshot(this.accountId);
          this.lastSnapshotSyncMs = Date.now();
          didSync = true;
          if (this.account) {
            const balance = Number(snapshot.account_state?.balance ?? this.account.balance);
            const equity = Number(snapshot.account_state?.equity ?? this.account.equity);
            const usedMargin = Number(snapshot.account_state?.used_margin ?? this.account.usedMargin);
            this.account = {
              ...this.account,
              balance,
              equity,
              usedMargin,
              freeMargin: equity - usedMargin,
              marginLevel: usedMargin > 0 ? (equity / usedMargin) * 100 : null,
              floatingPnl: equity - balance,
            };
          }
          this.orders = Array.isArray(snapshot.orders) ? snapshot.orders : [];
          this.positions = (Array.isArray(snapshot.positions) ? snapshot.positions : []).map((p) =>
            this.enrichPositionWithSlTpAndPnl(p),
          );
          this.attachRecentEntryVectorsToPositions();
        }

        // 2. Primary timeframe gap-fill every 45s (live bar is updated in real time by ws/ticks)
        if (this.client.getRateLimitCooldownMs() === 0 && nowMs - this.lastPrimaryCandleSyncMs >= 45_000) {
          const fresh = await this.client.getCandleHistory(this.accountId, {
            instrument: this.config.instrument,
            timeframe: this.config.timeframe,
            from: nowIso,
            count: this.candles.length < 60 ? -300 : -30,
            priceType: 'both',
          });
          this.lastPrimaryCandleSyncMs = Date.now();
          if (fresh.length > 0) {
            this.candles = this.mergeCandles(this.candles, fresh, 360);
            didSync = true;
          }
        }

        // 3. M5 alignment sync every 3 minutes
        if (this.client.getRateLimitCooldownMs() === 0 && nowMs - this.lastM5SyncMs >= 180_000) {
          const m5 = await this.client.getCandleHistory(this.accountId, {
            instrument: this.config.instrument,
            timeframe: 'M5',
            from: nowIso,
            count: this.m5Candles.length < 30 ? -100 : -20,
            priceType: 'both',
          });
          this.lastM5SyncMs = Date.now();
          if (m5.length > 0) {
            this.m5Candles = this.mergeCandles(this.m5Candles, m5, 120);
            didSync = true;
          }
        }

        // 4. M15 alignment sync every 5 minutes
        if (this.client.getRateLimitCooldownMs() === 0 && nowMs - this.lastM15SyncMs >= 300_000) {
          const m15 = await this.client.getCandleHistory(this.accountId, {
            instrument: this.config.instrument,
            timeframe: 'M15',
            from: nowIso,
            count: this.m15Candles.length < 30 ? -80 : -20,
            priceType: 'both',
          });
          this.lastM15SyncMs = Date.now();
          if (m15.length > 0) {
            this.m15Candles = this.mergeCandles(this.m15Candles, m15, 90);
            didSync = true;
          }
        }

        // 5. Realized deals reconciliation every 90s
        if (this.client.getRateLimitCooldownMs() === 0 && nowMs - this.lastDealsSyncMs >= 90_000) {
          const dealsFromIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
          const deals = await this.client.getDealsHistory(this.accountId, {
            from: dealsFromIso,
            to: nowIso,
            limit: 30,
          });
          this.lastDealsSyncMs = Date.now();
          if (deals.length > 0) {
            this.recentDeals = deals.slice().reverse();
            this.ingestNewClosedDeals(deals, false);
            didSync = true;
          }
        }

        // 6. Real-time Exness instrument market conditions sync (every 60s, or 15s on session transition)
        const expectedSession = evaluateExnessTradeSessionsAt(
          this.instrumentConditions?.trade_sessions,
          this.client.getServerNow(),
        );
        const liveTickFresh =
          this.latestTick !== null && nowMs - this.latestTick.receivedAtMs < 20_000;
        const conditionsMismatched =
          this.instrumentConditions !== null &&
          ((expectedSession.known && expectedSession.tradeMode !== this.instrumentConditions.trade_mode) ||
            (liveTickFresh && this.instrumentConditions.trade_mode !== 'enabled'));
        const condIntervalMs = conditionsMismatched ? 15_000 : 60_000;

        if (
          this.client.getRateLimitCooldownMs() === 0 &&
          nowMs - this.lastConditionsSyncMs >= condIntervalMs
        ) {
          const prevMode = this.instrumentConditions?.trade_mode;
          const freshConditions = await this.client.getInstrumentCondition(
            this.accountId,
            this.config.instrument,
          );
          this.lastConditionsSyncMs = Date.now();
          this.instrumentConditions = freshConditions;
          if (prevMode !== freshConditions.trade_mode) {
            this.addLog(
              'CONNECTION',
              `Exness ${this.config.instrument} trade_mode updated: ${freshConditions.trade_mode ?? 'unknown'}.`,
            );
            didSync = true;
          }

          if (
            this.autoSwitchedTo247 &&
            this.config.instrument === 'XAUUSD247' &&
            this.availableGoldInstruments.includes('XAUUSD')
          ) {
            const stdCond = await this.client
              .getInstrumentCondition(this.accountId, 'XAUUSD')
              .catch(() => null);
            if (stdCond?.trade_mode === 'enabled') {
              this.config.instrument = 'XAUUSD';
              this.autoSwitchedTo247 = false;
              this.instrumentConditions = stdCond;
              this.recentTicks = [];
              this.tickTimestampsMs = [];
              this.latestTick = null;
              this.trainedQuant = null;
              await this.refreshCandlesAndDeals(false);
              this.disconnectStreams();
              await this.startStreams();
              this.addLog('CONNECTION', 'Primary XAUUSD market reopened on Exness; switched from XAUUSD247 to XAUUSD.');
              didSync = true;
            }
          }
        }

        if (didSync) {
          if (this.lastError?.includes('REQUEST_RATE_LIMIT') || this.lastError?.includes('3015')) {
            this.lastError = null;
          }
          this.recomputeQuantAndSizing(true);
          await this.evaluateAutomationCycle();
          this.emitState();
        }
      } catch (err) {
        if (!this.handleRateLimitInBackground(err)) {
          this.lastError = err instanceof Error ? err.message : 'Sync cycle failed.';
        }
      } finally {
        this.pollInFlight = false;
      }
    }, 15_000);
  }

  private attachRecentEntryVectorsToPositions(): void {
    if (!this.lastSubmittedVector) return;
    if (Date.now() - this.lastSubmittedVector.atMs > 30_000) {
      this.lastSubmittedVector = null;
      return;
    }
    for (const pos of this.positions) {
      if (!this.activeEntryVectors.has(pos.position_id)) {
        this.activeEntryVectors.set(pos.position_id, {
          vector: this.lastSubmittedVector.vector,
          riskUsd: this.lastSubmittedVector.riskUsd,
        });
      }
    }
  }

  private handleIncomingTick(tick: LiveTick): void {
    const prevMid = this.latestTick?.mid;
    const direction: LiveTick['direction'] =
      prevMid === undefined
        ? 'flat'
        : tick.mid > prevMid
          ? 'up'
          : tick.mid < prevMid
            ? 'down'
            : 'flat';
    const enrichedTick: LiveTick = { ...tick, direction };
    this.latestTick = enrichedTick;
    this.recentTicks.unshift(enrichedTick);
    if (this.recentTicks.length > 25) {
      this.recentTicks.length = 25;
    }

    const nowMs = tick.receivedAtMs || Date.now();
    this.tickTimestampsMs.push(nowMs);
    const cutoff = nowMs - 5000;
    while (this.tickTimestampsMs.length > 0 && this.tickTimestampsMs[0] < cutoff) {
      this.tickTimestampsMs.shift();
    }

    // Update primary + M5 + M15 candles live in memory from WS ticks (zero REST calls)
    const primaryUpdate = this.updateCandleSeriesWithTick(
      this.candles,
      timeframeMs(this.config.timeframe),
      tick,
      nowMs,
      360,
    );
    if (this.config.timeframe !== 'M5') {
      this.updateCandleSeriesWithTick(this.m5Candles, timeframeMs('M5'), tick, nowMs, 120);
    } else {
      this.m5Candles = this.candles.slice(-120);
    }
    if (this.config.timeframe !== 'M15') {
      this.updateCandleSeriesWithTick(this.m15Candles, timeframeMs('M15'), tick, nowMs, 90);
    } else {
      this.m15Candles = this.candles.slice(-90);
    }

    this.positions = this.positions.map((p) => this.enrichPositionWithSlTpAndPnl(p));
    this.recomputeQuantAndSizing(primaryUpdate.openedNew);

    let paperNeedsSnapshotEmit = false;
    if (this.config.tradingMode === 'paper' && this.instrumentConditions) {
      const stepRes = this.paperEngine.onTick({
        tick: enrichedTick,
        config: this.config,
        conditions: this.instrumentConditions,
        math: this.math,
      });
      for (const ev of stepRes.logEvents) {
        this.addLog(ev.type, ev.message);
        paperNeedsSnapshotEmit = true;
      }
      if (stepRes.feedbackItems.length > 0) {
        for (const item of stepRes.feedbackItems) {
          this.closedLoopOutcomes.push(item);
          if (this.closedLoopOutcomes.length > 100) {
            this.closedLoopOutcomes.shift();
          }
          this.addLog(
            'MODEL_UPDATE',
            `[PAPER] Closed-loop SGD update: ${item.pnlUsd >= 0 ? '+' : ''}$${item.pnlUsd.toFixed(2)} (${item.returnR.toFixed(2)}R).`,
          );
        }
        this.recomputeQuantAndSizing(true);
        paperNeedsSnapshotEmit = true;
      }
    } else {
      void this.manageOpenPositionsExits();
    }

    void this.evaluateAutomationCycle();

    if (primaryUpdate.openedNew || paperNeedsSnapshotEmit) {
      this.emitState();
    } else {
      this.emitFastTickDelta(primaryUpdate.latestBar);
    }
  }

  private scheduleTransactionSync(): void {
    if (this.txSyncTimer) {
      clearTimeout(this.txSyncTimer);
    }
    this.txSyncTimer = setTimeout(async () => {
      this.txSyncTimer = null;
      if (!this.connected || !this.client || !this.accountId) return;
      try {
        const snap = await this.client.getTradingSnapshot(this.accountId);
        this.lastSnapshotSyncMs = Date.now();
        this.orders = Array.isArray(snap.orders) ? snap.orders : [];
        this.positions = (Array.isArray(snap.positions) ? snap.positions : []).map((p) =>
          this.enrichPositionWithSlTpAndPnl(p),
        );
        this.attachRecentEntryVectorsToPositions();

        const now = new Date();
        const dealsFromIso = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
        const deals = await this.client
          .getDealsHistory(this.accountId, {
            from: dealsFromIso,
            to: now.toISOString(),
            limit: 20,
          })
          .catch(() => [] as HistoricalDeal[]);
        this.lastDealsSyncMs = Date.now();
        if (deals.length > 0) {
          this.recentDeals = deals.slice().reverse();
          const retrained = this.ingestNewClosedDeals(deals, false);
          if (retrained) {
            this.recomputeQuantAndSizing(true);
          }
        }
        this.emitState();
      } catch (err) {
        this.handleRateLimitInBackground(err);
      }
    }, 1200);
  }

  private handleServerEvent(raw: Record<string, unknown>): void {
    const eventType = typeof raw.event_type === 'string' ? raw.event_type : '';
    if (eventType === 'account_state' && this.account) {
      const state = raw.account_state as { balance?: string; equity?: string; used_margin?: string } | undefined;
      if (state) {
        const balance = Number(state.balance ?? this.account.balance);
        const equity = Number(state.equity ?? this.account.equity);
        const usedMargin = Number(state.used_margin ?? this.account.usedMargin);
        this.account = {
          ...this.account,
          balance,
          equity,
          usedMargin,
          freeMargin: equity - usedMargin,
          marginLevel: usedMargin > 0 ? (equity / usedMargin) * 100 : null,
          floatingPnl: equity - balance,
        };
      }
      this.emitState();
    } else if (eventType === 'trading_state_snapshot') {
      const snapOrders = Array.isArray(raw.orders) ? (raw.orders as ActiveOrder[]) : null;
      const snapPositions = Array.isArray(raw.positions) ? (raw.positions as OpenPosition[]) : null;
      if (snapOrders) this.orders = snapOrders;
      if (snapPositions) {
        this.positions = snapPositions.map((p) => this.enrichPositionWithSlTpAndPnl(p));
        this.attachRecentEntryVectorsToPositions();
      }
      this.emitState();
    } else if (eventType === 'hmr_snapshot' || eventType === 'hmr_event') {
      const hmrActive = Boolean(raw.hmr_active ?? raw.active);
      if (this.account) {
        this.account = { ...this.account, hmrActive };
      }
      this.emitState();
    } else if (eventType === 'transaction_event') {
      const tx = raw as unknown as ExnessTransactionEvent;
      this.addLog(
        'EXECUTION',
        `Transaction ${tx.status ?? 'updated'}: op ${tx.operation_id ?? 'n/a'}${tx.error_message ? ` (${tx.error_message})` : ''}`,
        { operationId: tx.operation_id, status: tx.status },
      );
      this.scheduleTransactionSync();
    }
  }

  private recomputeQuantAndSizing(forceRetrain = false): void {
    if (!this.account || !this.instrumentConditions) {
      this.math = null;
      this.sizingPreview = null;
      return;
    }

    const nowMs = Date.now();
    const shouldTrain =
      forceRetrain ||
      this.trainedQuant === null ||
      this.candles.length !== this.trainedQuant.trainedBarCount ||
      nowMs - this.lastRetrainMs >= 4000;

    if (shouldTrain) {
      this.trainedQuant = trainQuantContext({
        candles: this.candles,
        m5Candles: this.m5Candles,
        m15Candles: this.m15Candles,
        config: this.config,
        closedLoopOutcomes: this.closedLoopOutcomes,
      });
      this.lastRetrainMs = nowMs;
    }

    if (!this.trainedQuant) {
      this.math = null;
      this.sizingPreview = null;
      return;
    }

    const cutoff = nowMs - 5000;
    while (this.tickTimestampsMs.length > 0 && this.tickTimestampsMs[0] < cutoff) {
      this.tickTimestampsMs.shift();
    }

    const contractSize = Number(this.instrumentConditions.contract_size || '100');
    const math = evaluateFastTickState(this.trainedQuant, {
      candles: this.candles,
      recentTicks: this.recentTicks,
      latestTick: this.latestTick,
      ticksPer5Sec: this.tickTimestampsMs.length,
      config: this.config,
      contractSize,
      hmrActive: this.account.hmrActive,
      nySession: this.getCurrentNySessionStatus(),
    });
    this.math = math;

    const side: 'buy' | 'sell' =
      math.signal === 'SELL'
        ? 'sell'
        : math.signal === 'BUY'
          ? 'buy'
          : math.modelProbabilityUp >= 0.5
            ? 'buy'
            : 'sell';

    const entryPrice = this.latestTick
      ? side === 'buy'
        ? this.latestTick.ask
        : this.latestTick.bid
      : math.currentPrice;

    const slDist = math.atr14 * this.config.slAtrMultiplier;
    const tpDist = math.atr14 * this.config.tpAtrMultiplier;
    const digits = this.instrumentConditions.point_digits ?? 2;

    const sl = Number((side === 'buy' ? entryPrice - slDist : entryPrice + slDist).toFixed(digits));
    const tp = Number((side === 'buy' ? entryPrice + tpDist : entryPrice - tpDist).toFixed(digits));

    const sizingAccount = this.getEffectiveSizingAccount() ?? this.account;
    this.sizingPreview = calculateStrictOnePercentSizing({
      account: sizingAccount,
      conditions: this.instrumentConditions,
      side,
      entryPrice,
      stopLossPrice: sl,
      takeProfitPrice: tp,
      requestedRiskPercent: this.config.riskPercent,
      targetLots: this.config.targetLots,
      maxProfitTargetUsd: this.config.maxProfitTargetUsd,
      kalmanPrice: math.kalmanPrice,
      atr14: math.atr14,
    });
  }

  private async manageOpenPositionsExits(): Promise<void> {
    if (this.config.tradingMode === 'paper') return;
    if (!this.client || !this.accountId || !this.latestTick || !this.instrumentConditions) {
      return;
    }

    const digits = this.instrumentConditions.point_digits ?? 2;
    const volMin = Number(this.instrumentConditions.volume_min || '0.01');
    const volStep = Number(this.instrumentConditions.volume_step || '0.01');
    const volDecimals = (this.instrumentConditions.volume_step || '0.01').includes('.')
      ? (this.instrumentConditions.volume_step || '0.01').split('.')[1].length
      : 2;
    const contractSize = Number(this.instrumentConditions.contract_size || '100');

    for (const pos of this.positions) {
      if (pos.instrument !== this.latestTick.instrument) continue;
      if (this.positionModifyInFlight.has(pos.position_id)) continue;

      const openPrice = Number(pos.open_price);
      const vol = Number(pos.volume);
      if (!Number.isFinite(openPrice) || !Number.isFinite(vol) || vol <= 0) continue;

      const currentPrice = pos.direction === 'buy' ? this.latestTick.bid : this.latestTick.ask;
      const profitDist = pos.direction === 'buy' ? currentPrice - openPrice : openPrice - currentPrice;
      const livePnl = profitDist * vol * contractSize;

      // Stage 1: Partial Take-Profit (+60% of $5 target = +$3.00) + immediate break-even SL lock
      const partialTriggerUsd = Math.max(1.5, this.config.maxProfitTargetUsd * 0.6);
      if (
        this.config.enablePartialTakeProfit &&
        !this.partialTakenPositionIds.has(pos.position_id) &&
        livePnl >= partialTriggerUsd &&
        vol >= volMin * 2
      ) {
        const rawPartial = Math.floor((vol * 0.6) / volStep) * volStep;
        const partialVol = Math.max(volMin, Math.min(vol - volMin, rawPartial));
        if (partialVol >= volMin && vol - partialVol >= volMin) {
          this.positionModifyInFlight.add(pos.position_id);
          this.partialTakenPositionIds.add(pos.position_id);
          try {
            const volStr = formatDecimalFixed(partialVol, volDecimals);
            const ack = await this.client.closePosition(this.accountId, pos.position_id, {
              volume: volStr,
            });
            this.addLog(
              'ORDER_ACK',
              `Partial TP banked on #${pos.position_id}: closed ${volStr} lots at +$${livePnl.toFixed(2)} unrealized.`,
              { operationId: ack.operation_id, status: ack.status },
            );

            // Immediately move SL to break-even for remaining runner
            const sltpOrder = this.orders.find(
              (o) => o.position_id === pos.position_id && o.order_type === 'sltp',
            );
            if (sltpOrder) {
              const buffer = this.latestTick.spread * 0.5;
              const beSl =
                pos.direction === 'buy' ? openPrice + buffer : openPrice - buffer;
              await this.client.modifyOrder(this.accountId, sltpOrder.order_id, {
                stop_loss_price: formatDecimalFixed(beSl, digits),
                comment: 'AQ Partial-TP BreakEven',
              });
              this.breakEvenMovedPositionIds.add(pos.position_id);
            }
          } catch (err) {
            this.partialTakenPositionIds.delete(pos.position_id);
            this.addLog(
              'ERROR',
              `Partial TP failed for #${pos.position_id}: ${err instanceof Error ? err.message : 'unknown error'}`,
            );
          } finally {
            this.positionModifyInFlight.delete(pos.position_id);
          }
          continue;
        }
      }

      if (!pos.stop_loss_price) continue;
      const slPrice = Number(pos.stop_loss_price);
      const initialRiskDist = Math.abs(openPrice - slPrice);
      if (!Number.isFinite(initialRiskDist) || initialRiskDist <= 0) continue;

      const sltpOrder = this.orders.find(
        (o) => o.position_id === pos.position_id && o.order_type === 'sltp',
      );
      if (!sltpOrder) continue;

      // Stage 2: Standard Break-Even Lock at +0.65R
      if (
        this.config.enableBreakEvenLock &&
        !this.breakEvenMovedPositionIds.has(pos.position_id) &&
        profitDist >= 0.65 * initialRiskDist
      ) {
        const buffer = this.latestTick.spread * 0.5;
        const newSl =
          pos.direction === 'buy'
            ? Math.max(slPrice, openPrice + buffer)
            : Math.min(slPrice, openPrice - buffer);

        if (
          (pos.direction === 'buy' && newSl > slPrice) ||
          (pos.direction === 'sell' && newSl < slPrice)
        ) {
          this.positionModifyInFlight.add(pos.position_id);
          this.breakEvenMovedPositionIds.add(pos.position_id);
          try {
            const ack = await this.client.modifyOrder(this.accountId, sltpOrder.order_id, {
              stop_loss_price: formatDecimalFixed(newSl, digits),
              comment: 'AQ 0.65R BreakEven',
            });
            this.lastTrailedSlByPosition.set(pos.position_id, { price: newSl, atMs: Date.now() });
            this.addLog(
              'RISK_GUARD',
              `Moved position #${pos.position_id} SL to break-even $${formatDecimalFixed(newSl, digits)}`,
              { operationId: ack.operation_id, status: ack.status },
            );
          } catch (err) {
            this.breakEvenMovedPositionIds.delete(pos.position_id);
            this.addLog(
              'ERROR',
              `Break-even modification failed for #${pos.position_id}: ${err instanceof Error ? err.message : 'unknown error'}`,
            );
          } finally {
            this.positionModifyInFlight.delete(pos.position_id);
          }
          continue;
        }
      }

      // Stage 3: Kalman Trailing Stop after partial TP or break-even lock
      if (
        this.config.enableKalmanTrailing &&
        this.math &&
        (this.partialTakenPositionIds.has(pos.position_id) ||
          this.breakEvenMovedPositionIds.has(pos.position_id))
      ) {
        const lastTrail = this.lastTrailedSlByPosition.get(pos.position_id);
        const now = Date.now();
        if (lastTrail && now - lastTrail.atMs < 2500) continue;

        const trailStep = Math.max(0.08, this.math.atr14 * 0.15);
        const candidateSl =
          pos.direction === 'buy'
            ? this.math.kalmanPrice - 0.45 * this.math.atr14
            : this.math.kalmanPrice + 0.45 * this.math.atr14;

        const validTrail =
          pos.direction === 'buy'
            ? candidateSl > slPrice + trailStep && candidateSl < currentPrice - this.latestTick.spread
            : candidateSl < slPrice - trailStep && candidateSl > currentPrice + this.latestTick.spread;

        if (validTrail) {
          this.positionModifyInFlight.add(pos.position_id);
          try {
            const ack = await this.client.modifyOrder(this.accountId, sltpOrder.order_id, {
              stop_loss_price: formatDecimalFixed(candidateSl, digits),
              comment: 'AQ Kalman Trail SL',
            });
            this.lastTrailedSlByPosition.set(pos.position_id, {
              price: candidateSl,
              atMs: now,
            });
            this.addLog(
              'RISK_GUARD',
              `Kalman trailing SL updated for #${pos.position_id} -> $${formatDecimalFixed(candidateSl, digits)}`,
              { operationId: ack.operation_id, status: ack.status },
            );
          } catch {
            // Ignore transient SL trail modification errors
          } finally {
            this.positionModifyInFlight.delete(pos.position_id);
          }
        }
      }
    }
  }

  private async evaluateAutomationCycle(): Promise<void> {
    if (!this.connected || !this.math || !this.sizingPreview) return;

    const effectiveAccount = this.getEffectiveSizingAccount();
    if (!effectiveAccount) return;

    if (this.config.tradingMode === 'live' && this.dailyStartEquity && this.dailyStartEquity > 0) {
      const ddPct = ((this.dailyStartEquity - effectiveAccount.equity) / this.dailyStartEquity) * 100;
      if (ddPct >= this.config.dailyMaxDrawdownPercent && !this.circuitBreakerTripped) {
        this.circuitBreakerTripped = true;
        this.autoTradingArmed = false;
        this.circuitBreakerReason = `Daily equity drawdown ${ddPct.toFixed(2)}% hit ${this.config.dailyMaxDrawdownPercent.toFixed(2)}% limit.`;
        this.addLog('RISK_GUARD', `Circuit breaker tripped: ${this.circuitBreakerReason}`);
        this.emitState();
        return;
      }
    }

    if (!this.autoTradingArmed || this.circuitBreakerTripped || this.orderInFlight) return;
    if (this.math.signal === 'HOLD') return;

    const ny = this.getCurrentNySessionStatus();
    if (this.config.nySessionOnly && !ny.isOpen) return;
    if (this.config.tradingMode === 'paper' && !ny.exnessMarketOpen) return;

    const activeOrders = this.getDisplayedOrders();
    const activePositions = this.getDisplayedPositions();
    const activeLimitOrders = activeOrders.filter((o) => o.order_type === 'limit');
    if (activePositions.length + activeLimitOrders.length >= this.config.maxConcurrentPositions) {
      return;
    }

    if (Date.now() - this.lastExecutionAtMs < 15_000) return;

    if (!this.sizingPreview.marginApproved) {
      this.addLog('RISK_GUARD', `Entry blocked: ${this.sizingPreview.rejectionReason}`);
      return;
    }

    const side: 'buy' | 'sell' = this.math.signal === 'BUY' ? 'buy' : 'sell';
    await this.executeOrder(side, 'Auto-Scalper');
  }

  async executeOrder(side: 'buy' | 'sell', sourceLabel = 'Manual Scalp'): Promise<Record<string, unknown>> {
    if (!this.client || !this.accountId || !this.instrumentConditions) {
      throw new Error('Exness account is not connected.');
    }
    const isPaper = this.config.tradingMode === 'paper';
    const sizingAccount = this.getEffectiveSizingAccount();
    if (!sizingAccount) {
      throw new Error('Account overview is not loaded.');
    }
    if (this.orderInFlight) {
      throw new Error('Another order execution is already awaiting confirmation.');
    }

    const ny = this.getCurrentNySessionStatus();
    if (this.config.nySessionOnly && !ny.isOpen) {
      throw new Error(
        `New York Session Lock active (${ny.pktWindowLabel}). Current PKT time is ${ny.pktNowFormatted}. Disable "NY Session Only (PKT)" in strategy parameters to override.`,
      );
    }
    if (isPaper && !ny.exnessMarketOpen) {
      throw new Error(
        `Exness ${this.config.instrument} market is currently closed (${ny.exnessTradeMode}). Paper execution waits for live Exness quotes.`,
      );
    }

    this.recomputeQuantAndSizing(false);
    if (!this.math || !this.sizingPreview) {
      throw new Error('Insufficient real candle history to calibrate ATR stop-loss and 1% lot size.');
    }
    if (isPaper && !this.latestTick) {
      throw new Error('Waiting for live Exness bid/ask tick to execute paper order on real prices.');
    }

    const entryPrice = this.latestTick
      ? side === 'buy'
        ? this.latestTick.ask
        : this.latestTick.bid
      : this.math.currentPrice;
    const digits = this.instrumentConditions.point_digits ?? 2;
    const slDist = this.math.atr14 * this.config.slAtrMultiplier;
    const tpDist = this.math.atr14 * this.config.tpAtrMultiplier;
    const slPrice = Number((side === 'buy' ? entryPrice - slDist : entryPrice + slDist).toFixed(digits));
    const tpPrice = Number((side === 'buy' ? entryPrice + tpDist : entryPrice - tpDist).toFixed(digits));

    const sizing = calculateStrictOnePercentSizing({
      account: sizingAccount,
      conditions: this.instrumentConditions,
      side,
      entryPrice,
      stopLossPrice: slPrice,
      takeProfitPrice: tpPrice,
      requestedRiskPercent: this.config.riskPercent,
      targetLots: this.config.targetLots,
      maxProfitTargetUsd: this.config.maxProfitTargetUsd,
      kalmanPrice: this.math.kalmanPrice,
      atr14: this.math.atr14,
    });

    if (!sizing.marginApproved) {
      throw new Error(sizing.rejectionReason ?? 'Order rejected by 1% risk & margin guard.');
    }

    // Recompute SL/TP relative to actual order price (limit pullback vs market)
    const isLimitPullback = this.config.executionMode === 'limit_pullback';
    const orderEntryRef = isLimitPullback ? sizing.limitPullbackPrice : entryPrice;
    const finalSlPrice = Number(
      (side === 'buy'
        ? orderEntryRef - sizing.stopDistancePrice
        : orderEntryRef + sizing.stopDistancePrice
      ).toFixed(digits),
    );
    const finalTpPrice = Number(
      (side === 'buy'
        ? orderEntryRef + sizing.rewardDistancePrice
        : orderEntryRef - sizing.rewardDistancePrice
      ).toFixed(digits),
    );

    const vector = extractLatestFeatureVector(this.candles, this.latestTick?.spread);
    if (vector) {
      this.lastSubmittedVector = {
        vector,
        riskUsd: sizing.actualRiskUsd,
        atMs: Date.now(),
      };
    }

    if (isPaper) {
      this.lastExecutionAtMs = Date.now();
      const lotsNum = Number(sizing.validatedLots);
      const prob =
        side === 'buy' ? this.math.modelProbabilityUp : this.math.modelProbabilityDown;
      if (isLimitPullback) {
        const ord = this.paperEngine.placeLimitOrder({
          instrument: this.config.instrument,
          side,
          volume: lotsNum,
          limitPrice: orderEntryRef,
          stopLossPrice: finalSlPrice,
          takeProfitPrice: finalTpPrice,
          riskUsd: sizing.actualRiskUsd,
          probability: prob,
          vector: vector ?? undefined,
          ttlMs: 25_000,
        });
        this.addLog(
          'ORDER_ACK',
          `[PAPER] ${sourceLabel} LIMIT ${side.toUpperCase()} ${sizing.validatedLots} ${this.config.instrument} @ $${orderEntryRef.toFixed(digits)} (SL $${finalSlPrice.toFixed(digits)}, TP $${finalTpPrice.toFixed(digits)} [+$${sizing.expectedProfitUsd.toFixed(2)}])`,
          { operationId: ord.orderId, status: 'paper_pending' },
        );
        this.emitState();
        return {
          ack: { operation_id: ord.orderId, status: 'paper_pending' },
          sizing,
        };
      }

      const pos = this.paperEngine.openMarketPosition({
        instrument: this.config.instrument,
        side,
        volume: lotsNum,
        entryPrice: orderEntryRef,
        stopLossPrice: finalSlPrice,
        takeProfitPrice: finalTpPrice,
        riskUsd: sizing.actualRiskUsd,
        probability: prob,
        vector: vector ?? undefined,
      });
      this.addLog(
        'ORDER_ACK',
        `[PAPER] ${sourceLabel} MARKET ${side.toUpperCase()} ${sizing.validatedLots} ${this.config.instrument} @ $${orderEntryRef.toFixed(digits)} (SL $${finalSlPrice.toFixed(digits)}, TP $${finalTpPrice.toFixed(digits)} [+$${sizing.expectedProfitUsd.toFixed(2)}], Risk ${sizing.actualRiskPercent.toFixed(2)}%)`,
        { operationId: pos.positionId, status: 'paper_filled' },
      );
      this.recomputeQuantAndSizing(false);
      this.emitState();
      return {
        ack: { operation_id: pos.positionId, status: 'paper_filled' },
        sizing,
      };
    }

    this.orderInFlight = true;
    this.lastExecutionAtMs = Date.now();
    try {
      const idempotencyKey = createIdempotencyKey('xau');
      const slStr = formatDecimalFixed(finalSlPrice, digits);
      const tpStr = formatDecimalFixed(finalTpPrice, digits);
      const comment = `AQ ${sourceLabel} ${sizing.validatedLots}L TP$${sizing.expectedProfitUsd.toFixed(1)}`;

      const ack = isLimitPullback
        ? await this.client.placeLimitOrder(
            this.accountId,
            {
              instrument: this.config.instrument,
              side,
              type: 'limit',
              volume: sizing.validatedLots,
              price: formatDecimalFixed(orderEntryRef, digits),
              stop_loss_price: slStr,
              take_profit_price: tpStr,
              comment,
            },
            idempotencyKey,
          )
        : await this.client.openPosition(
            this.accountId,
            {
              instrument: this.config.instrument,
              side,
              volume: sizing.validatedLots,
              ...(this.instrumentConditions.exec_mode === 'instant'
                ? { price: formatDecimalFixed(entryPrice, digits), deviation: '30' }
                : {}),
              stop_loss_price: slStr,
              take_profit_price: tpStr,
              comment,
            },
            idempotencyKey,
          );

      this.addLog(
        'ORDER_ACK',
        `${sourceLabel} ${isLimitPullback ? 'LIMIT' : 'MARKET'} ${side.toUpperCase()} ${sizing.validatedLots} ${this.config.instrument} @ $${orderEntryRef.toFixed(digits)} (SL $${slStr}, TP $${tpStr} [+$${sizing.expectedProfitUsd.toFixed(2)}], Risk ${sizing.actualRiskPercent.toFixed(2)}%)`,
        { operationId: ack.operation_id, status: ack.status },
      );

      if (isLimitPullback) {
        const preExistingOrderIds = new Set(this.orders.map((o) => o.order_id));
        setTimeout(async () => {
          try {
            if (!this.client || !this.accountId) return;
            const snap = await this.client.getTradingSnapshot(this.accountId);
            const resting = (Array.isArray(snap.orders) ? snap.orders : []).filter(
              (o) =>
                o.order_type === 'limit' &&
                !preExistingOrderIds.has(o.order_id) &&
                o.instrument === this.config.instrument,
            );
            for (const ord of resting) {
              await this.client.cancelOrder(this.accountId, ord.order_id);
              this.addLog(
                'ORDER_ACK',
                `Cancelled unfilled pullback limit order #${ord.order_id} after 25s TTL.`,
              );
            }
          } catch {
            // Non-fatal TTL cleanup
          }
        }, 25_000);
      }

      setTimeout(async () => {
        try {
          if (!this.client || !this.accountId) return;
          const status = await this.client.getOperationStatus(this.accountId, ack.operation_id);
          this.addLog(
            'EXECUTION',
            `Operation #${ack.operation_id} status: ${status.status}${status.error_message ? ` (${status.error_message})` : ''}`,
            { operationId: ack.operation_id, status: status.status },
          );
          const snap = await this.client.getTradingSnapshot(this.accountId);
          this.orders = Array.isArray(snap.orders) ? snap.orders : [];
          this.positions = (Array.isArray(snap.positions) ? snap.positions : []).map((p) =>
            this.enrichPositionWithSlTpAndPnl(p),
          );
          this.attachRecentEntryVectorsToPositions();
          this.emitState();
        } catch {
          // Non-fatal background reconciliation
        }
      }, 1200);

      this.emitState();
      return { ack, sizing };
    } finally {
      this.orderInFlight = false;
    }
  }

  async closeSinglePosition(positionId: string): Promise<void> {
    if (this.config.tradingMode === 'paper') {
      const res = this.paperEngine.closeSinglePosition(
        positionId,
        this.latestTick,
        this.getEffectiveContractSize(),
      );
      if (!res) {
        throw new Error(`Paper position #${positionId} not found.`);
      }
      this.addLog(
        'EXECUTION',
        `[PAPER] Manually closed #${positionId} @ $${res.trade.exitPrice.toFixed(this.getEffectivePointDigits())} · Net ${res.trade.pnlUsd >= 0 ? '+' : ''}$${res.trade.pnlUsd.toFixed(2)} (${res.trade.outcome}).`,
      );
      if (res.feedback) {
        this.closedLoopOutcomes.push(res.feedback);
        if (this.closedLoopOutcomes.length > 100) this.closedLoopOutcomes.shift();
      }
      this.recomputeQuantAndSizing(true);
      this.emitState();
      return;
    }

    if (!this.client || !this.accountId) {
      throw new Error('Exness account is not connected.');
    }
    this.manualClosingPositionIds.add(positionId);
    const ack = await this.client.closePosition(this.accountId, positionId);
    this.addLog('ORDER_ACK', `Close requested for position #${positionId}`, {
      operationId: ack.operation_id,
      status: ack.status,
    });
    setTimeout(async () => {
      try {
        if (!this.client || !this.accountId) return;
        const snap = await this.client.getTradingSnapshot(this.accountId);
        this.lastSnapshotSyncMs = Date.now();
        this.orders = Array.isArray(snap.orders) ? snap.orders : [];
        this.positions = (Array.isArray(snap.positions) ? snap.positions : []).map((p) =>
          this.enrichPositionWithSlTpAndPnl(p),
        );
        this.emitState();
      } catch (err) {
        this.handleRateLimitInBackground(err);
      }
    }, 1000);
    this.emitState();
  }

  async emergencyCloseAll(): Promise<void> {
    this.autoTradingArmed = false;
    if (this.config.tradingMode === 'paper') {
      const res = this.paperEngine.closeAll(this.latestTick, this.getEffectiveContractSize());
      for (const fb of res.feedbackItems) {
        this.closedLoopOutcomes.push(fb);
        if (this.closedLoopOutcomes.length > 100) this.closedLoopOutcomes.shift();
      }
      this.addLog(
        'RISK_GUARD',
        `[PAPER] Paused bot and closed ${res.closedTrades.length} paper position(s).`,
      );
      this.recomputeQuantAndSizing(true);
      this.emitState();
      return;
    }
    if (!this.client || !this.accountId) {
      this.emitState();
      return;
    }
    const open = [...this.positions];
    for (const pos of open) {
      try {
        this.manualClosingPositionIds.add(pos.position_id);
        const ack = await this.client.closePosition(this.accountId, pos.position_id);
        this.addLog('RISK_GUARD', `Emergency close sent for #${pos.position_id}`, {
          operationId: ack.operation_id,
          status: ack.status,
        });
      } catch (err) {
        this.addLog(
          'ERROR',
          `Emergency close failed for #${pos.position_id}: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
      }
    }
    const pendingLimits = this.orders.filter((o) => o.order_type === 'limit');
    for (const ord of pendingLimits) {
      try {
        await this.client.cancelOrder(this.accountId, ord.order_id);
      } catch {
        // Ignore cleanup errors
      }
    }
    this.emitState();
  }

  setArmed(armed: boolean): BotStatusSnapshot {
    if (armed && !this.connected) {
      throw new Error('Connect your Exness account before arming the auto-scalper.');
    }
    if (armed && this.circuitBreakerTripped) {
      throw new Error(
        this.circuitBreakerReason ?? 'Daily drawdown circuit breaker is tripped. Reset before arming.',
      );
    }
    const ny = this.getCurrentNySessionStatus();
    this.autoTradingArmed = armed;
    const modePrefix = this.config.tradingMode === 'paper' ? '[PAPER REAL-DATA] ' : '[LIVE EXNESS] ';
    this.addLog(
      'RISK_GUARD',
      armed
        ? `${modePrefix}Auto-Scalper ARMED (${this.config.targetLots.toFixed(2)} lot, +$${this.config.maxProfitTargetUsd.toFixed(2)} TP, ${this.config.riskPercent.toFixed(2)}% max risk${this.config.nySessionOnly ? `, NY Session PKT ${ny.pktWindowLabel}` : ''}).`
        : `${modePrefix}Auto-Scalper DISARMED (monitoring mode only).`,
    );
    this.emitState();
    return this.getSnapshot();
  }

  resetPaperAccount(initialEquity?: number): BotStatusSnapshot {
    const nextEq =
      typeof initialEquity === 'number' && Number.isFinite(initialEquity)
        ? Math.min(1_000_000, Math.max(50, Number(initialEquity.toFixed(2))))
        : this.config.paperInitialEquity;
    this.config.paperInitialEquity = nextEq;
    this.paperEngine.reset(nextEq);
    this.addLog(
      'RISK_GUARD',
      `[PAPER] Paper ledger reset to $${nextEq.toFixed(2)} starting equity (live Exness market data).`,
    );
    if (this.connected) {
      this.recomputeQuantAndSizing(false);
    }
    this.emitState();
    return this.getSnapshot();
  }

  resetCircuitBreaker(): BotStatusSnapshot {
    this.circuitBreakerTripped = false;
    this.circuitBreakerReason = null;
    if (this.account) {
      this.dailyStartEquity = this.account.equity;
    }
    this.addLog('RISK_GUARD', 'Daily drawdown baseline reset and circuit breaker cleared.');
    this.emitState();
    return this.getSnapshot();
  }

  async updateConfig(patch: Partial<StrategyConfig>): Promise<BotStatusSnapshot> {
    const prevInstrument = this.config.instrument;
    const prevTimeframe = this.config.timeframe;
    const prevTradingMode = this.config.tradingMode;

    if (patch.tradingMode === 'live' || patch.tradingMode === 'paper') {
      this.config.tradingMode = patch.tradingMode;
    }
    if (typeof patch.paperInitialEquity === 'number' && Number.isFinite(patch.paperInitialEquity)) {
      const clean = Math.min(1_000_000, Math.max(50, Number(patch.paperInitialEquity.toFixed(2))));
      this.config.paperInitialEquity = clean;
      this.paperEngine.setInitialEquity(clean);
    }
    if (this.config.tradingMode !== prevTradingMode) {
      this.autoTradingArmed = false;
      this.addLog(
        'RISK_GUARD',
        this.config.tradingMode === 'paper'
          ? `Switched to PAPER TRADING mode on real Exness ticks/candles ($${this.paperEngine.getSummary(true, this.latestTick, this.getEffectiveContractSize()).equity.toFixed(2)} paper equity).`
          : 'Switched to LIVE EXNESS trading mode (auto-scalper disarmed for safety).',
      );
    }

    if (patch.instrument !== undefined) {
      this.config.instrument = validateInstrument(patch.instrument);
    }
    if (patch.timeframe !== undefined && ['S15', 'M1', 'M5', 'M15'].includes(patch.timeframe)) {
      this.config.timeframe = patch.timeframe;
    }
    if (typeof patch.targetLots === 'number' && Number.isFinite(patch.targetLots)) {
      this.config.targetLots = Math.min(5.0, Math.max(0.01, Number(patch.targetLots.toFixed(2))));
    }
    if (typeof patch.maxProfitTargetUsd === 'number' && Number.isFinite(patch.maxProfitTargetUsd)) {
      this.config.maxProfitTargetUsd = Math.min(250.0, Math.max(0.5, Number(patch.maxProfitTargetUsd.toFixed(2))));
    }
    if (typeof patch.riskPercent === 'number' && Number.isFinite(patch.riskPercent)) {
      this.config.riskPercent = Math.min(1.0, Math.max(0.1, patch.riskPercent));
    }
    if (patch.executionMode === 'market' || patch.executionMode === 'limit_pullback') {
      this.config.executionMode = patch.executionMode;
    }
    if (typeof patch.nySessionOnly === 'boolean') {
      this.config.nySessionOnly = patch.nySessionOnly;
    }
    if (typeof patch.probabilityThreshold === 'number' && Number.isFinite(patch.probabilityThreshold)) {
      this.config.probabilityThreshold = Math.min(0.95, Math.max(0.55, patch.probabilityThreshold));
    }
    if (typeof patch.minGateAgreementPercent === 'number' && Number.isFinite(patch.minGateAgreementPercent)) {
      this.config.minGateAgreementPercent = Math.min(100, Math.max(50, Math.round(patch.minGateAgreementPercent)));
    }
    if (typeof patch.slAtrMultiplier === 'number' && Number.isFinite(patch.slAtrMultiplier)) {
      this.config.slAtrMultiplier = Math.min(3.5, Math.max(0.6, patch.slAtrMultiplier));
    }
    if (typeof patch.tpAtrMultiplier === 'number' && Number.isFinite(patch.tpAtrMultiplier)) {
      this.config.tpAtrMultiplier = Math.min(5.0, Math.max(1.0, patch.tpAtrMultiplier));
    }
    if (typeof patch.maxSpreadAtrRatio === 'number' && Number.isFinite(patch.maxSpreadAtrRatio)) {
      this.config.maxSpreadAtrRatio = Math.min(1.0, Math.max(0.05, patch.maxSpreadAtrRatio));
    }
    if (typeof patch.maxVolatilitySpikeRatio === 'number' && Number.isFinite(patch.maxVolatilitySpikeRatio)) {
      this.config.maxVolatilitySpikeRatio = Math.min(4.0, Math.max(1.1, patch.maxVolatilitySpikeRatio));
    }
    if (typeof patch.minTicksPer5Sec === 'number' && Number.isFinite(patch.minTicksPer5Sec)) {
      this.config.minTicksPer5Sec = Math.min(25, Math.max(0, Math.round(patch.minTicksPer5Sec)));
    }
    if (typeof patch.maxConcurrentPositions === 'number' && Number.isFinite(patch.maxConcurrentPositions)) {
      this.config.maxConcurrentPositions = Math.min(3, Math.max(1, Math.round(patch.maxConcurrentPositions)));
    }
    if (typeof patch.dailyMaxDrawdownPercent === 'number' && Number.isFinite(patch.dailyMaxDrawdownPercent)) {
      this.config.dailyMaxDrawdownPercent = Math.min(10.0, Math.max(1.0, patch.dailyMaxDrawdownPercent));
    }
    if (typeof patch.enableBreakEvenLock === 'boolean') {
      this.config.enableBreakEvenLock = patch.enableBreakEvenLock;
    }
    if (typeof patch.enablePartialTakeProfit === 'boolean') {
      this.config.enablePartialTakeProfit = patch.enablePartialTakeProfit;
    }
    if (typeof patch.enableKalmanTrailing === 'boolean') {
      this.config.enableKalmanTrailing = patch.enableKalmanTrailing;
    }
    if (typeof patch.requireMtfAlignment === 'boolean') {
      this.config.requireMtfAlignment = patch.requireMtfAlignment;
    }
    if (typeof patch.learningRate === 'number' && Number.isFinite(patch.learningRate)) {
      this.config.learningRate = Math.min(0.2, Math.max(0.005, patch.learningRate));
    }

    if (this.connected && this.client && this.accountId) {
      if (this.config.instrument !== prevInstrument) {
        this.autoSwitchedTo247 = false;
        this.instrumentConditions = await this.client.getInstrumentCondition(
          this.accountId,
          this.config.instrument,
        );
        this.lastConditionsSyncMs = Date.now();
        this.recentTicks = [];
        this.tickTimestampsMs = [];
        this.latestTick = null;
        this.trainedQuant = null;
        await this.refreshCandlesAndDeals(false);
        this.disconnectStreams();
        await this.startStreams();
      } else if (this.config.timeframe !== prevTimeframe) {
        this.trainedQuant = null;
        const candles = await this.client.getCandleHistory(this.accountId, {
          instrument: this.config.instrument,
          timeframe: this.config.timeframe,
          from: new Date().toISOString(),
          count: -360,
          priceType: 'both',
        });
        this.lastPrimaryCandleSyncMs = Date.now();
        if (candles.length > 0) this.candles = candles;
      }
      this.recomputeQuantAndSizing(true);
    }

    this.emitState();
    return this.getSnapshot();
  }

  async runRealWalkForwardBacktest(timeframe?: Timeframe): Promise<WalkForwardReport> {
    if (!this.client || !this.accountId || !this.connected) {
      throw new Error('Connect your Exness account to fetch real historical candles for walk-forward testing.');
    }
    const tf = timeframe ?? this.config.timeframe;
    const count = 1000;

    const candles = await this.client.getCandleHistory(this.accountId, {
      instrument: this.config.instrument,
      timeframe: tf,
      from: new Date().toISOString(),
      count: -count,
      priceType: 'both',
    });

    const contractSize = Number(this.instrumentConditions?.contract_size ?? '100');
    const initialEquity =
      this.config.tradingMode === 'paper'
        ? this.config.paperInitialEquity
        : this.account?.equity && this.account.equity > 0
          ? this.account.equity
          : this.config.paperInitialEquity;

    return runWalkForwardBacktest({
      candles,
      config: this.config,
      initialEquity,
      contractSize,
      instrument: this.config.instrument,
      timeframe: tf,
    });
  }
}
