import { formatDecimalFixed, parseLeverageRatio } from './riskEngine.ts';
import type { ClosedLoopFeedbackItem } from './quantEngine.ts';
import type {
  AccountOverview,
  ActiveOrder,
  InstrumentConditions,
  LiveTick,
  MathematicalMetrics,
  OpenPosition,
  PaperAccountSummary,
  PaperTradeRecord,
  StrategyConfig,
} from '../shared/types.ts';

interface PaperPositionInternal {
  positionId: string;
  direction: 'buy' | 'sell';
  instrument: string;
  initialVolume: number;
  volume: number;
  openPrice: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  createTime: string;
  initialRiskDist: number;
  initialRiskUsd: number;
  probability: number;
  vector?: number[];
  partialTaken: boolean;
  breakEvenMoved: boolean;
  realizedPartialUsd: number;
  lastTrailedAtMs: number;
}

interface PaperOrderInternal {
  orderId: string;
  direction: 'buy' | 'sell';
  instrument: string;
  volume: number;
  limitPrice: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  initialRiskUsd: number;
  probability: number;
  vector?: number[];
  createTime: string;
  expiresAtMs: number;
}

export interface PaperTickStepResult {
  closedTrades: PaperTradeRecord[];
  feedbackItems: ClosedLoopFeedbackItem[];
  logEvents: { type: 'ORDER_ACK' | 'EXECUTION' | 'RISK_GUARD'; message: string }[];
}

export class PaperTradingEngine {
  private initialEquity: number;
  private balance: number;
  private peakEquity: number;
  private maxDrawdownPercent = 0;
  private nextSeq = 1;
  private positions: PaperPositionInternal[] = [];
  private orders: PaperOrderInternal[] = [];
  private closedTrades: PaperTradeRecord[] = [];

  constructor(initialEquity = 1000) {
    const safe = Math.max(50, Math.min(1_000_000, initialEquity));
    this.initialEquity = safe;
    this.balance = safe;
    this.peakEquity = safe;
  }

  reset(initialEquity?: number): void {
    if (typeof initialEquity === 'number' && Number.isFinite(initialEquity)) {
      this.initialEquity = Math.max(50, Math.min(1_000_000, Number(initialEquity.toFixed(2))));
    }
    this.balance = this.initialEquity;
    this.peakEquity = this.initialEquity;
    this.maxDrawdownPercent = 0;
    this.positions = [];
    this.orders = [];
    this.closedTrades = [];
  }

  setInitialEquity(initialEquity: number): void {
    const clean = Math.max(50, Math.min(1_000_000, Number(initialEquity.toFixed(2))));
    this.initialEquity = clean;
    if (
      this.closedTrades.length === 0 &&
      this.positions.length === 0 &&
      this.orders.length === 0
    ) {
      this.balance = clean;
      this.peakEquity = clean;
      this.maxDrawdownPercent = 0;
    }
  }

  private computeUnrealizedPnlForPosition(
    pos: PaperPositionInternal,
    tick: LiveTick | null,
    contractSize: number,
  ): number {
    if (!tick || tick.instrument !== pos.instrument) return 0;
    const closePrice = pos.direction === 'buy' ? tick.bid : tick.ask;
    const diff = pos.direction === 'buy' ? closePrice - pos.openPrice : pos.openPrice - closePrice;
    return diff * pos.volume * contractSize;
  }

  private computeTotalFloatingPnl(tick: LiveTick | null, contractSize: number): number {
    let sum = 0;
    for (const pos of this.positions) {
      sum += this.computeUnrealizedPnlForPosition(pos, tick, contractSize);
    }
    return sum;
  }

