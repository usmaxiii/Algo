import { createHash, createPrivateKey, createPublicKey, randomUUID, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import WebSocket from 'ws';
import type {
  ActiveOrder,
  CandleBar,
  HistoricalDeal,
  InstrumentConditions,
  LiveTick,
  OpenPosition,
  Timeframe,
} from '../shared/types.ts';

export interface ExnessCredentials {
  apiKey: string;
  privateKeyRaw: string;
  discoveryBaseUrl: string;
}

export interface ExnessAccountDetailsRaw {
  account_id: string;
  account_name?: string;
  create_date?: string;
  settings?: {
    currency?: string;
    leverage?: string;
    margin_call_level?: string;
    stopout_level?: string;
    stop_out_level?: string;
    trade_mode?: string;
    account_status?: string;
    execution_mode?: string;
  };
  currency?: string;
  leverage?: string;
  margin_call_level?: string;
  stop_out_level?: string;
}

export interface ExnessSnapshotRaw {
  orders?: ActiveOrder[];
  positions?: OpenPosition[];
  account_state?: {
    balance: string;
    equity: string;
    used_margin: string;
  };
}

export interface ExnessAckResponse {
  operation_id: string;
  client_request_id?: string;
  status: string;
}

export interface ExnessOperationStatus {
  operation_id: string;
  client_request_id?: string;
  status: string;
  error_code?: number;
  error_message?: string;
}

export interface ExnessTransactionEvent {
  event_type: string;
  operation_id?: string;
  client_request_id?: string;
  status?: string;
  error_code?: number;
  error_message?: string;
  account_state?: {
    balance: string;
    equity: string;
    used_margin: string;
  };
  positions?: OpenPosition[];
  orders?: ActiveOrder[];
  position?: OpenPosition;
  order?: ActiveOrder;
}

const EMPTY_BODY_SHA256_B64URL = createHash('sha256').update(Buffer.alloc(0)).digest('base64url');

function isDisallowedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '0.0.0.0' ||
    lower.endsWith('.local') ||
    lower === '169.254.169.254'
  ) {
    return true;
  }
  if (/^10\./.test(lower) || /^192\.168\./.test(lower) || /^172\.(1[6-9]|2\d|3[01])\./.test(lower)) {
    return true;
  }
  return false;
}

export function validateHttpsOrigin(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  const url = new URL(trimmed);
  if (
    url.protocol !== 'https:' ||
    !url.hostname ||
    url.username ||
    url.password ||
    (url.pathname !== '' && url.pathname !== '/') ||
    url.search ||
    url.hash
  ) {
    throw new Error('Exness host URL must be a clean HTTPS origin without path, query, or credentials.');
  }
  if (isDisallowedHost(url.hostname)) {
    throw new Error('Disallowed Exness host address.');
  }
  return url.origin;
}

export function validateAccountId(accountId: string): string {
  const trimmed = accountId.trim();
  if (!/^[1-9][0-9]{0,19}$/.test(trimmed) || BigInt(trimmed) > 18446744073709551615n) {
    throw new Error('Account ID must be a positive unsigned 64-bit integer.');
  }
  return trimmed;
}

export function validateInstrument(instrument: string): string {
  const trimmed = instrument.trim();
  if (!/^[A-Za-z0-9._-]{1,11}$/.test(trimmed)) {
    throw new Error('Invalid instrument symbol.');
  }
  return trimmed;
}

export function validateUInt64(id: string, label: string): string {
  const trimmed = id.trim();
  if (!/^[0-9]{1,20}$/.test(trimmed)) {
    throw new Error(`Invalid ${label} identifier.`);
  }
  return trimmed;
}

export function createIdempotencyKey(prefix = 'aq'): string {
  const cleanPrefix = prefix.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 12) || 'aq';
  return `${cleanPrefix}-${randomUUID()}`;
}

