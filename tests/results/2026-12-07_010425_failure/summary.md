# Test script results: transaction failure cases

- **Date:** 2026-12-07 01:04 to 01:04
- **Target:** the CCS Cloud (http://103.231.240.136:10244, http://103.231.240.136:10245, http://103.231.240.136:10246)
- **Settings:** 1 run(s) per case and level; T1 under READ UNCOMMITTED with H = 3000 ms; T2-T4 under REPEATABLE READ; T3 sends the newer write 1000 ms after the crash; T4 holds the lock 8000 ms per writer; PENDING_GRACE_MS on the apps: 5000 ms
- **How the failures are made:** T1-T3 by the app itself (`failAt` on POST /api/concurrency/transaction, docs/decisions.md D20); T4 by real lock contention.
- **Result:** 1 of 1 runs passed

## Summary

| Test case | Variant | Runs | Passed |
|---|---|---|---|
| T1 | READ UNCOMMITTED | 1 | 1 |

## Transaction failures at a glance

| Case | Variant | Run | What failed | Outcome | Copies after | Log entries left | Notes | Result |
|---|---|---|---|---|---|---|---|---|
| T1 | READ UNCOMMITTED | 1 | Node 1 failed before commit | rolled back on Node 1 + Node 2 | 10.00 on both | 0 | Node 2: 10.00 → 11.00 → 10.00; Node 3: 10.00 → 11.00 → 10.00 | Pass |

## T1: A global transaction fails before it commits (rolled back on every copy)

**Spec:** Employed strategies properly recover from transaction failures (rubric, Technical Report: Recovery Strategy).

**Pre-conditions:**

- All three nodes are UP, no replication log owes any node a write, and the copies match.

**Test steps:**

1. Create a test payment with amount 10.00 (stored on Node 1 and its store's fragment).
2. Start one transaction per node at the same moment, at the chosen isolation level (the C2 schedule).
3. The writer node starts at 0.2H, adds 1.00 on both copies, holds its transaction for 0.6H, inserts its replication-log entry, then fails before committing (simulated failure).
4. The other nodes read the payment at 0, 0.5H (while the write is uncommitted) and 1.2H (after the rollback).
5. Record what each reader saw and how the writer ended; compare both copies, the log entries left for the payment, and the global consistency check.
6. Delete the test payment.

| Run | Variant | Test data | Expected result | Actual result | Status |
|---|---|---|---|---|---|
| 1 | READ UNCOMMITTED | Payment 23380 (store 1, on Node 1 and Node 2), amount 10.00; writer: Node 1 (+1.00, then fails before commit); readers: Node 2, 3; H = 3000 ms | The writer writes 10.00 → 11.00 on both copies and inserts its log entry, then fails: every copy is rolled back, log entry included. Each reader sees 10.00 → 11.00 → 10.00: a dirty read of a value that was never committed: read #2 sees the writer's uncommitted value, read #3 the old value again after the rollback. The writer does not wait. Both copies stay 10.00; no log entry is left; global check OK. | Writer Node 1 ended ROLLED BACK after waiting 1 ms for a lock: it inserted its log entry, then ROLLBACK on Node 1, 2. Node 2 read 10.00 → 11.00 → 10.00 (dirty read of a never-committed value); Node 3 read 10.00 → 11.00 → 10.00 (dirty read of a never-committed value). Copies: Node 1 10.00, Node 2 10.00 (match); log entries left for the payment: 0. Global check OK. | Pass |
