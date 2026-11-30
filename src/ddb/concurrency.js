// Concurrency simulation: execute concurrent transactions across multiple nodes.
// This module runs actual database transactions on independent connections using
// controlled delays and synchronization checkpoints.

import { randomUUID } from 'node:crypto';
import { config, NODES, homeNode, ISOLATION_LEVELS, NODE_IDS } from '../config.js';
import { getPool } from '../db/pools.js';
import { findPayments } from './reads.js';
import { checkConsistency, comparePayment } from './consistency.js';

const SIMULATION_TIMEOUT_MS = 120_000; // 2 minutes total timeout

/**
 * Execute a concurrent transaction simulation.
 * @param {object} opts { case, isolationLevel, store, paymentId, operation, nodes, holdDuration }
 * @returns {Promise<object>} Detailed results of the simulation
 */
export async function simulateConcurrency(opts) {
  const { case: caseType, isolationLevel, store, paymentId, operation, nodes: participatingNodes, holdDuration } = opts;

  if (!ISOLATION_LEVELS.includes(isolationLevel)) {
    throw new Error(`Invalid isolation level: ${isolationLevel}`);
  }
  if (!['READ-READ', 'WRITE-READ', 'WRITE-WRITE'].includes(caseType)) {
    throw new Error(`Invalid case type: ${caseType}`);
  }

  const id = randomUUID();
  const started = performance.now();
  const context = {
    id,
    caseType,
    isolationLevel,
    store,
    paymentId,
    operation: operation || null,
    participatingNodes,
    holdDuration,
    transactions: new Map(), // txnId → { nodeId, status, operation, values, errors, startMs, endMs }
    nodeStates: new Map(), // nodeId → { available, accessed, row }
    consistency: { before: null, afterCentral: null, afterHome: null, match: false },
    replication: { pendingWrites: 0, replicatedTo: [], stillOwed: [] },
  };

  try {
    // Initial state
    await captureInitialState(context);

    // Execute simulation based on case type
    if (caseType === 'READ-READ') {
      await simulateReadRead(context);
    } else if (caseType === 'WRITE-READ') {
      await simulateWriteRead(context);
    } else if (caseType === 'WRITE-WRITE') {
      await simulateWriteWrite(context);
    }

    // Verify consistency
    await verifyFinalState(context);
  } catch (err) {
    console.error(`[concurrency] Simulation ${id.slice(0, 8)} failed:`, err);
    context.error = err.message;
  }

  const ms = Math.round(performance.now() - started);
  return formatResult(context, ms);
}

async function captureInitialState(context) {
  try {
    const { rows } = await findPayments({ paymentId: context.paymentId }, { limit: 1, offset: 0 });
    if (rows.length === 0) {
      throw new Error(`Payment ${context.paymentId} not found`);
    }
    context.consistency.before = rows[0];
  } catch (err) {
    throw new Error(`Failed to read initial state: ${err.message}`);
  }
}

async function simulateReadRead(context) {
  // Concurrent read transactions from participating nodes
  const txns = context.participatingNodes.map((nodeId) => ({
    id: randomUUID(),
    nodeId,
    operation: 'READ',
    values: [],
  }));

  // Start all transactions concurrently
  const promises = txns.map((txn) => executeReadTransaction(context, txn));

  // Wait for all transactions to complete
  const results = await Promise.allSettled(promises);

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    const txn = txns[i];
    if (result.status === 'fulfilled') {
      context.transactions.set(txn.id, {
        nodeId: txn.nodeId,
        status: 'COMMITTED',
        operation: 'READ',
        values: txn.values,
        errors: null,
        startMs: result.value.startMs,
        endMs: result.value.endMs,
      });
    } else {
      context.transactions.set(txn.id, {
        nodeId: txn.nodeId,
        status: 'FAILED',
        operation: 'READ',
        values: [],
        errors: result.reason?.message || String(result.reason),
      });
    }
  }
}

async function executeReadTransaction(context, txn) {
  const pool = getPool(txn.nodeId, 'main');
  const conn = await pool.getConnection();
  const startMs = performance.now();

  try {
    // Set isolation level
    await conn.query(`SET TRANSACTION ISOLATION LEVEL ${context.isolationLevel}`);
    await conn.beginTransaction();

    // First read
    const [rows1] = await conn.query('SELECT * FROM payment WHERE payment_id = ? FOR SHARE', [
      context.paymentId,
    ]);
    txn.values.push(rows1.length > 0 ? rows1[0] : null);

    // Hold transaction open for the specified duration
    if (context.holdDuration > 0) {
      await sleep(context.holdDuration * 1000);
    }

    // Second read
    const [rows2] = await conn.query('SELECT * FROM payment WHERE payment_id = ? FOR SHARE', [
      context.paymentId,
    ]);
    txn.values.push(rows2.length > 0 ? rows2[0] : null);

    // Commit
    await conn.commit();
    return { startMs, endMs: performance.now() };
  } catch (err) {
    try {
      await conn.rollback();
    } catch (rbErr) {
      // Ignore rollback errors
    }
    throw err;
  } finally {
    conn.release();
  }
}

