// Concurrency simulation (CLAUDE.md M4, docs/decisions.md D17): test cases C1–C3 as real,
// overlapping transactions, each one started by its own node's app.
//
//   C1  READ-READ    every chosen node reads the same payment twice in one transaction
//   C2  WRITE-READ   one node changes the payment and holds its transaction open before committing,
//                    while the others read it three times: before the write, during the hold, and
//                    after the commit. What those reads return depends on the isolation level.
//   C3  WRITE-WRITE  every chosen node changes the payment at the same moment (amount + 1.00, or DELETE)
//
// Writes go through the real global write (writes.js: lock Node 1's row first, then the home
// node's, replication log, commit), so the copies stay consistent and the demo shows the actual
// protocol. Reads are plain SELECTs inside a transaction (not FOR SHARE), so the isolation level
// decides what they see. That is the point of running every case under all four levels.
import { config, NODES } from '../config.js';
import { isConnectionError } from '../db/errors.js';
import { isAvailable, snapshot } from '../db/health.js';
import { getPool } from '../db/pools.js';
import { comparePayment } from './consistency.js';
import { findPayments } from './reads.js';
import { PAYMENT_COLUMNS } from './replicationLog.js';
import { readOptions } from './routing.js';
import { deletePayment, updatePayment } from './writes.js';

export const CASES = ['C1', 'C2', 'C3'];
// Every wait in a run must stay under the lock wait timeout, or MySQL would cancel it.
export const HOLD_MS = { min: 1000, max: Math.max(1000, (config.lockWaitTimeoutS - 2) * 1000), default: 3000 };
const AMOUNT_STEP = 1; // each UPDATE adds 1.00, so a lost update shows in the final amount
const STATEMENT_TIMEOUT_MS = (config.lockWaitTimeoutS + 5) * 1000;
const REMOTE_TIMEOUT_MS = 60_000;

// What each case should show, per isolation level (for the page and the report).
const EXPECTED = {
  C1: 'Reads never block each other: every reader sees the same value, at every level (under SERIALIZABLE they take shared locks, which are compatible).',
  C2: {
    'READ UNCOMMITTED': "Dirty read: read #2, during the writer's hold, sees the writer's uncommitted value.",
    'READ COMMITTED': 'No dirty read, but read #3 (after the commit) sees the new value: a non-repeatable read.',
    'REPEATABLE READ': 'All three reads return the old value: the reader keeps the snapshot from its first read.',
    SERIALIZABLE: "The reader's shared lock makes the writer wait until the reader commits. All reads return the old value.",
  },
  C3: "Each writer locks the row on Node 1 first, so the next writer waits, then builds on the previous one's result: no lost update, at every level.",
};

// ---------- the plan: who does what, and when ----------

/**
 * When each transaction starts and what it does, in ms from the start of the run (H = hold).
 *   C1: every reader: read at 0 and at H.
 *   C2: readers read at 0, 0.5H and 1.2H. The writer starts at 0.2H and holds 0.6H, so it commits
 *       at about 0.8H: read #2 falls inside the hold, read #3 after the commit.
 *   C3: all writers start at 0 and each holds H/2, so even a third writer waits less than the
 *       lock wait timeout.
 */
export function planScenario({ caseId, nodes, writer, operation, holdMs: H }) {
  if (caseId === 'C1') return nodes.map((n) => ({ asNode: n, role: 'reader', startDelayMs: 0, readAtMs: [0, H] }));
  if (caseId === 'C2') {
    return nodes.map((n) =>
      n === writer
        ? { asNode: n, role: 'writer', op: operation, startDelayMs: Math.round(0.2 * H), holdMs: Math.round(0.6 * H) }
        : { asNode: n, role: 'reader', startDelayMs: 0, readAtMs: [0, Math.round(0.5 * H), Math.round(1.2 * H)] },
    );
  }
  return nodes.map((n) => ({ asNode: n, role: 'writer', op: operation, startDelayMs: 0, holdMs: Math.round(H / 2) }));
}

// ---------- one run: plan, send each transaction to its node's app, check the result ----------