export function loadEd25519SigningKey(rawText: string): KeyObject {
  const input = rawText.trim();
  let key: KeyObject;
  if (input.startsWith('-----BEGIN PRIVATE KEY-----')) {
    key = createPrivateKey(input);
  } else {
    if (!/^[0-9a-fA-F]{128}$/.test(input)) {
      throw new Error('EXN_PRIVATE_KEY must be 128 hex characters or an unencrypted PKCS#8 PEM.');
    }
    const raw = Buffer.from(input, 'hex');
    key = createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), raw.subarray(0, 32)]),
      format: 'der',
      type: 'pkcs8',
    });
    const publicJwk = createPublicKey(key).export({ format: 'jwk' });
    if (!Buffer.from(publicJwk.x ?? '', 'base64url').equals(raw.subarray(32))) {
      throw new Error('Exness private key public half does not match its 32-byte seed.');
    }
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Expected an Ed25519 private key.');
  }
  return key;
}

export interface ExnessApiErrorRateInfo {
  limit: number;
  windowSeconds: number;
}

interface ExnessLimitsResponse {
  rest?: {
    global_account_rate?: { limit?: number; window_seconds?: number };
    methods?: Array<{
      http_method?: string;
      path?: string;
      rate_limit?: { limit?: number; window_seconds?: number };
    }>;
  };
}

function normalizeExnessRoute(pathWithQuery: string): string {
  const pathOnly = pathWithQuery.split('?')[0];
  return pathOnly
    .replace(/\/accounts\/[0-9]+/g, '/accounts/{account_id}')
    .replace(/\/instruments\/[^/]+\/conditions$/g, '/instruments/{instrument}/conditions')
    .replace(/\/orders\/[0-9]+$/g, '/orders/{order_id}')
    .replace(/\/positions\/[0-9]+$/g, '/positions/{position_id}')
    .replace(/\/operations\/[0-9]+$/g, '/operations/{operation_id}');
}

