// Recovery worker (CLAUDE.md §5.6; decisions D7, D18): recovery cases R2 and R4.
//
// When a copy is down during a write (R1: Node 1 down; R3: Node 2 or 3 down), the write still
// commits on the other copy, and the change waits as a PENDING entry in THAT copy's
// replication_log. This worker runs in every app and replays the entries in its OWN node's log
// once their target node is reachable again:
//   - strictly in log_id order per target, never skipping an entry, so each row's writes arrive
//     in the order they happened;
//   - each entry in its own transaction on the target: lock the row, re-check that the entry is
//     still PENDING, apply the full row (idempotent), commit, then mark the entry APPLIED.
// When no log holds a missed entry for a node any more, the health check turns it from
// RECOVERING back to UP, and (for Node 1) it becomes primary again.
import { config, NODES, NODE_IDS } from '../config.js';
import { describeError, isConnectionError } from '../db/errors.js';
import { getStatus, markDown, refreshNow, STATUS, waitForFirstCheck } from '../db/health.js';
import { getPool } from '../db/pools.js';
import { applyRow, markApplied, markMissed } from './replicationLog.js';

const BATCH = 200; // entries per target per round
const SOON_MS = 250; // next round when waiting for a write that is still committing
const STATEMENT_TIMEOUT_MS = (config.lockWaitTimeoutS + 5) * 1000; // a replay may wait for a writer's row lock
const MAX_EVENTS = 20;

let timer = null;
let stopped = true;
let running = null; // the round in progress
const state = { lastRunAt: null, events: [] }; // events: what this app's worker did, newest first
const lastEvent = {}; // target → last message, so a repeated "still waiting" isn't logged every round

// ---------- public API ----------

export function startRecoveryWorker() {
  stopped = false;
  const loop = async () => {
    let next = 'later';
    try {
      next = (await runRecoveryNow()).next;
    } catch (err) {
      console.error('[recovery] round failed:', err);
    }
    // While a round still makes progress, go again at once: if the worker paused between rounds,
    // new writes to a row it hasn't caught up on would keep queuing behind the old ones (the
    // catch-up guard), and a busy node would never finish recovering.
    const delay = { now: 0, soon: SOON_MS, later: config.recoveryIntervalMs }[next];
    if (!stopped) timer = setTimeout(loop, delay);
  };
  timer = setTimeout(loop, 0);
}

export function stopRecoveryWorker() {
  stopped = true;
  clearTimeout(timer);
}

// One round now; overlapping calls share the round in progress.
export function runRecoveryNow() {
  if (!running) running = runRound().finally(() => (running = null));
  return running;
}

export function recoverySnapshot() {
  return {
    log: `${NODES[config.nodeId].name}'s log`,
    intervalMs: config.recoveryIntervalMs,
    lastRunAt: state.lastRunAt,
    events: state.events,
  };
}

// ---------- one round ----------

async function runRound() {
  await waitForFirstCheck();
  state.lastRunAt = new Date().toISOString();
  // Our own log is on our own node's database: nothing to do while that is down.
  if (getStatus(config.nodeId) === STATUS.DOWN) return { next: 'later' };

  // Every other node that is reachable (UP, or RECOVERING = back but still owed writes).
  const targets = NODE_IDS.filter((t) => t !== config.nodeId && getStatus(t) !== STATUS.DOWN);
  const results = await Promise.all(targets.map(replayTo));

  // Let the status page show RECOVERING → UP without waiting for the next health check.
  if (results.some((r) => r.replayed > 0)) refreshNow({ fresh: true }).catch(() => {});
  if (results.some((r) => r.progress)) return { next: 'now' };
  if (results.some((r) => r.waiting)) return { next: 'soon' };
  return { next: 'later' };
}

