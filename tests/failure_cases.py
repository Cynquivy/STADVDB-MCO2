#!/usr/bin/env python3
"""Test script for transaction failures: the "recover from transaction failures" part of the rubric
(Technical Report, Recovery Strategy). R1-R4 (recovery_cases.py) cover node failures; these cases
cover a global transaction that fails part-way.

  T1  A global transaction writes both copies (and its log entry), then fails before it commits,
      while other nodes read the same item. It must be rolled back on every copy, log entry
      included. Run under all four isolation levels: under READ UNCOMMITTED the readers see a value
      that never existed (a dirty read).
  T2  The app coordinating a write crashes between its two commits. This is the window that true
      two-phase commit would close and our design doesn't (CLAUDE.md §5.8). The source has committed
      the write and its log entry; the other copy was rolled back, and nobody recorded the miss.
      After PENDING_GRACE_MS the entry counts as missed and the source's recovery worker replays it.
      The script measures how long reads of the missed copy still returned the old value.
  T3  Like T2, but a newer write to the same row arrives (through the missed copy's own app) while
      the crashed write is still pending. The catch-up guard (§5.3) must queue the newer write behind
      the older one, so both copies end on the newest value.
  T4  A natural failure: three writers hold the same row for longer than LOCK_WAIT_TIMEOUT_S in
      total, so the last one gives up waiting for the lock. It must be rolled back with nothing
      written anywhere, while the other two commit without a lost update.

The failures in T1-T3 are simulated by the app itself (the `failAt` option of
POST /api/concurrency/transaction, docs/decisions.md D20). Nothing is stopped or restarted, and
no admin token is needed.

Usage, from the repo root:
  python tests/failure_cases.py                          # T1-T4, 3 runs each, on the cloud
  python tests/failure_cases.py --cases T2,T3 --runs 1
Results go to tests/results/<date>_failure/ (summary.md is in the test-script format).
"""
from __future__ import annotations

import threading
import time

from common import (HOME_NODE, LEVELS, NODE_IDS, Cluster, Report, RunResult, TestCase, base_parser, confirm,
                    money, parse_urls, require_healthy, wait_until)
from concurrency_cases import copies_text, final_row, global_text, plan, start_together

START = 10.00
STEP = 1.00  # the simulation's UPDATE adds 1.00 to the amount it locked
FOLLOW_UP = '20.00'  # T3's newer write
PRE = ['All three nodes are UP, no replication log owes any node a write, and the copies match.']

CASES = {
    'T1': TestCase(
        'T1', 'A global transaction fails before it commits (rolled back on every copy)',
        'Employed strategies properly recover from transaction failures (rubric, Technical Report: Recovery Strategy).',
        PRE,
        ['Create a test payment with amount 10.00 (stored on Node 1 and its store\'s fragment).',
         'Start one transaction per node at the same moment, at the chosen isolation level (the C2 schedule).',
         'The writer node starts at 0.2H, adds 1.00 on both copies, holds its transaction for 0.6H, inserts '
         'its replication-log entry, then fails before committing (simulated failure).',
         'The other nodes read the payment at 0, 0.5H (while the write is uncommitted) and 1.2H (after the rollback).',
         'Record what each reader saw and how the writer ended; compare both copies, the log entries left '
         'for the payment, and the global consistency check.',
         'Delete the test payment.']),
    'T2': TestCase(
        'T2', 'The app coordinating a write crashes between its two commits',
        'Employed strategies properly recover from transaction failures; the system can perform '
        'replication after a failure (rubric, Technical Report: Recovery Strategy).',
        PRE,
        ['Create a test payment with amount 10.00.',
         'Start a reader thread that reads the payment every 0.2 s through the app of the copy that will '
         'miss the write (that app reads its own copy while it believes it is up to date).',
         'Send one write (+1.00) through the source node\'s app with a simulated crash after the source '
         'commit: the other copy\'s connection is closed without COMMIT and the miss is not recorded.',
         'Compare both copies right away, then wait until they match and no log entry is left.',
         'Record when the reads stopped returning the old value and when the copies matched again.',
         'Delete the test payment.']),
    'T3': TestCase(
        'T3', 'A newer write arrives while the crashed write is still pending',
        'Concurrent transactions keep running during recovery: a replayed write must never overwrite a '
        'newer one (catch-up guard, CLAUDE.md §5.3).',
        PRE,
        ['Do steps 1-3 of T2.',
         f'Before the grace period ends, send a newer write (amount {FOLLOW_UP}) through the app of the copy '
         'that missed the first write.',
         'Check that the newer write commits on the source only and is queued for the other copy ("behind").',
         'Wait until both copies match and no log entry is left; they must hold the newer value.',
         'Delete the test payment.']),
    'T4': TestCase(
        'T4', 'A transaction gives up waiting for a row lock (rolled back, nothing written)',
        'Employed strategies properly recover from transaction failures (rubric, Technical Report: Recovery Strategy).',
        PRE,
        ['Create a test payment with amount 10.00.',
         'Start one write transaction (+1.00) per node at the same moment. Each one holds the row lock for '
         'the lock-hold time before committing, so the third one waits longer than LOCK_WAIT_TIMEOUT_S.',
         'Record which writers committed, which one gave up, and how long each ran.',
         'Compare both copies (no lost update: 10.00 plus 1.00 per committed writer), the log entries left, '
         'and the global consistency check.',
         'Delete the test payment.']),
}