export async function runScenario({ caseId, isolationLevel, paymentId, nodes, writer, operation, holdMs }) {
  const started = Date.now();
  const { rows } = await findPayments({ paymentId }, { limit: 1, offset: 0 });
  const before = rows[0];
  if (!before) throw httpError(404, `Payment ${paymentId} not found. Pick another one or create a test payment.`);

  const plan = planScenario({ caseId, nodes, writer, operation, holdMs });
  const apps = reachableApps();
  const t0 = Date.now(); // time zero for every timestamp in the result
  const results = await Promise.all(
    plan.map((spec) => dispatch({ ...spec, paymentId, storeId: before.store_id, isolationLevel }, apps)),
  );
  const after = await comparePayment(paymentId);

  const transactions = results.map((r) => relativeTimes(r, t0));
  const verdict = analyse({ caseId, operation, isolationLevel, before, transactions, after });
  const result = {
    case: caseId,
    isolationLevel,
    operation: caseId === 'C1' ? null : operation,
    holdMs,
    payment: { paymentId, storeId: before.store_id, homeNode: after.expectedNodes?.[1] ?? null, before },
    transactions,
    after,
    expected: caseId === 'C2' ? EXPECTED.C2[isolationLevel] : EXPECTED[caseId],
    ...verdict,
    ms: Date.now() - started,
  };
  console.log(`[concurrency] ${caseId} ${isolationLevel} payment ${paymentId} nodes ${nodes.join('+')}: ${result.passed ? 'PASS' : 'FAIL'}: ${result.message}`);
  return result;
}

