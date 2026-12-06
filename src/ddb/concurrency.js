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
//
// C2 can also make its writer fail (docs/decisions.md D20, test cases T1 and T2):
//   failAt 'before-commit'        the writer writes both copies, then fails: rolled back everywhere
//   failAt 'after-source-commit'  the writer's app "crashes" between its two commits; the run then
//                                 waits until the recovery worker has replayed the missed copy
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
  // C2 with a failing writer
  'before-commit': {
    'READ UNCOMMITTED': 'Dirty read of a value that never existed: read #2 sees the uncommitted value, read #3 the old value again after the rollback. Both copies keep the old value and no log entry is left.',
    'READ COMMITTED': 'Every read returns the old value: nothing uncommitted is visible. The rollback leaves both copies unchanged and no log entry behind.',
    'REPEATABLE READ': 'Every read returns the old value. The rollback leaves both copies unchanged and no log entry behind.',
    SERIALIZABLE: "The writer waits for the readers' shared locks, then fails and rolls back. Every read returns the old value; both copies unchanged, no log entry left.",
  },
  'after-source-commit': "The source copy commits; the other copy is rolled back when the app 'crashes', and its log entry stays PENDING with no error recorded. After PENDING_GRACE_MS the entry counts as missed and the recovery worker replays it: both copies end with the new value.",
};

// How long a run waits for the recovery worker after a simulated crash (grace period + a few rounds).
const CONVERGE_TIMEOUT_MS = config.pendingGraceMs + 4 * config.recoveryIntervalMs + 10_000;
const CONVERGE_POLL_MS = 250;

// ---------- the plan: who does what, and when ----------

/**
 * When each transaction starts and what it does, in ms from the start of the run (H = hold).
 *   C1: every reader: read at 0 and at H.
 *   C2: readers read at 0, 0.5H and 1.2H. The writer starts at 0.2H and holds 0.6H, so it commits
 *       at about 0.8H: read #2 falls inside the hold, read #3 after the commit.
 *   C3: all writers start at 0 and each holds H/2, so even a third writer waits less than the
 *       lock wait timeout.
 */
export function planScenario({ caseId, nodes, writer, operation, holdMs: H, failAt = null }) {
  if (caseId === 'C1') return nodes.map((n) => ({ asNode: n, role: 'reader', startDelayMs: 0, readAtMs: [0, H] }));
  if (caseId === 'C2') {
    return nodes.map((n) =>
      n === writer
        ? { asNode: n, role: 'writer', op: operation, startDelayMs: Math.round(0.2 * H), holdMs: Math.round(0.6 * H), failAt }
        : { asNode: n, role: 'reader', startDelayMs: 0, readAtMs: [0, Math.round(0.5 * H), Math.round(1.2 * H)] },
    );
  }
  return nodes.map((n) => ({ asNode: n, role: 'writer', op: operation, startDelayMs: 0, holdMs: Math.round(H / 2) }));
}

// ---------- one run: plan, send each transaction to its node's app, check the result ----------

