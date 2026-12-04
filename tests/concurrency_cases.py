#!/usr/bin/env python3
"""Test script for the concurrency cases (spec Step 3) and the isolation-level experiment.

  C1  Concurrent transactions in two or more nodes READ the same data item.
  C2  One transaction WRITES (update or delete) the item while the others READ it.
  C3  Concurrent transactions in two or more nodes WRITE (update or delete) the same item.
  V1  Many concurrent reads and writes from all three nodes for a fixed time, per isolation level:
      throughput and errors, the evidence for choosing the isolation level (spec Step 3 notes).

Every case runs under all four isolation levels, --runs times each (3 by default, as the spec asks).

One run of C1-C3:
  1. Create a fresh test payment (amount 10.00) through the app, so the run starts from a known value.
  2. One Python thread per transaction. The threads wait at a barrier, then each asks a node's OWN
     app to run its transaction (POST /api/concurrency/transaction), so the transactions really run
     on different nodes at the same time. Each app holds its transaction open with DO SLEEP, on the
     same schedule as the concurrency page (docs/decisions.md D17), where H = --hold-ms:
       C1  every node reads at 0 and at H
       C2  the readers read at 0, 0.5H and 1.2H; the writer starts at 0.2H and holds 0.6H, so read #2
           falls inside the writer's uncommitted transaction and read #3 comes after its commit
       C3  every writer starts at 0 and holds the row lock for H/2
     Writes are real global writes: lock Node 1's row, then the home node's, log, commit (§5.3).
  3. Check the outcome here, independently of the app: what every reader saw, how long each writer
     waited, both copies of the row (GET /api/consistency/:id) and the whole table (GET /api/consistency).
  4. Delete the test payment, also through the app.

Usage, from the repo root:
  python tests/concurrency_cases.py                       # all cases, all levels, 3 runs, on the cloud
  python tests/concurrency_cases.py --cases C2,C3 --levels "READ COMMITTED"
  python tests/concurrency_cases.py --operation both       # C2 and C3 with UPDATE and with DELETE
Results go to tests/results/<date>_concurrency/ (summary.md is in the test-script format).
"""
from __future__ import annotations

import random
import threading
import time

from common import (HOME_NODE, LEVELS, NODE_IDS, Cluster, Report, RunResult, TestCase, base_parser, confirm,
                    money, parse_urls, percentile, q, require_healthy, summarise_consistency)

START_AMOUNT = 10.00
STEP = 1.00  # each concurrent UPDATE adds 1.00 to the amount it locked, so a lost update would show
WAITED_MS = 50  # a read or lock that took longer than this had to wait for another transaction

