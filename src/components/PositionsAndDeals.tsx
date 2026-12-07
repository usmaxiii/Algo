import { useState } from 'react';
import type {
  ActiveOrder,
  ExecutionEventLog,
  HistoricalDeal,
  OpenPosition,
  PaperAccountSummary,
  TradingMode,
} from '../../shared/types.ts';

interface PositionsAndDealsProps {
  tradingMode: TradingMode;
  paper: PaperAccountSummary;
  positions: OpenPosition[];
  orders: ActiveOrder[];
  recentDeals: HistoricalDeal[];
  logs: ExecutionEventLog[];
  busy: boolean;
  onClosePosition: (positionId: string) => Promise<void>;
}

type TabKey = 'positions' | 'orders' | 'deals' | 'logs';

export function PositionsAndDeals({
  tradingMode,
  paper,
  positions,
  orders,
  recentDeals,
  logs,
  busy,
  onClosePosition,
}: PositionsAndDealsProps) {
  const [tab, setTab] = useState<TabKey>('positions');
  const isPaper = tradingMode === 'paper';

  return (
    <section className="border border-slate-800 bg-slate-900/60 rounded-lg overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-3 border-b border-slate-800">
        <div className="flex items-center gap-1 p-1 bg-slate-950 border border-slate-800 rounded-md">
          {(
            [
              ['positions', `${isPaper ? 'Paper Positions' : 'Open Positions'} (${positions.length})`],
              ['orders', `${isPaper ? 'Paper Orders' : 'Active Orders'} (${orders.length})`],
              [
                'deals',
                isPaper
                  ? `Paper Accuracy & History (${paper.totalTrades})`
                  : `Realized Deals (${recentDeals.length})`,
              ],
              ['logs', `Execution Log (${logs.length})`],
            ] as [TabKey, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                tab === key
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {isPaper && (
          <div className="flex items-center gap-3 text-xs font-mono tabular-nums">
            <span className="text-slate-400">
              Accuracy{' '}
              <strong className="text-sky-400">
                {paper.wins + paper.losses > 0 ? `${paper.accuracyPercent.toFixed(1)}%` : '—'}
              </strong>
            </span>
            <span className="text-slate-500">·</span>
            <span className="text-slate-400">
              W/L/Other{' '}
              <strong className="text-slate-200">
                {paper.wins}/{paper.losses}/{paper.breakEvens}
              </strong>
            </span>
          </div>
        )}
      </div>

      <div className="overflow-x-auto">
        {tab === 'positions' && (
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2.5 px-4 font-medium">Position ID</th>
                <th className="py-2.5 px-4 font-medium">Symbol</th>
                <th className="py-2.5 px-4 font-medium">Side</th>
                <th className="py-2.5 px-4 font-medium text-right">Volume</th>
                <th className="py-2.5 px-4 font-medium text-right">Open Price</th>
                <th className="py-2.5 px-4 font-medium text-right">Stop Loss</th>
                <th className="py-2.5 px-4 font-medium text-right">Take Profit</th>
                <th className="py-2.5 px-4 font-medium text-right">Floating PnL</th>
                <th className="py-2.5 px-4 font-medium text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
              {positions.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-8 px-4 text-center font-sans text-slate-500">
                    {isPaper
                      ? 'No open paper positions. Execute a paper trade or arm Auto-Scalper in Paper Mode.'
                      : 'No open positions on this Exness account.'}
                  </td>
                </tr>
              ) : (
                positions.map((pos) => (
                  <tr key={pos.position_id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 text-slate-300">#{pos.position_id}</td>
                    <td className="py-2.5 px-4 text-slate-100">{pos.instrument}</td>
                    <td
                      className={`py-2.5 px-4 font-semibold ${
                        pos.direction === 'buy' ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {pos.direction.toUpperCase()}
                    </td>
                    <td className="py-2.5 px-4 text-right text-slate-200">{pos.volume}</td>
                    <td className="py-2.5 px-4 text-right text-slate-200">{pos.open_price}</td>
                    <td className="py-2.5 px-4 text-right text-slate-400">
                      {pos.stop_loss_price ?? '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right text-slate-400">
                      {pos.take_profit_price ?? '—'}
                    </td>
                    <td
                      className={`py-2.5 px-4 text-right font-semibold ${
                        (pos.unrealizedPnl ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {pos.unrealizedPnl !== undefined
                        ? `${pos.unrealizedPnl >= 0 ? '+' : ''}$${pos.unrealizedPnl.toFixed(2)}`
                        : '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right font-sans">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onClosePosition(pos.position_id)}
                        className="px-2.5 py-1 rounded bg-slate-800 hover:bg-rose-600 text-slate-200 hover:text-white transition-colors cursor-pointer"
                      >
                        Close
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}

        {tab === 'orders' && (
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2.5 px-4 font-medium">Order ID</th>
                <th className="py-2.5 px-4 font-medium">Type</th>
                <th className="py-2.5 px-4 font-medium">Instrument</th>
                <th className="py-2.5 px-4 font-medium">State</th>
                <th className="py-2.5 px-4 font-medium text-right">Price</th>
                <th className="py-2.5 px-4 font-medium text-right">SL</th>
                <th className="py-2.5 px-4 font-medium text-right">TP</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
              {orders.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 px-4 text-center font-sans text-slate-500">
                    {isPaper
                      ? 'No pending paper limit orders.'
                      : 'No active pending or SL/TP orders.'}
                  </td>
                </tr>
              ) : (
                orders.map((ord) => (
                  <tr key={ord.order_id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 text-slate-300">#{ord.order_id}</td>
                    <td className="py-2.5 px-4 text-slate-200">{ord.order_type}</td>
                    <td className="py-2.5 px-4 text-slate-100">{ord.instrument ?? '—'}</td>
                    <td className="py-2.5 px-4 text-slate-300">{ord.state}</td>
                    <td className="py-2.5 px-4 text-right text-slate-200">{ord.price ?? '—'}</td>
                    <td className="py-2.5 px-4 text-right text-slate-400">
                      {ord.stop_loss_price ?? '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right text-slate-400">
                      {ord.take_profit_price ?? '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}

        {tab === 'deals' && isPaper && (
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2.5 px-4 font-medium">Exit Time (PKT)</th>
                <th className="py-2.5 px-4 font-medium">Side</th>
                <th className="py-2.5 px-4 font-medium text-right">Lots</th>
                <th className="py-2.5 px-4 font-medium text-right">Entry → Exit</th>
                <th className="py-2.5 px-4 font-medium">Exit Reason</th>
                <th className="py-2.5 px-4 font-medium text-right">Prob</th>
                <th className="py-2.5 px-4 font-medium text-right">Return</th>
                <th className="py-2.5 px-4 font-medium text-right">Net PnL</th>
                <th className="py-2.5 px-4 font-medium text-right">Result</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
              {paper.closedTrades.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-8 px-4 text-center font-sans text-slate-500">
                    No closed paper trades yet. Paper trades fill and exit automatically on live Exness bid/ask ticks to measure real-time accuracy.
                  </td>
                </tr>
              ) : (
                paper.closedTrades.map((t) => (
                  <tr key={t.tradeId} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 text-slate-400">
                      {new Date(t.exitTime).toLocaleString('en-US', {
                        timeZone: 'Asia/Karachi',
                        month: 'short',
                        day: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                        hour12: true,
                      })}
                    </td>
                    <td
                      className={`py-2.5 px-4 font-semibold ${
                        t.side === 'buy' ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {t.side.toUpperCase()}
                    </td>
                    <td className="py-2.5 px-4 text-right text-slate-200">
                      {t.volume.toFixed(2)}
                    </td>
                    <td className="py-2.5 px-4 text-right text-slate-200">
                      {t.entryPrice.toFixed(2)} → {t.exitPrice.toFixed(2)}
                    </td>
                    <td className="py-2.5 px-4 text-slate-300">{t.exitReason}</td>
                    <td className="py-2.5 px-4 text-right text-slate-300">
                      {(t.probability * 100).toFixed(1)}%
                    </td>
                    <td
                      className={`py-2.5 px-4 text-right ${
                        t.returnR >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {t.returnR >= 0 ? '+' : ''}
                      {t.returnR.toFixed(2)}R
                    </td>
                    <td
                      className={`py-2.5 px-4 text-right font-semibold ${
                        t.pnlUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {t.pnlUsd >= 0 ? '+' : ''}${t.pnlUsd.toFixed(2)}
                    </td>
                    <td
                      className={`py-2.5 px-4 text-right font-semibold ${
                        t.outcome === 'WIN'
                          ? 'text-emerald-400'
                          : t.outcome === 'LOSS'
                            ? 'text-rose-400'
                            : 'text-slate-400'
                      }`}
                    >
                      {t.outcome === 'UNDECIDED' ? 'NOT SL/TP' : t.outcome}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}

        {tab === 'deals' && !isPaper && (
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2.5 px-4 font-medium">Time (PKT)</th>
                <th className="py-2.5 px-4 font-medium">Deal ID</th>
                <th className="py-2.5 px-4 font-medium">Instrument</th>
                <th className="py-2.5 px-4 font-medium">Side</th>
                <th className="py-2.5 px-4 font-medium text-right">Volume</th>
                <th className="py-2.5 px-4 font-medium text-right">Price</th>
                <th className="py-2.5 px-4 font-medium text-right">Realized PnL</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
              {recentDeals.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 px-4 text-center font-sans text-slate-500">
                    No realized deals in the last 7 days.
                  </td>
                </tr>
              ) : (
                recentDeals.map((d) => {
                  const pnl = Number(d.profit ?? 0);
                  return (
                    <tr key={d.deal_id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4 text-slate-400">
                        {new Date(d.event_time).toLocaleString('en-US', {
                          timeZone: 'Asia/Karachi',
                          month: 'short',
                          day: '2-digit',
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                          hour12: true,
                        })}
                      </td>
                      <td className="py-2.5 px-4 text-slate-300">#{d.deal_id}</td>
                      <td className="py-2.5 px-4 text-slate-100">{d.instrument}</td>
                      <td className="py-2.5 px-4 text-slate-200">{d.direction ?? d.type}</td>
                      <td className="py-2.5 px-4 text-right text-slate-200">{d.volume}</td>
                      <td className="py-2.5 px-4 text-right text-slate-200">{d.price}</td>
                      <td
                        className={`py-2.5 px-4 text-right font-semibold ${
                          pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {pnl >= 0 ? '+' : ''}
                        ${pnl.toFixed(2)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        )}

        {tab === 'logs' && (
          <div className="divide-y divide-slate-800/70 max-h-72 overflow-y-auto">
            {logs.length === 0 ? (
              <div className="py-8 px-4 text-center text-xs text-slate-500">
                No execution events recorded yet.
              </div>
            ) : (
              logs.map((entry) => (
                <div
                  key={entry.id}
                  className="flex flex-wrap items-baseline justify-between gap-2 px-4 py-2.5 text-xs"
                >
                  <div className="flex items-baseline gap-2.5">
                    <span className="font-mono tabular-nums text-slate-500">
                      {new Date(entry.time).toLocaleTimeString('en-US', {
                        timeZone: 'Asia/Karachi',
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                        hour12: true,
                      })}
                    </span>
                    <span className="font-mono font-semibold text-amber-400">
                      {entry.type}
                    </span>
                    <span className="text-slate-200">{entry.message}</span>
                  </div>
                  {entry.operationId && (
                    <span className="font-mono tabular-nums text-slate-400">
                      op #{entry.operationId}
                    </span>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </section>
  );
}