async function simulateWriteRead(context) {
  // One writer, one or more readers
  // All transactions start approximately at the same time
  // Readers attempt to see the value before and after the writer commits

  const writer = { id: randomUUID(), nodeId: context.participatingNodes[0], operation: 'WRITE' };
  const readers = context.participatingNodes.slice(1).map((nodeId) => ({
    id: randomUUID(),
    nodeId,
    operation: 'READ',
    values: [],
  }));

  // Execute writer and readers concurrently
  const writerPromise = executeWriteTransaction(context, writer);
  const readerPromises = readers.map((reader) => executeWriteReadReaderTransaction(context, reader, writer));

  const results = await Promise.allSettled([writerPromise, ...readerPromises]);

  // Record writer
  const writerResult = results[0];
  if (writerResult.status === 'fulfilled') {
    context.transactions.set(writer.id, {
      nodeId: writer.nodeId,
      status: 'COMMITTED',
      operation: 'WRITE',
      values: writerResult.value.values,
      errors: null,
      startMs: writerResult.value.startMs,
      endMs: writerResult.value.endMs,
    });
  } else {
    context.transactions.set(writer.id, {
      nodeId: writer.nodeId,
      status: 'FAILED',
      operation: 'WRITE',
      values: [],
      errors: writerResult.reason?.message || String(writerResult.reason),
    });
  }

  // Record readers
  for (let i = 0; i < readerPromises.length; i++) {
    const result = results[i + 1];
    const reader = readers[i];
    if (result.status === 'fulfilled') {
      context.transactions.set(reader.id, {
        nodeId: reader.nodeId,
        status: 'COMMITTED',
        operation: 'READ',
        values: reader.values,
        errors: null,
        startMs: result.value.startMs,
        endMs: result.value.endMs,
      });
    } else {
      context.transactions.set(reader.id, {
        nodeId: reader.nodeId,
        status: 'FAILED',
        operation: 'READ',
        values: [],
        errors: result.reason?.message || String(result.reason),
      });
    }
  }
}

async function executeWriteTransaction(context, txn) {
  const pool = getPool(txn.nodeId, 'main');
  const conn = await pool.getConnection();
  const startMs = performance.now();

  try {
    // Set isolation level
    await conn.query(`SET TRANSACTION ISOLATION LEVEL ${context.isolationLevel}`);
    await conn.beginTransaction();

    // Lock the row
    const [rows] = await conn.query('SELECT * FROM payment WHERE payment_id = ? FOR UPDATE', [
      context.paymentId,
    ]);
    if (rows.length === 0) {
      throw new Error(`Payment ${context.paymentId} not found`);
    }

    const currentRow = rows[0];
    txn.values.push(currentRow);

    // Hold transaction open
    if (context.holdDuration > 0) {
      await sleep(context.holdDuration * 1000);
    }

    // Apply write operation
    if (context.operation === 'DELETE') {
      await conn.query('DELETE FROM payment WHERE payment_id = ?', [context.paymentId]);
      txn.values.push(null);
    } else {
      // UPDATE: increment amount or modify another field
      await conn.query('UPDATE payment SET amount = amount + 1 WHERE payment_id = ?', [context.paymentId]);
      const [updated] = await conn.query('SELECT * FROM payment WHERE payment_id = ?', [context.paymentId]);
      txn.values.push(updated.length > 0 ? updated[0] : null);
    }

    // Commit
    await conn.commit();
    return { startMs, endMs: performance.now(), values: txn.values };
  } catch (err) {
    try {
      await conn.rollback();
    } catch (rbErr) {
      // Ignore rollback errors
    }
    throw err;
  } finally {
    conn.release();
  }
}

async function executeWriteReadReaderTransaction(context, reader, writer) {
  const pool = getPool(reader.nodeId, 'main');
  const conn = await pool.getConnection();
  const startMs = performance.now();

  try {
    // Set isolation level
    await conn.query(`SET TRANSACTION ISOLATION LEVEL ${context.isolationLevel}`);
    await conn.beginTransaction();

    // Try to read before writer commits
    const [rows1] = await conn.query('SELECT * FROM payment WHERE payment_id = ? FOR SHARE', [
      context.paymentId,
    ]);
    reader.values.push(rows1.length > 0 ? rows1[0] : null);

    // Wait for the writer to potentially commit
    if (context.holdDuration > 0) {
      await sleep(Math.ceil(context.holdDuration * 1000 * 1.5));
    }

    // Try to read after writer may have committed
    const [rows2] = await conn.query('SELECT * FROM payment WHERE payment_id = ? FOR SHARE', [
      context.paymentId,
    ]);
    reader.values.push(rows2.length > 0 ? rows2[0] : null);

    // Commit
    await conn.commit();
    return { startMs, endMs: performance.now() };
  } catch (err) {
    try {
      await conn.rollback();
    } catch (rbErr) {
      // Ignore rollback errors
    }
    throw err;
  } finally {
    conn.release();
  }
}