CASES = {
    'C1': TestCase(
        'C1', 'Concurrent reads of the same data item',
        'Concurrent transactions in two or more nodes are reading the same data item.',
        ['All three nodes are UP, no replication log owes any node a write, and the copies match.'],
        ['Create a test payment with amount 10.00 (it is stored on Node 1 and on its store\'s fragment).',
         'Start one read transaction on each chosen node at the same moment (Python threads, each '
         'calling its own node\'s app), at the chosen isolation level.',
         'Each transaction reads the payment at 0 and again at H, holding the transaction open in between.',
         'Record every value read and any lock wait; compare both copies of the payment and run the '
         'global consistency check.', 'Delete the test payment.']),
    'C2': TestCase(
        'C2', 'One node writes while the others read the same data item',
        'At least one transaction in the three nodes is writing (update / delete) and the other '
        'concurrent transactions are reading the same data item.',
        ['All three nodes are UP, no replication log owes any node a write, and the copies match.'],
        ['Create a test payment with amount 10.00.',
         'Start all transactions at the same moment, one per chosen node, at the chosen isolation level.',
         'The writer node starts at 0.2H, updates the payment (+1.00, or deletes it) on both copies, '
         'and keeps its transaction open for 0.6H before committing.',
         'Every other node reads the payment three times in one transaction: at 0 (before the write), '
         'at 0.5H (while the write is uncommitted) and at 1.2H (after the commit).',
         'Record the values read and how long the writer waited; compare both copies and run the global check.',
         'Delete the test payment.']),
    'C3': TestCase(
        'C3', 'Concurrent writes to the same data item',
        'Concurrent transactions in two or more nodes are writing (update / delete) the same data item.',
        ['All three nodes are UP, no replication log owes any node a write, and the copies match.'],
        ['Create a test payment with amount 10.00.',
         'Start one write transaction on each chosen node at the same moment, at the chosen isolation level. '
         'Each adds 1.00 to the amount it reads from the locked row (or deletes the row) and holds its locks for H/2.',
         'Record which writers committed and how long each waited for the row lock.',
         'Compare both copies and run the global check (no lost update: the final amount must be 10.00 '
         'plus 1.00 per committed writer).', 'Delete the test payment.']),
    'V1': TestCase(
        'V1', 'Throughput of concurrent reads and writes, per isolation level',
        'Set the isolation level to one that can best support the highest volume of concurrent '
        'transactions while leaving the database in a consistent state (Step 3 notes).',
        ['All three nodes are UP and the copies match.', 'Six test payments exist (three per store): the "hot" rows.'],
        ['Start the worker threads, spread evenly over the three nodes\' apps.',
         'For the set duration, each thread repeatedly picks a hot row at random and either reads it '
         '(GET /api/payments/:id) or writes a new amount (PATCH /api/payments/:id), at the chosen level.',
         'Count committed transactions, lock-conflict aborts (HTTP 409) and other errors, and time every request.',
         'Compare both copies of every hot row and run the global consistency check.']),
}

# C2: what each reader should see, as (read #1, read #2, read #3), and in words.
C2_EXPECTED = {
    'READ UNCOMMITTED': (('old', 'new', 'new'), 'a dirty read: read #2 sees the writer\'s uncommitted value'),
    'READ COMMITTED': (('old', 'old', 'new'), 'a non-repeatable read: no dirty read, but read #3 sees the committed value'),
    'REPEATABLE READ': (('old', 'old', 'old'), 'a repeatable read: every read returns the old value (the first read\'s snapshot)'),
    'SERIALIZABLE': (('old', 'old', 'old'), 'every read returns the old value, because the readers\' shared locks make the writer wait'),
}


