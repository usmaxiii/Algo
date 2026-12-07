import type {
  AccountOverview,
  InstrumentConditions,
  RiskSizingPreview,
} from '../shared/types.ts';

function decimalPlaces(decimalStr: string): number {
  const idx = decimalStr.indexOf('.');
  return idx === -1 ? 0 : decimalStr.length - idx - 1;
}

export function formatDecimalFixed(value: number, digits: number): string {
  const safeDigits = Math.max(0, Math.min(8, digits));
  return value.toFixed(safeDigits);
}

export function parseLeverageRatio(leverageStr: string): number {
  if (!leverageStr) return 100;
  const lower = leverageStr.toLowerCase();
  if (lower.includes('unlimited')) return 0; // Exness formula: unlimited => marginPercentage = 0
  const parts = leverageStr.split(':');
  if (parts.length === 2) {
    const denom = Number(parts[1]);
    if (Number.isFinite(denom) && denom > 0) return denom;
  }
  const num = Number(leverageStr);
  return Number.isFinite(num) && num > 0 ? num : 100;
}

function snapToStep(rawValue: number, minVal: number, maxVal: number, stepVal: number): number {
  const scale = 1_000_000;
  const minScaled = Math.round(minVal * scale);
  const maxScaled = Math.round(maxVal * scale);
  const stepScaled = Math.max(1, Math.round(stepVal * scale));
  const rawScaled = Math.round(rawValue * scale);

  if (rawScaled <= minScaled) return minScaled / scale;
  const steps = Math.round((rawScaled - minScaled) / stepScaled);
  const snapped = Math.min(maxScaled, Math.max(minScaled, minScaled + steps * stepScaled));
  return snapped / scale;
}