  private computeUsedMargin(
    realAccount: AccountOverview | null,
    conditions: InstrumentConditions | null,
  ): number {
    if (!conditions || this.positions.length === 0) return 0;
    const contractSize = Number(conditions.contract_size || '100');
    const leverageNum = parseLeverageRatio(realAccount?.leverage ?? '2000');
    const calcMode = (conditions.calc_mode || 'cfd_leverage').toLowerCase();
    let marginPct = leverageNum === 0 ? 0 : 1 / leverageNum;
    if (calcMode !== 'forex' && calcMode !== 'cfd_leverage' && conditions.margin_percent) {
      const fixed = Number(conditions.margin_percent);
      if (Number.isFinite(fixed) && fixed > 0) marginPct = fixed / 100;
    }
    let used = 0;
    for (const pos of this.positions) {
      used +=
        calcMode === 'forex' || calcMode === 'forex_no_leverage'
          ? pos.volume * contractSize * marginPct
          : pos.volume * contractSize * pos.openPrice * marginPct;
    }
    return used;
  }

  getSizingAccountView(
    realAccount: AccountOverview | null,
    latestTick: LiveTick | null,
    conditions: InstrumentConditions | null,
  ): AccountOverview {
    const contractSize = Number(conditions?.contract_size ?? '100');
    const floatingPnl = this.computeTotalFloatingPnl(latestTick, contractSize);
    const equity = Math.max(0, this.balance + floatingPnl);
    const usedMargin = this.computeUsedMargin(realAccount, conditions);
    const freeMargin = Math.max(0, equity - usedMargin);
    return {
      accountId: realAccount ? `PAPER-${realAccount.accountId}` : 'PAPER-SIM',
      accountName: 'Paper Account (Live Exness Feed)',
      currency: realAccount?.currency ?? 'USD',
      leverage: realAccount?.leverage ?? '2000',
      marginCallLevel: realAccount?.marginCallLevel ?? '60',
      stopOutLevel: realAccount?.stopOutLevel ?? '0',
      balance: Number(this.balance.toFixed(2)),
      equity: Number(equity.toFixed(2)),
      usedMargin: Number(usedMargin.toFixed(2)),
      freeMargin: Number(freeMargin.toFixed(2)),
      marginLevel: usedMargin > 0 ? (equity / usedMargin) * 100 : null,
      floatingPnl: Number(floatingPnl.toFixed(2)),
      hmrActive: realAccount?.hmrActive ?? false,
      tradeMode: 'enabled',
      accessPoint: realAccount?.accessPoint ?? 'live-ws',
    };
  }

  openMarketPosition(params: {
    instrument: string;
    side: 'buy' | 'sell';
    volume: number;
    entryPrice: number;
    stopLossPrice: number;
    takeProfitPrice: number;
    riskUsd: number;
    probability: number;
    vector?: number[];
  }): PaperPositionInternal {
    const id = `P${String(this.nextSeq++).padStart(4, '0')}`;
    const pos: PaperPositionInternal = {
      positionId: id,
      direction: params.side,
      instrument: params.instrument,
      initialVolume: params.volume,
      volume: params.volume,
      openPrice: params.entryPrice,
      stopLossPrice: params.stopLossPrice,
      takeProfitPrice: params.takeProfitPrice,
      createTime: new Date().toISOString(),
      initialRiskDist: Math.max(0.01, Math.abs(params.entryPrice - params.stopLossPrice)),
      initialRiskUsd: Math.max(0.5, params.riskUsd),
      probability: params.probability,
      vector: params.vector,
      partialTaken: false,
      breakEvenMoved: false,
      realizedPartialUsd: 0,
      lastTrailedAtMs: 0,
    };
    this.positions.push(pos);
    return pos;
  }

  placeLimitOrder(params: {
    instrument: string;
    side: 'buy' | 'sell';
    volume: number;
    limitPrice: number;
    stopLossPrice: number;
    takeProfitPrice: number;
    riskUsd: number;
    probability: number;
    vector?: number[];
    ttlMs?: number;
  }): PaperOrderInternal {
    const id = `PO${String(this.nextSeq++).padStart(4, '0')}`;
    const ord: PaperOrderInternal = {
      orderId: id,
      direction: params.side,
      instrument: params.instrument,
      volume: params.volume,
      limitPrice: params.limitPrice,
      stopLossPrice: params.stopLossPrice,
      takeProfitPrice: params.takeProfitPrice,
      initialRiskUsd: Math.max(0.5, params.riskUsd),
      probability: params.probability,
      vector: params.vector,
      createTime: new Date().toISOString(),
      expiresAtMs: Date.now() + (params.ttlMs ?? 25_000),
    };
    this.orders.push(ord);
    return ord;
  }

