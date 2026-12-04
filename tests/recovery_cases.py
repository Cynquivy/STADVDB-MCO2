#!/usr/bin/env python3
"""Test script for the failure and recovery cases (spec Step 4), with concurrent transactions running.

  R1  Replicating a write from Node 2 or Node 3 to the central node fails (Node 1 is down).
  R2  The central node comes back online and receives the writes it missed.
  R3  Replicating a write from the central node to Node 2 or Node 3 fails (that node is down).
  R4  The fragment node comes back online and receives the writes it missed.

One run of the "central" scenario (R1 + R2):
  1. Check that every node is UP, no replication log owes anything, and the copies match.
  2. Create test payments, then start writer threads that keep inserting and updating payments
     through Node 2's app (store 1) and Node 3's app (store 2). These writes start on the
     fragments, so they must be replicated to Node 1. Each thread owns its rows, so the script
     knows the last value written to every row.
  3. Kill Node 1: POST /api/admin/nodes/1/mysql/stop, which runs `systemctl stop mysql` on its VM
     (the status page's Kill button). The writers keep going for --down-seconds.        -> R1
  4. Restore Node 1 (`systemctl start mysql`) while the writers keep going, and wait until the
     apps report it UP again. Then stop the writers.                                    -> R2
  5. Check: no log owes Node 1 anything; both copies of every test row match and hold the LAST
     value written to it (so no missed write was lost, and the replays kept their order); the
     global consistency check passes; Node 1 is primary again.
  6. Delete the test payments.
The "fragment" scenario (R3 + R4) is the same with Node 3 (or --fragment 2) as the node that
fails, and the writes sent to Node 1's app, so they must be replicated from the central node.
If the script stops early (an error or Ctrl+C), it restores the node it killed.

Kill / Restore need the admin token (ADMIN_TOKEN in /opt/mco2/.env on the VMs). The script reads
it from the MCO2_ADMIN_TOKEN environment variable, or ADMIN_TOKEN in the repo's .env, or asks.

Usage, from the repo root:
  python tests/recovery_cases.py                              # R1-R4, 3 runs each, on the cloud
  python tests/recovery_cases.py --scenarios fragment --fragment 2 --runs 1
Results go to tests/results/<date>_recovery/ (summary.md is in the test-script format).
"""
from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

from common import (HOME_NODE, NODE_IDS, Cluster, Report, RunResult, TestCase, admin_token, base_parser, confirm,
                    money, parse_urls, summarise_consistency, wait_until)

PRE = ['All three nodes are UP, no replication log owes any node a write, and the copies match.',
       'The admin token is set, so the script can stop and start MySQL on a node.']
CASES = {
    'R1': TestCase(
        'R1', 'Replication from a fragment to the central node fails',
        'When attempting to replicate the transaction from Node 2 or Node 3 to the central node, the '
        'transaction fails in writing (insert / update) to the central node.', PRE,
        ['Create test payments in both stores.',
         'Start the writer threads: they keep inserting and updating payments through Node 2\'s app '
         '(store 1) and Node 3\'s app (store 2), so every write must be replicated to Node 1.',
         'Kill Node 1 (systemctl stop mysql) while the writers run.',
         'Keep writing while Node 1 is down. Record every write\'s answer: where it committed and '
         'which node it is still owed to.',
         'Read the node statuses, the roles and the number of writes waiting in the logs for Node 1.']),
    'R2': TestCase(
        'R2', 'The central node recovers and receives the writes it missed',
        'The central node eventually recovers from failure (i.e., comes back online) and missed certain '
        'write (insert / update) transactions.', ['R1 has just run: Node 1 is down and the logs hold the writes it missed.'],
        ['Restore Node 1 (systemctl start mysql) while the writers keep running.',
         'Wait until the apps report Node 1 UP, keep writing a few more seconds, then stop the writers.',
         'Wait until no log owes Node 1 a write.',
         'Compare both copies of every test payment with the last value written to it, run the global '
         'consistency check, and read the roles and the recovery workers\' replay counts.',
         'Delete the test payments.']),
    'R3': TestCase(
        'R3', 'Replication from the central node to a fragment fails',
        'When attempting to replicate the transaction from central node to either Node 2 or Node 3, the '
        'transaction fails in writing (insert / update) to Node 2 or Node 3.', PRE,
        ['Create test payments in the fragment\'s store.',
         'Start the writer threads: they keep inserting and updating those payments through Node 1\'s '
         'app, so every write must be replicated from the central node to the fragment.',
         'Kill the fragment node (systemctl stop mysql) while the writers run.',
         'Keep writing while it is down. Record every write\'s answer: where it committed and which node '
         'it is still owed to.',
         'Read the node statuses, the roles and the number of writes waiting in the logs for the fragment.']),
    'R4': TestCase(
        'R4', 'The fragment node recovers and receives the writes it missed',
        'Node 2 or Node 3 eventually recovers from failure (i.e., comes back online) and missed certain '
        'write (insert / update) transactions.', ['R3 has just run: the fragment is down and Node 1\'s log holds the writes it missed.'],
        ['Restore the fragment node (systemctl start mysql) while the writers keep running.',
         'Wait until the apps report it UP, keep writing a few more seconds, then stop the writers.',
         'Wait until no log owes it a write.',
         'Compare both copies of every test payment with the last value written to it, run the global '
         'consistency check, and read the roles and the recovery worker\'s replay counts.',
         'Delete the test payments.']),
}