# T1: what each reader should see, as (read #1, read #2, read #3), and in words.
T1_EXPECTED = {
    'READ UNCOMMITTED': (('old', 'new', 'old'), 'a dirty read of a value that was never committed: read #2 sees the '
                         'writer\'s uncommitted value, read #3 the old value again after the rollback'),
    'READ COMMITTED': (('old', 'old', 'old'), 'no dirty read: every read returns the old value'),
    'REPEATABLE READ': (('old', 'old', 'old'), 'no dirty read: every read returns the old value'),
    'SERIALIZABLE': (('old', 'old', 'old'), 'every read returns the old value; the writer waits for the readers\' shared locks'),
}


def main() -> None:
    parser = base_parser(__doc__)
    parser.add_argument('--cases', default='T1,T2,T3,T4', help='which cases to run (default T1,T2,T3,T4)')
    parser.add_argument('--levels', default=','.join(LEVELS), help='T1: isolation levels, comma-separated (default all four)')
    parser.add_argument('--isolation', default='REPEATABLE READ', help='T2-T4: isolation level (default REPEATABLE READ)')
    parser.add_argument('--hold-ms', type=int, default=3000, help='T1: H, as in the C2 schedule (1000-8000, default 3000)')
    parser.add_argument('--follow-up-ms', type=int, default=1000, help='T3: when the newer write is sent after the crash (default 1000)')
    parser.add_argument('--lock-hold-ms', type=int, default=8000, help='T4: how long each writer holds the lock (default 8000)')
    parser.add_argument('--converge-timeout', type=float, default=60, help='T2/T3: max seconds to wait for the copies to match')
    args = parser.parse_args()

    cases = [c.strip().upper() for c in args.cases.split(',') if c.strip()]
    levels = [lvl.strip().upper().replace('-', ' ').replace('_', ' ') for lvl in args.levels.split(',') if lvl.strip()]
    args.isolation = args.isolation.strip().upper().replace('-', ' ').replace('_', ' ')
    if any(c not in CASES for c in cases) or any(lvl not in LEVELS for lvl in levels) or args.isolation not in LEVELS:
        parser.error(f'cases are {", ".join(CASES)}; levels are {", ".join(LEVELS)}')
    if not 1000 <= args.hold_ms <= 8000:
        parser.error('--hold-ms must be 1000-8000 (every wait must stay under the 10 s lock wait timeout)')
    if not 5000 < args.lock_hold_ms <= 8000:
        parser.error('--lock-hold-ms must be above 5000 (two holds must outlast the 10 s lock wait timeout) and at most 8000')

    cluster = Cluster(parse_urls(args.urls))
    confirm(args, [
        f'Transaction failure cases {", ".join(cases)} on {cluster.describe()}, {args.runs} run(s) each'
        + (f' (T1 under {", ".join(levels)})' if 'T1' in cases else '') + '.',
        'This writes test payments through the app (deleted again afterwards). T2 and T3 leave one copy of',
        'a test payment behind on purpose; the recovery workers repair it within seconds. Nothing is stopped.',
    ])
    require_healthy(cluster)
    status = cluster.status(1) or {}
    grace_ms = int(status.get('pendingGraceMs') or 5000)
    if ('T3' in cases) and args.follow_up_ms >= grace_ms:
        parser.error(f'--follow-up-ms must be below the grace period ({grace_ms} ms), while the crashed write is still pending')

    report = Report('failure', 'Test script results: transaction failure cases', [
        f'**Target:** {cluster.describe()}',
        f'**Settings:** {args.runs} run(s) per case' + (f' and level; T1 under {", ".join(levels)} with H = {args.hold_ms} ms' if 'T1' in cases else '')
        + f'; T2-T4 under {args.isolation}; T3 sends the newer write {args.follow_up_ms} ms after the crash; '
        f'T4 holds the lock {args.lock_hold_ms} ms per writer; PENDING_GRACE_MS on the apps: {grace_ms} ms',
        '**How the failures are made:** T1-T3 by the app itself (`failAt` on POST /api/concurrency/transaction, '
        'docs/decisions.md D20); T4 by real lock contention.',
    ])
    overview: list[dict] = []
    try:
        for case in cases:
            report.case(CASES[case])
            for level in (levels if case == 'T1' else [args.isolation]):
                for run in range(1, args.runs + 1):
                    if case == 'T1':
                        row = run_t1(cluster, report, level, run, args)
                    elif case == 'T4':
                        row = run_t4(cluster, report, run, args)
                    else:
                        row = run_crash(cluster, report, run, args, grace_ms, follow_up=case == 'T3')
                    if row:
                        overview.append(row)
        add_overview(report, overview)
    except KeyboardInterrupt:
        print('\nStopped by the user.')
    finally:
        report.close()