  private finalizeClose(
    pos: PaperPositionInternal,
    exitPrice: number,
    contractSize: number,
    exitReason: PaperTradeRecord['exitReason'],
  ): { trade: PaperTradeRecord; feedback: ClosedLoopFeedbackItem | null } {
    const diff = pos.direction === 'buy' ? exitPrice - pos.openPrice : pos.openPrice - exitPrice;
    const finalLegUsd = diff * pos.volume * contractSize;
    const totalPnlUsd = Number((pos.realizedPartialUsd + finalLegUsd).toFixed(2));
    this.balance = Number((this.balance + finalLegUsd).toFixed(2));

    const returnR = pos.initialRiskUsd > 0 ? totalPnlUsd / pos.initialRiskUsd : 0;
    const outcome: PaperTradeRecord['outcome'] =
      exitReason === 'TP' ? 'WIN' : exitReason === 'SL' ? 'LOSS' : 'UNDECIDED';

    const trade: PaperTradeRecord = {
      tradeId: `PT${String(this.nextSeq++).padStart(4, '0')}`,
      positionId: pos.positionId,
      instrument: pos.instrument,
      side: pos.direction,
      volume: pos.initialVolume,
      entryPrice: pos.openPrice,
      exitPrice,
      stopLoss: pos.stopLossPrice,
      takeProfit: pos.takeProfitPrice,
      entryTime: pos.createTime,
      exitTime: new Date().toISOString(),
      pnlUsd: totalPnlUsd,
      returnR: Number(returnR.toFixed(2)),
      outcome,
      exitReason,
      probability: pos.probability,
    };

    this.closedTrades.unshift(trade);
    if (this.closedTrades.length > 200) {
      this.closedTrades.length = 200;
    }

    const feedback: ClosedLoopFeedbackItem | null =
      (outcome === 'WIN' || outcome === 'LOSS') && pos.vector && pos.vector.length === 10
        ? {
            vector: pos.vector,
            label: outcome === 'WIN' ? 1 : 0,
            returnR: Math.max(-2, Math.min(3, returnR)),
            pnlUsd: totalPnlUsd,
          }
        : null;

    return { trade, feedback };
  }