class RunAbort(Exception):
    """Kill or Restore itself didn't work: every later run would fail the same way."""


@dataclass
class Scenario:
    name: str
    target: int  # the node that fails
    watcher: int  # the app the script reads statuses from and sends Kill / Restore to
    writers: list[tuple[int, int]]  # (app, store) of each writer thread
    cases: tuple[str, str]


def main() -> None:
    parser = base_parser(__doc__)
    parser.add_argument('--scenarios', default='central,fragment', help='central (R1+R2), fragment (R3+R4), or both (default)')
    parser.add_argument('--fragment', type=int, default=3, choices=[2, 3], help='the fragment node that fails in R3/R4 (default 3)')
    parser.add_argument('--writers', type=int, default=6, help='concurrent writer threads (default 6)')
    parser.add_argument('--rows-per-writer', type=int, default=3, help='test payments each writer starts with (default 3)')
    parser.add_argument('--pace', type=float, default=0.05, help='pause between one writer\'s writes, in seconds (default 0.05)')
    parser.add_argument('--down-seconds', type=float, default=8, help='how long the node stays down (default 8)')
    parser.add_argument('--after-seconds', type=float, default=3, help='writing time after the node is UP again (default 3)')
    parser.add_argument('--up-timeout', type=float, default=120, help='max seconds to wait for the node to be UP again')
    parser.add_argument('--isolation', default=None, help='isolation level for the writes (default: the apps\' ISOLATION_LEVEL)')
    parser.add_argument('--kill-cmd', default=None, help='TEST CLUSTERS ONLY: command that stops MySQL on node {node}, instead of the admin endpoint')
    parser.add_argument('--restore-cmd', default=None, help='TEST CLUSTERS ONLY: command that starts MySQL on node {node}')
    args = parser.parse_args()

    names = [s.strip() for s in args.scenarios.split(',') if s.strip()]
    if not names or any(n not in ('central', 'fragment') for n in names):
        parser.error('--scenarios takes central, fragment, or central,fragment')
    if args.writers < 1 or args.rows_per_writer < 1:
        parser.error('--writers and --rows-per-writer must be at least 1')
    if bool(args.kill_cmd) != bool(args.restore_cmd):
        parser.error('give both --kill-cmd and --restore-cmd, or neither')

    scenarios = []
    if 'central' in names:
        writers = [(2, 1) if i % 2 == 0 else (3, 2) for i in range(args.writers)]
        scenarios.append(Scenario('central', 1, 2, writers, ('R1', 'R2')))
    if 'fragment' in names:
        store = 1 if args.fragment == 2 else 2
        scenarios.append(Scenario('fragment', args.fragment, 1, [(1, store)] * args.writers, ('R3', 'R4')))

    cluster = Cluster(parse_urls(args.urls), admin_token=None if args.kill_cmd else admin_token(),
                      kill_cmd=args.kill_cmd, restore_cmd=args.restore_cmd)
    targets = ' and '.join(f'Node {s.target}' for s in scenarios)
    confirm(args, [
        f'Recovery cases {", ".join(c for s in scenarios for c in s.cases)} on {cluster.describe()}.',
        f'This STOPS and restarts MySQL on {targets}, {args.runs} time(s) each, while {args.writers} threads write',
        'test payments (deleted again afterwards). Each node is restored before the next run starts.',
    ])
    problem = cluster.check_admin(scenarios[0].watcher)
    if problem:
        raise SystemExit(f'Kill / Restore will not work: {problem}')

    level = args.isolation or "the apps' default"
    how = 'with --kill-cmd / --restore-cmd' if args.kill_cmd else 'with systemctl stop / start mysql (admin endpoint)'
    report = Report('recovery', 'Test script results: failure and recovery cases (Step 4)', [
        f'**Target:** {cluster.describe()}',
        f'**Settings:** {args.runs} run(s) per scenario; {args.writers} writer threads, {args.rows_per_writer} '
        f'starting rows each, 3 updates to 1 insert, {args.pace:g} s between one thread\'s writes; node down for '
        f'{args.down_seconds:g} s; isolation level: {level}; failures injected {how}',
    ])
    for case in ('R1', 'R2', 'R3', 'R4'):
        if any(case in s.cases for s in scenarios):
            report.case(CASES[case])
    timings: list[dict] = []
    try:
        for sc in scenarios:
            for run in range(1, args.runs + 1):
                timings.append(run_scenario(cluster, report, sc, run, args))
    except RunAbort as err:
        print(f'\nStopped: {err}')
    except KeyboardInterrupt:
        print('\nStopped by the user.')
    finally:
        add_timing_table(report, [t for t in timings if t])
        report.close()