async function simulateWriteWrite(context) {
  // Multiple writers attempting to update/delete the same row
  const writers = context.participatingNodes.map((nodeId) => ({
    id: randomUUID(),
    nodeId,
    operation: context.operation || 'UPDATE',
    values: [],
  }));

  // Execute all writers concurrently
  const promises = writers.map((writer, index) => executeWriteTransaction(context, writer));
  const results = await Promise.allSettled(promises);

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    const writer = writers[i];
    if (result.status === 'fulfilled') {
      context.transactions.set(writer.id, {
        nodeId: writer.nodeId,
        status: 'COMMITTED',
        operation: 'WRITE',
        values: result.value.values,
        errors: null,
        startMs: result.value.startMs,
        endMs: result.value.endMs,
      });
    } else {
      context.transactions.set(writer.id, {
        nodeId: writer.nodeId,
        status: 'FAILED',
        operation: 'WRITE',
        values: [],
        errors: result.reason?.message || String(result.reason),
      });
    }
  }
}

async function verifyFinalState(context) {
  try {
    // Check consistency across nodes
    const consistency = await checkConsistency();
    const payment = await comparePayment(context.paymentId);

    context.consistency.afterCentral = payment.copies.find((c) => c.node === 1)?.row || null;
    context.consistency.afterHome = payment.copies.find((c) => c.node === homeNode(context.store))?.row || null;
    context.consistency.match = payment.match;

    // Record replication status
    context.replication.pendingWrites = payment.pending.length;
    context.replication.stillOwed = Array.from(new Set(payment.pending.map((p) => p.forNode)));
  } catch (err) {
    console.warn(`[concurrency] Consistency check failed: ${err.message}`);
  }
}

function formatResult(context, ms) {
  const txnArray = Array.from(context.transactions.entries()).map(([id, txn]) => ({
    id,
    ...txn,
  }));

  // Check if simulation passed
  let passed = !context.error;
  let message = context.error || 'Simulation completed successfully';

  // For WRITE operations, verify data consistency
  if (passed && txnArray.some((t) => t.operation === 'WRITE')) {
    if (!context.consistency.match) {
      passed = false;
      message = 'Data consistency check failed: copies do not match';
    }
  }

  return {
    id: context.id,
    case: context.caseType,
    isolationLevel: context.isolationLevel,
    paymentId: context.paymentId,
    store: context.store,
    summary: {
      transactionCount: context.transactions.size,
      succeededCount: txnArray.filter((t) => t.status === 'COMMITTED').length,
      failedCount: txnArray.filter((t) => t.status === 'FAILED').length,
    },
    transactions: txnArray,
    nodes: formatNodeStates(context),
    observations: formatObservations(txnArray),
    timing: {
      totalMs: ms,
      beginMs: 0,
      holdMs: context.holdDuration * 1000,
      commitMs: 0,
    },
    consistency: context.consistency,
    replication: context.replication,
    passed,
    message,
  };
}

function formatNodeStates(context) {
  const states = {};
  for (const nodeId of context.participatingNodes) {
    let txnId = null;
    for (const [id, txn] of context.transactions) {
      if (txn.nodeId === nodeId) {
        txnId = id.slice(0, 8);
        break;
      }
    }
    states[nodeId] = {
      available: true,
      transaction: txnId,
    };
  }
  return states;
}

function formatObservations(txns) {
  const obs = {};
  for (const txn of txns) {
    if (txn.values && txn.values.length > 0) {
      obs[txn.id.slice(0, 8)] = txn.values;
    }
  }
  return obs;
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reset test data for a payment.
 * @param {object} opts { paymentId, store }
 */
export async function resetTestData(opts) {
  const { paymentId, store } = opts;

  // Find a "clean" test payment to restore to
  // For now, we'll just attempt to restore a default state
  // In a real scenario, this would fetch from a backup or restore to initial values

  const pool = getPool(1, 'main'); // Use central node
  const conn = await pool.getConnection();

  try {
    // Check if payment exists and get its current state
    const [rows] = await conn.query('SELECT * FROM payment WHERE payment_id = ?', [paymentId]);

    if (rows.length === 0) {
      throw new Error(`Payment ${paymentId} not found`);
    }

    // For testing, just ensure the row is in a consistent state across nodes
    // A real implementation would restore from a known good backup
    const row = rows[0];

    // Ensure both copies match
    for (const nodeId of [1, homeNode(store)]) {
      const nodePool = getPool(nodeId, 'main');
      const nodeConn = await nodePool.getConnection();

      try {
        await nodeConn.query(
          'INSERT INTO payment (payment_id, customer_id, store_id, amount, payment_date) VALUES (?, ?, ?, ?, ?) ' +
            'ON DUPLICATE KEY UPDATE customer_id = VALUES(customer_id), amount = VALUES(amount), payment_date = VALUES(payment_date)',
          [row.payment_id, row.customer_id, row.store_id, row.amount, row.payment_date],
        );
      } finally {
        nodeConn.release();
      }
    }

    return { success: true, message: `Test data reset for payment ${paymentId}` };
  } catch (err) {
    throw new Error(`Reset failed: ${err.message}`);
  } finally {
    conn.release();
  }
}
