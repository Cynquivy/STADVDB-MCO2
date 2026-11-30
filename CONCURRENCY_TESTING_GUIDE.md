# Concurrency Simulation - Integration Testing Guide

## Overview

This document provides step-by-step instructions for testing the Concurrency Simulation implementation locally and on the cloud deployment.

## Prerequisites

1. **Database Setup**: Ensure all three MySQL nodes have:
   - `payment` table created with auto-increment offsets
   - `replication_log` table created on all nodes
   - At least 10 test payments (for testing Read-Read cases without conflicts)

2. **Application Setup**:
   - Node.js >= 22
   - Express, mysql2, dotenv packages installed
   - `.env` file configured with database connection details

3. **Network Configuration**:
   - All three application instances running
   - Applications can reach each other's databases
   - APIs accessible (locally or via port-forwarding)

## Local Testing

### 1. Start Development Server

```bash
# Terminal 1: Start Node 1 (Central)
NODE_ID=1 PORT=3000 npm run dev

# Terminal 2: Start Node 2 (Store 1) - optional for some tests
NODE_ID=2 PORT=3001 npm run dev

# Terminal 3: Start Node 3 (Store 2) - optional for some tests
NODE_ID=3 PORT=3002 npm run dev
```

### 2. Access the UI

Open browser to:
- **Node 1**: `http://localhost:3000/concurrency.html`
- **Node 2**: `http://localhost:3001/concurrency.html`
- **Node 3**: `http://localhost:3002/concurrency.html`

### 3. Test Case: Read-Read Consistency

**Configuration**:
- Concurrency Case: `READ-READ`
- Isolation Level: `REPEATABLE READ`
- Target Store: `1`
- Payment ID: `1` (or any valid payment)
- Participating Nodes: `1, 2`
- Hold Duration: `5` seconds

**Expected Behavior**:
- Both transactions should read the same value at both read points
- No transaction should fail
- Consistency check should PASS
- Transaction timing should show 5+ second hold duration

**Verification**:
1. Node cards show "COMMITTED" status for both transactions
2. "Observed Values" shows identical reads at both points
3. "Database Consistency" shows match = true
4. Final verification badge shows "PASS"

---

### 4. Test Case: Write-Read (Dirty Read)

**Configuration**:
- Concurrency Case: `WRITE-READ`
- Isolation Level: `READ UNCOMMITTED`
- Target Store: `1`
- Payment ID: `2`
- Write Operation: `UPDATE`
- Participating Nodes: `1, 2, 3`
- Hold Duration: `5` seconds

**Expected Behavior** (READ UNCOMMITTED):
- Reader on Node 2 should see uncommitted value from Writer on Node 1 during hold
- After writer commits, reader should see final value
- Demonstrates "dirty read" allowed at READ UNCOMMITTED

**Verification**:
1. Reader's first observation shows updated value (dirty read)
2. Reader's second observation shows committed value
3. Both values may differ if other concurrent activity occurs

---

### 5. Test Case: Write-Read (Read Committed)

**Configuration** (same as above, except):
- Isolation Level: `READ COMMITTED`

**Expected Behavior**:
- Reader's first read should see ORIGINAL value (before writer's uncommitted change)
- Reader's second read should see UPDATED value (after writer commits)
- Demonstrates "non-repeatable read"

**Verification**:
1. Reader's first and second observations differ
2. Reader never sees uncommitted value

---

### 6. Test Case: Write-Write Conflict

**Configuration**:
- Concurrency Case: `WRITE-WRITE`
- Isolation Level: `REPEATABLE READ`
- Target Store: `1`
- Payment ID: `3`
- Write Operation: `UPDATE`
- Participating Nodes: `1, 2`
- Hold Duration: `5` seconds

**Expected Behavior**:
- Both writers try to lock and update the same row
- First writer acquires lock, holds for 5 seconds
- Second writer waits for lock (up to 10 seconds per .env)
- After first commits, second should acquire lock and update
- Both should commit successfully (unless second times out)

**Verification**:
1. At least one writer shows "COMMITTED" status
2. If both succeed, consistency check should PASS
3. If second times out, one shows "FAILED", but consistency still verified
4. Final payment value reflects the successful commit

---

### 7. Test Case: Multiple Writes (Write-Write with 3 Nodes)

**Configuration**:
- Concurrency Case: `WRITE-WRITE`
- Isolation Level: `REPEATABLE READ`
- Target Store: `2`
- Payment ID: `4`
- Write Operation: `DELETE`
- Participating Nodes: `1, 2, 3`
- Hold Duration: `3` seconds