# ---------- the writers ("concurrent transactions") ----------

class Writer(threading.Thread):
    """Keeps writing through one app until stopped: 3 updates of its own rows, then 1 insert."""

    def __init__(self, n: int, cluster: Cluster, app: int, store: int, rows: list[int], pace: float, isolation: str | None):
        super().__init__(daemon=True)
        self.n, self.cluster, self.app, self.store, self.pace = n, cluster, app, store, pace
        self.extra = {'isolation': isolation} if isolation else {}
        # payment -> every value written to it, in order, with the outcome: ok / failed / unknown
        self.history: dict[int, list[tuple[str, str]]] = {pid: [('10.00', 'ok')] for pid in rows}
        self.ops: list[dict] = []
        self.unknown_inserts = 0
        self.stop = threading.Event()

    def amount(self, k: int) -> str:
        # Different for every write of this thread (37 and 99800 share no factor), so the final value
        # of a row shows exactly which write was the last one applied.
        return f'{((self.n * 7919 + k * 37) % 99800 + 100) / 100:.2f}'

    def run(self) -> None:
        k = 0
        while not self.stop.is_set():
            k += 1
            amount, customer = self.amount(k), 1 + (self.n * 31 + k) % 599
            started = time.time()
            if k % 4 == 0:
                r = self.cluster.post(self.app, '/api/payments', {'store_id': self.store, 'customer_id': customer, 'amount': amount, **self.extra})
                pid = r.body.get('paymentId') if r.ok else None
                if pid:
                    self.history[pid] = [(amount, 'ok')]
                elif r.status is None or r.status >= 500:
                    self.unknown_inserts += 1  # may or may not exist: can't be checked
                op = 'INSERT'
            else:
                pids = list(self.history)
                pid = pids[k % len(pids)]
                r = self.cluster.patch(self.app, f'/api/payments/{pid}', {'amount': amount, 'customer_id': customer, **self.extra})
                outcome = 'ok' if r.ok else 'unknown' if r.status is None or r.status >= 500 else 'failed'
                self.history[pid].append((amount, outcome))
                op = 'UPDATE'
            self.ops.append({
                't': started, 'ms': r.ms, 'app': self.app, 'op': op, 'paymentId': pid, 'amount': amount, 'status': r.status,
                'ok': r.ok, 'committed': r.body.get('committed'), 'pending': [p.get('node') for p in r.body.get('pending') or []],
                'source': r.body.get('source'), 'error': None if r.ok else r.describe(),
            })
            self.stop.wait(self.pace)


def allowed_values(history: list[tuple[str, str]]) -> set[str]:
    """The values a row may hold at the end: its last confirmed write, or a later write whose
    answer was lost (a timeout or 5xx: it may have committed)."""
    last_ok = max(i for i, (_, outcome) in enumerate(history) if outcome == 'ok')
    return {history[last_ok][0]} | {v for v, outcome in history[last_ok + 1:] if outcome == 'unknown'}


# ---------- one run of a scenario ----------