export function calculateStrictOnePercentSizing(params: {
  account: AccountOverview;
  conditions: InstrumentConditions;
  side: 'buy' | 'sell';
  entryPrice: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  requestedRiskPercent: number;
  targetLots?: number;
  maxProfitTargetUsd?: number;
  kalmanPrice?: number;
  atr14?: number;
}): RiskSizingPreview {
  const { account, conditions, side, entryPrice, stopLossPrice, takeProfitPrice } = params;

  // Hard cap risk strictly at <= 1.00% of account equity
  const riskPercent = Math.min(Math.max(params.requestedRiskPercent, 0.05), 1.0);
  const equity = Math.max(0, account.equity);
  const maxRiskUsd = equity * (riskPercent / 100);

  const contractSize = Number(conditions.contract_size || '100');
  const volMin = Number(conditions.volume_min || '0.01');
  const volMax = Number(conditions.volume_max || '100');
  const volStep = Number(conditions.volume_step || '0.01');
  const volDecimals = decimalPlaces(conditions.volume_step || '0.01');
  const pointDigits = Math.max(2, Math.min(5, conditions.point_digits ?? 2));

  // Enforce exact requested fixed lot size (0.05 lots) on both paper & live trading
  const targetLots = Math.max(volMin, Math.min(volMax, params.targetLots ?? 0.05));
  const validatedLotsNum = snapToStep(targetLots, volMin, volMax, volStep);
  const validatedLots = formatDecimalFixed(validatedLotsNum, volDecimals);
  const maxProfitTargetUsd = Math.max(0.5, params.maxProfitTargetUsd ?? 5.0);

  const atr = params.atr14 && params.atr14 > 0 ? params.atr14 : Math.abs(entryPrice - stopLossPrice);
  const kalmanRef = params.kalmanPrice && params.kalmanPrice > 0 ? params.kalmanPrice : entryPrice;

  // Compute valid resting Limit Pullback entry anchored toward Kalman fair price
  const minPullbackGap = Math.max(0.05, atr * 0.1);
  const maxPullbackGap = Math.max(0.15, atr * 0.45);
  let rawPullback = entryPrice;
  if (side === 'buy') {
    const candidate =
      kalmanRef < entryPrice
        ? Math.max(entryPrice - maxPullbackGap, kalmanRef)
        : entryPrice - minPullbackGap;
    rawPullback = Math.min(entryPrice - minPullbackGap, candidate);
  } else {
    const candidate =
      kalmanRef > entryPrice
        ? Math.min(entryPrice + maxPullbackGap, kalmanRef)
        : entryPrice + minPullbackGap;
    rawPullback = Math.max(entryPrice + minPullbackGap, candidate);
  }
  const limitPullbackPrice = Number(rawPullback.toFixed(pointDigits));

  const baseAtrSlDist = Math.abs(entryPrice - stopLossPrice);
  const baseAtrTpDist = Math.abs(takeProfitPrice - entryPrice);

  // For XAUUSD, quote currency is USD. ProfitRate = 1.0.
  const profitRate = 1.0;

  if (
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    !Number.isFinite(baseAtrSlDist) ||
    baseAtrSlDist <= 0 ||
    !Number.isFinite(contractSize) ||
    contractSize <= 0 ||
    equity <= 0
  ) {
    const previewProfitDist =
      validatedLotsNum * contractSize > 0
        ? maxProfitTargetUsd / (validatedLotsNum * contractSize)
        : baseAtrTpDist;
    const cappedReward =
      baseAtrTpDist > 0 ? Math.min(baseAtrTpDist, previewProfitDist) : previewProfitDist;
    const cappedTp = Number(
      (side === 'buy' ? entryPrice + cappedReward : entryPrice - cappedReward).toFixed(pointDigits),
    );
    return {
      equity,
      riskPercent,
      maxRiskUsd,
      targetLots,
      maxProfitTargetUsd,
      entryPrice,
      limitPullbackPrice,
      stopLossPrice,
      takeProfitPrice: Number.isFinite(cappedTp) ? cappedTp : takeProfitPrice,
      stopDistancePrice: Number.isFinite(baseAtrSlDist) ? baseAtrSlDist : 0,
      rewardDistancePrice: Number.isFinite(cappedReward) ? cappedReward : 0,
      expectedProfitUsd: maxProfitTargetUsd,
      riskRewardRatio: 0,
      rawLots: validatedLotsNum,
      validatedLots,
      actualRiskUsd: 0,
      actualRiskPercent: 0,
      estimatedMarginUsd: 0,
      freeMarginAfterUsd: account.freeMargin,
      marginApproved: false,
      rejectionReason: 'Insufficient account equity or invalid price parameters.',
    };
  }

  // Keep exact 0.05 lots and cap Stop-Loss distance so actual risk NEVER exceeds 1% of equity
  const usdPerPriceUnit = validatedLotsNum * contractSize * profitRate;
  const max1PctStopDist = usdPerPriceUnit > 0 ? maxRiskUsd / usdPerPriceUnit : 0;
  const rawStopDistancePrice = Math.min(baseAtrSlDist, max1PctStopDist);
  const stopDistancePrice = Math.max(
    0,
    Math.floor(rawStopDistancePrice * Math.pow(10, pointDigits)) / Math.pow(10, pointDigits),
  );
  const finalStopLossPrice = Number(
    (side === 'buy' ? entryPrice - stopDistancePrice : entryPrice + stopDistancePrice).toFixed(
      pointDigits,
    ),
  );

  // Cap take-profit distance at exact $5.00 profit target for fixed 0.05 lots
  const profitCapDist = maxProfitTargetUsd / Math.max(1e-6, usdPerPriceUnit);
  const rewardDistancePrice =
    baseAtrTpDist > 0 ? Math.min(baseAtrTpDist, profitCapDist) : profitCapDist;
  const finalTakeProfitPrice = Number(
    (side === 'buy' ? entryPrice + rewardDistancePrice : entryPrice - rewardDistancePrice).toFixed(
      pointDigits,
    ),
  );
  const expectedProfitUsd = rewardDistancePrice * usdPerPriceUnit;
  const riskRewardRatio = stopDistancePrice > 0 ? rewardDistancePrice / stopDistancePrice : 0;

  const actualRiskUsd = stopDistancePrice * usdPerPriceUnit;
  const actualRiskPercent = equity > 0 ? (actualRiskUsd / equity) * 100 : 0;

  // Exness official margin calculation per /trading/guides/formulas-calculations
  const leverageNum = parseLeverageRatio(account.leverage);
  const calcMode = (conditions.calc_mode || 'cfd_leverage').toLowerCase();
  let marginPercentage = 0;
  if (calcMode === 'forex' || calcMode === 'cfd_leverage') {
    marginPercentage = leverageNum === 0 ? 0 : 1 / leverageNum;
  } else if (conditions.margin_percent !== null && conditions.margin_percent !== undefined) {
    const fixedPct = Number(conditions.margin_percent);
    marginPercentage =
      Number.isFinite(fixedPct) && fixedPct > 0
        ? fixedPct / 100
        : leverageNum === 0
          ? 0
          : 1 / leverageNum;
  } else {
    marginPercentage = leverageNum === 0 ? 0 : 1 / leverageNum;
  }
  if (account.hmrActive && (leverageNum === 0 || leverageNum > 200)) {
    marginPercentage = Math.max(marginPercentage, 1 / 200);
  }

  const marginRate = 1.0;
  const estimatedMarginUsd =
    calcMode === 'forex' || calcMode === 'forex_no_leverage'
      ? validatedLotsNum * contractSize * marginRate * marginPercentage
      : validatedLotsNum * contractSize * entryPrice * marginRate * marginPercentage;

  const freeMarginAfterUsd = account.freeMargin - estimatedMarginUsd;

  const minViableSlDist = 0.25;
  let rejectionReason: string | null = null;
  if (stopDistancePrice < minViableSlDist) {
    rejectionReason = `1% risk budget ($${maxRiskUsd.toFixed(2)}) at ${validatedLots} lots limits SL to $${stopDistancePrice.toFixed(2)} (min viable $${minViableSlDist.toFixed(2)}); increase equity.`;
  } else if (actualRiskPercent > 1.005) {
    rejectionReason = `Calculated risk (${actualRiskPercent.toFixed(2)}%) exceeds strict 1.00% cap.`;
  } else if (freeMarginAfterUsd <= 0) {
    rejectionReason = `Insufficient free margin ($${account.freeMargin.toFixed(2)} available, $${estimatedMarginUsd.toFixed(2)} required).`;
  } else if (account.tradeMode === 'trading_disabled') {
    rejectionReason = 'Account trading is currently disabled on Exness.';
  }

  return {
    equity,
    riskPercent,
    maxRiskUsd,
    targetLots,
    maxProfitTargetUsd,
    entryPrice,
    limitPullbackPrice,
    stopLossPrice: finalStopLossPrice,
    takeProfitPrice: finalTakeProfitPrice,
    stopDistancePrice,
    rewardDistancePrice,
    expectedProfitUsd,
    riskRewardRatio,
    rawLots: validatedLotsNum,
    validatedLots,
    actualRiskUsd,
    actualRiskPercent,
    estimatedMarginUsd,
    freeMarginAfterUsd,
    marginApproved: rejectionReason === null,
    rejectionReason,
  };
}
