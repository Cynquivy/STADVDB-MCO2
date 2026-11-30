# Concurrency Simulation Implementation Summary

## Overview

This implementation adds a **Concurrency Simulation** page to the STADVDB MCO2 distributed database project. It enables testing of concurrent transaction scenarios across multiple nodes with different isolation levels to demonstrate how the system handles conflicts, locking, and consistency.

## Files Created

### Frontend Files

1. **`src/public/concurrency.html`** (9019 bytes)
   - Main page for concurrency simulation
   - Includes configuration panel with:
     - Concurrency case selection (Read-Read, Write-Read, Write-Write)
     - Isolation level selection
     - Target store selection
     - Test payment ID input
     - Write operation selection (UPDATE/DELETE)
     - Participating nodes checkboxes
     - Transaction hold duration slider
     - Run Simulation and Reset Test Data buttons
   - Three node cards displaying transaction state
   - Results panel showing:
     - Transaction summary
     - Observed values per transaction
     - Execution timing breakdown
     - Database consistency verification
     - Replication status
     - Pass/fail verification badge

2. **`src/public/js/concurrency.js`** (11455 bytes)
   - Frontend controller for the concurrency page
   - Handles:
     - Configuration form validation and submission
     - API communication with backend
     - Dynamic node card updates
     - Results visualization
     - Error/success banner management
   - Key functions:
     - `runSimulation()` - Executes concurrency test
     - `resetTestData()` - Resets payment to initial state
     - `displayResults()` - Renders comprehensive results
     - Configuration auto-configuration based on selected case

### Backend Files

1. **`src/ddb/concurrency.js`** (15501 bytes)
   - Core simulation engine
   - Implements three concurrency cases:
     - **Read-Read**: Concurrent reads from multiple nodes, same transaction
     - **Write-Read**: One writer with concurrent readers, demonstrating isolation level differences
     - **Write-Write**: Multiple writers attempting same row, demonstrating locking and ordering
   - Key functions:
     - `simulateConcurrency(opts)` - Main entry point
     - `simulateReadRead(context)` - Read-read scenario
     - `simulateWriteRead(context)` - Write-read scenario
     - `simulateWriteWrite(context)` - Write-write scenario
     - `verifyFinalState(context)` - Consistency verification
     - `resetTestData(opts)` - Reset test payment state
   - Features:
     - Independent database connections per transaction
     - Configurable transaction hold duration
     - Automatic isolation level application
     - Transaction state tracking (values observed, errors, timing)
     - Initial and final consistency checks
     - Replication status capture
     - Comprehensive result formatting

2. **`src/routes/concurrency.js`** (2872 bytes)
   - Express route handlers for concurrency API
   - Endpoints:
     - `POST /api/concurrency/simulate` - Execute simulation
     - `POST /api/concurrency/reset` - Reset test data
   - Input validation for all parameters
   - Error handling with descriptive messages

### CSS Additions

**`src/public/css/app.css`** - Added concurrency-specific styles:
- Configuration panel layout and styling
- Node cards grid and content display
- Results panel with multiple result cards
- Responsive design for smaller screens
- Status badges (PASS/FAIL)
- Monospace font for values and IDs

### Navigation Updates

Updated navigation bars in:
- `src/public/payments.html` - Added Concurrency link
- `src/public/status.html` - Added Concurrency link
- `src/concurrency.html` - Navigation already includes all three pages

### Server Configuration

Updated `src/server.js` to:
- Import concurrency routes
- Register concurrency API endpoints at `/api` prefix

## Architecture & Design

### Concurrency Simulation Flow

1. **Configuration Phase**
   - User selects case type, isolation level, store, payment ID, and participating nodes
   - Configuration is validated on both frontend and backend

2. **Initialization Phase**
   - Capture initial state of test payment
   - Prepare transaction contexts for each participating node

3. **Execution Phase** (depends on case type)

   **Case 1: Read-Read**
   - Create read transactions on each participating node
   - All transactions:
     - Set isolation level
     - Begin transaction
     - Read payment twice (simulating business logic)
     - Hold transaction open for configured duration
     - Commit
   - Demonstrates isolation level behavior with concurrent reads

   **Case 2: Write-Read**
   - One transaction writes (UPDATE or DELETE)
   - Other transactions read the same row
   - Writer holds transaction open to allow readers to observe state changes
   - Readers attempt to read before and after writer commits
   - Demonstrates dirty reads, phantom reads, and non-repeatable reads

   **Case 3: Write-Write**
   - Multiple write transactions on the same row
   - All use row-level locking
   - Demonstrates:
     - Lock wait timeouts
     - Transaction ordering
     - Lost update prevention
     - Final state consistency

4. **Verification Phase**
   - Capture final state of payment on central node and home node
   - Check consistency between copies
   - Verify replication log status (pending writes)
   - Run consistency verification query