  onTick(params: {
    tick: LiveTick;
    config: StrategyConfig;
    conditions: InstrumentConditions;
    math: MathematicalMetrics | null;
  }): PaperTickStepResult {
    const { tick, config, conditions, math } = params;
    const contractSize = Number(conditions.contract_size || '100');
    const digits = conditions.point_digits ?? 2;
    const volMin = Number(conditions.volume_min || '0.01');
    const volStep = Number(conditions.volume_step || '0.01');
    const nowMs = Date.now();

    const closedTrades: PaperTradeRecord[] = [];
    const feedbackItems: ClosedLoopFeedbackItem[] = [];
    const logEvents: { type: 'ORDER_ACK' | 'EXECUTION' | 'RISK_GUARD'; message: string }[] = [];

    // 1. Evaluate pending Kalman limit orders on real ticks
    const remainingOrders: PaperOrderInternal[] = [];
    for (const ord of this.orders) {
      if (ord.instrument !== tick.instrument) {
        remainingOrders.push(ord);
        continue;
      }
      if (nowMs >= ord.expiresAtMs) {
        logEvents.push({
          type: 'ORDER_ACK',
          message: `[PAPER] Cancelled unfilled pullback limit #${ord.orderId} after 25s TTL.`,
        });
        continue;
      }
      const triggered =
        ord.direction === 'buy' ? tick.ask <= ord.limitPrice : tick.bid >= ord.limitPrice;
      if (triggered) {
        const fillPrice = ord.direction === 'buy' ? tick.ask : tick.bid;
        const opened = this.openMarketPosition({
          instrument: ord.instrument,
          side: ord.direction,
          volume: ord.volume,
          entryPrice: fillPrice,
          stopLossPrice: ord.stopLossPrice,
          takeProfitPrice: ord.takeProfitPrice,
          riskUsd: ord.initialRiskUsd,
          probability: ord.probability,
          vector: ord.vector,
        });
        logEvents.push({
          type: 'EXECUTION',
          message: `[PAPER] Limit #${ord.orderId} filled -> Position #${opened.positionId} ${opened.direction.toUpperCase()} ${opened.volume} @ $${fillPrice.toFixed(digits)}.`,
        });
      } else {
        remainingOrders.push(ord);
      }
    }
    this.orders = remainingOrders;

    // 2. Evaluate open positions against real live Exness bid/ask
    const remainingPositions: PaperPositionInternal[] = [];
    for (const pos of this.positions) {
      if (pos.instrument !== tick.instrument) {
        remainingPositions.push(pos);
        continue;
      }

      const closePrice = pos.direction === 'buy' ? tick.bid : tick.ask;
      const slHit =
        pos.direction === 'buy'
          ? closePrice <= pos.stopLossPrice
          : closePrice >= pos.stopLossPrice;
      const tpHit =
        pos.direction === 'buy'
          ? closePrice >= pos.takeProfitPrice
          : closePrice <= pos.takeProfitPrice;

      if (slHit) {
        const reason: PaperTradeRecord['exitReason'] = pos.partialTaken
          ? 'PARTIAL+TRAILING'
          : pos.breakEvenMoved
            ? 'BREAKEVEN'
            : 'SL';
        const { trade, feedback } = this.finalizeClose(pos, closePrice, contractSize, reason);
        closedTrades.push(trade);
        if (feedback) feedbackItems.push(feedback);
        logEvents.push({
          type: 'EXECUTION',
          message: `[PAPER] Closed #${pos.positionId} (${reason}) @ $${closePrice.toFixed(digits)} · Net ${trade.pnlUsd >= 0 ? '+' : ''}$${trade.pnlUsd.toFixed(2)} (${trade.outcome}).`,
        });
        continue;
      }

      if (tpHit) {
        const { trade, feedback } = this.finalizeClose(pos, closePrice, contractSize, 'TP');
        closedTrades.push(trade);
        if (feedback) feedbackItems.push(feedback);
        logEvents.push({
          type: 'EXECUTION',
          message: `[PAPER] Take-Profit hit on #${pos.positionId} @ $${closePrice.toFixed(digits)} · Net +$${trade.pnlUsd.toFixed(2)} (WIN).`,
        });
        continue;
      }

      const profitDist =
        pos.direction === 'buy' ? closePrice - pos.openPrice : pos.openPrice - closePrice;
      const livePnl = profitDist * pos.volume * contractSize;

      // Stage 1: Partial TP (+60% of maxProfitTargetUsd) + immediate break-even SL
      const partialTriggerUsd = Math.max(1.5, config.maxProfitTargetUsd * 0.6);
      if (
        config.enablePartialTakeProfit &&
        !pos.partialTaken &&
        livePnl >= partialTriggerUsd &&
        pos.volume >= volMin * 2
      ) {
        const rawPartial = Math.floor((pos.volume * 0.6) / volStep) * volStep;
        const partialVol = Math.max(volMin, Math.min(pos.volume - volMin, rawPartial));
        if (partialVol >= volMin && pos.volume - partialVol >= volMin) {
          const partialPnl = profitDist * partialVol * contractSize;
          this.balance = Number((this.balance + partialPnl).toFixed(2));
          pos.realizedPartialUsd += partialPnl;
          pos.volume = Number((pos.volume - partialVol).toFixed(4));
          pos.partialTaken = true;
          const buffer = tick.spread * 0.5;
          pos.stopLossPrice = Number(
            (pos.direction === 'buy' ? pos.openPrice + buffer : pos.openPrice - buffer).toFixed(
              digits,
            ),
          );
          pos.breakEvenMoved = true;
          logEvents.push({
            type: 'ORDER_ACK',
            message: `[PAPER] Partial TP banked on #${pos.positionId} (${partialVol.toFixed(2)}L +$${partialPnl.toFixed(2)}), SL locked at break-even $${pos.stopLossPrice.toFixed(digits)}.`,
          });
        }
      }

      // Stage 2: Break-Even lock at +0.65R
      if (
        config.enableBreakEvenLock &&
        !pos.breakEvenMoved &&
        profitDist >= 0.65 * pos.initialRiskDist
      ) {
        const buffer = tick.spread * 0.5;
        const candidate = Number(
          (pos.direction === 'buy' ? pos.openPrice + buffer : pos.openPrice - buffer).toFixed(
            digits,
          ),
        );
        if (
          (pos.direction === 'buy' && candidate > pos.stopLossPrice) ||
          (pos.direction === 'sell' && candidate < pos.stopLossPrice)
        ) {
          pos.stopLossPrice = candidate;
          pos.breakEvenMoved = true;
          logEvents.push({
            type: 'RISK_GUARD',
            message: `[PAPER] Moved #${pos.positionId} SL to break-even $${candidate.toFixed(digits)}.`,
          });
        }
      }

      // Stage 3: Kalman Trailing Stop
      if (
        config.enableKalmanTrailing &&
        math &&
        (pos.partialTaken || pos.breakEvenMoved) &&
        nowMs - pos.lastTrailedAtMs >= 2500
      ) {
        const trailStep = Math.max(0.08, math.atr14 * 0.15);
        const candidateSl = Number(
          (pos.direction === 'buy'
            ? math.kalmanPrice - 0.45 * math.atr14
            : math.kalmanPrice + 0.45 * math.atr14
          ).toFixed(digits),
        );
        const validTrail =
          pos.direction === 'buy'
            ? candidateSl > pos.stopLossPrice + trailStep && candidateSl < closePrice - tick.spread
            : candidateSl < pos.stopLossPrice - trailStep && candidateSl > closePrice + tick.spread;
        if (validTrail) {
          pos.stopLossPrice = candidateSl;
          pos.lastTrailedAtMs = nowMs;
        }
      }

      remainingPositions.push(pos);
    }
    this.positions = remainingPositions;

    // 3. Update peak & max drawdown
    const currentEquity = this.balance + this.computeTotalFloatingPnl(tick, contractSize);
    if (currentEquity > this.peakEquity) {
      this.peakEquity = currentEquity;
    }
    if (this.peakEquity > 0) {
      const dd = ((this.peakEquity - currentEquity) / this.peakEquity) * 100;
      if (dd > this.maxDrawdownPercent) {
        this.maxDrawdownPercent = dd;
      }
    }

    return { closedTrades, feedbackItems, logEvents };
  }