# ---------- T1: fails before commit ----------

def run_t1(cluster: Cluster, report: Report, level: str, run: int, args) -> dict | None:
    store = 1 if run % 2 else 2  # alternate the stores, so both fragments are tested
    nodes = list(NODE_IDS)
    writer = nodes[(run - 1) % len(nodes)]  # a different writer node each run
    copies = sorted([1, HOME_NODE[store]])
    try:
        pid = cluster.create_payment(store, f'{START:.2f}', via=1)
    except RuntimeError as err:
        report.add(RunResult('T1', level, run, f'store {store}', '-', str(err), False))
        return None

    specs = plan('C2', nodes, writer, 'UPDATE', args.hold_ms)
    for spec in specs:
        if spec['role'] == 'writer':
            spec['failAt'] = 'before-commit'
    txs = start_together(cluster, specs, {'paymentId': pid, 'storeId': store, 'isolationLevel': level})
    after = cluster.compare(pid)
    check = cluster.consistency()
    report.raw(f'T1 {level} run {run}', {'paymentId': pid, 'transactions': txs, 'after': after, 'consistency': check})

    old, new = money(START), money(START + STEP)
    pattern, meaning = T1_EXPECTED[level]
    want = [old if p == 'old' else new for p in pattern]
    w = next((t for t in txs if t.get('role') == 'writer'), {})
    write = w.get('write') or {}
    waited = int(write.get('waitedMs') or 0)
    must_wait = level == 'SERIALIZABLE'
    wait_ok = waited >= 0.25 * args.hold_ms if must_wait else waited < 0.25 * args.hold_ms
    rolled_back = sorted(write.get('rolledBack') or [])
    events = w.get('events') or []
    logged = any(e.get('text', '').startswith('log entry') for e in events)
    rollbacks = sorted(e.get('node') for e in events if e.get('text') == 'ROLLBACK')
    readers = [t for t in txs if t.get('role') == 'reader']
    reads = {t['asNode']: [money(r['amount']) for r in t.get('reads', [])] for t in readers}
    reader_failures = [t for t in readers if t.get('status') != 'COMMITTED']
    final = final_row(after)
    final_value = money(final['amount']) if final else 'no row'
    left = after.get('pending') or []

    passed = (w.get('status') == 'ROLLED BACK' and rolled_back == copies and logged and rollbacks == copies
              and all(seq == want for seq in reads.values()) and wait_ok and not reader_failures
              and final_value == old and after.get('match') is True and not left and check.get('ok') is True)

    data = (f'Payment {pid} (store {store}, on Node 1 and Node {HOME_NODE[store]}), amount {old}; writer: Node {writer} '
            f'(+1.00, then fails before commit); readers: Node {", ".join(str(n) for n in nodes if n != writer)}; H = {args.hold_ms} ms')
    expected = (f'The writer writes {old} → {new} on both copies and inserts its log entry, then fails: every copy '
                f'is rolled back, log entry included. Each reader sees {" → ".join(want)}: {meaning}. '
                + ('The writer waits for the readers. ' if must_wait else 'The writer does not wait. ')
                + f'Both copies stay {old}; no log entry is left; global check OK.')
    seen = '; '.join(f'Node {n} read {" → ".join(seq) or "nothing"} ({t1_anomaly(seq, old, new)})' for n, seq in sorted(reads.items()))
    actual = (f'Writer Node {w.get("asNode")} ended {w.get("status", "with no answer")} after waiting {waited} ms for a lock: '
              f'{"it inserted its log entry, " if logged else "NO log entry step was seen, "}then ROLLBACK on '
              f'Node {", ".join(map(str, rollbacks)) or "-"}. {seen}. {copies_text(after)}; log entries left for the '
              f'payment: {len(left)}. {global_text(check)}.'
              + ''.join(f" Node {t.get('asNode')}'s read FAILED: {t.get('error')}." for t in reader_failures)
              + (f" Writer error: {w.get('error')}." if w.get('error') else ''))
    metrics = {'payment_id': pid, 'store': store, 'writer': writer, 'reads': reads, 'writer_wait_ms': waited,
               'rolled_back': rolled_back, 'logged_then_rolled_back': logged, 'final': final_value,
               'log_entries_left': len(left), 'copies_match': after.get('match'), 'global_check': bool(check.get('ok'))}
    report.add(RunResult('T1', level, run, data, expected, actual, passed, metrics))

    if not args.keep_rows and final is not None:
        cluster.delete_payment(pid)
    return {'case': 'T1', 'variant': level, 'run': run, 'passed': passed,
            'what': f'Node {writer} failed before commit',
            'outcome': f'rolled back on Node {" + Node ".join(map(str, rolled_back)) or "-"}',
            'after': f'{final_value} on both' if after.get('match') else 'DIFFERENT',
            'left': len(left), 'note': '; '.join(f'Node {n}: {" → ".join(s)}' for n, s in sorted(reads.items()))}


