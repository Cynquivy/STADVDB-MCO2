// Concurrency simulation API endpoints.
// POST /api/concurrency/simulate - Execute a concurrency test case
// POST /api/concurrency/reset - Reset test data to known state

import { Router } from 'express';
import { ISOLATION_LEVELS } from '../config.js';
import { simulateConcurrency, resetTestData } from '../ddb/concurrency.js';

const router = Router();

// Validate request input
function validateSimulationRequest(body) {
  const errors = [];

  if (!body.case || !['READ-READ', 'WRITE-READ', 'WRITE-WRITE'].includes(body.case)) {
    errors.push('case must be READ-READ, WRITE-READ, or WRITE-WRITE');
  }

  if (!body.isolationLevel || !ISOLATION_LEVELS.includes(body.isolationLevel)) {
    errors.push(`isolationLevel must be one of: ${ISOLATION_LEVELS.join(', ')}`);
  }

  if (!body.store || ![1, 2].includes(Number(body.store))) {
    errors.push('store must be 1 or 2');
  }

  if (!body.paymentId || Number.isNaN(Number(body.paymentId))) {
    errors.push('paymentId must be a valid number');
  }

  if (body.nodes && (!Array.isArray(body.nodes) || body.nodes.length < 2)) {
    errors.push('nodes must be an array with at least 2 elements');
  }

  if (body.holdDuration && (Number.isNaN(Number(body.holdDuration)) || Number(body.holdDuration) < 1 || Number(body.holdDuration) > 60)) {
    errors.push('holdDuration must be a number between 1 and 60');
  }

  return errors;
}

// Execute concurrency simulation
router.post('/concurrency/simulate', async (req, res) => {
  const errors = validateSimulationRequest(req.body);

  if (errors.length > 0) {
    return res.status(400).json({
      error: 'Invalid request',
      details: errors,
    });
  }

  try {
    const result = await simulateConcurrency({
      case: req.body.case,
      isolationLevel: req.body.isolationLevel,
      store: Number(req.body.store),
      paymentId: Number(req.body.paymentId),
      operation: req.body.operation || null,
      nodes: req.body.nodes || [1, 2],
      holdDuration: Number(req.body.holdDuration) || 5,
    });

    res.status(200).json(result);
  } catch (err) {
    console.error('[concurrency] Simulation error:', err);
    res.status(500).json({
      error: 'Simulation failed',
      details: err.message,
    });
  }
});

// Reset test data
router.post('/concurrency/reset', async (req, res) => {
  if (!req.body.paymentId || !req.body.store) {
    return res.status(400).json({
      error: 'Invalid request',
      details: ['paymentId and store are required'],
    });
  }

  try {
    const result = await resetTestData({
      paymentId: Number(req.body.paymentId),
      store: Number(req.body.store),
    });

    res.status(200).json(result);
  } catch (err) {
    console.error('[concurrency] Reset error:', err);
    res.status(500).json({
      error: 'Reset failed',
      details: err.message,
    });
  }
});

export default router;