def run_scenario(cluster: Cluster, report: Report, sc: Scenario, run: int, args) -> dict | None:
    first, second = sc.cases
    name = f'Node {sc.target}'
    print(f'\n{first} + {second}, run {run}: {name} fails while {len(sc.writers)} threads write', flush=True)
    problems = cluster.wait_healthy(120)
    if problems:
        for case in sc.cases:
            report.add(RunResult(case, name, run, '-', '-', 'Not run: the cluster was not healthy: ' + '; '.join(problems), False))
        return None
    events_before = recovery_events(cluster)

    writers = []
    for i, (app, store) in enumerate(sc.writers):
        rows = [cluster.create_payment(store, '10.00', via=1) for _ in range(args.rows_per_writer)]
        writers.append(Writer(i + 1, cluster, app, store, rows, args.pace, args.isolation))
    data = (f'{len(writers)} writer threads: ' + ', '.join(f'{n}× through Node {a}\'s app (store {s})'
                                                            for (a, s), n in count(sc.writers).items())
            + f'; {args.rows_per_writer} test payments each (amount 10.00), then 3 updates to 1 insert; '
            f'{name} down for {args.down_seconds:g} s')

    t: dict[str, float] = {}
    killed = restored = False
    saw_down = came_up = False
    seen_states: list[str] = []
    during: dict = {}
    kill_s = start_s = 0.0
    try:
        for w in writers:
            w.start()
        time.sleep(2)  # everything UP: the writes reach both copies

        print(f'  killing {name}...', flush=True)
        t['kill_sent'] = time.time()
        killed = True  # even a failed stop may have stopped it: restore in any case
        ok, kill_s, message = cluster.set_mysql(sc.target, 'stop', sc.watcher)
        t['kill_done'] = time.time()
        if not ok:
            raise RunAbort(f'Kill failed: {message}')
        saw_down = wait_until(lambda: cluster.node_status(sc.watcher).get(sc.target) == 'DOWN', 20)
        t['down_seen'] = time.time()
        time.sleep(max(0.0, t['kill_done'] + args.down_seconds - time.time()))
        during = cluster.status(sc.watcher) or {}

        print(f'  restoring {name}...', flush=True)
        t['restore_sent'] = time.time()
        ok, start_s, message = cluster.set_mysql(sc.target, 'start', sc.watcher)
        t['restore_done'] = time.time()
        restored = ok
        if not ok:
            raise RunAbort(f'Restore failed: {message}')

        def is_up() -> bool:
            state = cluster.node_status(sc.watcher).get(sc.target)
            if state and (not seen_states or seen_states[-1] != state):
                seen_states.append(state)
            return state == 'UP'

        came_up = wait_until(is_up, args.up_timeout)
        t['up_seen'] = time.time()
        time.sleep(args.after_seconds)  # writes go straight to the node again
    except RunAbort as err:
        for case in sc.cases:
            report.add(RunResult(case, name, run, data, CASES[case].spec, f'Not completed: {err}', False))
        raise
    finally:
        for w in writers:
            w.stop.set()
        for w in writers:
            w.join(timeout=120)
        t['stopped'] = time.time()
        if killed and not restored:
            print(f'  making sure {name} is restored...', flush=True)
            cluster.set_mysql(sc.target, 'start', sc.watcher)

    # Let the recovery workers finish what the last writes queued.
    settled = wait_until(lambda: cluster.owed(sc.watcher, sc.target).get('pending') == 0, 60)
    t['settled'] = time.time()
    rows = {pid: hist for w in writers for pid, hist in w.history.items()}
    with ThreadPoolExecutor(8) as pool:
        compares = dict(zip(rows, pool.map(cluster.compare, rows)))
    differ, lost = [], []
    for pid, hist in rows.items():
        c = compares[pid]
        central = next((x.get('row') for x in c.get('copies', []) if x.get('node') == 1), None)
        if c.get('match') is not True:
            differ.append(pid)
        elif money(central['amount'] if central else None) not in allowed_values(hist):
            lost.append(pid)
    check = cluster.consistency(sc.watcher)
    after = cluster.status(sc.watcher) or {}
    events = [e for e in recovery_events(cluster) if e not in events_before]
    ops = [op for w in writers for op in w.ops]
    report.raw(f'{first}+{second} run {run}', {'times': t, 'during': during, 'after': after, 'ops': ops,
                                                'events': events, 'consistency': check,
                                                'differ': {p: compares[p] for p in differ}, 'lost': {p: [compares[p], rows[p]] for p in lost}})

    if not args.keep_rows:
        with ThreadPoolExecutor(8) as pool:
            list(pool.map(lambda pid: cluster.delete_payment(pid), rows))

    # ----- R1 / R3: the writes while the node was down -----
    outage = [o for o in ops if t['kill_sent'] <= o['t'] < t.get('restore_sent', t['stopped'])]
    outage_ok = [o for o in outage if o['ok']]
    not_logged = [o for o in outage_ok if o['t'] >= t['kill_done'] and sc.target not in o['pending']]
    owed = node_of(during, sc.target).get('owed') or {}
    roles = (during.get('roles') or {}).get('stores') or {}
    if sc.target == 1:
        failover_ok = role(roles, 1, 'primary') == 2 and role(roles, 2, 'primary') == 3
        failover_text = f"store 1 → Node {role(roles, 1, 'primary')}, store 2 → Node {role(roles, 2, 'primary')}"
    else:
        store = 1 if sc.target == 2 else 2
        failover_ok = role(roles, store, 'primary') == 1 and role(roles, store, 'secondary') is None
        failover_text = f"store {store}: primary Node {role(roles, store, 'primary')}, no secondary"
    # Inserts made while the node was really down get their ID from the copy that is still up, so
    # the ID shows which node made it (≡ the node's number mod 3; Node 3's are ≡ 0).
    residues: dict[int, set[int]] = {}
    for o in outage_ok:
        if o['op'] == 'INSERT' and o['paymentId'] and o['t'] >= t['kill_done']:
            residues.setdefault(o['app'], set()).add(o['paymentId'] % 3)
    new_ids = '; '.join(f"through Node {a}'s app ≡ {', '.join(map(str, sorted(r)))} (mod 3)" for a, r in sorted(residues.items()))
    sources = sorted({o['source'] for o in outage_ok if o['source']})
    passed1 = bool(saw_down and outage_ok and len(outage_ok) == len(outage) and not not_logged
                   and (owed.get('missed') or 0) > 0 and failover_ok)
    expected1 = (f'{name} turns DOWN. Every write still succeeds: it commits on '
                 + ('its fragment (Node 2 or Node 3)' if sc.target == 1 else 'Node 1')
                 + f', and its answer lists {name} as still owed ("down"). The missed writes wait in the '
                 + ('fragments\' replication logs' if sc.target == 1 else 'Node 1\'s replication log')
                 + '. Primary roles fail over: '
                 + ('Node 2 for store 1 and Node 3 for store 2.' if sc.target == 1 else 'Node 1 stays primary, with no secondary.'))
    actual1 = (f'Kill took {kill_s:.1f} s; {"the apps reported " + name + " DOWN " + secs(t["down_seen"] - t["kill_done"]) + " later" if saw_down else name + " was NEVER reported DOWN"}. '
               f'Writes while it was down: {len(outage_ok)} of {len(outage)} succeeded '
               f'({sum(o["op"] == "UPDATE" for o in outage_ok)} updates, {sum(o["op"] == "INSERT" for o in outage_ok)} inserts), '
               f'committed on Node {", ".join(map(str, sources)) or "-"}; '
               + (f'{len(not_logged)} did NOT list {name} as owed; ' if not_logged else f'each listed {name} as owed; ')
               + f'{owed.get("missed", "?")} writes were waiting in the logs for {name}. Roles: {failover_text}.'
               + (f' New payment IDs {new_ids}.' if new_ids else '')
               + error_text(outage))
    report.add(RunResult(first, name, run, data, expected1, actual1, bool(passed1), {
        'kill_s': kill_s, 'detected_down_s': round(t['down_seen'] - t['kill_done'], 1) if saw_down else None,
        'writes_during_outage': len(outage), 'succeeded_during_outage': len(outage_ok), 'not_logged': len(not_logged),
        'owed_before_restore': owed.get('missed'), 'failover': failover_text,
    }))

    # ----- R2 / R4: coming back while the writes go on -----
    later = [o for o in ops if o['t'] >= t.get('restore_sent', t['stopped'])]
    later_ok = [o for o in later if o['ok']]
    replayed = sum(e[3] for e in events)
    roles_after = (after.get('roles') or {}).get('stores') or {}
    back_ok = all(role(roles_after, s, 'primary') == 1 and role(roles_after, s, 'secondary') == HOME_NODE[s] for s in (1, 2))
    recovery_s = round(t['up_seen'] - t['restore_done'], 1) if came_up else None
    path = ' → '.join(seen_states) or '?'
    unknown = sum(w.unknown_inserts for w in writers)
    passed2 = bool(came_up and len(later_ok) == len(later) and settled and not differ and not lost
                   and check.get('ok') is True and back_ok)
    expected2 = (f'{name} turns RECOVERING, the recovery workers replay its missed writes in log order, and it '
                 f'turns UP; the writes that keep coming meanwhile all succeed. Afterwards no log owes {name} '
                 f'anything, both copies of every test payment hold its last written value, the global check is OK, '
                 f'and the roles are back to normal (Node 1 primary, the fragments secondary).')
    actual2 = (f'MySQL started in {start_s:.1f} s; {name} went {path} '
               + (f'{recovery_s} s after that' if came_up else f'and was NOT UP after {args.up_timeout:g} s')
               + f'. Writes during the recovery: {len(later_ok)} of {len(later)} succeeded. '
               f'Recovery workers replayed {replayed} writes ({events_text(events)}). '
               + (f'Nothing left in the logs {secs(t["settled"] - t["stopped"])} after the writers stopped. ' if settled else 'Writes were STILL waiting in the logs after 60 s. ')
               + f'{len(rows)} test payments: {len(rows) - len(differ) - len(lost)} identical on both copies with their last value'
               + (f', {len(differ)} DIFFERENT' if differ else '') + (f', {len(lost)} LOST a write' if lost else '')
               + (f' ({unknown} inserts with no answer were not checked)' if unknown else '')
               + f'. {"Global check OK" if check.get("ok") else "Global check NOT OK: " + summarise_consistency(check)}. '
               f'Roles: {"back to normal" if back_ok else "NOT back to normal: " + str(roles_after)}.' + error_text(later))
    report.add(RunResult(second, name, run, data, expected2, actual2, bool(passed2), {
        'mysql_start_s': start_s, 'up_after_s': recovery_s, 'states': path, 'writes_during_recovery': len(later),
        'succeeded_during_recovery': len(later_ok), 'replayed': replayed, 'rows_checked': len(rows),
        'rows_different': len(differ), 'rows_lost_write': len(lost), 'global_check': bool(check.get('ok')),
    }))
    return {'case': f'{first}/{second}', 'run': run, 'node': name, 'outage': f'{len(outage_ok)}/{len(outage)}',
            'owed': owed.get('missed'), 'start_s': start_s, 'up_s': recovery_s, 'later': f'{len(later_ok)}/{len(later)}',
            'replayed': replayed, 'rows': f'{len(rows) - len(differ) - len(lost)}/{len(rows)}', 'passed': passed1 and passed2}