export async function runScenario({ caseId, isolationLevel, paymentId, nodes, writer, operation, holdMs, failAt = null }) {
  const started = Date.now();
  const { rows } = await findPayments({ paymentId }, { limit: 1, offset: 0 });
  const before = rows[0];
  if (!before) throw httpError(404, `Payment ${paymentId} not found. Pick another one or create a test payment.`);

  const plan = planScenario({ caseId, nodes, writer, operation, holdMs, failAt });
  const apps = reachableApps();
  const t0 = Date.now(); // time zero for every timestamp in the result
  const results = await Promise.all(
    plan.map((spec) => dispatch({ ...spec, paymentId, storeId: before.store_id, isolationLevel }, apps)),
  );
  let after = await comparePayment(paymentId);

  // After a simulated crash the copies differ on purpose: show that, then wait for the replay.
  let crash = null;
  if (failAt === 'after-source-commit') {
    const commitAt = results.find((r) => r.role === 'writer')?.write?.commitAt ?? null;
    const atCrash = after;
    const { last, matchedAt } = await waitUntilCopiesMatch(paymentId);
    after = last;
    crash = { atCrash, commitAt: commitAt == null ? null : commitAt - t0, matchedAfterMs: matchedAt && commitAt ? matchedAt - commitAt : null };
  }

  const transactions = results.map((r) => relativeTimes(r, t0));
  const verdict = analyse({ caseId, operation, isolationLevel, failAt, before, transactions, after, crash });
  const result = {
    case: caseId,
    isolationLevel,
    operation: caseId === 'C1' ? null : operation,
    failAt: caseId === 'C2' ? failAt : null,
    holdMs,
    payment: { paymentId, storeId: before.store_id, homeNode: after.expectedNodes?.[1] ?? null, before },
    transactions,
    after,
    crash,
    expected: expectedText(caseId, isolationLevel, failAt),
    ...verdict,
    ms: Date.now() - started,
  };
  const failure = failAt ? ` (writer ${failAt})` : '';
  console.log(`[concurrency] ${caseId}${failure} ${isolationLevel} payment ${paymentId} nodes ${nodes.join('+')}: ${result.passed ? 'PASS' : 'FAIL'}: ${result.message}`);
  return result;
}

function expectedText(caseId, isolationLevel, failAt) {
  if (caseId !== 'C2') return EXPECTED[caseId];
  if (failAt === 'before-commit') return EXPECTED['before-commit'][isolationLevel];
  if (failAt === 'after-source-commit') return EXPECTED['after-source-commit'];
  return EXPECTED.C2[isolationLevel];
}