def t1_anomaly(seq: list[str], old: str, new: str) -> str:
    if new in seq:
        return 'dirty read of a never-committed value'
    return 'non-repeatable read' if len(set(seq)) > 1 else 'repeatable'


# ---------- T2 / T3: the app crashes between the two commits ----------

class Probe(threading.Thread):
    """Reads the payment every 0.2 s through the app of the copy that misses the write. That app
    reads its own copy for its own store while it believes the copy is up to date, so the probe shows
    how long the missed copy still served the old value, and when the apps stopped using it."""

    def __init__(self, cluster: Cluster, node: int, store: int, pid: int, every: float = 0.2):
        super().__init__(daemon=True)
        self.cluster, self.node, self.store, self.pid, self.every = cluster, node, store, pid, every
        self.reads: list[dict] = []
        self.stop = threading.Event()

    def run(self) -> None:
        while not self.stop.is_set():
            r = self.cluster.get(self.node, f'/api/payments?store={self.store}&id={self.pid}&limit=1', timeout=10)
            t = time.time()
            if r.ok:
                rows = r.body.get('rows') or []
                self.reads.append({'t': t, 'servedBy': r.body.get('servedBy') or [],
                                   'value': money(rows[0]['amount']) if rows else 'no row',
                                   'skipped': {s['node']: s['status'] for s in r.body.get('skipped') or []}})
            else:
                self.reads.append({'t': t, 'servedBy': [], 'value': None, 'error': r.describe(), 'skipped': {}})
            self.stop.wait(self.every)