  closeSinglePosition(
    positionId: string,
    latestTick: LiveTick | null,
    contractSize: number,
  ): { trade: PaperTradeRecord; feedback: ClosedLoopFeedbackItem | null } | null {
    const idx = this.positions.findIndex((p) => p.positionId === positionId);
    if (idx === -1) return null;
    const pos = this.positions[idx];
    this.positions.splice(idx, 1);
    const exitPrice =
      latestTick && latestTick.instrument === pos.instrument
        ? pos.direction === 'buy'
          ? latestTick.bid
          : latestTick.ask
        : pos.openPrice;
    return this.finalizeClose(pos, exitPrice, contractSize, 'MANUAL');
  }

  closeAll(
    latestTick: LiveTick | null,
    contractSize: number,
  ): { closedTrades: PaperTradeRecord[]; feedbackItems: ClosedLoopFeedbackItem[] } {
    const closedTrades: PaperTradeRecord[] = [];
    const feedbackItems: ClosedLoopFeedbackItem[] = [];
    const allOpen = [...this.positions];
    this.positions = [];
    this.orders = [];

    for (const pos of allOpen) {
      const exitPrice =
        latestTick && latestTick.instrument === pos.instrument
          ? pos.direction === 'buy'
            ? latestTick.bid
            : latestTick.ask
          : pos.openPrice;
      const { trade, feedback } = this.finalizeClose(pos, exitPrice, contractSize, 'MANUAL');
      closedTrades.push(trade);
      if (feedback) feedbackItems.push(feedback);
    }
    return { closedTrades, feedbackItems };
  }

