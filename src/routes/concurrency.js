// Concurrency simulation API (CLAUDE.md M4). The logic is in src/ddb/concurrency.js.
//
//   POST /api/concurrency/run          the page calls this: runs one case (C1, C2 or C3) and
//        { case, isolation, paymentId, nodes: [1, 2], writer?, operation?, holdMs? }
//   POST /api/concurrency/transaction  apps call this on each other: runs ONE planned transaction
//                                      on behalf of this app's node
import { Router } from 'express';
import { config, ISOLATION_LEVELS, NODE_IDS, NODES, normalizeIsolationLevel } from '../config.js';
import { CASES, HOLD_MS, runScenario, runTransaction } from '../ddb/concurrency.js';

const router = Router();
const app = { nodeId: config.nodeId, name: NODES[config.nodeId].name };
const OPERATIONS = ['UPDATE', 'DELETE'];

router.post('/concurrency/run', async (req, res) => {
  const b = bodyOf(req);
  const caseId = String(b.case ?? '').toUpperCase();
  if (!CASES.includes(caseId)) throw badRequest(`case must be one of ${CASES.join(', ')}`);
  const isolationLevel = isolation(b.isolation);
  const paymentId = int(b.paymentId, 'paymentId', 1, 4294967295);

  const nodes = Array.isArray(b.nodes) ? [...new Set(b.nodes.map(Number))] : [];
  if (nodes.length < 2 || !nodes.every((n) => NODE_IDS.includes(n))) {
    throw badRequest('nodes must list at least 2 different nodes out of 1, 2 and 3');
  }
  const writer = b.writer == null ? nodes[0] : Number(b.writer);
  if (caseId === 'C2' && !nodes.includes(writer)) throw badRequest('writer must be one of the chosen nodes');
  const operation = String(b.operation ?? 'UPDATE').toUpperCase();
  if (!OPERATIONS.includes(operation)) throw badRequest('operation must be UPDATE or DELETE');
  const holdMs = b.holdMs == null ? HOLD_MS.default : int(b.holdMs, 'holdMs', HOLD_MS.min, HOLD_MS.max);

  res.json({ app, ...(await runScenario({ caseId, isolationLevel, paymentId, nodes, writer, operation, holdMs })) });
});

// Only another app's /concurrency/run should call this, always for this app's own node.
router.post('/concurrency/transaction', async (req, res) => {
  const b = bodyOf(req);
  const asNode = Number(b.asNode);
  if (asNode !== config.nodeId) throw badRequest(`This is ${app.name}'s app; it only runs transactions for ${app.name}`);
  const role = b.role;
  if (!['reader', 'writer'].includes(role)) throw badRequest('role must be reader or writer');
  const spec = {
    asNode,
    role,
    op: role === 'writer' ? String(b.op ?? '').toUpperCase() : null,
    paymentId: int(b.paymentId, 'paymentId', 1, 4294967295),
    storeId: int(b.storeId, 'storeId', 1, 2),
    isolationLevel: isolation(b.isolationLevel),
    startDelayMs: int(b.startDelayMs ?? 0, 'startDelayMs', 0, 60_000),
    holdMs: int(b.holdMs ?? 0, 'holdMs', 0, HOLD_MS.max),
    readAtMs: Array.isArray(b.readAtMs) ? b.readAtMs.slice(0, 5).map((v) => int(v, 'readAtMs', 0, 60_000)) : [],
  };
  if (role === 'writer' && !OPERATIONS.includes(spec.op)) throw badRequest('op must be UPDATE or DELETE');
  res.json(await runTransaction(spec));
});

// ---------- input checks ----------

function bodyOf(req) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw badRequest('Send a JSON object (Content-Type: application/json)');
  }
  return req.body;
}

function int(v, label, min, max) {
  const n = Number(v);
  if (v === null || v === '' || !Number.isInteger(n) || n < min || n > max) {
    throw badRequest(`${label} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

function isolation(v) {
  const level = normalizeIsolationLevel(v);
  if (!level) throw badRequest(`isolation must be one of: ${ISOLATION_LEVELS.join(', ')}`);
  return level;
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

export default router;
