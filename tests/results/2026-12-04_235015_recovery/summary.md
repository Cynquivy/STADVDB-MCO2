# Test script results: failure and recovery cases (Step 4)

- **Date:** 2026-12-04 23:50 to 23:53
- **Target:** the CCS Cloud (http://103.231.240.136:10244, http://103.231.240.136:10245, http://103.231.240.136:10246)
- **Settings:** 3 run(s) per scenario; 6 writer threads, 3 starting rows each, 3 updates to 1 insert, 0.05 s between one thread's writes; node down for 8 s; isolation level: the apps' default; failures injected with systemctl stop / start mysql (admin endpoint)
- **Result:** 12 of 12 runs passed

## Summary

| Test case | Variant | Runs | Passed |
|---|---|---|---|
| R1 | Node 1 | 3 | 3 |
| R2 | Node 1 | 3 | 3 |
| R3 | Node 3 | 3 | 3 |
| R4 | Node 3 | 3 | 3 |

## Recovery runs at a glance

| Cases | Run | Failed node | Writes OK while down | Owed at restore | MySQL start | UP again after | Writes OK during recovery | Replayed | Rows correct | Result |
|---|---|---|---|---|---|---|---|---|---|---|
| R1/R2 | 1 | Node 1 | 878/878 | 767 | 0.9 s | 4.7 s | 632/632 | 1146 | 431/431 | Pass |
| R1/R2 | 2 | Node 1 | 858/858 | 790 | 0.7 s | 8.8 s | 952/952 | 1138 | 507/507 | Pass |
| R1/R2 | 3 | Node 1 | 888/888 | 884 | 0.7 s | 5.5 s | 693/693 | 1116 | 450/450 | Pass |
| R3/R4 | 1 | Node 3 | 896/896 | 816 | 0.8 s | 9.1 s | 975/975 | 1129 | 520/520 | Pass |
| R3/R4 | 2 | Node 3 | 886/886 | 860 | 0.7 s | 9.1 s | 965/965 | 1106 | 515/515 | Pass |
| R3/R4 | 3 | Node 3 | 883/883 | 840 | 0.7 s | 8.1 s | 894/894 | 1107 | 497/497 | Pass |

## R1: Replication from a fragment to the central node fails

**Spec:** When attempting to replicate the transaction from Node 2 or Node 3 to the central node, the transaction fails in writing (insert / update) to the central node.

**Pre-conditions:**

- All three nodes are UP, no replication log owes any node a write, and the copies match.
- The admin token is set, so the script can stop and start MySQL on a node.

**Test steps:**

1. Create test payments in both stores.
2. Start the writer threads: they keep inserting and updating payments through Node 2's app (store 1) and Node 3's app (store 2), so every write must be replicated to Node 1.
3. Kill Node 1 (systemctl stop mysql) while the writers run.
4. Keep writing while Node 1 is down. Record every write's answer: where it committed and which node it is still owed to.
5. Read the node statuses, the roles and the number of writes waiting in the logs for Node 1.

| Run | Variant | Test data | Expected result | Actual result | Status |
|---|---|---|---|---|---|
| 1 | Node 1 | 6 writer threads: 3× through Node 2's app (store 1), 3× through Node 3's app (store 2); 3 test payments each (amount 10.00), then 3 updates to 1 insert; Node 1 down for 8 s | Node 1 turns DOWN. Every write still succeeds: it commits on its fragment (Node 2 or Node 3), and its answer lists Node 1 as still owed ("down"). The missed writes wait in the fragments' replication logs. Primary roles fail over: Node 2 for store 1 and Node 3 for store 2. | Kill took 3.1 s; the apps reported Node 1 DOWN 0.0 s later. Writes while it was down: 878 of 878 succeeded (659 updates, 219 inserts), committed on Node 2, 3; each listed Node 1 as owed; 767 writes were waiting in the logs for Node 1. Roles: store 1 → Node 2, store 2 → Node 3. New payment IDs through Node 2's app ≡ 2 (mod 3); through Node 3's app ≡ 0 (mod 3). | Pass |
| 2 | Node 1 | 6 writer threads: 3× through Node 2's app (store 1), 3× through Node 3's app (store 2); 3 test payments each (amount 10.00), then 3 updates to 1 insert; Node 1 down for 8 s | Node 1 turns DOWN. Every write still succeeds: it commits on its fragment (Node 2 or Node 3), and its answer lists Node 1 as still owed ("down"). The missed writes wait in the fragments' replication logs. Primary roles fail over: Node 2 for store 1 and Node 3 for store 2. | Kill took 2.9 s; the apps reported Node 1 DOWN 0.0 s later. Writes while it was down: 858 of 858 succeeded (644 updates, 214 inserts), committed on Node 2, 3; each listed Node 1 as owed; 790 writes were waiting in the logs for Node 1. Roles: store 1 → Node 2, store 2 → Node 3. New payment IDs through Node 2's app ≡ 2 (mod 3); through Node 3's app ≡ 0 (mod 3). | Pass |
| 3 | Node 1 | 6 writer threads: 3× through Node 2's app (store 1), 3× through Node 3's app (store 2); 3 test payments each (amount 10.00), then 3 updates to 1 insert; Node 1 down for 8 s | Node 1 turns DOWN. Every write still succeeds: it commits on its fragment (Node 2 or Node 3), and its answer lists Node 1 as still owed ("down"). The missed writes wait in the fragments' replication logs. Primary roles fail over: Node 2 for store 1 and Node 3 for store 2. | Kill took 3.2 s; the apps reported Node 1 DOWN 0.0 s later. Writes while it was down: 888 of 888 succeeded (666 updates, 222 inserts), committed on Node 2, 3; each listed Node 1 as owed; 884 writes were waiting in the logs for Node 1. Roles: store 1 → Node 2, store 2 → Node 3. New payment IDs through Node 2's app ≡ 2 (mod 3); through Node 3's app ≡ 0 (mod 3). | Pass |

## R2: The central node recovers and receives the writes it missed

**Spec:** The central node eventually recovers from failure (i.e., comes back online) and missed certain write (insert / update) transactions.

**Pre-conditions:**

- R1 has just run: Node 1 is down and the logs hold the writes it missed.

**Test steps:**

1. Restore Node 1 (systemctl start mysql) while the writers keep running.
2. Wait until the apps report Node 1 UP, keep writing a few more seconds, then stop the writers.
3. Wait until no log owes Node 1 a write.
4. Compare both copies of every test payment with the last value written to it, run the global consistency check, and read the roles and the recovery workers' replay counts.
5. Delete the test payments.

| Run | Variant | Test data | Expected result | Actual result | Status |
|---|---|---|---|---|---|
| 1 | Node 1 | 6 writer threads: 3× through Node 2's app (store 1), 3× through Node 3's app (store 2); 3 test payments each (amount 10.00), then 3 updates to 1 insert; Node 1 down for 8 s | Node 1 turns RECOVERING, the recovery workers replay its missed writes in log order, and it turns UP; the writes that keep coming meanwhile all succeed. Afterwards no log owes Node 1 anything, both copies of every test payment hold its last written value, the global check is OK, and the roles are back to normal (Node 1 primary, the fragments secondary). | MySQL started in 0.9 s; Node 1 went RECOVERING → UP 4.7 s after that. Writes during the recovery: 632 of 632 succeeded. Recovery workers replayed 1146 writes (Node 2's log → Node 1: 555, Node 3's log → Node 1: 591). Nothing left in the logs 0.0 s after the writers stopped. 431 test payments: 431 identical on both copies with their last value. Global check OK. Roles: back to normal. | Pass |
| 2 | Node 1 | 6 writer threads: 3× through Node 2's app (store 1), 3× through Node 3's app (store 2); 3 test payments each (amount 10.00), then 3 updates to 1 insert; Node 1 down for 8 s | Node 1 turns RECOVERING, the recovery workers replay its missed writes in log order, and it turns UP; the writes that keep coming meanwhile all succeed. Afterwards no log owes Node 1 anything, both copies of every test payment hold its last written value, the global check is OK, and the roles are back to normal (Node 1 primary, the fragments secondary). | MySQL started in 0.7 s; Node 1 went RECOVERING → UP 8.8 s after that. Writes during the recovery: 952 of 952 succeeded. Recovery workers replayed 1138 writes (Node 2's log → Node 1: 535, Node 3's log → Node 1: 603). Nothing left in the logs 0.3 s after the writers stopped. 507 test payments: 507 identical on both copies with their last value. Global check OK. Roles: back to normal. | Pass |
| 3 | Node 1 | 6 writer threads: 3× through Node 2's app (store 1), 3× through Node 3's app (store 2); 3 test payments each (amount 10.00), then 3 updates to 1 insert; Node 1 down for 8 s | Node 1 turns RECOVERING, the recovery workers replay its missed writes in log order, and it turns UP; the writes that keep coming meanwhile all succeed. Afterwards no log owes Node 1 anything, both copies of every test payment hold its last written value, the global check is OK, and the roles are back to normal (Node 1 primary, the fragments secondary). | MySQL started in 0.7 s; Node 1 went RECOVERING → UP 5.5 s after that. Writes during the recovery: 693 of 693 succeeded. Recovery workers replayed 1116 writes (Node 2's log → Node 1: 552, Node 3's log → Node 1: 564). Nothing left in the logs 1.1 s after the writers stopped. 450 test payments: 450 identical on both copies with their last value. Global check OK. Roles: back to normal. | Pass |

## R3: Replication from the central node to a fragment fails

**Spec:** When attempting to replicate the transaction from central node to either Node 2 or Node 3, the transaction fails in writing (insert / update) to Node 2 or Node 3.

**Pre-conditions:**

- All three nodes are UP, no replication log owes any node a write, and the copies match.
- The admin token is set, so the script can stop and start MySQL on a node.

**Test steps:**

1. Create test payments in the fragment's store.
2. Start the writer threads: they keep inserting and updating those payments through Node 1's app, so every write must be replicated from the central node to the fragment.
3. Kill the fragment node (systemctl stop mysql) while the writers run.
4. Keep writing while it is down. Record every write's answer: where it committed and which node it is still owed to.
5. Read the node statuses, the roles and the number of writes waiting in the logs for the fragment.

| Run | Variant | Test data | Expected result | Actual result | Status |
|---|---|---|---|---|---|
| 1 | Node 3 | 6 writer threads: 6× through Node 1's app (store 2); 3 test payments each (amount 10.00), then 3 updates to 1 insert; Node 3 down for 8 s | Node 3 turns DOWN. Every write still succeeds: it commits on Node 1, and its answer lists Node 3 as still owed ("down"). The missed writes wait in the Node 1's replication log. Primary roles fail over: Node 1 stays primary, with no secondary. | Kill took 3.4 s; the apps reported Node 3 DOWN 0.0 s later. Writes while it was down: 896 of 896 succeeded (673 updates, 223 inserts), committed on Node 1; each listed Node 3 as owed; 816 writes were waiting in the logs for Node 3. Roles: store 2: primary Node 1, no secondary. New payment IDs through Node 1's app ≡ 1 (mod 3). | Pass |
| 2 | Node 3 | 6 writer threads: 6× through Node 1's app (store 2); 3 test payments each (amount 10.00), then 3 updates to 1 insert; Node 3 down for 8 s | Node 3 turns DOWN. Every write still succeeds: it commits on Node 1, and its answer lists Node 3 as still owed ("down"). The missed writes wait in the Node 1's replication log. Primary roles fail over: Node 1 stays primary, with no secondary. | Kill took 3.4 s; the apps reported Node 3 DOWN 0.0 s later. Writes while it was down: 886 of 886 succeeded (664 updates, 222 inserts), committed on Node 1; each listed Node 3 as owed; 860 writes were waiting in the logs for Node 3. Roles: store 2: primary Node 1, no secondary. New payment IDs through Node 1's app ≡ 1 (mod 3). | Pass |
| 3 | Node 3 | 6 writer threads: 6× through Node 1's app (store 2); 3 test payments each (amount 10.00), then 3 updates to 1 insert; Node 3 down for 8 s | Node 3 turns DOWN. Every write still succeeds: it commits on Node 1, and its answer lists Node 3 as still owed ("down"). The missed writes wait in the Node 1's replication log. Primary roles fail over: Node 1 stays primary, with no secondary. | Kill took 3.3 s; the apps reported Node 3 DOWN 0.0 s later. Writes while it was down: 883 of 883 succeeded (663 updates, 220 inserts), committed on Node 1; each listed Node 3 as owed; 840 writes were waiting in the logs for Node 3. Roles: store 2: primary Node 1, no secondary. New payment IDs through Node 1's app ≡ 1 (mod 3). | Pass |

## R4: The fragment node recovers and receives the writes it missed

**Spec:** Node 2 or Node 3 eventually recovers from failure (i.e., comes back online) and missed certain write (insert / update) transactions.

**Pre-conditions:**

- R3 has just run: the fragment is down and Node 1's log holds the writes it missed.

**Test steps:**

1. Restore the fragment node (systemctl start mysql) while the writers keep running.
2. Wait until the apps report it UP, keep writing a few more seconds, then stop the writers.
3. Wait until no log owes it a write.
4. Compare both copies of every test payment with the last value written to it, run the global consistency check, and read the roles and the recovery worker's replay counts.
5. Delete the test payments.

| Run | Variant | Test data | Expected result | Actual result | Status |
|---|---|---|---|---|---|
| 1 | Node 3 | 6 writer threads: 6× through Node 1's app (store 2); 3 test payments each (amount 10.00), then 3 updates to 1 insert; Node 3 down for 8 s | Node 3 turns RECOVERING, the recovery workers replay its missed writes in log order, and it turns UP; the writes that keep coming meanwhile all succeed. Afterwards no log owes Node 3 anything, both copies of every test payment hold its last written value, the global check is OK, and the roles are back to normal (Node 1 primary, the fragments secondary). | MySQL started in 0.8 s; Node 3 went RECOVERING → UP 9.1 s after that. Writes during the recovery: 975 of 975 succeeded. Recovery workers replayed 1129 writes (Node 1's log → Node 3: 1129). Nothing left in the logs 0.0 s after the writers stopped. 520 test payments: 520 identical on both copies with their last value. Global check OK. Roles: back to normal. | Pass |
| 2 | Node 3 | 6 writer threads: 6× through Node 1's app (store 2); 3 test payments each (amount 10.00), then 3 updates to 1 insert; Node 3 down for 8 s | Node 3 turns RECOVERING, the recovery workers replay its missed writes in log order, and it turns UP; the writes that keep coming meanwhile all succeed. Afterwards no log owes Node 3 anything, both copies of every test payment hold its last written value, the global check is OK, and the roles are back to normal (Node 1 primary, the fragments secondary). | MySQL started in 0.7 s; Node 3 went RECOVERING → UP 9.1 s after that. Writes during the recovery: 965 of 965 succeeded. Recovery workers replayed 1106 writes (Node 1's log → Node 3: 1106). Nothing left in the logs 1.3 s after the writers stopped. 515 test payments: 515 identical on both copies with their last value. Global check OK. Roles: back to normal. | Pass |
| 3 | Node 3 | 6 writer threads: 6× through Node 1's app (store 2); 3 test payments each (amount 10.00), then 3 updates to 1 insert; Node 3 down for 8 s | Node 3 turns RECOVERING, the recovery workers replay its missed writes in log order, and it turns UP; the writes that keep coming meanwhile all succeed. Afterwards no log owes Node 3 anything, both copies of every test payment hold its last written value, the global check is OK, and the roles are back to normal (Node 1 primary, the fragments secondary). | MySQL started in 0.7 s; Node 3 went RECOVERING → UP 8.1 s after that. Writes during the recovery: 894 of 894 succeeded. Recovery workers replayed 1107 writes (Node 1's log → Node 3: 1107). Nothing left in the logs 1.8 s after the writers stopped. 497 test payments: 497 identical on both copies with their last value. Global check OK. Roles: back to normal. | Pass |