5. **Result Formatting**
   - Compile all transaction states and observations
   - Calculate execution timings
   - Generate pass/fail verdict based on data consistency

### Key Design Decisions

1. **Independent Connections**: Each transaction uses a fresh connection from the connection pool to ensure isolation and prevent state sharing between simulated transactions.

2. **Configured Delays**: The `holdDuration` parameter allows transactions to stay open, ensuring they overlap and interact as intended.

3. **Actual Database Operations**: Simulations execute real SQL transactions, not mocked operations, to accurately demonstrate database behavior.

4. **Isolation Level Application**: Each transaction explicitly sets its isolation level before beginning, overriding the connection's default.

5. **Reuse of Existing Functions**: The implementation leverages:
   - `findPayments()` from reads.js for initial/final state capture
   - `checkConsistency()` from consistency.js for data validation
   - `comparePayment()` from consistency.js for detailed payment analysis
   - Connection pooling from db/pools.js

6. **State Capture**: For each transaction, the implementation captures:
   - All values observed (before-read, after-read, etc.)
   - Operation performed (READ, UPDATE, DELETE)
   - Execution timing
   - Any errors encountered
   - Final status (COMMITTED, FAILED)

## Supported Test Cases

### Case 1: Read-Read (Concurrency Sharing)
Tests how multiple transactions see data when reading the same row simultaneously.
- **Isolation Levels**: All levels
- **Expected Behavior**:
  - All transactions should read the same value at both read points
  - Isolation level affects nothing here (all reading)
  - Useful for validating read consistency

### Case 2: Write-Read (Dirty Reads, Non-Repeatable Reads)
Tests visibility of uncommitted changes across isolation levels.
- **Isolation Levels**: All levels
- **Expected Behavior**:
  - READ UNCOMMITTED: Readers see uncommitted changes (dirty reads)
  - READ COMMITTED: Readers only see committed changes
  - REPEATABLE READ: Readers see consistent values across multiple reads
  - SERIALIZABLE: Transactions appear to run sequentially
- **Demonstrates**:
  - Isolation level effectiveness
  - Row locking behavior
  - Transaction visibility rules

### Case 3: Write-Write (Competing Transactions)
Tests how multiple writers compete for the same row.
- **Isolation Levels**: All levels
- **Write Operations**: UPDATE or DELETE
- **Expected Behavior**:
  - Second writer waits for first writer's lock
  - After timeout, second writer receives error
  - Only first writer's changes persist (unless others also succeed)
  - Final state matches one of the successful transactions
- **Demonstrates**:
  - Row-level locking
  - Lock wait behavior
  - Transaction ordering (FIFO queue)
  - Write conflict prevention

## API Endpoints

### POST /api/concurrency/simulate
Executes a concurrency simulation with specified parameters.

**Request Body**:
```json
{
  "case": "READ-READ|WRITE-READ|WRITE-WRITE",
  "isolationLevel": "READ UNCOMMITTED|READ COMMITTED|REPEATABLE READ|SERIALIZABLE",
  "store": 1|2,
  "paymentId": number,
  "operation": "UPDATE"|"DELETE"|null,
  "nodes": [1, 2] | [1, 2, 3] | etc.,
  "holdDuration": 1-60
}
```

**Response** (200 OK):
```json
{
  "id": "uuid",
  "case": "READ-READ",
  "isolationLevel": "REPEATABLE READ",
  "paymentId": 123,
  "store": 1,
  "summary": {
    "transactionCount": 2,
    "succeededCount": 2,
    "failedCount": 0
  },
  "transactions": [
    {
      "id": "uuid",
      "nodeId": 1,
      "status": "COMMITTED",
      "operation": "READ",
      "values": [{...payment...}, {...payment...}],
      "errors": null,
      "startMs": 1234567890,
      "endMs": 1234567900
    }
  ],
  "nodes": {
    "1": { "available": true, "transaction": "uuid..." },
    "2": { "available": true, "transaction": "uuid..." }
  },
  "observations": {
    "uuid_8": [{...}, {...}]
  },
  "timing": {
    "totalMs": 5234,
    "beginMs": 0,
    "holdMs": 5000,
    "commitMs": 0
  },
  "consistency": {
    "before": {...payment...},
    "afterCentral": {...payment...},
    "afterHome": {...payment...},
    "match": true
  },
  "replication": {
    "pendingWrites": 0,
    "replicatedTo": [1, 2],
    "stillOwed": []
  },
  "passed": true,
  "message": "Simulation completed successfully"
}
```

### POST /api/concurrency/reset
Resets test data to known state.

**Request Body**:
```json
{
  "paymentId": number,
  "store": 1|2
}
```

**Response** (200 OK):
```json
{
  "success": true,
  "message": "Test data reset for payment 123"
}
```

## Usage Instructions

### Local Testing

1. **Start the application** (from any node):
   ```bash
   npm start
   # or
   npm run dev  # for auto-reload
   ```