# ---------- helpers ----------

def recovery_events(cluster: Cluster) -> list[tuple]:
    """What each app's recovery worker reported: (app, time, message, replayed)."""
    out = []
    for app in NODE_IDS:
        body = cluster.status(app) or {}
        for e in (body.get('recovery') or {}).get('events', []):
            out.append((app, e.get('at'), e.get('message'), int(e.get('replayed') or 0)))
    return out


def events_text(events: list[tuple]) -> str:
    per_log: dict[str, int] = {}
    for _, _, message, replayed in events:
        log = (message or '').split(':')[0]  # "Node 2's log → Node 1"
        per_log[log] = per_log.get(log, 0) + replayed
    return ', '.join(f'{log}: {n}' for log, n in per_log.items() if n) or 'none needed'


def node_of(status: dict, node: int) -> dict:
    return next((n for n in status.get('nodes', []) if n['id'] == node), {})


def role(stores: dict, store: int, which: str):
    return (stores.get(str(store)) or stores.get(store) or {}).get(which)


def count(items: list) -> dict:
    out: dict = {}
    for item in items:
        out[item] = out.get(item, 0) + 1
    return out


def secs(value: float) -> str:
    return f'{value:.1f} s'


def error_text(ops: list[dict]) -> str:
    errors = count([o['error'] for o in ops if not o['ok']])
    return ''.join(f' FAILED {n}×: {e}.' for e, n in errors.items())


def add_timing_table(report: Report, rows: list[dict]) -> None:
    if not rows:
        return
    lines = ['## Recovery runs at a glance', '',
             '| Cases | Run | Failed node | Writes OK while down | Owed at restore | MySQL start | UP again after | '
             'Writes OK during recovery | Replayed | Rows correct | Result |', '|---|---|---|---|---|---|---|---|---|---|---|']
    for r in rows:
        lines.append(f"| {r['case']} | {r['run']} | {r['node']} | {r['outage']} | {r['owed']} | {r['start_s']:.1f} s | "
                     f"{'-' if r['up_s'] is None else str(r['up_s']) + ' s'} | {r['later']} | {r['replayed']} | {r['rows']} | "
                     f"{'Pass' if r['passed'] else '**Fail**'} |")
    report.extra = ['\n'.join(lines)]


if __name__ == '__main__':
    main()
