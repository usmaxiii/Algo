import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { TradingBotOrchestrator } from './server/tradingBot.ts';
import type { StrategyConfig, Timeframe } from './shared/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '256kb' }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws/stream' });
  const bot = new TradingBotOrchestrator();

  bot.subscribeSnapshots((snapshot) => {
    const payload = JSON.stringify({ type: 'snapshot', data: snapshot });
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(payload);
      }
    }
  });

  bot.subscribeTicks((delta) => {
    const payload = JSON.stringify({ type: 'tick_update', data: delta });
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(payload);
      }
    }
  });

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'snapshot', data: bot.getSnapshot() }));
  });

  // Health & State
  app.get('/api/state', (_req, res) => {
    res.json(bot.getSnapshot());
  });

  // Connect to Exness using server-side EXN_API_KEY + EXN_PRIVATE_KEY
  app.post('/api/connect', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { accountId?: unknown; discoveryBaseUrl?: unknown };
      const accountId = typeof body.accountId === 'string' ? body.accountId : '';
      const discoveryBaseUrl =
        typeof body.discoveryBaseUrl === 'string' ? body.discoveryBaseUrl : undefined;
      const snapshot = await bot.connect(accountId, discoveryBaseUrl);
      res.json(snapshot);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to connect to Exness.';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/disconnect', (_req, res) => {
    bot.disconnect();
    res.json(bot.getSnapshot());
  });

  app.post('/api/bot/arm', (req, res) => {
    try {
      const body = (req.body ?? {}) as { armed?: unknown };
      if (typeof body.armed !== 'boolean') {
        res.status(400).json({ error: 'armed boolean is required.' });
        return;
      }
      const snapshot = bot.setArmed(body.armed);
      res.json(snapshot);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update arm state.' });
    }
  });

  app.post('/api/bot/reset-circuit-breaker', (_req, res) => {
    res.json(bot.resetCircuitBreaker());
  });

  app.patch('/api/config', async (req, res) => {
    try {
      const patch = (req.body ?? {}) as Partial<StrategyConfig>;
      const snapshot = await bot.updateConfig(patch);
      res.json(snapshot);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid strategy config.' });
    }
  });

  app.post('/api/trade/manual', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { side?: unknown };
      if (body.side !== 'buy' && body.side !== 'sell') {
        res.status(400).json({ error: 'side must be "buy" or "sell".' });
        return;
      }
      const result = await bot.executeOrder(body.side, 'Manual Scalp');
      res.status(202).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Order submission failed.' });
    }
  });

  app.post('/api/positions/:positionId/close', async (req, res) => {
    try {
      await bot.closeSinglePosition(req.params.positionId);
      res.status(202).json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Close position failed.' });
    }
  });

  app.post('/api/positions/close-all', async (_req, res) => {
    try {
      await bot.emergencyCloseAll();
      res.status(202).json(bot.getSnapshot());
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Emergency close failed.' });
    }
  });

  app.post('/api/paper/reset', (req, res) => {
    try {
      const body = (req.body ?? {}) as { initialEquity?: unknown };
      const initialEquity =
        typeof body.initialEquity === 'number' && Number.isFinite(body.initialEquity)
          ? body.initialEquity
          : undefined;
      res.json(bot.resetPaperAccount(initialEquity));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to reset paper ledger.' });
    }
  });

  app.post('/api/backtest', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { timeframe?: unknown };
      const tf =
        body.timeframe === 'S15' ||
        body.timeframe === 'M1' ||
        body.timeframe === 'M5' ||
        body.timeframe === 'M15'
          ? (body.timeframe as Timeframe)
          : undefined;
      const report = await bot.runRealWalkForwardBacktest(tf);
      res.json(report);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Walk-forward backtest failed.' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  server.listen(port, '0.0.0.0', () => {
    console.log(`AurumQuant server listening on http://0.0.0.0:${port}`);
    void bot.autoConnectIfReady();
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