def main() -> None:
    parser = base_parser(__doc__)
    parser.add_argument('--cases', default='C1,C2,C3,V1', help='which cases to run (default C1,C2,C3,V1)')
    parser.add_argument('--levels', default=','.join(LEVELS), help='isolation levels, comma-separated (default all four)')
    parser.add_argument('--nodes', default='1,2,3', help='nodes that run a transaction in C1-C3 (at least 2; default 1,2,3)')
    parser.add_argument('--hold-ms', type=int, default=3000, help='H, how long transactions stay open (1000-8000, default 3000)')
    parser.add_argument('--operation', default='UPDATE', choices=['UPDATE', 'DELETE', 'both'], help='the write in C2 and C3')
    parser.add_argument('--volume-seconds', type=float, default=10, help='length of one V1 run (default 10)')
    parser.add_argument('--volume-threads', type=int, default=12, help='V1 worker threads, spread over the 3 apps (default 12)')
    parser.add_argument('--read-share', type=float, default=0.6, help='V1: share of reads among the transactions (default 0.6)')
    args = parser.parse_args()

    cases = [c.strip().upper() for c in args.cases.split(',') if c.strip()]
    levels = [lvl.strip().upper().replace('-', ' ').replace('_', ' ') for lvl in args.levels.split(',') if lvl.strip()]
    nodes = [int(n) for n in args.nodes.split(',')]
    operations = ['UPDATE', 'DELETE'] if args.operation == 'both' else [args.operation]
    if any(c not in CASES for c in cases) or any(lvl not in LEVELS for lvl in levels):
        parser.error(f'cases are {", ".join(CASES)}; levels are {", ".join(LEVELS)}')
    if len(set(nodes)) < 2 or any(n not in NODE_IDS for n in nodes):
        parser.error('--nodes needs at least 2 of 1, 2, 3')
    if not 1000 <= args.hold_ms <= 8000:
        parser.error('--hold-ms must be 1000-8000 (every wait must stay under the 10 s lock wait timeout)')

    cluster = Cluster(parse_urls(args.urls))
    confirm(args, [
        f'Concurrency cases {", ".join(cases)} on {cluster.describe()}.',
        f'Isolation levels: {", ".join(levels)}; {args.runs} run(s) each.',
        'This writes test payments through the app (deleted again afterwards) and changes nothing else.',
    ])
    require_healthy(cluster)

    report = Report('concurrency', 'Test script results: concurrency cases (Step 3)', [
        f'**Target:** {cluster.describe()}',
        f'**Settings:** {args.runs} run(s) per case and level; C1-C3 on nodes {", ".join(map(str, nodes))}, '
        f'H = {args.hold_ms} ms, writes: {", ".join(operations)}; V1: {args.volume_threads} threads for '
        f'{args.volume_seconds:g} s per run, {args.read_share:.0%} reads',
    ])
    try:
        for case in cases:
            report.case(CASES[case])
            if case == 'V1':
                run_volume(cluster, report, levels, args)
                continue
            for op in operations if case != 'C1' else [None]:
                for level in levels:
                    for run in range(1, args.runs + 1):
                        run_case(cluster, report, case, level, op, run, nodes, args)
        add_comparison(report, levels)
    except KeyboardInterrupt:
        print('\nStopped by the user.')
    finally:
        report.close()


# ---------- C1-C3 ----------

def plan(case: str, nodes: list[int], writer: int, op: str | None, hold: int) -> list[dict]:
    """The same schedule as the concurrency page (src/ddb/concurrency.js planScenario)."""
    if case == 'C1':
        return [{'asNode': n, 'role': 'reader', 'startDelayMs': 0, 'readAtMs': [0, hold]} for n in nodes]
    if case == 'C2':
        return [
            {'asNode': n, 'role': 'writer', 'op': op, 'startDelayMs': round(0.2 * hold), 'holdMs': round(0.6 * hold)}
            if n == writer else
            {'asNode': n, 'role': 'reader', 'startDelayMs': 0, 'readAtMs': [0, round(0.5 * hold), round(1.2 * hold)]}
            for n in nodes
        ]
    return [{'asNode': n, 'role': 'writer', 'op': op, 'startDelayMs': 0, 'holdMs': round(hold / 2)} for n in nodes]