// Node n's transaction runs on node n's own app (that is what "a transaction on Node n" means).
// If that app isn't reachable (e.g. on a laptop before deploying), it runs here, as node n, and
// the result says so.
async function dispatch(spec, apps) {
  const node = NODES[spec.asNode];
  if (spec.asNode === config.nodeId) return { ...(await runTransaction(spec)), ranOn: 'this app' };
  if (!apps.has(spec.asNode)) {
    return { ...(await runTransaction(spec)), ranOn: `this app, as ${node.name} (its app isn't reachable)` };
  }
  const ranOn = `${node.name}'s app`;
  try {
    const res = await fetch(`${node.appUrl}/api/concurrency/transaction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(spec),
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 404 && !body.role) {
      return failed(spec, ranOn, `${node.name}'s app doesn't have this feature: deploy the latest commit to it`);
    }
    if (!res.ok) return failed(spec, ranOn, body.error || `HTTP ${res.status}`);
    return { ...body, ranOn };
  } catch (err) {
    const why = err.name === 'TimeoutError' ? 'timed out' : err.cause?.code || err.message;
    return failed(spec, ranOn, `${node.name}'s app did not answer (${why})`);
  }
}

// Apps the health check found running with the right NODE_ID (it calls /api/whoami every 2 s).
function reachableApps() {
  const ok = new Set();
  for (const n of snapshot().nodes) {
    if (n.app?.reachable && n.app.reportedNodeId === n.id && !n.app.isThisApp) ok.add(n.id);
  }
  return ok;
}

// ---------- one transaction, on behalf of one node ----------

/**
 * Runs one planned transaction as node spec.asNode. Times are wall-clock ms (Date.now()), so the
 * page can line up transactions that ran on different VMs.
 */
export async function runTransaction(spec) {
  const receivedAt = Date.now();
  if (spec.startDelayMs > 0) await sleep(spec.startDelayMs);
  const out = { asNode: spec.asNode, role: spec.role, op: spec.op ?? null, receivedAt, startedAt: Date.now(), status: 'COMMITTED', error: null, events: [] };
  try {
    if (spec.role === 'reader') await readTransaction(out, spec);
    else await writeTransaction(out, spec);
  } catch (err) {
    out.status = 'FAILED';
    out.error = err.message;
    out.events.push({ at: Date.now(), node: out.copy ?? spec.asNode, text: `failed: ${err.message}` });
  }
  out.endedAt = Date.now();
  return out;
}

// Reads from the copy this node would normally read (reads.js routing: its own copy if it holds
// the store, otherwise the home node's, falling back if that is down). All reads are in ONE
// transaction, with DO SLEEP in between so the transaction stays open.
async function readTransaction(out, { asNode, storeId, paymentId, isolationLevel, readAtMs }) {
  const choice = readOptions(storeId, asNode).find((o) => o.nodes.every((n) => isAvailable(n)));
  if (!choice) throw httpError(503, `No copy of store ${storeId} is available`);
  const copy = choice.nodes[0];
  out.copy = copy;
  out.reads = [];

  const conn = await getPool(copy).getConnection();
  const t0 = Date.now();
  let broken = false;
  try {
    await run(conn, `SET TRANSACTION ISOLATION LEVEL ${isolationLevel}`); // checked by the route
    await run(conn, 'START TRANSACTION');
    out.events.push({ at: Date.now(), node: copy, text: `BEGIN on ${NODES[copy].name}'s copy (${choice.reason})` });
    for (const [i, at] of readAtMs.entries()) {
      const wait = t0 + at - Date.now();
      if (wait > 0) await run(conn, 'DO SLEEP(?)', [wait / 1000]);
      const asked = Date.now();
      // A plain read: the isolation level decides what it sees (under SERIALIZABLE, MySQL turns
      // it into a shared-lock read by itself).
      const [rows] = await run(conn, `SELECT ${PAYMENT_COLUMNS.join(', ')} FROM payment WHERE payment_id = ?`, [paymentId]);
      const waitedMs = Date.now() - asked;
      const row = rows[0] ?? null;
      out.reads.push({ at: asked, waitedMs, amount: row ? Number(row.amount) : null });
      const waitedText = waitedMs >= 50 ? ` (waited ${waitedMs} ms for a lock)` : '';
      out.events.push({ at: asked, node: copy, text: `read #${i + 1}: ${row ? `amount ${money(row.amount)}` : 'no row'}${waitedText}` });
    }
    await run(conn, 'COMMIT');
    out.events.push({ at: Date.now(), node: copy, text: 'COMMIT' });
  } catch (err) {
    broken = isConnectionError(err);
    if (!broken) await conn.query('ROLLBACK').catch(() => (broken = true));
    throw err;
  } finally {
    if (broken) conn.destroy();
    else conn.release();
  }
}

// The real global write. UPDATE adds 1.00 to the amount AS LOCKED on Node 1 (or the primary), so
// if a concurrent update were lost, the final amount would show it.
async function writeTransaction(out, { asNode, op, paymentId, isolationLevel, holdMs }) {
  const opts = { isolationLevel, localNodeId: asNode, holdBeforeCommitMs: holdMs };
  const r = op === 'DELETE'
    ? await deletePayment(paymentId, opts)
    : await updatePayment(paymentId, (row) => ({ amount: Math.round((Number(row.amount) + AMOUNT_STEP) * 100) / 100 }), opts);

  const commit = r.timeline.find((t) => t.text.startsWith('COMMIT'));
  out.write = {
    txnId: r.txnId,
    source: r.source,
    committed: r.committed,
    pending: r.pending,
    amountAfter: r.payment ? Number(r.payment.amount) : null,
    waitedMs: Math.max(0, ...r.timeline.map((t) => t.waitedMs ?? 0)),
    commitAt: commit ? r.startedAt + commit.ms : null,
  };
  out.events.push(...r.timeline.map((t) => ({ at: r.startedAt + t.ms, node: t.node, text: t.text })));
}

// ---------- what the run shows ----------

function analyse({ caseId, operation, isolationLevel, before, transactions, after }) {
  const notes = []; // { kind: 'ok' | 'warn' | 'info', text }
  const oldAmount = Number(before.amount);
  const readers = transactions.filter((t) => t.role === 'reader');
  const writers = transactions.filter((t) => t.role === 'writer');
  const failed = transactions.filter((t) => t.status === 'FAILED');
  const finalRow = after.copies.find((c) => c.row)?.row ?? null;
  const finalAmount = finalRow ? Number(finalRow.amount) : null;
  let passed = after.match === true;

  if (after.match === true) notes.push({ kind: 'ok', text: `Both copies agree afterwards (${copyList(after)}).` });
  else if (after.match === false) notes.push({ kind: 'warn', text: `The copies DIFFER afterwards (${copyList(after)}).` });
  else notes.push({ kind: 'warn', text: 'A copy could not be read, so the copies were not compared.' });

  if (caseId === 'C1') {
    const values = new Set(readers.flatMap((t) => (t.reads ?? []).map((r) => money(r.amount))));
    const waited = readers.some((t) => (t.reads ?? []).some((r) => r.waitedMs >= 50));
    notes.push(values.size === 1
      ? { kind: 'ok', text: `Every read by every node returned amount ${[...values][0]}.` }
      : { kind: 'warn', text: `Readers saw different values: ${[...values].join(', ')}.` });
    notes.push(waited
      ? { kind: 'warn', text: 'A reader had to wait for a lock.' }
      : { kind: 'ok', text: 'No reader waited for another: reads ran in parallel.' });
    passed &&= failed.length === 0 && values.size === 1;
  }

  if (caseId === 'C2') {
    const w = writers[0];
    const newValue = operation === 'DELETE' ? 'no row' : money(w?.write?.amountAfter);
    const commitAt = w?.write?.commitAt ?? Infinity;
    if (w?.status === 'COMMITTED') {
      const waited = w.write.waitedMs >= 50 ? `, after waiting ${w.write.waitedMs} ms for a reader's lock` : '';
      notes.push({ kind: 'info', text: `Node ${w.asNode} wrote ${operation === 'DELETE' ? 'a DELETE' : `amount ${money(oldAmount)} → ${newValue}`} and committed at ${secs(w.write.commitAt)}${waited}.` });
    }
    for (const t of readers) {
      const reads = t.reads ?? [];
      const seen = reads.map((r) => money(r.amount));
      const dirty = reads.some((r) => r.at < commitAt && money(r.amount) === newValue && newValue !== money(oldAmount));
      const changed = new Set(seen).size > 1;
      const what = dirty ? 'a DIRTY READ (saw the uncommitted value)' : changed ? 'a NON-REPEATABLE READ (the value changed inside one transaction)' : 'the same value every time (repeatable)';
      notes.push({ kind: dirty || changed ? 'warn' : 'ok', text: `Node ${t.asNode} read ${seen.join(' → ') || 'nothing'}: ${what}.` });
    }
    passed &&= failed.length === 0 && (finalRow ? money(finalAmount) : 'no row') === newValue;
  }

  if (caseId === 'C3') {
    const done = writers.filter((t) => t.status === 'COMMITTED');
    const waits = writers.filter((t) => (t.write?.waitedMs ?? 0) >= 50).map((t) => `Node ${t.asNode} waited ${t.write.waitedMs} ms`);
    if (waits.length) notes.push({ kind: 'info', text: `Writers queued on the row lock: ${waits.join(', ')}.` });
    if (operation === 'DELETE') {
      const others = writers.filter((t) => t.status === 'FAILED');
      const allNotFound = others.every((t) => /not found/i.test(t.error ?? ''));
      notes.push(done.length === 1 && allNotFound
        ? { kind: 'ok', text: `Node ${done[0].asNode} deleted it; the other writer${others.length > 1 ? 's' : ''} then found no row to delete.` }
        : { kind: 'warn', text: `${done.length} DELETEs committed; expected exactly 1.` });
      passed &&= done.length === 1 && allNotFound && finalRow === null;
    } else {
      const expected = Math.round((oldAmount + AMOUNT_STEP * done.length) * 100) / 100;
      const lost = finalAmount !== expected;
      notes.push(lost
        ? { kind: 'warn', text: `LOST UPDATE: ${done.length} updates of +${money(AMOUNT_STEP)} should give ${money(expected)}, but the amount is ${money(finalAmount)}.` }
        : { kind: 'ok', text: `No lost update: ${done.length} × +${money(AMOUNT_STEP)} took ${money(oldAmount)} to ${money(finalAmount)}.` });
      passed &&= !lost && failed.length === 0;
    }
  }

  for (const t of failed) {
    if (caseId === 'C3' && operation === 'DELETE' && /not found/i.test(t.error ?? '')) continue; // expected above
    notes.push({ kind: 'warn', text: `Node ${t.asNode}'s ${t.role === 'reader' ? 'read' : 'write'} failed: ${t.error}` });
  }
  const message = passed ? 'Passed: the run behaved as expected and the copies agree.' : notes.filter((n) => n.kind === 'warn').map((n) => n.text).join(' ') || 'Failed.';
  return { passed, message, notes };
}

// ---------- helpers ----------

// Converts wall-clock times to ms since the start of the run.
function relativeTimes(t, t0) {
  const rel = (at) => (at == null ? null : at - t0);
  return {
    ...t,
    startedAt: rel(t.startedAt),
    endedAt: rel(t.endedAt),
    receivedAt: undefined,
    reads: t.reads?.map((r) => ({ ...r, at: rel(r.at) })),
    write: t.write && { ...t.write, commitAt: rel(t.write.commitAt) },
    events: t.events.map((e) => ({ ...e, at: rel(e.at) })).sort((a, b) => a.at - b.at),
  };
}

function failed(spec, ranOn, error) {
  return { asNode: spec.asNode, role: spec.role, op: spec.op ?? null, ranOn, status: 'FAILED', error, events: [] };
}

function copyList(after) {
  const shown = after.copies.filter((c) => (after.expectedNodes ?? []).includes(c.node) || c.row);
  if (shown.length === 0) return 'no node has the row any more';
  return shown.map((c) => `Node ${c.node}: ${!c.reachable ? 'unreachable' : c.row ? money(c.row.amount) : 'no row'}`).join(', ');
}

function run(conn, sql, params = []) {
  return conn.query({ sql, timeout: STATEMENT_TIMEOUT_MS }, params);
}

const money = (v) => (v === null || v === undefined || Number.isNaN(Number(v)) ? 'no row' : Number(v).toFixed(2));
const secs = (ms) => `${(ms / 1000).toFixed(2)} s`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}