// Polls every copy of the payment until they match and no log owes anything for it.
async function waitUntilCopiesMatch(paymentId) {
  const deadline = Date.now() + CONVERGE_TIMEOUT_MS;
  for (;;) {
    const last = await comparePayment(paymentId);
    if (last.match === true && last.pending.length === 0) return { last, matchedAt: Date.now() };
    if (Date.now() >= deadline) return { last, matchedAt: null };
    await sleep(CONVERGE_POLL_MS);
  }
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
async function writeTransaction(out, { asNode, op, paymentId, isolationLevel, holdMs, failAt = null }) {
  const opts = { isolationLevel, localNodeId: asNode, holdBeforeCommitMs: holdMs, failAt };
  let r;
  try {
    r = op === 'DELETE'
      ? await deletePayment(paymentId, opts)
      : await updatePayment(paymentId, (row) => ({ amount: Math.round((Number(row.amount) + AMOUNT_STEP) * 100) / 100 }), opts);
  } catch (err) {
    // A failed write still shows its steps up to the failure, and each ROLLBACK.
    const d = err.details ?? {};
    if (d.timeline) out.events.push(...d.timeline.map((t) => ({ at: d.startedAt + t.ms, node: t.node, text: t.text })));
    if (d.simulatedFailure !== 'before-commit') throw err;
    // T1: the failure was asked for. The transaction ends ROLLED BACK, not FAILED.
    const end = d.timeline.findLast((t) => t.text === 'ROLLBACK');
    out.status = 'ROLLED BACK';
    out.write = {
      txnId: d.txnId,
      source: null,
      committed: [],
      pending: [],
      rolledBack: d.rolledBack,
      attempted: d.attempted ?? null,
      amountAfter: null,
      waitedMs: Math.max(0, ...d.timeline.map((t) => t.waitedMs ?? 0)),
      commitAt: null,
      rolledBackAt: end ? d.startedAt + end.ms : null,
    };
    return;
  }

  const commit = r.timeline.find((t) => t.text.startsWith('COMMIT'));
  out.write = {
    txnId: r.txnId,
    source: r.source,
    committed: r.committed,
    pending: r.pending,
    amountAfter: r.payment ? Number(r.payment.amount) : null,
    waitedMs: Math.max(0, ...r.timeline.map((t) => t.waitedMs ?? 0)),
    commitAt: commit ? r.startedAt + commit.ms : null,
    simulatedFailure: r.simulatedFailure ?? null,
  };
  out.events.push(...r.timeline.map((t) => ({ at: r.startedAt + t.ms, node: t.node, text: t.text })));
}

// ---------- what the run shows ----------

function analyse({ caseId, operation, isolationLevel, failAt = null, before, transactions, after, crash = null }) {
  const notes = []; // { kind: 'ok' | 'warn' | 'info', text }
  const oldAmount = Number(before.amount);
  const readers = transactions.filter((t) => t.role === 'reader');
  const writers = transactions.filter((t) => t.role === 'writer');
  const failed = transactions.filter((t) => t.status === 'FAILED');
  const finalRow = after.copies.find((c) => c.row)?.row ?? null;
  const finalAmount = finalRow ? Number(finalRow.amount) : null;
  const finalValue = finalRow ? money(finalAmount) : 'no row';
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

  if (caseId === 'C2' && failAt === 'before-commit') {
    // T1: the writer wrote both copies (and its log entry), then failed. Nothing may survive.
    const w = writers[0];
    const old = money(oldAmount);
    const attempted = operation === 'DELETE' ? 'no row' : money(w?.write?.attempted?.amount);
    if (w?.status === 'ROLLED BACK') {
      const change = operation === 'DELETE' ? 'deleted the payment' : `wrote amount ${old} → ${attempted}`;
      notes.push({ kind: 'ok', text: `Node ${w.asNode} ${change} on ${nodeList(w.write.rolledBack)}${waitedText(w)}, then failed before committing: rolled back on every copy at ${secs(w.write.rolledBackAt)}.` });
    } else {
      notes.push({ kind: 'warn', text: `Node ${w?.asNode}'s write was supposed to fail and roll back, but it ended ${w?.status ?? 'without an answer'}.` });
    }
    for (const t of readers) notes.push(describeReader(t, { old, newValue: attempted, uncommittedUntil: Infinity, neverCommitted: true }));
    const owed = after.pending.length;
    notes.push(owed === 0
      ? { kind: 'ok', text: 'No log entry is left for this payment: the entry, written in the same transaction, was rolled back with the write.' }
      : { kind: 'warn', text: `${owed} log ${owed === 1 ? 'entry is' : 'entries are'} still pending for this payment after the rollback.` });
    passed &&= failed.length === 0 && w?.status === 'ROLLED BACK' && finalValue === old && owed === 0;
  } else if (caseId === 'C2' && failAt === 'after-source-commit') {
    // T2: the source committed, then the app "crashed" before committing the other copy.
    const w = writers[0];
    const newValue = operation === 'DELETE' ? 'no row' : money(w?.write?.amountAfter);
    const behind = (w?.write?.pending ?? []).map((p) => p.node);
    if (w?.status === 'COMMITTED') {
      const change = operation === 'DELETE' ? 'a DELETE' : `amount ${money(oldAmount)} → ${newValue}`;
      notes.push({ kind: 'info', text: `Node ${w.asNode} committed ${change} on ${nodeList(w.write.committed)} at ${secs(w.write.commitAt)}${waitedText(w)}, then its app "crashed" before committing ${nodeList(behind)}.` });
    }
    const differed = crash?.atCrash?.match === false;
    const owedAtCrash = crash?.atCrash?.pending?.length ?? 0;
    notes.push(differed
      ? { kind: 'info', text: `Right after the crash the copies differed (${copyList(crash.atCrash)}), and ${plural(owedAtCrash, 'log entry was', 'log entries were')} still owed.` }
      : { kind: 'warn', text: 'Right after the crash the copies already matched, so the simulated crash left no copy behind.' });
    notes.push(crash?.matchedAfterMs != null
      ? { kind: 'ok', text: `The recovery worker replayed the missed copy: the copies matched again ${secs(crash.matchedAfterMs)} after the source commit (the grace period is ${secs(config.pendingGraceMs)}).` }
      : { kind: 'warn', text: `The copies still did not match ${secs(CONVERGE_TIMEOUT_MS)} after the crash.` });
    const commitAt = w?.write?.commitAt ?? Infinity;
    for (const t of readers) {
      notes.push(describeReader(t, { old: money(oldAmount), newValue, uncommittedUntil: commitAt }));
      // A read of the missed copy after the source commit still returns the old value. This is the
      // stale window that true two-phase commit would close (CLAUDE.md §5.8).
      const stale = (t.reads ?? []).filter((r) => r.at > commitAt && money(r.amount) === money(oldAmount));
      if (stale.length && behind.includes(t.copy)) {
        notes.push({ kind: 'info', text: `Node ${t.asNode}'s ${stale.length === 1 ? 'read' : `${stale.length} reads`} after the source commit still returned ${money(oldAmount)}: it read ${NODES[t.copy].name}'s copy, which had not received the write yet (a stale read; true two-phase commit would prevent it).` });
      }
    }
    passed &&= failed.length === 0 && w?.status === 'COMMITTED' && differed && crash.matchedAfterMs != null && finalValue === newValue;
  } else if (caseId === 'C2') {
    const w = writers[0];
    const newValue = operation === 'DELETE' ? 'no row' : money(w?.write?.amountAfter);
    const commitAt = w?.write?.commitAt ?? Infinity;
    if (w?.status === 'COMMITTED') {
      notes.push({ kind: 'info', text: `Node ${w.asNode} wrote ${operation === 'DELETE' ? 'a DELETE' : `amount ${money(oldAmount)} → ${newValue}`} and committed at ${secs(w.write.commitAt)}${waitedText(w)}.` });
    }
    for (const t of readers) notes.push(describeReader(t, { old: money(oldAmount), newValue, uncommittedUntil: commitAt }));
    passed &&= failed.length === 0 && finalValue === newValue;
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

// What one reader saw. A read is dirty if it returned the writer's value before the writer
// committed (or, after a rollback, at all: that value was never committed).
function describeReader(t, { old, newValue, uncommittedUntil, neverCommitted = false }) {
  const reads = t.reads ?? [];
  const seen = reads.map((r) => money(r.amount));
  const dirty = newValue !== old && reads.some((r) => r.at < uncommittedUntil && money(r.amount) === newValue);
  const changed = new Set(seen).size > 1;
  const what = dirty
    ? neverCommitted ? 'a DIRTY READ of a value that was never committed' : 'a DIRTY READ (saw the uncommitted value)'
    : changed ? 'a NON-REPEATABLE READ (the value changed inside one transaction)' : 'the same value every time (repeatable)';
  return { kind: dirty || changed ? 'warn' : 'ok', text: `Node ${t.asNode} read ${seen.join(' → ') || 'nothing'}: ${what}.` };
}

function waitedText(w) {
  return w.write.waitedMs >= 50 ? `, after waiting ${w.write.waitedMs} ms for a reader's lock` : '';
}

// Converts wall-clock times to ms since the start of the run.
function relativeTimes(t, t0) {
  const rel = (at) => (at == null ? null : at - t0);
  return {
    ...t,
    startedAt: rel(t.startedAt),
    endedAt: rel(t.endedAt),
    receivedAt: undefined,
    reads: t.reads?.map((r) => ({ ...r, at: rel(r.at) })),
    write: t.write && { ...t.write, commitAt: rel(t.write.commitAt), rolledBackAt: rel(t.write.rolledBackAt) },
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
const nodeList = (ids = []) => ids.map((n) => `Node ${n}`).join(' + ') || 'no copy';
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}
