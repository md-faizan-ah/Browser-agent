import { Router } from 'express';
import { handleAgentStep } from '../agent/stepHandler.ts';

export function createAgentRouter(): Router {
  const router = Router();

  // Legacy single-step execution endpoint (preserved for direct API & Firefox extension callers; Portal + Studio use WS /ws/agent)
  router.post('/api/agent/step', (req, res) => {
    return handleAgentStep(req, res);
  });

  return router;
}