def run_crash(cluster: Cluster, report: Report, run: int, args, grace_ms: int, follow_up: bool) -> dict | None:
    case = 'T3' if follow_up else 'T2'
    # Odd runs: the write starts on Node 1 and Node 3 misses it; even runs: it starts on Node 2 and
    # Node 1 misses it. So both directions of replication are tested.
    store, source = (2, 1) if run % 2 else (1, 2)
    behind = HOME_NODE[store] if source == 1 else 1
    variant = f'{args.isolation}, Node {source} → Node {behind}'

    problems = cluster.wait_healthy(90)  # the previous run's replay must be finished
    if problems:
        report.add(RunResult(case, variant, run, '-', '-', 'Not run: the cluster was not healthy: ' + '; '.join(problems), False))
        return None
    try:
        pid = cluster.create_payment(store, f'{START:.2f}', via=1)
    except RuntimeError as err:
        report.add(RunResult(case, variant, run, f'store {store}', '-', str(err), False))
        return None

    old, new = money(START), money(START + STEP)
    target = FOLLOW_UP if follow_up else new
    probe = Probe(cluster, behind, store, pid)
    probe.start()
    time.sleep(0.6)  # a few reads before the crash

    r = cluster.post(source, '/api/concurrency/transaction', {
        'asNode': source, 'role': 'writer', 'op': 'UPDATE', 'paymentId': pid, 'storeId': store,
        'isolationLevel': args.isolation, 'startDelayMs': 0, 'holdMs': 0, 'failAt': 'after-source-commit'}, timeout=60)
    t_crash = time.time()
    tx = r.body if r.ok else {'status': 'FAILED', 'error': r.describe()}
    right_after = cluster.compare(pid)

    follow, after_follow = None, None
    if follow_up:
        time.sleep(max(0.0, t_crash + args.follow_up_ms / 1000 - time.time()))
        follow = cluster.patch(behind, f'/api/payments/{pid}', {'amount': FOLLOW_UP, 'isolation': args.isolation})
        after_follow = cluster.compare(pid)

    def copies_hold_target() -> bool:
        c = cluster.compare(pid)
        row = final_row(c)
        return c.get('match') is True and not c.get('pending') and row is not None and money(row['amount']) == target

    converged = wait_until(copies_hold_target, args.converge_timeout, interval=0.25)
    t_converged = time.time()
    time.sleep(1.0)  # keep reading a moment after the copies match
    probe.stop.set()
    probe.join(timeout=15)
    after = cluster.compare(pid)
    check = cluster.consistency()
    statuses = cluster.node_status(source)
    report.raw(f'{case} run {run}', {'paymentId': pid, 'transaction': tx, 'rightAfter': right_after, 'followUp': follow.body if follow else None,
                                      'afterFollowUp': after_follow, 'after': after, 'probe': probe.reads, 'consistency': check})

    # ----- the crash itself -----
    write = tx.get('write') or {}
    crash_ok = (tx.get('status') == 'COMMITTED' and write.get('simulatedFailure') == 'after-source-commit'
                and write.get('committed') == [source] and [p.get('node') for p in write.get('pending') or []] == [behind])
    copy = {c['node']: (money(c['row']['amount']) if c.get('row') else 'no row') for c in right_after.get('copies', [])}
    owed = [p for p in right_after.get('pending') or [] if p.get('forNode') == behind]
    unrecorded = len(owed) == 1 and owed[0].get('lastError') is None  # nobody recorded the miss, as after a real crash
    left_behind = right_after.get('match') is False and copy.get(source) == new and copy.get(behind) == old

    # ----- T3: the newer write -----
    queued = True
    follow_text = ''
    if follow_up:
        fb = follow.body if follow and follow.ok else {}
        reasons = {p.get('node'): p.get('why') for p in fb.get('pending') or []}
        owed_now = [p for p in (after_follow or {}).get('pending') or [] if p.get('forNode') == behind]
        queued = bool(follow and follow.ok and fb.get('committed') == [source] and reasons.get(behind) == 'behind' and len(owed_now) == 2)
        follow_text = (f' The newer write ({FOLLOW_UP}, sent {args.follow_up_ms} ms after the crash through Node {behind}\'s app) '
                       + (f'committed on Node {", ".join(map(str, fb.get("committed") or [])) or "-"}, queued for Node {behind} '
                          f'({reasons.get(behind, "not queued")}); the log then owed Node {behind} {len(owed_now)} writes, oldest first.'
                          if follow and follow.ok else f'FAILED: {follow.describe() if follow else "not sent"}.'))

    # ----- what the reads of the missed copy returned -----
    order = [old, new] + ([FOLLOW_UP] if follow_up else [])
    later = [x for x in probe.reads if x['t'] >= t_crash]
    errors = [x for x in probe.reads if x.get('value') is None]
    stale = [x for x in later if x['value'] == old]
    stale_until = round(max(x['t'] for x in stale) - t_crash, 1) if stale else 0.0
    skipped = [x for x in later if x['skipped'].get(behind) == 'RECOVERING']
    skipped_from = round(skipped[0]['t'] - t_crash, 1) if skipped else None
    positions = [order.index(x['value']) for x in later if x['value'] in order]
    in_order = positions == sorted(positions) and all(x['value'] in order for x in later if x['value'] is not None)
    old_after_match = any(x['value'] == old and x['t'] > t_converged for x in later)
    matched_after = round(t_converged - t_crash, 1) if converged else None

    final = final_row(after)
    final_value = money(final['amount']) if final else 'no row'
    passed = (crash_ok and left_behind and unrecorded and queued and converged and final_value == target
              and after.get('match') is True and not after.get('pending') and not errors and in_order
              and not old_after_match and statuses.get(behind) == 'UP' and check.get('ok') is True)

    data = (f'Payment {pid} (store {store}, on Node 1 and Node {HOME_NODE[store]}), amount {old}; one write (+1.00) through '
            f'Node {source}\'s app, whose app "crashes" after committing Node {source}' + (f'; then a newer write ({FOLLOW_UP}) '
            f'through Node {behind}\'s app after {args.follow_up_ms} ms' if follow_up else '') + f'; reads every 0.2 s through Node {behind}\'s app')
    expected = (f'The write commits on Node {source} only; Node {behind}\'s copy is rolled back and its log entry stays PENDING with no '
                f'error recorded. ' + (f'The newer write commits on Node {source} and is queued for Node {behind} behind the older one ("behind"). '
                                      if follow_up else '')
                + f'The recovery worker on Node {source}\'s app replays the log in order: both copies end with {target}, no log entry is '
                f'left, Node {behind} is UP and the global check is OK. Reads of Node {behind}\'s copy may return the old value until '
                f'its entry counts as missed (about {grace_ms / 1000:g} s), never after the copies match, and never go back to an older value.')
    actual = (f'Write: {tx.get("status", "no answer")} on Node {", ".join(map(str, write.get("committed") or [])) or "-"}, still owed to '
              f'Node {", ".join(str(p.get("node")) for p in write.get("pending") or []) or "-"}'
              + (f' ({tx.get("error")})' if tx.get('error') else '')
              + f'. Right after: Node {source} {copy.get(source, "?")}, Node {behind} {copy.get(behind, "?")}; {len(owed)} log entry for '
              f'Node {behind}, {"no error recorded" if unrecorded else "error: " + str([p.get("lastError") for p in owed])}.'
              + follow_text
              + (f' The copies matched with {final_value} {matched_after} s after the crash.' if converged else f' The copies did NOT match {args.converge_timeout:g} s later.')
              + f' Reads through Node {behind}\'s app: {len(later)} after the crash, the old value until +{stale_until} s'
              + (f', Node {behind} skipped as RECOVERING from +{skipped_from} s' if skipped_from is not None else '')
              + (', always in write order' if in_order else ', OUT OF ORDER') + (f', {len(errors)} errors' if errors else '')
              + (', the old value AFTER the copies matched' if old_after_match else '')
              + f'. Node {behind} is now {statuses.get(behind, "?")}. {copies_text(after)}. {global_text(check)}.')
    metrics = {'payment_id': pid, 'store': store, 'source': source, 'behind': behind, 'crash_ok': crash_ok,
               'miss_unrecorded': unrecorded, 'queued_behind': queued if follow_up else None, 'matched_after_s': matched_after,
               'stale_reads_until_s': stale_until, 'skipped_recovering_from_s': skipped_from, 'reads_in_order': in_order,
               'final': final_value, 'global_check': bool(check.get('ok'))}
    report.add(RunResult(case, variant, run, data, expected, actual, passed, metrics))

    if not args.keep_rows and final is not None:
        cluster.delete_payment(pid)
    return {'case': case, 'variant': variant, 'run': run, 'passed': passed,
            'what': f'app crashed after committing Node {source}' + (f'; newer write via Node {behind}' if follow_up else ''),
            'outcome': f'Node {behind} got it from the log' + (' (newer write queued behind it)' if follow_up and queued else ''),
            'after': f'{final_value} on both' if after.get('match') else 'DIFFERENT', 'left': len(after.get('pending') or []),
            'note': f'old value read until +{stale_until} s; copies matched +{matched_after} s'}