  getOpenPositions(
    latestTick: LiveTick | null,
    contractSize: number,
    pointDigits = 2,
  ): OpenPosition[] {
    return this.positions.map((pos) => ({
      position_id: pos.positionId,
      direction: pos.direction,
      instrument: pos.instrument,
      initial_volume: formatDecimalFixed(pos.initialVolume, 2),
      volume: formatDecimalFixed(pos.volume, 2),
      open_price: formatDecimalFixed(pos.openPrice, pointDigits),
      state: 'paper_open',
      create_time: pos.createTime,
      commission: '0.00',
      swap: '0.00',
      stop_loss_price: formatDecimalFixed(pos.stopLossPrice, pointDigits),
      take_profit_price: formatDecimalFixed(pos.takeProfitPrice, pointDigits),
      unrealizedPnl: Number(
        this.computeUnrealizedPnlForPosition(pos, latestTick, contractSize).toFixed(2),
      ),
    }));
  }

  getActiveOrders(pointDigits = 2): ActiveOrder[] {
    return this.orders.map((ord) => ({
      order_id: ord.orderId,
      order_type: 'limit',
      state: 'paper_pending',
      direction: ord.direction,
      instrument: ord.instrument,
      price: formatDecimalFixed(ord.limitPrice, pointDigits),
      stop_loss_price: formatDecimalFixed(ord.stopLossPrice, pointDigits),
      take_profit_price: formatDecimalFixed(ord.takeProfitPrice, pointDigits),
      volume: formatDecimalFixed(ord.volume, 2),
      create_time: ord.createTime,
    }));
  }

  getSummary(
    enabled: boolean,
    latestTick: LiveTick | null,
    contractSize: number,
  ): PaperAccountSummary {
    const floatingPnl = this.computeTotalFloatingPnl(latestTick, contractSize);
    const equity = this.balance + floatingPnl;
    const realizedPnl = this.balance - this.initialEquity;

    let wins = 0;
    let losses = 0;
    let breakEvens = 0;
    let grossWin = 0;
    let grossLoss = 0;
    let totalR = 0;

    for (const t of this.closedTrades) {
      totalR += t.returnR;
      if (t.outcome === 'WIN') {
        wins += 1;
        grossWin += t.pnlUsd;
      } else if (t.outcome === 'LOSS') {
        losses += 1;
        grossLoss += Math.abs(t.pnlUsd);
      } else {
        breakEvens += 1;
      }
    }

    const totalTrades = this.closedTrades.length;
    const decided = wins + losses;
    const accuracyPercent = decided > 0 ? (wins / decided) * 100 : 0;
    const profitFactor =
      grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99.9 : 0;
    const expectancyR = totalTrades > 0 ? totalR / totalTrades : 0;

    return {
      enabled,
      initialEquity: Number(this.initialEquity.toFixed(2)),
      balance: Number(this.balance.toFixed(2)),
      equity: Number(equity.toFixed(2)),
      floatingPnl: Number(floatingPnl.toFixed(2)),
      realizedPnl: Number(realizedPnl.toFixed(2)),
      totalTrades,
      wins,
      losses,
      breakEvens,
      accuracyPercent: Number(accuracyPercent.toFixed(1)),
      profitFactor: Number(Math.min(99.9, profitFactor).toFixed(2)),
      expectancyR: Number(expectancyR.toFixed(2)),
      maxDrawdownPercent: Number(this.maxDrawdownPercent.toFixed(2)),
      closedTrades: this.closedTrades.slice(0, 100),
    };
  }
}