// Replays this node's PENDING entries for one target, oldest first.
async function replayTo(target) {
  const log = getPool(config.nodeId, 'meta');
  let entries;
  try {
    [entries] = await log.query(
      {
        sql: `SELECT log_id, op, payment_id, payload,
                     (last_error IS NULL AND created_at > NOW(3) - INTERVAL ? MICROSECOND) AS in_flight
                FROM replication_log
               WHERE target_node = ? AND status = 'PENDING'
               ORDER BY log_id
               LIMIT ?`,
        timeout: STATEMENT_TIMEOUT_MS,
      },
      [config.pendingGraceMs * 1000, target, BATCH],
    );
  } catch (err) {
    // No replication_log yet (sql/01_schema.sql not run) or our database just went away:
    // the health check reports both; try again next round.
    return { replayed: 0 };
  }
  if (entries.length === 0) {
    delete lastEvent[target];
    return { replayed: 0 };
  }

  const started = performance.now();
  let replayed = 0;
  let alreadyThere = 0;
  let stoppedAt = null;
  let waiting = false; // stopped only because a normal write is still finishing
  for (const e of entries) {
    // A write is still committing this entry on the target (no miss recorded, younger than
    // PENDING_GRACE_MS). Wait for it: a later entry may be for the same row, so never skip ahead.
    if (Number(e.in_flight) === 1) {
      stoppedAt = `entry #${e.log_id} is still being committed by its writer; waiting`;
      waiting = true;
      break;
    }
    try {
      if ((await replayEntry(target, e)) === 'applied') replayed++;
      else alreadyThere++;
    } catch (err) {
      const reason = describeError(err);
      stoppedAt = `entry #${e.log_id} (${e.op} payment ${e.payment_id}) failed: ${reason}`;
      await markMissed(log, e.log_id, `replay failed: ${reason}`).catch(() => {});
      if (isConnectionError(err)) markDown(target, `replay failed: ${reason}`);
      break; // retried next round, still in order
    }
  }

  // Every normal write leaves its entry PENDING for a few ms before ticking it off, so a round
  // often finds one in flight: that is not news unless something was replayed too.
  if (waiting && !replayed && !alreadyThere) return { replayed: 0, waiting: entries.length > 1 };

  const ms = Math.round(performance.now() - started);
  const parts = [];
  if (replayed) parts.push(`replayed ${plural(replayed, 'write')}`);
  if (alreadyThere) parts.push(`${alreadyThere} already there`);
  if (stoppedAt) parts.push(`stopped: ${stoppedAt}`);
  record(target, `${NODES[config.nodeId].name}'s log → ${NODES[target].name}: ${parts.join('; ')}${replayed ? ` (${ms} ms)` : ''}`, { replayed, alreadyThere, stopped: Boolean(stoppedAt) });

  // progress: something changed, so another round may find more to do (or a full batch left more).
  return { replayed, progress: replayed + alreadyThere > 0 && (!stoppedAt || waiting), waiting };
}

// One entry, in its own transaction on the target. Returns 'applied' or 'already-applied'.
async function replayEntry(target, e) {
  const conn = await getPool(target).getConnection();
  let broken = false;
  try {
    // READ COMMITTED: the replay needs only the row lock below, and no gap locks that could get
    // in the way of writers inserting other rows.
    await run(conn, 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await run(conn, 'START TRANSACTION');
    await run(conn, 'SELECT payment_id FROM payment WHERE payment_id = ? FOR UPDATE', [e.payment_id]);

    // Re-check while holding the row (D16): a writer's catch-up guard may have found that the
    // target already has this write and ticked the entry off. Replaying it now could put an old
    // value over the writer's newer one.
    const [[now]] = await getPool(config.nodeId, 'meta').query(
      { sql: 'SELECT status FROM replication_log WHERE log_id = ?', timeout: STATEMENT_TIMEOUT_MS },
      [e.log_id],
    );
    if (!now || now.status !== 'PENDING') {
      await run(conn, 'ROLLBACK');
      return 'already-applied';
    }

    const payload = typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload;
    await applyRow(conn, e.op, payload, { paymentId: e.payment_id, timeout: STATEMENT_TIMEOUT_MS });
    await run(conn, 'COMMIT');
  } catch (err) {
    broken = isConnectionError(err);
    if (!broken) await conn.query('ROLLBACK').catch(() => (broken = true));
    throw err;
  } finally {
    if (broken) conn.destroy();
    else conn.release();
  }
  // After the COMMIT. If marking fails, the entry is simply replayed again next round: harmless,
  // because applying a full row twice gives the same result.
  await markApplied(getPool(config.nodeId, 'meta'), e.log_id);
  return 'applied';
}

// ---------- helpers ----------

function record(target, message, counts) {
  // A target that stays stuck would repeat the same line every round; keep only changes.
  if (!counts.replayed && !counts.alreadyThere && lastEvent[target] === message) return;
  lastEvent[target] = message;
  console.log(`[recovery] ${message}`);
  state.events.unshift({ at: new Date().toISOString(), target, message, ...counts });
  state.events.length = Math.min(state.events.length, MAX_EVENTS);
}

function run(conn, sql, params = []) {
  return conn.query({ sql, timeout: STATEMENT_TIMEOUT_MS }, params);
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