# ---------- T4: a lock wait timeout ----------

def run_t4(cluster: Cluster, report: Report, run: int, args) -> dict | None:
    store = 1 if run % 2 else 2
    try:
        pid = cluster.create_payment(store, f'{START:.2f}', via=1)
    except RuntimeError as err:
        report.add(RunResult('T4', args.isolation, run, f'store {store}', '-', str(err), False))
        return None

    specs = [{'asNode': n, 'role': 'writer', 'op': 'UPDATE', 'startDelayMs': 0, 'holdMs': args.lock_hold_ms} for n in NODE_IDS]
    txs = start_together(cluster, specs, {'paymentId': pid, 'storeId': store, 'isolationLevel': args.isolation})
    after = cluster.compare(pid)
    check = cluster.consistency()
    report.raw(f'T4 run {run}', {'paymentId': pid, 'transactions': txs, 'after': after, 'consistency': check})

    done = [t for t in txs if t.get('status') == 'COMMITTED']
    failed = [t for t in txs if t.get('status') != 'COMMITTED']
    gave_up = [t for t in failed if 'held payment' in (t.get('error') or '')]  # the lock wait timeout's message
    ran = {t['asNode']: round(((t.get('endedAt') or 0) - (t.get('startedAt') or 0)) / 1000, 1) for t in txs}
    waits = {t['asNode']: int((t.get('write') or {}).get('waitedMs') or 0) for t in done}
    loser_rollbacks = sorted(e.get('node') for t in gave_up for e in t.get('events') or [] if e.get('text') == 'ROLLBACK')
    final = final_row(after)
    final_value = money(final['amount']) if final else 'no row'
    target = money(START + STEP * len(done))
    left = after.get('pending') or []
    passed = (len(done) == 2 and len(failed) == 1 and len(gave_up) == 1 and ran[gave_up[0]['asNode']] >= 5
              and final_value == target == money(START + 2 * STEP) and after.get('match') is True and not left
              and check.get('ok') is True)

    data = (f'Payment {pid} (store {store}, on Node 1 and Node {HOME_NODE[store]}), amount {money(START)}; one writer (+1.00) on each '
            f'of Node 1, 2, 3, all at once, each holding the row lock {args.lock_hold_ms} ms before committing')
    expected = ('The writers queue on Node 1\'s row lock. The first two commit; the third waits longer than LOCK_WAIT_TIMEOUT_S '
                '(10 s), gives up ("nothing was saved"), and is rolled back without writing any copy. No lost update: both copies '
                f'end at {money(START + 2 * STEP)}; no log entry is left; global check OK.')
    actual = (f'{len(done)} committed (' + ', '.join(f'Node {n} after waiting {w} ms' for n, w in waits.items()) + '); '
              + '; '.join(f'Node {t["asNode"]} gave up after {ran[t["asNode"]]} s: {t.get("error")}' for t in failed)
              + (f' (ROLLBACK on Node {", ".join(map(str, loser_rollbacks))})' if loser_rollbacks else '')
              + f'. {money(START)} → {final_value} ({"no lost update" if final_value == target else "LOST UPDATE, expected " + target}). '
              f'{copies_text(after)}; log entries left: {len(left)}. {global_text(check)}.')
    metrics = {'payment_id': pid, 'store': store, 'committed': len(done), 'gave_up': [t['asNode'] for t in gave_up],
               'ran_s': ran, 'waits_ms': waits, 'final': final_value, 'log_entries_left': len(left),
               'copies_match': after.get('match'), 'global_check': bool(check.get('ok'))}
    report.add(RunResult('T4', args.isolation, run, data, expected, actual, passed, metrics))

    if not args.keep_rows and final is not None:
        cluster.delete_payment(pid)
    return {'case': 'T4', 'variant': args.isolation, 'run': run, 'passed': passed,
            'what': 'lock wait timeout' + (f' on Node {gave_up[0]["asNode"]}\'s write' if gave_up else ''),
            'outcome': f'{len(done)} committed, {len(failed)} rolled back', 'after': f'{final_value} on both' if after.get('match') else 'DIFFERENT',
            'left': len(left), 'note': ', '.join(f'Node {n} ran {s} s' for n, s in sorted(ran.items()))}


# ---------- summary ----------

def add_overview(report: Report, rows: list[dict]) -> None:
    if not rows:
        return
    lines = ['## Transaction failures at a glance', '',
             '| Case | Variant | Run | What failed | Outcome | Copies after | Log entries left | Notes | Result |',
             '|---|---|---|---|---|---|---|---|---|']
    for r in rows:
        lines.append(f"| {r['case']} | {r['variant']} | {r['run']} | {r['what']} | {r['outcome']} | {r['after']} | {r['left']} | "
                     f"{r['note']} | {'Pass' if r['passed'] else '**Fail**'} |")
    report.extra = ['\n'.join(lines)]


if __name__ == '__main__':
    main()