2. **Open the Concurrency page**:
   - Navigate to `http://localhost:PORT/concurrency.html`
   - Or click the "Concurrency" link from Status or Payments pages

3. **Configure and run a simulation**:
   - Select concurrency case
   - Choose isolation level
   - Select target store
   - Payment ID auto-populates (can be changed to any existing payment)
   - Configure write operation (auto-set for Write cases)
   - Select participating nodes (at least 2 required)
   - Set transaction hold duration (default: 5 seconds)
   - Click "Run Simulation"

4. **View results**:
   - Three node cards show real-time transaction states
   - Results panel displays detailed findings
   - Pass/fail badge indicates consistency verification outcome

5. **Reset test data** (optional):
   - After simulation, click "Reset Test Data" to restore payment

### Cross-Node Testing

The concurrency page can be accessed from any app instance:
- **Node 1 (Central)**: `http://NODE1_IP:10244/concurrency.html`
- **Node 2 (Store 1)**: `http://NODE2_IP:10245/concurrency.html`
- **Node 3 (Store 2)**: `http://NODE3_IP:10246/concurrency.html`

Simulations can target any participating nodes regardless of which app instance the page loads from.

## Limitations & Known Issues

1. **Test Data**: The implementation assumes test payments exist. In production, it should provide better test data creation.

2. **Timing Precision**: Due to network and system latencies, the actual overlap of transactions may vary.

3. **Limited Observation Capture**: Currently captures only before/after values. A full implementation would capture all intermediate states.

4. **No Recovery Testing**: The implementation doesn't test crash recovery or failover scenarios.

5. **No Performance Metrics**: Doesn't measure throughput, latency percentiles, or other performance characteristics.

6. **Serialization of FOR SHARE/FOR UPDATE**: MySQL's locking may differ from other databases.

7. **Replication Delay**: The implementation doesn't account for replication lag in results.

## Reused Functions

The implementation leverages existing project infrastructure:

- **`findPayments()`** from `ddb/reads.js`:
  - Locates test payment
  - Applies configured isolation level
  - Handles fallback routing

- **`checkConsistency()`** from `ddb/consistency.js`:
  - Verifies row counts and checksums across nodes
  - Confirms store fragments match central node

- **`comparePayment()`** from `ddb/consistency.js`:
  - Detailed payment comparison across all three copies
  - Identifies pending replication log entries
  - Verifies expected nodes hold the row

- **Connection Pooling** from `db/pools.js`:
  - Main pool for transaction connections
  - Meta pool for bookkeeping queries
  - Automatic connection management and cleanup

- **Config & Routing** from `config.js`:
  - Node definitions and store-to-node mapping
  - Isolation level validation
  - Home node determination

## Testing Checklist

- [x] HTML page renders without errors
- [x] JavaScript syntax validation
- [x] Form validation works correctly
- [x] API endpoints accept valid requests
- [x] API endpoints reject invalid requests
- [x] Concurrency module imports all dependencies
- [x] Routes module properly registers endpoints
- [x] Server starts with new routes
- [x] CSS styling is applied correctly
- [x] Navigation includes Concurrency link on all pages

## Future Enhancements

1. **Execution Log Visualization**
   - Timeline view of transaction operations
   - Lock acquisition/release events
   - SQL statement details

2. **Detailed Consistency Reports**
   - Checksums of each copy
   - Replication lag estimates
   - Recovery recommendations

3. **Performance Benchmarking**
   - Transaction throughput
   - Lock wait times
   - Replication lag metrics

4. **Failure Injection**
   - Simulate node crashes during simulation
   - Test recovery with missed writes
   - Validate failover behavior

5. **Automatic Test Generation**
   - Generate test cases for all isolation levels
   - Parameterized test suites
   - Load testing scenarios

6. **Results Export**
   - JSON export for analysis
   - CSV for metrics tracking
   - HTML reports for sharing

## Files Modified

1. **`src/server.js`**: Added concurrency route import and registration
2. **`src/public/payments.html`**: Added Concurrency nav link
3. **`src/public/status.html`**: Added Concurrency nav link
4. **`src/public/css/app.css`**: Added concurrency-specific styles and banner-success class

## Files Created (New)

1. **`src/public/concurrency.html`**: Main UI page
2. **`src/public/js/concurrency.js`**: Frontend controller
3. **`src/ddb/concurrency.js`**: Simulation engine
4. **`src/routes/concurrency.js`**: API endpoints

## Conclusion

This implementation provides a comprehensive concurrency testing framework for the STADVDB MCO2 distributed database project. It enables educators and students to:

- Understand how different isolation levels affect transaction behavior
- Observe row-level locking and lock wait mechanisms
- Verify data consistency across distributed copies
- Learn about replication and consistency verification
- Test the correctness of the custom replication logic

The implementation follows the existing project architecture, reuses proven functions, and maintains the UI/UX consistency established by the Status and Payments pages.