**Expected Behavior**:
- Three concurrent DELETE attempts on same row
- Writers queue due to lock wait on Node 1 (central)
- First acquires, deletes, commits
- Second and third wait then find row already deleted
- All complete (some may show "no rows affected")

**Verification**:
1. At least one writer shows successful DELETE
2. Payment should be deleted (row count = 0 or null)
3. Consistency check shows row absent on both copies

---

## Cloud Testing

### 1. Connect to Cloud Nodes

Replace localhost URLs with cloud VMs:

```bash
# Node 1 (Central)
http://103.231.240.136:10244/concurrency.html

# Node 2 (Store 1)
http://103.231.240.136:10245/concurrency.html

# Node 3 (Store 2)
http://103.231.240.136:10246/concurrency.html
```

### 2. Cross-Node Testing

Access the Concurrency page from **Node 1**, but run simulations with:
- **Participating Nodes**: `1, 2, 3` (all three)
- **Target Store**: `1` or `2`

This tests that the simulation executes across all three application instances and databases.

### 3. Failover Testing (Advanced)

**Setup**:
1. Open Concurrency page on Node 1
2. Kill Node 2's MySQL (via Status page or SSH)
3. Try to run simulation with Nodes `1, 2`

**Expected Behavior**:
- Simulation detects Node 2 database is down
- Transaction on Node 2 fails with connection error
- Node 1 transaction still succeeds
- Consistency check shows match = false (one copy unavailable)
- Results show Node 2 transaction failed

**Cleanup**:
- Restore Node 2 via Status page or SSH
- Run simulation again to verify full consistency

---

## Automated Testing Checklist

### Frontend Checklist

- [ ] Page loads without JavaScript errors
- [ ] Configuration form validates required fields
- [ ] Form rejects invalid inputs (store not 1-2, hold duration not 1-60)
- [ ] Concurrency case auto-configures operation field
- [ ] At least 2 nodes can be selected
- [ ] Run Simulation button sends correct request
- [ ] Banner shows error/success messages
- [ ] Node cards appear after simulation
- [ ] Results panel displays all sections
- [ ] Pass/fail badge appears with correct result
- [ ] Reset Test Data button sends correct request

### Backend Checklist

- [ ] POST /api/concurrency/simulate accepts valid request
- [ ] Rejects request with missing required fields
- [ ] Rejects invalid isolation level
- [ ] Rejects invalid case type
- [ ] Returns detailed transaction results
- [ ] Captures initial payment state
- [ ] Captures final payment state
- [ ] Runs consistency check
- [ ] POST /api/concurrency/reset accepts valid request
- [ ] Reset updates payment on all copies
- [ ] API returns proper HTTP status codes
- [ ] API includes error details in response

### Database Checklist

- [ ] payment table exists on all three nodes
- [ ] replication_log table exists on all three nodes
- [ ] Transactions can set isolation level before BEGIN
- [ ] Row locks work across concurrent transactions
- [ ] DELETE operations work correctly
- [ ] UPDATE operations work correctly
- [ ] FOR UPDATE and FOR SHARE locks work
- [ ] Transaction commits succeed on both copies
- [ ] Consistency verification query runs correctly

---

## Performance Expectations

### Timing Baselines (Local Dev Server)

| Scenario | Expected Duration |
|----------|------------------|
| Read-Read (5s hold) | 10-12 seconds |
| Write-Read (5s hold) | 15-18 seconds |
| Write-Write (5s hold) | 15-25 seconds (varies by lock wait) |
| Reset Test Data | 1-2 seconds |
| Consistency Check | 2-3 seconds |

### Timing Baselines (Cloud Deployment)

| Scenario | Expected Duration |
|----------|------------------|
| Read-Read (5s hold) | 10-15 seconds |
| Write-Read (5s hold) | 15-20 seconds |
| Write-Write (5s hold) | 20-30 seconds (more network latency) |
| Reset Test Data | 2-3 seconds |
| Consistency Check | 3-5 seconds |

---

## Troubleshooting

### Issue: "Payment not found" error

**Solution**:
- Verify payment ID exists on the target store
- Use Payments page to create a new test payment
- Or manually query: `SELECT payment_id FROM payment WHERE store_id = 1 LIMIT 1`

### Issue: "No copy of store X is available" error