def start_together(cluster: Cluster, specs: list[dict], shared: dict) -> list[dict]:
    """One thread per transaction; the barrier releases them all at once."""
    barrier = threading.Barrier(len(specs))
    results: list[dict] = [{}] * len(specs)

    def one(i: int, spec: dict) -> None:
        try:
            barrier.wait(timeout=30)
        except threading.BrokenBarrierError:
            pass
        r = cluster.post(spec['asNode'], '/api/concurrency/transaction', {**shared, **spec}, timeout=90)
        results[i] = r.body if r.ok else {**spec, 'status': 'FAILED', 'error': r.describe(), 'events': []}

    threads = [threading.Thread(target=one, args=(i, s)) for i, s in enumerate(specs)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return results


def run_case(cluster: Cluster, report: Report, case: str, level: str, op: str | None, run: int,
             nodes: list[int], args) -> None:
    store = 1 if run % 2 else 2  # alternate the stores, so both fragments are tested
    writer = nodes[(run - 1) % len(nodes)]  # C2: a different writer node each run
    variant = level if op in (None, 'UPDATE') else f'{level}, DELETE'
    started = time.monotonic()
    try:
        pid = cluster.create_payment(store, f'{START_AMOUNT:.2f}', via=1)
    except RuntimeError as err:
        report.add(RunResult(case, variant, run, f'store {store}', '-', str(err), False))
        return

    specs = plan(case, nodes, writer, op, args.hold_ms)
    txs = start_together(cluster, specs, {'paymentId': pid, 'storeId': store, 'isolationLevel': level})
    after = cluster.compare(pid)
    check = cluster.consistency()
    report.raw(f'{case} {variant} run {run}', {'paymentId': pid, 'transactions': txs, 'after': after, 'consistency': check})

    data = (f'Payment {pid} (store {store}, on Node 1 and Node {HOME_NODE[store]}), amount {START_AMOUNT:.2f}; '
            f'transactions on Node {", ".join(map(str, nodes))}'
            + (f'; writer: Node {writer} ({op})' if case == 'C2' else f'; {op}' if case == 'C3' else '')
            + f'; H = {args.hold_ms} ms')
    check_fn = {'C1': check_c1, 'C2': check_c2, 'C3': check_c3}[case]
    expected, actual, passed, metrics = check_fn(txs, after, check, level, op, args.hold_ms)
    metrics.update({'payment_id': pid, 'store': store, 'nodes': nodes, 'hold_ms': args.hold_ms,
                    'global_check': bool(check.get('ok')), 'seconds': round(time.monotonic() - started, 1)})
    report.add(RunResult(case, variant, run, data, expected, actual, passed, metrics))

    if not args.keep_rows and final_row(after) is not None:
        cluster.delete_payment(pid)


def check_c1(txs, after, check, level, op, hold):
    reads = {t['asNode']: [money(r['amount']) for r in t.get('reads', [])] for t in txs}
    values = {v for seq in reads.values() for v in seq}
    longest_wait = max((r.get('waitedMs', 0) for t in txs for r in t.get('reads', [])), default=0)
    failed = failures(txs)
    old = money(START_AMOUNT)
    passed = (not failed and values == {old} and all(len(s) == 2 for s in reads.values())
              and longest_wait < WAITED_MS and after.get('match') is True and check.get('ok') is True)
    expected = (f'Every read on every node returns {old}, and no reader waits for another '
                f'(reads take no locks, or only shared ones under SERIALIZABLE). Both copies stay {old}; '
                f'global check OK.')
    actual = ('; '.join(f'Node {n} read {" → ".join(seq) or "nothing"}' for n, seq in sorted(reads.items()))
              + f'. Longest lock wait: {longest_wait} ms. {copies_text(after)}. {global_text(check)}.' + failed_text(failed))
    return expected, actual, passed, {'reads': reads, 'longest_wait_ms': longest_wait, 'copies_match': after.get('match')}


def check_c2(txs, after, check, level, op, hold):
    old = money(START_AMOUNT)
    new = money(START_AMOUNT + STEP) if op == 'UPDATE' else 'no row'
    pattern, meaning = C2_EXPECTED[level]
    want = [old if p == 'old' else new for p in pattern]
    writer = next((t for t in txs if t.get('role') == 'writer'), {})
    readers = [t for t in txs if t.get('role') == 'reader']
    write = writer.get('write') or {}
    waited = int(write.get('waitedMs') or 0)
    must_wait = level == 'SERIALIZABLE'
    wait_ok = waited >= 0.25 * hold if must_wait else waited < 0.25 * hold

    reads = {t['asNode']: [money(r['amount']) for r in t.get('reads', [])] for t in readers}
    final = final_row(after)
    final_value = money(final['amount']) if final else 'no row'
    failed = failures(txs)
    passed = (not failed and writer.get('status') == 'COMMITTED' and all(seq == want for seq in reads.values())
              and wait_ok and final_value == new and after.get('match') is True and check.get('ok') is True)

    change = f'the update {old} → {new}' if op == 'UPDATE' else f'the delete (amount was {old})'
    expected = (f'The writer commits {change}. Each reader sees {" → ".join(want)}: {meaning}. '
                + ('The writer waits for the readers. ' if must_wait else 'The writer does not wait. ')
                + f'Both copies end as {new}; global check OK.')
    seen = '; '.join(f'Node {n} read {" → ".join(seq) or "nothing"} ({anomaly(seq, old, new)})' for n, seq in sorted(reads.items()))
    outcome = 'committed' if writer.get('status') == 'COMMITTED' else 'FAILED'
    actual = (f'Writer Node {writer.get("asNode")} {outcome} {change} after waiting {waited} ms for a lock. '
              f'{seen}. {copies_text(after)}. {global_text(check)}.' + failed_text(failed))
    metrics = {'writer': writer.get('asNode'), 'operation': op, 'reads': reads, 'writer_wait_ms': waited,
               'anomaly': sorted({anomaly(seq, old, new) for seq in reads.values()}), 'copies_match': after.get('match'),
               'final': final_value}
    return expected, actual, passed, metrics


def check_c3(txs, after, check, level, op, hold):
    writers = sorted(txs, key=lambda t: (t.get('write') or {}).get('waitedMs') or 0)
    done = [t for t in writers if t.get('status') == 'COMMITTED']
    waits = {t['asNode']: int((t.get('write') or {}).get('waitedMs') or 0) for t in writers}
    queued = sum(1 for w in waits.values() if w >= 0.3 * hold / 2)
    final = final_row(after)
    old = money(START_AMOUNT)
    wait_text = ', '.join(f'Node {n} {w} ms' for n, w in waits.items())

    if op == 'DELETE':
        losers = [t for t in writers if t.get('status') != 'COMMITTED']
        not_found = all('not found' in (t.get('error') or '').lower() for t in losers)
        # A failed transaction reports no lock wait, so show how long each loser ran before it gave up:
        # about H/2 means it queued behind the winner's lock, then found the row gone.
        gave_up = {t['asNode']: int((t.get('endedAt') or 0) - (t.get('startedAt') or 0)) for t in losers}
        passed = (len(done) == 1 and not_found and final is None and after.get('match') is True and check.get('ok') is True)
        expected = ('Exactly one writer deletes the row; the others wait for its lock, then find no row to delete. '
                    'Both copies end with no row; global check OK.')
        actual = (f'{len(done)} of {len(writers)} DELETEs committed (Node {", ".join(str(t["asNode"]) for t in done) or "-"}). '
                  + '; '.join(f'Node {n} waited {ms} ms, then: {next(t.get("error") for t in losers if t["asNode"] == n)}'
                              for n, ms in gave_up.items())
                  + f'. {copies_text(after)}. {global_text(check)}.')
        return expected, actual, passed, {'operation': op, 'committed': len(done), 'losers_ran_ms': gave_up,
                                          'copies_match': after.get('match')}

    target = money(START_AMOUNT + STEP * len(done))
    final_value = money(final['amount']) if final else 'no row'
    failed = failures(txs)
    passed = (not failed and len(done) == len(writers) and final_value == target and queued >= len(writers) - 1
              and after.get('match') is True and check.get('ok') is True)
    expected = (f'All {len(writers)} writers commit, one after another: each waits for the previous one\'s row '
                f'lock on Node 1. No lost update: the amount ends at {money(START_AMOUNT + STEP * len(writers))} on '
                f'both copies; global check OK.')
    actual = (f'{len(done)} of {len(writers)} writers committed. Lock waits: {wait_text}. '
              f'{old} → {final_value} ({"no lost update" if final_value == target else "LOST UPDATE, expected " + target}). '
              f'{copies_text(after)}. {global_text(check)}.' + failed_text(failed))
    return expected, actual, passed, {'operation': op, 'committed': len(done), 'waits_ms': waits,
                                      'final': final_value, 'copies_match': after.get('match')}


def anomaly(seq: list[str], old: str, new: str) -> str:
    if len(seq) >= 2 and seq[1] == new != old:
        return 'dirty read'
    if len(set(seq)) > 1:
        return 'non-repeatable read'
    return 'repeatable'


def final_row(after: dict) -> dict | None:
    return next((c['row'] for c in after.get('copies', []) if c.get('row')), None)


def copies_text(after: dict) -> str:
    expected = after.get('expectedNodes') or []
    shown = [c for c in after.get('copies', []) if c['node'] in expected or c.get('row')]
    if not shown:
        return 'Copies: no node has the row'
    parts = [f"Node {c['node']} {money(c['row']['amount']) if c.get('row') else 'no row' if c.get('reachable') else 'unreachable'}" for c in shown]
    verdict = 'match' if after.get('match') is True else 'DIFFERENT' if after.get('match') is False else 'not compared'
    return f'Copies: {", ".join(parts)} ({verdict})'


def global_text(check: dict) -> str:
    return 'Global check OK' if check.get('ok') else f'Global check NOT OK ({summarise_consistency(check)})'


def failures(txs: list[dict]) -> list[dict]:
    return [t for t in txs if t.get('status') != 'COMMITTED']


def failed_text(failed: list[dict]) -> str:
    return ''.join(f" Node {t.get('asNode')}'s {t.get('role')} FAILED: {t.get('error')}." for t in failed)


# ---------- V1: throughput per isolation level ----------

def run_volume(cluster: Cluster, report: Report, levels: list[str], args) -> None:
    hot = []
    try:
        for i in range(6):
            hot.append(cluster.create_payment(1 + i % 2, '50.00', via=1))
    except RuntimeError as err:
        report.add(RunResult('V1', '-', 0, '-', '-', str(err), False))
        return
    try:
        # Levels take turns within each run, so a slow minute on the network doesn't favour one level.
        for run in range(1, args.runs + 1):
            for level in levels:
                volume_run(cluster, report, level, run, hot, args)
    finally:
        if not args.keep_rows:
            for pid in hot:
                cluster.delete_payment(pid)


def volume_run(cluster: Cluster, report: Report, level: str, run: int, hot: list[int], args) -> None:
    ops: list[tuple[str, int | None, float]] = []
    errors: dict[str, int] = {}
    lock = threading.Lock()
    deadline = time.monotonic() + args.volume_seconds

    def worker(i: int) -> None:
        rng = random.Random(f'{run}-{level}-{i}')  # repeatable choices per run, level and thread
        node = NODE_IDS[i % 3]
        mine = []
        while time.monotonic() < deadline:
            pid = rng.choice(hot)
            if rng.random() < args.read_share:
                r = cluster.get(node, f'/api/payments/{pid}?isolation={q(level)}')
                kind = 'read'
            else:
                r = cluster.patch(node, f'/api/payments/{pid}', {'amount': f'{rng.uniform(1, 999):.2f}', 'isolation': level})
                kind = 'write'
            mine.append((kind, r.status, r.ms))
            if not r.ok and r.status != 409:
                with lock:
                    errors[r.describe()[:120]] = errors.get(r.describe()[:120], 0) + 1
        with lock:
            ops.extend(mine)

    started = time.monotonic()
    threads = [threading.Thread(target=worker, args=(i,)) for i in range(args.volume_threads)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    seconds = time.monotonic() - started

    compares = [cluster.compare(pid) for pid in hot]
    check = cluster.consistency()
    matched = sum(1 for c in compares if c.get('match') is True)
    ok_ops = [o for o in ops if o[1] is not None and 200 <= o[1] < 300]
    read_ms = [o[2] for o in ok_ops if o[0] == 'read']
    write_ms = [o[2] for o in ok_ops if o[0] == 'write']
    aborted = sum(1 for o in ops if o[1] == 409)
    other_errors = sum(errors.values())
    consistent = matched == len(hot) and check.get('ok') is True
    metrics = {
        'transactions': len(ok_ops), 'seconds': round(seconds, 1), 'tx_per_s': round(len(ok_ops) / seconds, 1),
        'reads_per_s': round(len(read_ms) / seconds, 1), 'writes_per_s': round(len(write_ms) / seconds, 1),
        'read_p50_ms': percentile(read_ms, 50), 'read_p95_ms': percentile(read_ms, 95),
        'write_p50_ms': percentile(write_ms, 50), 'write_p95_ms': percentile(write_ms, 95),
        'aborted_409': aborted, 'errors': other_errors, 'hot_rows_match': matched, 'global_check': bool(check.get('ok')),
    }
    report.raw(f'V1 {level} run {run}', {'metrics': metrics, 'errors': errors, 'compares': compares, 'consistency': check})
    data = (f'{args.volume_threads} threads ({args.volume_threads // 3} per app) for {args.volume_seconds:g} s; '
            f'{args.read_share:.0%} reads / {1 - args.read_share:.0%} writes on {len(hot)} hot rows ({", ".join(map(str, hot))})')
    expected = ('No errors except lock-conflict aborts (HTTP 409); both copies of every hot row match and the '
                'global check is OK. The throughput is recorded to compare the levels.')
    actual = (f'{len(ok_ops)} transactions in {seconds:.1f} s = {metrics["tx_per_s"]} tx/s '
              f'(reads {metrics["reads_per_s"]}/s, writes {metrics["writes_per_s"]}/s). Latency p50 / p95: '
              f'read {fmt_ms(metrics["read_p50_ms"])} / {fmt_ms(metrics["read_p95_ms"])}, '
              f'write {fmt_ms(metrics["write_p50_ms"])} / {fmt_ms(metrics["write_p95_ms"])}. '
              f'{aborted} aborted (409), {other_errors} other errors'
              + (f' ({"; ".join(f"{n}× {e}" for e, n in errors.items())})' if errors else '')
              + f'. {matched}/{len(hot)} hot rows match. {global_text(check)}.')
    report.add(RunResult('V1', level, run, data, expected, actual, consistent and other_errors == 0, metrics))


def fmt_ms(value) -> str:
    return '-' if value is None else f'{value:.0f} ms'


def add_comparison(report: Report, levels: list[str]) -> None:
    """One table that puts the anomalies (C2, C3) next to the throughput (V1), per level."""
    rows = []
    for level in levels:
        c2 = [r for r in report.runs if r.case == 'C2' and r.variant.split(',')[0] == level]  # UPDATE and DELETE runs
        c3 = [r for r in report.runs if r.case == 'C3' and r.variant == level]  # lost updates: UPDATE runs only
        v1 = [r for r in report.runs if r.case == 'V1' and r.variant == level]
        if not (c2 or c3 or v1):
            continue
        seen = sorted({a for r in c2 for a in r.metrics.get('anomaly', [])})
        lost = sum(1 for r in c3 if 'LOST UPDATE' in r.actual)
        tps = [r.metrics['tx_per_s'] for r in v1]
        p95 = [r.metrics['write_p95_ms'] for r in v1 if r.metrics.get('write_p95_ms') is not None]
        rows.append(
            f'| {level} | {", ".join(seen) or "-"} | {f"{lost} of {len(c3)} runs" if c3 else "-"} | '
            f'{f"{sum(tps) / len(tps):.1f}" if tps else "-"} | {f"{sum(p95) / len(p95):.0f} ms" if p95 else "-"} | '
            f'{sum(r.metrics["aborted_409"] for r in v1) if v1 else "-"} | '
            f'{f"{sum(r.passed for r in v1)} of {len(v1)}" if v1 else "-"} |')
    if rows:
        report.extra = ['## Isolation levels compared\n\nWhat the readers saw in C2, lost updates in C3, and V1\'s '
                        'average throughput, write latency (p95), aborted transactions and consistent runs.\n\n'
                        '| Isolation level | C2: what readers saw | C3: lost updates | V1: tx/s | V1: write p95 | '
                        'V1: aborted (409) | V1: consistent runs |\n|---|---|---|---|---|---|---|\n' + '\n'.join(rows)]


if __name__ == '__main__':
    main()
