# Test script results: concurrency cases (Step 3)

- **Date:** 2026-12-04 23:43 to 23:48
- **Target:** the CCS Cloud (http://103.231.240.136:10244, http://103.231.240.136:10245, http://103.231.240.136:10246)
- **Settings:** 3 run(s) per case and level; C1-C3 on nodes 1, 2, 3, H = 3000 ms, writes: UPDATE; V1: 12 threads for 10 s per run, 60% reads
- **Result:** 48 of 48 runs passed

## Summary

| Test case | Variant | Runs | Passed |
|---|---|---|---|
| C1 | READ UNCOMMITTED | 3 | 3 |
| C1 | READ COMMITTED | 3 | 3 |
| C1 | REPEATABLE READ | 3 | 3 |
| C1 | SERIALIZABLE | 3 | 3 |
| C2 | READ UNCOMMITTED | 3 | 3 |
| C2 | READ COMMITTED | 3 | 3 |
| C2 | REPEATABLE READ | 3 | 3 |
| C2 | SERIALIZABLE | 3 | 3 |
| C3 | READ UNCOMMITTED | 3 | 3 |
| C3 | READ COMMITTED | 3 | 3 |
| C3 | REPEATABLE READ | 3 | 3 |
| C3 | SERIALIZABLE | 3 | 3 |
| V1 | READ UNCOMMITTED | 3 | 3 |
| V1 | READ COMMITTED | 3 | 3 |
| V1 | REPEATABLE READ | 3 | 3 |
| V1 | SERIALIZABLE | 3 | 3 |

## Isolation levels compared

What the readers saw in C2, lost updates in C3, and V1's average throughput, write latency (p95), aborted transactions and consistent runs.

| Isolation level | C2: what readers saw | C3: lost updates | V1: tx/s | V1: write p95 | V1: aborted (409) | V1: consistent runs |
|---|---|---|---|---|---|---|
| READ UNCOMMITTED | dirty read | 0 of 3 runs | 656.1 | 48 ms | 0 | 3 of 3 |
| READ COMMITTED | non-repeatable read | 0 of 3 runs | 658.3 | 49 ms | 0 | 3 of 3 |
| REPEATABLE READ | repeatable | 0 of 3 runs | 661.0 | 48 ms | 0 | 3 of 3 |
| SERIALIZABLE | repeatable | 0 of 3 runs | 622.0 | 45 ms | 0 | 3 of 3 |

## C1: Concurrent reads of the same data item

**Spec:** Concurrent transactions in two or more nodes are reading the same data item.

**Pre-conditions:**

- All three nodes are UP, no replication log owes any node a write, and the copies match.

**Test steps:**

1. Create a test payment with amount 10.00 (it is stored on Node 1 and on its store's fragment).
2. Start one read transaction on each chosen node at the same moment (Python threads, each calling its own node's app), at the chosen isolation level.
3. Each transaction reads the payment at 0 and again at H, holding the transaction open in between.
4. Record every value read and any lock wait; compare both copies of the payment and run the global consistency check.
5. Delete the test payment.

| Run | Variant | Test data | Expected result | Actual result | Status |
|---|---|---|---|---|---|
| 1 | READ UNCOMMITTED | Payment 16078 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; H = 3000 ms | Every read on every node returns 10.00, and no reader waits for another (reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay 10.00; global check OK. | Node 1 read 10.00 → 10.00; Node 2 read 10.00 → 10.00; Node 3 read 10.00 → 10.00. Longest lock wait: 1 ms. Copies: Node 1 10.00, Node 2 10.00 (match). Global check OK. | Pass |
| 2 | READ UNCOMMITTED | Payment 16081 (store 2, on Node 1 and Node 3), amount 10.00; transactions on Node 1, 2, 3; H = 3000 ms | Every read on every node returns 10.00, and no reader waits for another (reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay 10.00; global check OK. | Node 1 read 10.00 → 10.00; Node 2 read 10.00 → 10.00; Node 3 read 10.00 → 10.00. Longest lock wait: 1 ms. Copies: Node 1 10.00, Node 3 10.00 (match). Global check OK. | Pass |
| 3 | READ UNCOMMITTED | Payment 16084 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; H = 3000 ms | Every read on every node returns 10.00, and no reader waits for another (reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay 10.00; global check OK. | Node 1 read 10.00 → 10.00; Node 2 read 10.00 → 10.00; Node 3 read 10.00 → 10.00. Longest lock wait: 1 ms. Copies: Node 1 10.00, Node 2 10.00 (match). Global check OK. | Pass |
| 1 | READ COMMITTED | Payment 16087 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; H = 3000 ms | Every read on every node returns 10.00, and no reader waits for another (reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay 10.00; global check OK. | Node 1 read 10.00 → 10.00; Node 2 read 10.00 → 10.00; Node 3 read 10.00 → 10.00. Longest lock wait: 1 ms. Copies: Node 1 10.00, Node 2 10.00 (match). Global check OK. | Pass |
| 2 | READ COMMITTED | Payment 16090 (store 2, on Node 1 and Node 3), amount 10.00; transactions on Node 1, 2, 3; H = 3000 ms | Every read on every node returns 10.00, and no reader waits for another (reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay 10.00; global check OK. | Node 1 read 10.00 → 10.00; Node 2 read 10.00 → 10.00; Node 3 read 10.00 → 10.00. Longest lock wait: 1 ms. Copies: Node 1 10.00, Node 3 10.00 (match). Global check OK. | Pass |
| 3 | READ COMMITTED | Payment 16093 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; H = 3000 ms | Every read on every node returns 10.00, and no reader waits for another (reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay 10.00; global check OK. | Node 1 read 10.00 → 10.00; Node 2 read 10.00 → 10.00; Node 3 read 10.00 → 10.00. Longest lock wait: 1 ms. Copies: Node 1 10.00, Node 2 10.00 (match). Global check OK. | Pass |
| 1 | REPEATABLE READ | Payment 16096 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; H = 3000 ms | Every read on every node returns 10.00, and no reader waits for another (reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay 10.00; global check OK. | Node 1 read 10.00 → 10.00; Node 2 read 10.00 → 10.00; Node 3 read 10.00 → 10.00. Longest lock wait: 1 ms. Copies: Node 1 10.00, Node 2 10.00 (match). Global check OK. | Pass |
| 2 | REPEATABLE READ | Payment 16099 (store 2, on Node 1 and Node 3), amount 10.00; transactions on Node 1, 2, 3; H = 3000 ms | Every read on every node returns 10.00, and no reader waits for another (reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay 10.00; global check OK. | Node 1 read 10.00 → 10.00; Node 2 read 10.00 → 10.00; Node 3 read 10.00 → 10.00. Longest lock wait: 1 ms. Copies: Node 1 10.00, Node 3 10.00 (match). Global check OK. | Pass |
| 3 | REPEATABLE READ | Payment 16102 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; H = 3000 ms | Every read on every node returns 10.00, and no reader waits for another (reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay 10.00; global check OK. | Node 1 read 10.00 → 10.00; Node 2 read 10.00 → 10.00; Node 3 read 10.00 → 10.00. Longest lock wait: 1 ms. Copies: Node 1 10.00, Node 2 10.00 (match). Global check OK. | Pass |
| 1 | SERIALIZABLE | Payment 16105 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; H = 3000 ms | Every read on every node returns 10.00, and no reader waits for another (reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay 10.00; global check OK. | Node 1 read 10.00 → 10.00; Node 2 read 10.00 → 10.00; Node 3 read 10.00 → 10.00. Longest lock wait: 1 ms. Copies: Node 1 10.00, Node 2 10.00 (match). Global check OK. | Pass |
| 2 | SERIALIZABLE | Payment 16108 (store 2, on Node 1 and Node 3), amount 10.00; transactions on Node 1, 2, 3; H = 3000 ms | Every read on every node returns 10.00, and no reader waits for another (reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay 10.00; global check OK. | Node 1 read 10.00 → 10.00; Node 2 read 10.00 → 10.00; Node 3 read 10.00 → 10.00. Longest lock wait: 3 ms. Copies: Node 1 10.00, Node 3 10.00 (match). Global check OK. | Pass |
| 3 | SERIALIZABLE | Payment 16111 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; H = 3000 ms | Every read on every node returns 10.00, and no reader waits for another (reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay 10.00; global check OK. | Node 1 read 10.00 → 10.00; Node 2 read 10.00 → 10.00; Node 3 read 10.00 → 10.00. Longest lock wait: 0 ms. Copies: Node 1 10.00, Node 2 10.00 (match). Global check OK. | Pass |

## C2: One node writes while the others read the same data item

**Spec:** At least one transaction in the three nodes is writing (update / delete) and the other concurrent transactions are reading the same data item.

**Pre-conditions:**

- All three nodes are UP, no replication log owes any node a write, and the copies match.

**Test steps:**

1. Create a test payment with amount 10.00.
2. Start all transactions at the same moment, one per chosen node, at the chosen isolation level.
3. The writer node starts at 0.2H, updates the payment (+1.00, or deletes it) on both copies, and keeps its transaction open for 0.6H before committing.
4. Every other node reads the payment three times in one transaction: at 0 (before the write), at 0.5H (while the write is uncommitted) and at 1.2H (after the commit).
5. Record the values read and how long the writer waited; compare both copies and run the global check.
6. Delete the test payment.

| Run | Variant | Test data | Expected result | Actual result | Status |
|---|---|---|---|---|---|
| 1 | READ UNCOMMITTED | Payment 16114 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; writer: Node 1 (UPDATE); H = 3000 ms | The writer commits the update 10.00 → 11.00. Each reader sees 10.00 → 11.00 → 11.00: a dirty read: read #2 sees the writer's uncommitted value. The writer does not wait. Both copies end as 11.00; global check OK. | Writer Node 1 committed the update 10.00 → 11.00 after waiting 1 ms for a lock. Node 2 read 10.00 → 11.00 → 11.00 (dirty read); Node 3 read 10.00 → 11.00 → 11.00 (dirty read). Copies: Node 1 11.00, Node 2 11.00 (match). Global check OK. | Pass |
| 2 | READ UNCOMMITTED | Payment 16117 (store 2, on Node 1 and Node 3), amount 10.00; transactions on Node 1, 2, 3; writer: Node 2 (UPDATE); H = 3000 ms | The writer commits the update 10.00 → 11.00. Each reader sees 10.00 → 11.00 → 11.00: a dirty read: read #2 sees the writer's uncommitted value. The writer does not wait. Both copies end as 11.00; global check OK. | Writer Node 2 committed the update 10.00 → 11.00 after waiting 1 ms for a lock. Node 1 read 10.00 → 11.00 → 11.00 (dirty read); Node 3 read 10.00 → 11.00 → 11.00 (dirty read). Copies: Node 1 11.00, Node 3 11.00 (match). Global check OK. | Pass |
| 3 | READ UNCOMMITTED | Payment 16120 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; writer: Node 3 (UPDATE); H = 3000 ms | The writer commits the update 10.00 → 11.00. Each reader sees 10.00 → 11.00 → 11.00: a dirty read: read #2 sees the writer's uncommitted value. The writer does not wait. Both copies end as 11.00; global check OK. | Writer Node 3 committed the update 10.00 → 11.00 after waiting 1 ms for a lock. Node 1 read 10.00 → 11.00 → 11.00 (dirty read); Node 2 read 10.00 → 11.00 → 11.00 (dirty read). Copies: Node 1 11.00, Node 2 11.00 (match). Global check OK. | Pass |
| 1 | READ COMMITTED | Payment 16123 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; writer: Node 1 (UPDATE); H = 3000 ms | The writer commits the update 10.00 → 11.00. Each reader sees 10.00 → 10.00 → 11.00: a non-repeatable read: no dirty read, but read #3 sees the committed value. The writer does not wait. Both copies end as 11.00; global check OK. | Writer Node 1 committed the update 10.00 → 11.00 after waiting 1 ms for a lock. Node 2 read 10.00 → 10.00 → 11.00 (non-repeatable read); Node 3 read 10.00 → 10.00 → 11.00 (non-repeatable read). Copies: Node 1 11.00, Node 2 11.00 (match). Global check OK. | Pass |
| 2 | READ COMMITTED | Payment 16126 (store 2, on Node 1 and Node 3), amount 10.00; transactions on Node 1, 2, 3; writer: Node 2 (UPDATE); H = 3000 ms | The writer commits the update 10.00 → 11.00. Each reader sees 10.00 → 10.00 → 11.00: a non-repeatable read: no dirty read, but read #3 sees the committed value. The writer does not wait. Both copies end as 11.00; global check OK. | Writer Node 2 committed the update 10.00 → 11.00 after waiting 0 ms for a lock. Node 1 read 10.00 → 10.00 → 11.00 (non-repeatable read); Node 3 read 10.00 → 10.00 → 11.00 (non-repeatable read). Copies: Node 1 11.00, Node 3 11.00 (match). Global check OK. | Pass |
| 3 | READ COMMITTED | Payment 16129 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; writer: Node 3 (UPDATE); H = 3000 ms | The writer commits the update 10.00 → 11.00. Each reader sees 10.00 → 10.00 → 11.00: a non-repeatable read: no dirty read, but read #3 sees the committed value. The writer does not wait. Both copies end as 11.00; global check OK. | Writer Node 3 committed the update 10.00 → 11.00 after waiting 0 ms for a lock. Node 1 read 10.00 → 10.00 → 11.00 (non-repeatable read); Node 2 read 10.00 → 10.00 → 11.00 (non-repeatable read). Copies: Node 1 11.00, Node 2 11.00 (match). Global check OK. | Pass |
| 1 | REPEATABLE READ | Payment 16132 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; writer: Node 1 (UPDATE); H = 3000 ms | The writer commits the update 10.00 → 11.00. Each reader sees 10.00 → 10.00 → 10.00: a repeatable read: every read returns the old value (the first read's snapshot). The writer does not wait. Both copies end as 11.00; global check OK. | Writer Node 1 committed the update 10.00 → 11.00 after waiting 0 ms for a lock. Node 2 read 10.00 → 10.00 → 10.00 (repeatable); Node 3 read 10.00 → 10.00 → 10.00 (repeatable). Copies: Node 1 11.00, Node 2 11.00 (match). Global check OK. | Pass |
| 2 | REPEATABLE READ | Payment 16135 (store 2, on Node 1 and Node 3), amount 10.00; transactions on Node 1, 2, 3; writer: Node 2 (UPDATE); H = 3000 ms | The writer commits the update 10.00 → 11.00. Each reader sees 10.00 → 10.00 → 10.00: a repeatable read: every read returns the old value (the first read's snapshot). The writer does not wait. Both copies end as 11.00; global check OK. | Writer Node 2 committed the update 10.00 → 11.00 after waiting 1 ms for a lock. Node 1 read 10.00 → 10.00 → 10.00 (repeatable); Node 3 read 10.00 → 10.00 → 10.00 (repeatable). Copies: Node 1 11.00, Node 3 11.00 (match). Global check OK. | Pass |
| 3 | REPEATABLE READ | Payment 16138 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; writer: Node 3 (UPDATE); H = 3000 ms | The writer commits the update 10.00 → 11.00. Each reader sees 10.00 → 10.00 → 10.00: a repeatable read: every read returns the old value (the first read's snapshot). The writer does not wait. Both copies end as 11.00; global check OK. | Writer Node 3 committed the update 10.00 → 11.00 after waiting 1 ms for a lock. Node 1 read 10.00 → 10.00 → 10.00 (repeatable); Node 2 read 10.00 → 10.00 → 10.00 (repeatable). Copies: Node 1 11.00, Node 2 11.00 (match). Global check OK. | Pass |
| 1 | SERIALIZABLE | Payment 16141 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; writer: Node 1 (UPDATE); H = 3000 ms | The writer commits the update 10.00 → 11.00. Each reader sees 10.00 → 10.00 → 10.00: every read returns the old value, because the readers' shared locks make the writer wait. The writer waits for the readers. Both copies end as 11.00; global check OK. | Writer Node 1 committed the update 10.00 → 11.00 after waiting 3001 ms for a lock. Node 2 read 10.00 → 10.00 → 10.00 (repeatable); Node 3 read 10.00 → 10.00 → 10.00 (repeatable). Copies: Node 1 11.00, Node 2 11.00 (match). Global check OK. | Pass |
| 2 | SERIALIZABLE | Payment 16144 (store 2, on Node 1 and Node 3), amount 10.00; transactions on Node 1, 2, 3; writer: Node 2 (UPDATE); H = 3000 ms | The writer commits the update 10.00 → 11.00. Each reader sees 10.00 → 10.00 → 10.00: every read returns the old value, because the readers' shared locks make the writer wait. The writer waits for the readers. Both copies end as 11.00; global check OK. | Writer Node 2 committed the update 10.00 → 11.00 after waiting 2996 ms for a lock. Node 1 read 10.00 → 10.00 → 10.00 (repeatable); Node 3 read 10.00 → 10.00 → 10.00 (repeatable). Copies: Node 1 11.00, Node 3 11.00 (match). Global check OK. | Pass |
| 3 | SERIALIZABLE | Payment 16147 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; writer: Node 3 (UPDATE); H = 3000 ms | The writer commits the update 10.00 → 11.00. Each reader sees 10.00 → 10.00 → 10.00: every read returns the old value, because the readers' shared locks make the writer wait. The writer waits for the readers. Both copies end as 11.00; global check OK. | Writer Node 3 committed the update 10.00 → 11.00 after waiting 3015 ms for a lock. Node 1 read 10.00 → 10.00 → 10.00 (repeatable); Node 2 read 10.00 → 10.00 → 10.00 (repeatable). Copies: Node 1 11.00, Node 2 11.00 (match). Global check OK. | Pass |

## C3: Concurrent writes to the same data item

**Spec:** Concurrent transactions in two or more nodes are writing (update / delete) the same data item.

**Pre-conditions:**

- All three nodes are UP, no replication log owes any node a write, and the copies match.

**Test steps:**

1. Create a test payment with amount 10.00.
2. Start one write transaction on each chosen node at the same moment, at the chosen isolation level. Each adds 1.00 to the amount it reads from the locked row (or deletes the row) and holds its locks for H/2.
3. Record which writers committed and how long each waited for the row lock.
4. Compare both copies and run the global check (no lost update: the final amount must be 10.00 plus 1.00 per committed writer).
5. Delete the test payment.

| Run | Variant | Test data | Expected result | Actual result | Status |
|---|---|---|---|---|---|
| 1 | READ UNCOMMITTED | Payment 16150 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; UPDATE; H = 3000 ms | All 3 writers commit, one after another: each waits for the previous one's row lock on Node 1. No lost update: the amount ends at 13.00 on both copies; global check OK. | 3 of 3 writers committed. Lock waits: Node 1 0 ms, Node 3 1504 ms, Node 2 3014 ms. 10.00 → 13.00 (no lost update). Copies: Node 1 13.00, Node 2 13.00 (match). Global check OK. | Pass |
| 2 | READ UNCOMMITTED | Payment 16153 (store 2, on Node 1 and Node 3), amount 10.00; transactions on Node 1, 2, 3; UPDATE; H = 3000 ms | All 3 writers commit, one after another: each waits for the previous one's row lock on Node 1. No lost update: the amount ends at 13.00 on both copies; global check OK. | 3 of 3 writers committed. Lock waits: Node 1 1 ms, Node 3 1503 ms, Node 2 3006 ms. 10.00 → 13.00 (no lost update). Copies: Node 1 13.00, Node 3 13.00 (match). Global check OK. | Pass |
| 3 | READ UNCOMMITTED | Payment 16156 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; UPDATE; H = 3000 ms | All 3 writers commit, one after another: each waits for the previous one's row lock on Node 1. No lost update: the amount ends at 13.00 on both copies; global check OK. | 3 of 3 writers committed. Lock waits: Node 1 1 ms, Node 3 1505 ms, Node 2 3015 ms. 10.00 → 13.00 (no lost update). Copies: Node 1 13.00, Node 2 13.00 (match). Global check OK. | Pass |
| 1 | READ COMMITTED | Payment 16159 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; UPDATE; H = 3000 ms | All 3 writers commit, one after another: each waits for the previous one's row lock on Node 1. No lost update: the amount ends at 13.00 on both copies; global check OK. | 3 of 3 writers committed. Lock waits: Node 2 1 ms, Node 3 1509 ms, Node 1 3001 ms. 10.00 → 13.00 (no lost update). Copies: Node 1 13.00, Node 2 13.00 (match). Global check OK. | Pass |
| 2 | READ COMMITTED | Payment 16162 (store 2, on Node 1 and Node 3), amount 10.00; transactions on Node 1, 2, 3; UPDATE; H = 3000 ms | All 3 writers commit, one after another: each waits for the previous one's row lock on Node 1. No lost update: the amount ends at 13.00 on both copies; global check OK. | 3 of 3 writers committed. Lock waits: Node 1 1 ms, Node 2 1507 ms, Node 3 3015 ms. 10.00 → 13.00 (no lost update). Copies: Node 1 13.00, Node 3 13.00 (match). Global check OK. | Pass |
| 3 | READ COMMITTED | Payment 16165 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; UPDATE; H = 3000 ms | All 3 writers commit, one after another: each waits for the previous one's row lock on Node 1. No lost update: the amount ends at 13.00 on both copies; global check OK. | 3 of 3 writers committed. Lock waits: Node 1 0 ms, Node 3 1505 ms, Node 2 3015 ms. 10.00 → 13.00 (no lost update). Copies: Node 1 13.00, Node 2 13.00 (match). Global check OK. | Pass |
| 1 | REPEATABLE READ | Payment 16168 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; UPDATE; H = 3000 ms | All 3 writers commit, one after another: each waits for the previous one's row lock on Node 1. No lost update: the amount ends at 13.00 on both copies; global check OK. | 3 of 3 writers committed. Lock waits: Node 1 0 ms, Node 3 1505 ms, Node 2 3017 ms. 10.00 → 13.00 (no lost update). Copies: Node 1 13.00, Node 2 13.00 (match). Global check OK. | Pass |
| 2 | REPEATABLE READ | Payment 16171 (store 2, on Node 1 and Node 3), amount 10.00; transactions on Node 1, 2, 3; UPDATE; H = 3000 ms | All 3 writers commit, one after another: each waits for the previous one's row lock on Node 1. No lost update: the amount ends at 13.00 on both copies; global check OK. | 3 of 3 writers committed. Lock waits: Node 2 0 ms, Node 3 1508 ms, Node 1 3004 ms. 10.00 → 13.00 (no lost update). Copies: Node 1 13.00, Node 3 13.00 (match). Global check OK. | Pass |
| 3 | REPEATABLE READ | Payment 16174 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; UPDATE; H = 3000 ms | All 3 writers commit, one after another: each waits for the previous one's row lock on Node 1. No lost update: the amount ends at 13.00 on both copies; global check OK. | 3 of 3 writers committed. Lock waits: Node 1 0 ms, Node 3 1505 ms, Node 2 2999 ms. 10.00 → 13.00 (no lost update). Copies: Node 1 13.00, Node 2 13.00 (match). Global check OK. | Pass |
| 1 | SERIALIZABLE | Payment 16177 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; UPDATE; H = 3000 ms | All 3 writers commit, one after another: each waits for the previous one's row lock on Node 1. No lost update: the amount ends at 13.00 on both copies; global check OK. | 3 of 3 writers committed. Lock waits: Node 1 0 ms, Node 2 1505 ms, Node 3 3011 ms. 10.00 → 13.00 (no lost update). Copies: Node 1 13.00, Node 2 13.00 (match). Global check OK. | Pass |
| 2 | SERIALIZABLE | Payment 16180 (store 2, on Node 1 and Node 3), amount 10.00; transactions on Node 1, 2, 3; UPDATE; H = 3000 ms | All 3 writers commit, one after another: each waits for the previous one's row lock on Node 1. No lost update: the amount ends at 13.00 on both copies; global check OK. | 3 of 3 writers committed. Lock waits: Node 3 1 ms, Node 1 1509 ms, Node 2 2998 ms. 10.00 → 13.00 (no lost update). Copies: Node 1 13.00, Node 3 13.00 (match). Global check OK. | Pass |
| 3 | SERIALIZABLE | Payment 16183 (store 1, on Node 1 and Node 2), amount 10.00; transactions on Node 1, 2, 3; UPDATE; H = 3000 ms | All 3 writers commit, one after another: each waits for the previous one's row lock on Node 1. No lost update: the amount ends at 13.00 on both copies; global check OK. | 3 of 3 writers committed. Lock waits: Node 1 0 ms, Node 2 1504 ms, Node 3 2993 ms. 10.00 → 13.00 (no lost update). Copies: Node 1 13.00, Node 2 13.00 (match). Global check OK. | Pass |

## V1: Throughput of concurrent reads and writes, per isolation level

**Spec:** Set the isolation level to one that can best support the highest volume of concurrent transactions while leaving the database in a consistent state (Step 3 notes).

**Pre-conditions:**

- All three nodes are UP and the copies match.
- Six test payments exist (three per store): the "hot" rows.

**Test steps:**

1. Start the worker threads, spread evenly over the three nodes' apps.
2. For the set duration, each thread repeatedly picks a hot row at random and either reads it (GET /api/payments/:id) or writes a new amount (PATCH /api/payments/:id), at the chosen level.
3. Count committed transactions, lock-conflict aborts (HTTP 409) and other errors, and time every request.
4. Compare both copies of every hot row and run the global consistency check.

| Run | Variant | Test data | Expected result | Actual result | Status |
|---|---|---|---|---|---|
| 1 | READ UNCOMMITTED | 12 threads (4 per app) for 10 s; 60% reads / 40% writes on 6 hot rows (16186, 16189, 16192, 16195, 16198, 16201) | No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the global check is OK. The throughput is recorded to compare the levels. | 6311 transactions in 10.0 s = 629.1 tx/s (reads 373.3/s, writes 255.8/s). Latency p50 / p95: read 10 ms / 13 ms, write 29 ms / 49 ms. 0 aborted (409), 0 other errors. 6/6 hot rows match. Global check OK. | Pass |
| 1 | READ COMMITTED | 12 threads (4 per app) for 10 s; 60% reads / 40% writes on 6 hot rows (16186, 16189, 16192, 16195, 16198, 16201) | No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the global check is OK. The throughput is recorded to compare the levels. | 6507 transactions in 10.0 s = 649.7 tx/s (reads 387.3/s, writes 262.4/s). Latency p50 / p95: read 10 ms / 13 ms, write 28 ms / 48 ms. 0 aborted (409), 0 other errors. 6/6 hot rows match. Global check OK. | Pass |
| 1 | REPEATABLE READ | 12 threads (4 per app) for 10 s; 60% reads / 40% writes on 6 hot rows (16186, 16189, 16192, 16195, 16198, 16201) | No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the global check is OK. The throughput is recorded to compare the levels. | 6733 transactions in 10.0 s = 672.2 tx/s (reads 407.5/s, writes 264.7/s). Latency p50 / p95: read 10 ms / 12 ms, write 27 ms / 47 ms. 0 aborted (409), 0 other errors. 6/6 hot rows match. Global check OK. | Pass |
| 1 | SERIALIZABLE | 12 threads (4 per app) for 10 s; 60% reads / 40% writes on 6 hot rows (16186, 16189, 16192, 16195, 16198, 16201) | No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the global check is OK. The throughput is recorded to compare the levels. | 5908 transactions in 10.0 s = 589.9 tx/s (reads 345.4/s, writes 244.4/s). Latency p50 / p95: read 11 ms / 28 ms, write 27 ms / 47 ms. 0 aborted (409), 0 other errors. 6/6 hot rows match. Global check OK. | Pass |
| 2 | READ UNCOMMITTED | 12 threads (4 per app) for 10 s; 60% reads / 40% writes on 6 hot rows (16186, 16189, 16192, 16195, 16198, 16201) | No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the global check is OK. The throughput is recorded to compare the levels. | 6577 transactions in 10.0 s = 656.6 tx/s (reads 391.1/s, writes 265.6/s). Latency p50 / p95: read 10 ms / 12 ms, write 27 ms / 48 ms. 0 aborted (409), 0 other errors. 6/6 hot rows match. Global check OK. | Pass |
| 2 | READ COMMITTED | 12 threads (4 per app) for 10 s; 60% reads / 40% writes on 6 hot rows (16186, 16189, 16192, 16195, 16198, 16201) | No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the global check is OK. The throughput is recorded to compare the levels. | 6525 transactions in 10.0 s = 650.4 tx/s (reads 386.2/s, writes 264.3/s). Latency p50 / p95: read 9 ms / 12 ms, write 28 ms / 50 ms. 0 aborted (409), 0 other errors. 6/6 hot rows match. Global check OK. | Pass |
| 2 | REPEATABLE READ | 12 threads (4 per app) for 10 s; 60% reads / 40% writes on 6 hot rows (16186, 16189, 16192, 16195, 16198, 16201) | No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the global check is OK. The throughput is recorded to compare the levels. | 6516 transactions in 10.0 s = 649.6 tx/s (reads 387.2/s, writes 262.4/s). Latency p50 / p95: read 10 ms / 13 ms, write 28 ms / 48 ms. 0 aborted (409), 0 other errors. 6/6 hot rows match. Global check OK. | Pass |
| 2 | SERIALIZABLE | 12 threads (4 per app) for 10 s; 60% reads / 40% writes on 6 hot rows (16186, 16189, 16192, 16195, 16198, 16201) | No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the global check is OK. The throughput is recorded to compare the levels. | 6363 transactions in 10.0 s = 635.3 tx/s (reads 376.6/s, writes 258.7/s). Latency p50 / p95: read 10 ms / 24 ms, write 26 ms / 43 ms. 0 aborted (409), 0 other errors. 6/6 hot rows match. Global check OK. | Pass |
| 3 | READ UNCOMMITTED | 12 threads (4 per app) for 10 s; 60% reads / 40% writes on 6 hot rows (16186, 16189, 16192, 16195, 16198, 16201) | No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the global check is OK. The throughput is recorded to compare the levels. | 6837 transactions in 10.0 s = 682.6 tx/s (reads 408.1/s, writes 274.5/s). Latency p50 / p95: read 10 ms / 12 ms, write 26 ms / 46 ms. 0 aborted (409), 0 other errors. 6/6 hot rows match. Global check OK. | Pass |
| 3 | READ COMMITTED | 12 threads (4 per app) for 10 s; 60% reads / 40% writes on 6 hot rows (16186, 16189, 16192, 16195, 16198, 16201) | No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the global check is OK. The throughput is recorded to compare the levels. | 6759 transactions in 10.0 s = 674.8 tx/s (reads 405.5/s, writes 269.4/s). Latency p50 / p95: read 9 ms / 12 ms, write 27 ms / 48 ms. 0 aborted (409), 0 other errors. 6/6 hot rows match. Global check OK. | Pass |
| 3 | REPEATABLE READ | 12 threads (4 per app) for 10 s; 60% reads / 40% writes on 6 hot rows (16186, 16189, 16192, 16195, 16198, 16201) | No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the global check is OK. The throughput is recorded to compare the levels. | 6634 transactions in 10.0 s = 661.3 tx/s (reads 389.7/s, writes 271.7/s). Latency p50 / p95: read 10 ms / 12 ms, write 27 ms / 47 ms. 0 aborted (409), 0 other errors. 6/6 hot rows match. Global check OK. | Pass |
| 3 | SERIALIZABLE | 12 threads (4 per app) for 10 s; 60% reads / 40% writes on 6 hot rows (16186, 16189, 16192, 16195, 16198, 16201) | No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the global check is OK. The throughput is recorded to compare the levels. | 6417 transactions in 10.0 s = 640.7 tx/s (reads 381.8/s, writes 258.9/s). Latency p50 / p95: read 10 ms / 24 ms, write 26 ms / 44 ms. 0 aborted (409), 0 other errors. 6/6 hot rows match. Global check OK. | Pass |