**Solution**:
- Check that at least one database node is running
- Verify network connectivity between app and databases
- Check `.env` configuration for NODE_HOST and NODE_PORT
- Run Status page health check

### Issue: Second writer always times out

**Solution**:
- This is expected if lock wait timeout is short
- Increase `LOCK_WAIT_TIMEOUT_S` in `.env` to 15-20 seconds
- Or reduce `holdDuration` to 2-3 seconds
- Restart app after changing `.env`

### Issue: Consistency check fails (match = false)

**Possible causes**:
1. One database node is down or unreachable
   - Check Status page for node status
   - Verify network connectivity
2. Write to one copy failed
   - Check replication_log for PENDING entries
   - Verify no errors in application logs
3. Replication hasn't caught up yet
   - Wait a few seconds and check again
   - Recovery worker should process pending entries

### Issue: "Lock wait timeout" appears in transaction errors

**Solution**:
- Multiple writers competing for the same lock
- This is normal and expected for Write-Write cases
- Increase LOCK_WAIT_TIMEOUT_S if you want to allow more waiting
- Or reduce holdDuration and try again

---

## Validation Queries

Use these SQL queries to verify test data state:

```sql
-- Check if payment exists
SELECT * FROM payment WHERE payment_id = ? AND store_id = ?;

-- Check all copies (run on Node 1, Node 2, Node 3)
SELECT COUNT(*) FROM payment WHERE payment_id = ?;

-- Check replication log for pending writes
SELECT log_id, source_node, target_node, op, status FROM replication_log 
WHERE payment_id = ? AND status = 'PENDING';

-- View consistency by store (run on all nodes to compare)
SELECT store_id, COUNT(*) AS num_rows, SUM(amount) AS total 
FROM payment GROUP BY store_id;

-- Check lock wait timeout setting
SHOW VARIABLES LIKE 'innodb_lock_wait_timeout';
```

---

## Expected Result Summary

### Read-Read Case
- **All Isolation Levels**: PASS
- Reason: Multiple readers don't conflict
- Expected: Both transactions see identical values

### Write-Read Case
- **READ UNCOMMITTED**: May see dirty reads (reader sees uncommitted value)
- **READ COMMITTED**: Reader sees committed values only
- **REPEATABLE READ**: Reader sees consistent snapshot
- **SERIALIZABLE**: Reader waits for writer's lock

### Write-Write Case
- **All Isolation Levels**: PASS (eventual consistency)
- Reason: Locking ensures only one succeeds per row
- Expected: Final state matches one of the writer's changes

### Consistency Verification
- **Case 1 (Read-Read)**: PASS - No changes made
- **Case 2 (Write-Read)**: PASS - Changes replicated
- **Case 3 (Write-Write)**: PASS - Single writer's changes only

---

## Success Criteria

A successful implementation demonstrates:

1. ✅ All three concurrency cases execute correctly
2. ✅ Transactions execute on specified nodes
3. ✅ Isolation levels are applied and observable
4. ✅ Row locks prevent dirty writes
5. ✅ Transaction values are captured and displayed
6. ✅ Execution timing is accurate
7. ✅ Consistency checks verify data matches across copies
8. ✅ Results show observed differences between isolation levels
9. ✅ No hardcoded results (all results come from actual execution)
10. ✅ Replication status is accurate

---

## Cleanup

After testing, to restore clean state:

```bash
# Reset a specific test payment
# Via UI: Click "Reset Test Data" button after simulation

# Or manually in MySQL (on all three nodes):
DELETE FROM payment WHERE payment_id = ? AND store_id = ?;
INSERT INTO payment (payment_id, customer_id, store_id, amount, payment_date)
VALUES (?, ?, ?, ?, NOW());

# Check recovery log is clean
SELECT COUNT(*) FROM replication_log WHERE status = 'PENDING';
```

---

## Notes for Production Deployment

1. **Test Data**: In production, consider:
   - Creating dedicated test payment records
   - Clearing test payments after demo
   - Logging all simulation runs for audit

2. **Performance**: Under load:
   - Concurrency simulations may take longer
   - Adjust holdDuration if other writes are queued
   - Monitor lock wait timeouts

3. **Security**:
   - Consider restricting simulation endpoints to authorized users
   - Add rate limiting to prevent abuse
   - Log all simulation execution requests

4. **Monitoring**:
   - Track simulation success/failure rates
   - Monitor transaction latencies
   - Alert on consistency check failures