function sleepMs(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export class ExnessApiError extends Error {
  status: number;
  code?: number;
  errorMessage?: string;
  retryAfterMs?: number;

  constructor(
    message: string,
    status: number,
    code?: number,
    errorMessage?: string,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'ExnessApiError';
    this.status = status;
    this.code = code;
    this.errorMessage = errorMessage;
    this.retryAfterMs = retryAfterMs;
  }
}

export class ExnessClient {
  private readonly apiKey: string;
  private readonly privateKey: KeyObject;
  private readonly discoveryBaseUrl: string;
  private readonly accessPointCache = new Map<string, string>();

  private globalLimit: ExnessApiErrorRateInfo = { limit: 18, windowSeconds: 5 };
  private readonly routeLimits = new Map<string, ExnessApiErrorRateInfo>([
    ['GET:/v1/market-data/accounts/{account_id}/candles', { limit: 4, windowSeconds: 5 }],
    ['GET:/v1/trading/accounts/{account_id}/snapshot', { limit: 5, windowSeconds: 5 }],
    ['GET:/v1/history/accounts/{account_id}/deals', { limit: 4, windowSeconds: 5 }],
  ]);
  private globalTimestamps: number[] = [];
  private readonly routeTimestamps = new Map<string, number[]>();
  private getPacerChain: Promise<void> = Promise.resolve();
  private lastGetRequestAtMs = 0;
  private cooldownUntilMs = 0;
  private consecutiveRateLimits = 0;
  private serverClockOffsetMs = 0;

  constructor(creds: ExnessCredentials) {
    if (!creds.apiKey || !creds.apiKey.trim()) {
      throw new Error('EXN_API_KEY is missing.');
    }
    this.apiKey = creds.apiKey.trim();
    this.privateKey = loadEd25519SigningKey(creds.privateKeyRaw);
    this.discoveryBaseUrl = validateHttpsOrigin(creds.discoveryBaseUrl);
  }

  getServerNow(): Date {
    return new Date(Date.now() + this.serverClockOffsetMs);
  }

  getRateLimitCooldownMs(): number {
    return Math.max(0, this.cooldownUntilMs - Date.now());
  }

  private pruneWindow(timestamps: number[], windowMs: number, now: number): number[] {
    const cutoff = now - windowMs;
    return timestamps.filter((t) => t > cutoff);
  }

  private async acquireQuota(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    pathWithQuery: string,
    isPriorityTradeAction: boolean,
  ): Promise<void> {
    const routeKey = `${method}:${normalizeExnessRoute(pathWithQuery)}`;

    const waitLoop = async () => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const now = Date.now();
        if (this.cooldownUntilMs > now) {
          const wait = this.cooldownUntilMs - now;
          if (!isPriorityTradeAction && wait > 8000) {
            throw new ExnessApiError(
              `REQUEST_RATE_LIMIT cooldown active (${Math.ceil(wait / 1000)}s remaining).`,
              429,
              3015,
              'REQUEST_RATE_LIMIT',
              wait,
            );
          }
          await sleepMs(Math.min(wait, isPriorityTradeAction ? 3000 : 8000));
        }

        const tNow = Date.now();
        if (!isPriorityTradeAction && this.lastGetRequestAtMs > 0) {
          const sinceLast = tNow - this.lastGetRequestAtMs;
          if (sinceLast < 160) {
            await sleepMs(160 - sinceLast);
          }
        }

        const checkTime = Date.now();
        const gWinMs = this.globalLimit.windowSeconds * 1000;
        this.globalTimestamps = this.pruneWindow(this.globalTimestamps, gWinMs, checkTime);
        const gBudget = isPriorityTradeAction
          ? this.globalLimit.limit
          : Math.max(1, Math.floor(this.globalLimit.limit * 0.7));

        const rLimit = this.routeLimits.get(routeKey);
        let rTimestamps = rLimit
          ? this.pruneWindow(this.routeTimestamps.get(routeKey) ?? [], rLimit.windowSeconds * 1000, checkTime)
          : [];
        if (rLimit) {
          this.routeTimestamps.set(routeKey, rTimestamps);
        }
        const rBudget = rLimit
          ? isPriorityTradeAction
            ? rLimit.limit
            : Math.max(1, Math.floor(rLimit.limit * 0.75))
          : Infinity;

        let waitMs = 0;
        if (this.globalTimestamps.length >= gBudget && this.globalTimestamps[0] !== undefined) {
          waitMs = Math.max(waitMs, this.globalTimestamps[0] + gWinMs - checkTime + 80);
        }
        if (rLimit && rTimestamps.length >= rBudget && rTimestamps[0] !== undefined) {
          waitMs = Math.max(waitMs, rTimestamps[0] + rLimit.windowSeconds * 1000 - checkTime + 80);
        }

        if (waitMs > 0) {
          await sleepMs(Math.min(waitMs, 5500));
          continue;
        }

        const stamp = Date.now();
        this.globalTimestamps.push(stamp);
        if (rLimit) {
          rTimestamps.push(stamp);
          this.routeTimestamps.set(routeKey, rTimestamps);
        }
        if (!isPriorityTradeAction) {
          this.lastGetRequestAtMs = stamp;
        }
        return;
      }
    };

    if (isPriorityTradeAction) {
      await waitLoop();
      return;
    }

    const prev = this.getPacerChain;
    let release!: () => void;
    this.getPacerChain = new Promise<void>((res) => {
      release = res;
    });
    try {
      await prev;
      await waitLoop();
    } finally {
      release();
    }
  }

  private buildSignedHeaders(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    pathWithQuery: string,
    idempotencyKey: string,
    bodyBytes: Buffer | null,
  ): Record<string, string> {
    if (method === 'GET' && idempotencyKey !== '') {
      throw new Error('Signed GET requests must use an empty idempotency key.');
    }
    if (method !== 'GET' && (idempotencyKey.length < 5 || idempotencyKey.length > 128)) {
      throw new Error('Mutating requests require an idempotency key between 5 and 128 characters.');
    }
    const timestamp = Date.now();
    const bodyHash =
      bodyBytes && bodyBytes.length > 0
        ? createHash('sha256').update(bodyBytes).digest('base64url')
        : EMPTY_BODY_SHA256_B64URL;

    const payload = Buffer.from(
      JSON.stringify({
        api_key: this.apiKey,
        idempotency_key: idempotencyKey,
        timestamp,
        sign_version: 1,
        method,
        path: pathWithQuery,
        body_hash: bodyHash,
      }),
      'utf8',
    );

    const headers: Record<string, string> = {
      'EXN-API-KEY': this.apiKey,
      'EXN-IDEMPOTENCY-KEY': idempotencyKey,
      'EXN-TIMESTAMP': String(timestamp),
      'EXN-SIGN-VERSION': '1',
      'EXN-DATA': payload.toString('base64url'),
      'EXN-SIGN': sign(null, payload, this.privateKey).toString('base64url'),
    };
    if (bodyBytes && bodyBytes.length > 0) {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  private async requestJson<T>(
    baseUrl: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    pathWithQuery: string,
    options?: { body?: unknown; idempotencyKey?: string; timeoutMs?: number },
  ): Promise<T> {
    const isPriorityTradeAction = method !== 'GET';
    await this.acquireQuota(method, pathWithQuery, isPriorityTradeAction);

    const idempotencyKey =
      method === 'GET' ? '' : (options?.idempotencyKey ?? createIdempotencyKey('exn'));
    const bodyBytes =
      options?.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : null;
    const headers = this.buildSignedHeaders(method, pathWithQuery, idempotencyKey, bodyBytes);

    const response = await fetch(baseUrl + pathWithQuery, {
      method,
      headers,
      body: bodyBytes ? new Uint8Array(bodyBytes) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(options?.timeoutMs ?? 15000),
    });

    const dateHdr = response.headers.get('date');
    if (dateHdr) {
      const serverMs = Date.parse(dateHdr);
      if (Number.isFinite(serverMs)) {
        this.serverClockOffsetMs = serverMs - Date.now();
      }
    }

    const rawText = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const code = typeof parsed?.code === 'number' ? parsed.code : undefined;
      const errMsg = typeof parsed?.error_message === 'string' ? parsed.error_message : undefined;
      let retryAfterMs: number | undefined;
      if (response.status === 429 || code === 3015) {
        this.consecutiveRateLimits += 1;
        const retryHdr = response.headers.get('retry-after');
        const retrySec = retryHdr ? Number(retryHdr) : NaN;
        const baseBackoff = Number.isFinite(retrySec) && retrySec > 0
          ? retrySec * 1000
          : Math.min(30_000, 6000 * Math.pow(2, this.consecutiveRateLimits - 1));
        retryAfterMs = baseBackoff;
        this.cooldownUntilMs = Math.max(this.cooldownUntilMs, Date.now() + baseBackoff);
      }
      const detail = errMsg
        ? `${errMsg} (code ${code ?? response.status})`
        : `HTTP ${response.status} from ${pathWithQuery}`;
      throw new ExnessApiError(detail, response.status, code, errMsg, retryAfterMs);
    }

    this.consecutiveRateLimits = 0;
    return (parsed ?? {}) as T;
  }

  async discoverAccessPoint(accountId: string, forceRefresh = false): Promise<string> {
    const validAccountId = validateAccountId(accountId);
    const cached = this.accessPointCache.get(validAccountId);
    if (cached && !forceRefresh) {
      return cached;
    }

    const candidates = [this.discoveryBaseUrl];
    if (this.discoveryBaseUrl === 'https://api.exness.com') {
      candidates.push('https://api.exness-api.com');
    } else if (this.discoveryBaseUrl === 'https://api.exness-api.com') {
      candidates.push('https://api.exness.com');
    }

    let lastErr: unknown;
    let res: { access_point?: string; account_id?: string } | null = null;
    for (const host of candidates) {
      try {
        res = await this.requestJson<{ access_point?: string; account_id?: string }>(
          host,
          'GET',
          `/v1/trading/access-point?account_id=${validAccountId}`,
        );
        break;
      } catch (err) {
        lastErr = err;
        // Do not retry fallback on explicit auth/account rejection
        if (err instanceof ExnessApiError && (err.status === 401 || err.status === 403 || err.status === 404)) {
          throw err;
        }
      }
    }

    if (!res) {
      throw lastErr instanceof Error ? lastErr : new Error('Failed to discover Exness access point.');
    }

    if (typeof res.access_point !== 'string' || !res.access_point) {
      throw new Error('Exness discovery response did not include a valid access_point URL.');
    }

    const normalized = validateHttpsOrigin(res.access_point);
    this.accessPointCache.set(validAccountId, normalized);
    return normalized;
  }

  async getAccountDetails(accountId: string): Promise<ExnessAccountDetailsRaw> {
    const id = validateAccountId(accountId);
    const ap = await this.discoverAccessPoint(id);
    return this.requestJson<ExnessAccountDetailsRaw>(ap, 'GET', `/v1/configuration/accounts/${id}/account`);
  }

  async getLimits(accountId: string): Promise<Record<string, unknown>> {
    const id = validateAccountId(accountId);
    const ap = await this.discoverAccessPoint(id);
    const raw = await this.requestJson<ExnessLimitsResponse & Record<string, unknown>>(
      ap,
      'GET',
      `/v1/configuration/accounts/${id}/limits`,
    );

    const globalRate = raw.rest?.global_account_rate;
    if (
      globalRate &&
      typeof globalRate.limit === 'number' &&
      globalRate.limit >= 1 &&
      typeof globalRate.window_seconds === 'number' &&
      globalRate.window_seconds >= 1
    ) {
      this.globalLimit = {
        limit: globalRate.limit,
        windowSeconds: globalRate.window_seconds,
      };
    }

    if (Array.isArray(raw.rest?.methods)) {
      for (const m of raw.rest.methods) {
        if (
          m.http_method &&
          m.path &&
          m.rate_limit &&
          typeof m.rate_limit.limit === 'number' &&
          m.rate_limit.limit >= 1 &&
          typeof m.rate_limit.window_seconds === 'number' &&
          m.rate_limit.window_seconds >= 1
        ) {
          this.routeLimits.set(`${m.http_method.toUpperCase()}:${m.path}`, {
            limit: m.rate_limit.limit,
            windowSeconds: m.rate_limit.window_seconds,
          });
        }
      }
    }

    return raw;
  }

  async getAvailableInstruments(accountId: string): Promise<string[]> {
    const id = validateAccountId(accountId);
    const ap = await this.discoverAccessPoint(id);
    const res = await this.requestJson<{ instruments?: string[] } | string[]>(
      ap,
      'GET',
      `/v1/configuration/accounts/${id}/instruments`,
    );
    if (Array.isArray(res)) return res;
    return Array.isArray(res.instruments) ? res.instruments : [];
  }

  async getInstrumentCondition(accountId: string, instrument: string): Promise<InstrumentConditions> {
    const id = validateAccountId(accountId);
    const sym = validateInstrument(instrument);
    const ap = await this.discoverAccessPoint(id);
    return this.requestJson<InstrumentConditions>(
      ap,
      'GET',
      `/v1/configuration/accounts/${id}/instruments/${encodeURIComponent(sym)}/conditions`,
    );
  }

  async getTradingSnapshot(accountId: string): Promise<ExnessSnapshotRaw> {
    const id = validateAccountId(accountId);
    const ap = await this.discoverAccessPoint(id);
    return this.requestJson<ExnessSnapshotRaw>(ap, 'GET', `/v1/trading/accounts/${id}/snapshot`);
  }

  async getCandleHistory(
    accountId: string,
    params: {
      instrument: string;
      timeframe: Timeframe;
      from: string;
      count?: number;
      to?: string;
      priceType?: 'bid' | 'ask' | 'both';
    },
  ): Promise<CandleBar[]> {
    const id = validateAccountId(accountId);
    const sym = validateInstrument(params.instrument);
    const ap = await this.discoverAccessPoint(id);
    const query = new URLSearchParams();
    query.set('instrument', sym);
    query.set('timeframe', params.timeframe);
    query.set('price_type', params.priceType ?? 'both');
    query.set('from', params.from);
    if (params.to) {
      query.set('to', params.to);
    } else if (params.count !== undefined) {
      query.set('count', String(params.count));
    }

    const pathWithQuery = `/v1/market-data/accounts/${id}/candles?${query.toString()}`;
    const res = await this.requestJson<{
      candles?: Array<{
        time: string;
        open?: number;
        high?: number;
        low?: number;
        close?: number;
        bid?: { open: number; high: number; low: number; close: number };
        ask?: { open: number; high: number; low: number; close: number };
        volume?: number;
      }>;
    }>(ap, 'GET', pathWithQuery);

    const rawCandles = Array.isArray(res.candles) ? res.candles : [];
    return rawCandles
      .map((c) => {
        const bid = c.bid;
        const ask = c.ask;
        const open = bid && ask ? (bid.open + ask.open) / 2 : (c.open ?? bid?.open ?? ask?.open ?? 0);
        const high = bid && ask ? (bid.high + ask.high) / 2 : (c.high ?? bid?.high ?? ask?.high ?? 0);
        const low = bid && ask ? (bid.low + ask.low) / 2 : (c.low ?? bid?.low ?? ask?.low ?? 0);
        const close = bid && ask ? (bid.close + ask.close) / 2 : (c.close ?? bid?.close ?? ask?.close ?? 0);
        return {
          time: c.time,
          timestampMs: Date.parse(c.time),
          open,
          high,
          low,
          close,
          bidOpen: bid?.open,
          bidHigh: bid?.high,
          bidLow: bid?.low,
          bidClose: bid?.close,
          askOpen: ask?.open,
          askHigh: ask?.high,
          askLow: ask?.low,
          askClose: ask?.close,
          volume: c.volume ?? 0,
        };
      })
      .filter((c) => Number.isFinite(c.close) && c.close > 0)
      .sort((a, b) => a.timestampMs - b.timestampMs);
  }

  async getDealsHistory(
    accountId: string,
    params: { from: string; to: string; limit?: number },
  ): Promise<HistoricalDeal[]> {
    const id = validateAccountId(accountId);
    const ap = await this.discoverAccessPoint(id);
    const query = new URLSearchParams();
    query.set('from', params.from);
    query.set('to', params.to);
    if (params.limit) query.set('limit', String(params.limit));
    const res = await this.requestJson<{
      items?: Array<{
        event_time: string;
        deal?: {
          deal_id: string;
          order_id?: string;
          position_id?: string;
          instrument?: string;
          direction?: 'buy' | 'sell';
          type?: string;
          volume?: string;
          price?: string;
          profit?: { amount?: string } | string;
          commission?: string;
          swap?: string;
        };
      }>;
    }>(ap, 'GET', `/v1/history/accounts/${id}/deals?${query.toString()}`);

    const items = Array.isArray(res.items) ? res.items : [];
    return items
      .filter((item) => item.deal)
      .map((item) => {
        const d = item.deal!;
        const profitVal =
          typeof d.profit === 'object' && d.profit !== null ? d.profit.amount : d.profit;
        return {
          deal_id: d.deal_id,
          order_id: d.order_id,
          position_id: d.position_id,
          instrument: d.instrument ?? '',
          direction: d.direction,
          type: d.type ?? '',
          volume: d.volume ?? '0',
          price: d.price ?? '0',
          profit: profitVal,
          commission: d.commission,
          swap: d.swap,
          event_time: item.event_time,
        };
      });
  }

  async openPosition(
    accountId: string,
    payload: {
      instrument: string;
      side: 'buy' | 'sell';
      volume: string;
      price?: string;
      deviation?: string;
      stop_loss_price?: string;
      take_profit_price?: string;
      comment?: string;
    },
    idempotencyKey?: string,
  ): Promise<ExnessAckResponse> {
    const id = validateAccountId(accountId);
    const ap = await this.discoverAccessPoint(id);
    return this.requestJson<ExnessAckResponse>(ap, 'POST', `/v1/trading/accounts/${id}/positions`, {
      body: {
        ...payload,
        instrument: validateInstrument(payload.instrument),
      },
      idempotencyKey: idempotencyKey ?? createIdempotencyKey('open'),
    });
  }

  async closePosition(
    accountId: string,
    positionId: string,
    options?: { volume?: string; price?: string; deviation?: string },
    idempotencyKey?: string,
  ): Promise<ExnessAckResponse> {
    const id = validateAccountId(accountId);
    const posId = validateUInt64(positionId, 'position_id');
    const ap = await this.discoverAccessPoint(id);
    const query = new URLSearchParams();
    if (options?.volume) query.set('volume', options.volume);
    if (options?.price) query.set('price', options.price);
    if (options?.deviation) query.set('deviation', options.deviation);
    const qs = query.toString();
    const pathWithQuery = `/v1/trading/accounts/${id}/positions/${posId}${qs ? `?${qs}` : ''}`;
    return this.requestJson<ExnessAckResponse>(ap, 'DELETE', pathWithQuery, {
      idempotencyKey: idempotencyKey ?? createIdempotencyKey('close'),
    });
  }

  async modifyOrder(
    accountId: string,
    orderId: string,
    payload: {
      price?: string;
      stop_loss_price?: string | null;
      take_profit_price?: string | null;
      comment?: string;
    },
    idempotencyKey?: string,
  ): Promise<ExnessAckResponse> {
    const id = validateAccountId(accountId);
    const ordId = validateUInt64(orderId, 'order_id');
    const ap = await this.discoverAccessPoint(id);
    return this.requestJson<ExnessAckResponse>(ap, 'PATCH', `/v1/trading/accounts/${id}/orders/${ordId}`, {
      body: payload,
      idempotencyKey: idempotencyKey ?? createIdempotencyKey('mod'),
    });
  }

  async placeLimitOrder(
    accountId: string,
    payload: {
      instrument: string;
      side: 'buy' | 'sell';
      type: 'limit';
      volume: string;
      price: string;
      stop_loss_price?: string;
      take_profit_price?: string;
      comment?: string;
    },
    idempotencyKey?: string,
  ): Promise<ExnessAckResponse> {
    const id = validateAccountId(accountId);
    const ap = await this.discoverAccessPoint(id);
    return this.requestJson<ExnessAckResponse>(ap, 'POST', `/v1/trading/accounts/${id}/orders`, {
      body: {
        ...payload,
        instrument: validateInstrument(payload.instrument),
      },
      idempotencyKey: idempotencyKey ?? createIdempotencyKey('lim'),
    });
  }

  async cancelOrder(
    accountId: string,
    orderId: string,
    idempotencyKey?: string,
  ): Promise<ExnessAckResponse> {
    const id = validateAccountId(accountId);
    const ordId = validateUInt64(orderId, 'order_id');
    const ap = await this.discoverAccessPoint(id);
    return this.requestJson<ExnessAckResponse>(ap, 'DELETE', `/v1/trading/accounts/${id}/orders/${ordId}`, {
      idempotencyKey: idempotencyKey ?? createIdempotencyKey('can'),
    });
  }

  async getOperationStatus(accountId: string, operationId: string): Promise<ExnessOperationStatus> {
    const id = validateAccountId(accountId);
    const opId = validateUInt64(operationId, 'operation_id');
    const ap = await this.discoverAccessPoint(id);
    return this.requestJson<ExnessOperationStatus>(ap, 'GET', `/v1/trading/accounts/${id}/operations/${opId}`);
  }

  async connectTicksStream(
    accountId: string,
    instruments: string[],
    pointDigits: number,
    handlers: {
      onTick: (tick: LiveTick) => void;
      onStatusChange: (connected: boolean, detail?: string) => void;
    },
  ): Promise<WebSocket> {
    const id = validateAccountId(accountId);
    const ap = await this.discoverAccessPoint(id);
    const wsBase = ap.replace(/^https:/, 'wss:');
    const path = `/v1/server-events/accounts/${id}/ws/ticks`;
    const headers = this.buildSignedHeaders('GET', path, '', null);

    const ws = new WebSocket(wsBase + path, 'exness-ws-protocol', { headers });
    ws.on('open', () => {
      handlers.onStatusChange(true);
      ws.send(
        JSON.stringify({
          id: `ticks-${Date.now()}`,
          subscribe: {
            event: 'ticks',
            instruments: instruments.map(validateInstrument),
          },
        }),
      );
    });

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (typeof msg.bid === 'number' && typeof msg.ask === 'number' && typeof msg.instrument === 'string') {
          const spread = Math.max(0, msg.ask - msg.bid);
          const pointSize = Math.pow(10, -pointDigits);
          handlers.onTick({
            instrument: msg.instrument,
            bid: msg.bid,
            ask: msg.ask,
            mid: (msg.bid + msg.ask) / 2,
            spread,
            spreadPoints: pointSize > 0 ? Math.round(spread / pointSize) : 0,
            timestamp: typeof msg.timestamp === 'string' ? msg.timestamp : new Date().toISOString(),
            receivedAtMs: Date.now(),
          });
        }
      } catch {
        // Ignore non-JSON heartbeat frames
      }
    });

    ws.on('close', (code, reason) => {
      handlers.onStatusChange(false, `Ticks stream closed (${code}: ${reason.toString() || 'normal'})`);
    });

    ws.on('error', (err) => {
      handlers.onStatusChange(false, err.message);
    });

    return ws;
  }

  async connectEventsStream(
    accountId: string,
    instruments: string[],
    handlers: {
      onEvent: (event: Record<string, unknown>) => void;
      onStatusChange: (connected: boolean, detail?: string) => void;
    },
  ): Promise<WebSocket> {
    const id = validateAccountId(accountId);
    const ap = await this.discoverAccessPoint(id);
    const wsBase = ap.replace(/^https:/, 'wss:');
    const path = `/v1/server-events/accounts/${id}/ws/events`;
    const headers = this.buildSignedHeaders('GET', path, '', null);

    const ws = new WebSocket(wsBase + path, 'exness-ws-protocol', { headers });
    ws.on('open', () => {
      handlers.onStatusChange(true);
      ws.send(
        JSON.stringify({
          id: `sub-tx-${Date.now()}`,
          subscribe: { event: 'transactions' },
        }),
      );
      ws.send(
        JSON.stringify({
          id: `sub-acc-${Date.now()}`,
          subscribe: { event: 'account_state' },
        }),
      );
      ws.send(
        JSON.stringify({
          id: `sub-hmr-${Date.now()}`,
          subscribe: { event: 'hmr', instruments: instruments.map(validateInstrument) },
        }),
      );
    });

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        handlers.onEvent(msg);
      } catch {
        // Ignore unparseable frames
      }
    });

    ws.on('close', (code, reason) => {
      handlers.onStatusChange(false, `Events stream closed (${code}: ${reason.toString() || 'normal'})`);
    });

    ws.on('error', (err) => {
      handlers.onStatusChange(false, err.message);
    });

    return ws;
  }
}
