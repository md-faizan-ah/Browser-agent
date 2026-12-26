import { Router } from 'express';
import { benchmarkRunner } from '../benchmark/runner.ts';
import { fetchRemoteDataset, getRemoteDatasetSpec } from '../benchmark/remoteDatasets.ts';
import type { BenchmarkVerdict, RemoteDatasetId } from '../benchmark/types.ts';

const VALID_VERDICTS = new Set<BenchmarkVerdict>(['unjudged', 'pass', 'fail', 'blocked']);

export function createBenchmarkRouter(): Router {
  const router = Router();

  router.get('/api/benchmark/state', (_req, res) => {
    res.json(benchmarkRunner.getState());
  });

  router.get('/api/benchmark/remote-datasets/:sourceId', async (req, res) => {
    try {
      const sourceId = String(req.params.sourceId || '');
      if (!getRemoteDatasetSpec(sourceId)) {
        return res.status(404).json({ error: `Unknown remote dataset "${sourceId}".` });
      }
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const dataset = await fetchRemoteDataset(sourceId as RemoteDatasetId, { forceRefresh });
      const { tasks: _tasks, ...meta } = dataset;
      res.json(meta);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load remote dataset.' });
    }
  });

  router.post('/api/benchmark/start', async (req, res) => {
    try {
      const session = await benchmarkRunner.startBenchmarkAsync(req.body || {});
      res.json({ session, state: benchmarkRunner.getState() });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to start benchmark.' });
    }
  });

  router.post('/api/benchmark/stop', async (_req, res) => {
    try {
      const session = await benchmarkRunner.stopBenchmark();
      res.json({ session, state: benchmarkRunner.getState() });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to stop benchmark.' });
    }
  });

  router.post('/api/benchmark/verdict', (req, res) => {
    try {
      const { sessionId, taskId, verdict, reason } = req.body || {};
      const cleanVerdict = String(verdict || '').toLowerCase() as BenchmarkVerdict;
      if (!VALID_VERDICTS.has(cleanVerdict)) {
        return res.status(400).json({ error: 'Invalid verdict (must be pass, fail, blocked, or unjudged).' });
      }
      const session = benchmarkRunner.setManualVerdict(
        String(sessionId || ''),
        String(taskId || ''),
        cleanVerdict,
        reason
      );
      res.json({ session, state: benchmarkRunner.getState() });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to update verdict.' });
    }
  });

  router.post('/api/benchmark/judge', async (req, res) => {
    try {
      const { sessionId, taskId } = req.body || {};
      const session = await benchmarkRunner.runJudge(
        String(sessionId || ''),
        taskId ? String(taskId) : undefined
      );
      res.json({ session, state: benchmarkRunner.getState() });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to run LLM judge.' });
    }
  });

  router.delete('/api/benchmark/sessions/:sessionId', (req, res) => {
    try {
      const deleted = benchmarkRunner.deleteSession(String(req.params.sessionId || ''));
      if (!deleted) {
        return res.status(404).json({ error: 'Benchmark session not found.' });
      }
      res.json({ deleted: true, state: benchmarkRunner.getState() });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to delete session.' });
    }
  });

  router.get('/api/benchmark/sessions/:sessionId/export', (req, res) => {
    try {
      const sessionId = String(req.params.sessionId || '');
      const format = String(req.query.format || 'json').toLowerCase();
      if (format === 'csv') {
        const csv = benchmarkRunner.exportSessionCsv(sessionId);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${sessionId}.csv"`);
        return res.send(csv);
      }
      const session = benchmarkRunner.getSession(sessionId);
      if (!session) return res.status(404).json({ error: 'Benchmark session not found.' });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${sessionId}.json"`);
      return res.send(JSON.stringify(session, null, 2));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to export session.' });
    }
  });

  router.get('/api/benchmark/screenshots/:sessionId/:taskId', (req, res) => {
    const filePath = benchmarkRunner.resolveScreenshotPath(
      String(req.params.sessionId || ''),
      String(req.params.taskId || '')
    );
    if (!filePath) {
      return res.status(404).json({ error: 'Screenshot not found.' });
    }
    res.sendFile(filePath);
  });

  return router;
}
