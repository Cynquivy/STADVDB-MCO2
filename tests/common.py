"""Shared helpers for the test scripts (concurrency_cases.py, recovery_cases.py and failure_cases.py).

The scripts only use Python's standard library (Python 3.9 or newer), so nothing needs to be
installed. They talk to the three web apps over HTTP, the same way the pages do. They never
connect to MySQL themselves, so every test goes through the distributed layer (src/ddb/) and
exercises it end to end.
"""
from __future__ import annotations

import argparse
import csv
import getpass
import http.client as http_client
import json
import math
import os
import subprocess
import sys
import threading
import time
import urllib.parse
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

# Arrows and other symbols in the output must not crash a Windows console or a pipe.
for stream in (sys.stdout, sys.stderr):
    if hasattr(stream, 'reconfigure'):
        stream.reconfigure(encoding='utf-8', errors='replace')

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
RESULTS_DIR = HERE / 'results'

NODE_IDS = (1, 2, 3)
CLOUD_URLS = {
    1: 'http://103.231.240.136:10244',
    2: 'http://103.231.240.136:10245',
    3: 'http://103.231.240.136:10246',
}
LEVELS = ['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']
SHORT_LEVEL = {'READ UNCOMMITTED': 'RU', 'READ COMMITTED': 'RC', 'REPEATABLE READ': 'RR', 'SERIALIZABLE': 'SER'}
HOME_NODE = {1: 2, 2: 3}  # store -> its fragment node (CLAUDE.md §3)


# ---------- HTTP ----------

@dataclass
class Response:
    status: int | None  # None: no HTTP answer at all (timeout, connection refused or reset)
    body: dict
    ms: float  # round trip, as the client saw it

    @property
    def ok(self) -> bool:
        return self.status is not None and 200 <= self.status < 300

    @property
    def error(self) -> str | None:
        return self.body.get('error')

    def describe(self) -> str:
        if self.ok:
            return f'HTTP {self.status}'
        return f'HTTP {self.status}: {self.error}' if self.status else str(self.error)


# Each thread keeps one open (keep-alive) connection per app and reuses it. Opening a new TCP
# connection for every request would use up the laptop's local ports within a minute at the load
# the tests create (Windows keeps each closed port blocked for up to 2 minutes).
_connections = threading.local()
IDLE_LIMIT_S = 3.0  # the apps (Node.js) close a connection that has been idle for 5 s


def _connection(scheme: str, host: str, timeout: float) -> tuple[http_client.HTTPConnection, bool]:
    """This thread's connection to `host`, and whether it is a reused one."""
    pool = getattr(_connections, 'pool', None)
    if pool is None:
        pool = _connections.pool = {}
    entry = pool.get(host)
    if entry and time.monotonic() - entry[1] < IDLE_LIMIT_S:
        conn = entry[0]
        conn.timeout = timeout
        if conn.sock:
            conn.sock.settimeout(timeout)
        return conn, True
    if entry:
        entry[0].close()  # idle too long: the app may be closing it right now
    cls = http_client.HTTPSConnection if scheme == 'https' else http_client.HTTPConnection
    conn = cls(host, timeout=timeout)
    pool[host] = [conn, time.monotonic()]
    return conn, False


def _drop(host: str) -> None:
    entry = getattr(_connections, 'pool', {}).pop(host, None)
    if entry:
        entry[0].close()


def http(method: str, url: str, body: dict | None = None, headers: dict | None = None, timeout: float = 60.0) -> Response:
    parts = urllib.parse.urlsplit(url)
    path = (parts.path or '/') + (f'?{parts.query}' if parts.query else '')
    data = None
    sent_headers = {'Accept': 'application/json'}
    if body is not None:
        data = json.dumps(body).encode('utf-8')
        sent_headers['Content-Type'] = 'application/json'
    sent_headers.update(headers or {})
    started = time.perf_counter()
    for attempt in (1, 2):
        conn, reused = _connection(parts.scheme, parts.netloc, timeout)
        try:
            conn.request(method, path, body=data, headers=sent_headers)
            answer = conn.getresponse()
            status, raw = answer.status, answer.read()
            if answer.will_close:
                _drop(parts.netloc)
            else:
                _connections.pool[parts.netloc][1] = time.monotonic()
            break
        except (OSError, http_client.HTTPException) as err:
            _drop(parts.netloc)
            # A reused connection that the app closed just before we sent: the request never reached
            # the app, so a GET can safely be sent again. Writes are never re-sent: their outcome is
            # reported as unknown (status None) instead, and the checks allow for that.
            stale = isinstance(err, (http_client.RemoteDisconnected, ConnectionResetError, BrokenPipeError))
            if attempt == 1 and reused and stale and method == 'GET':
                continue
            return Response(None, {'error': f'no answer ({type(err).__name__}: {err})'}, elapsed_ms(started))
    try:
        parsed = json.loads(raw.decode('utf-8')) if raw else {}
    except ValueError:
        parsed = {'error': raw[:200].decode('utf-8', 'replace')}
    return Response(status, parsed if isinstance(parsed, dict) else {'data': parsed}, elapsed_ms(started))


def elapsed_ms(started: float) -> float:
    return round((time.perf_counter() - started) * 1000, 1)


def wait_until(check, timeout: float, interval: float = 0.25) -> bool:
    """Calls check() until it returns something truthy or the timeout passes."""
    deadline = time.monotonic() + timeout
    while True:
        try:
            if check():
                return True
        except Exception:  # a failed poll just counts as "not yet"
            pass
        if time.monotonic() >= deadline:
            return False
        time.sleep(interval)


# ---------- the three apps ----------

class Cluster:
    """The three web apps: one per node. Node n's app runs on node n's VM."""

    def __init__(self, urls: dict[int, str], admin_token: str | None = None,
                 kill_cmd: str | None = None, restore_cmd: str | None = None):
        self.urls = urls
        self.admin_token = admin_token
        self.kill_cmd = kill_cmd
        self.restore_cmd = restore_cmd

    @property
    def is_cloud(self) -> bool:
        return self.urls == CLOUD_URLS

    def describe(self) -> str:
        where = 'the CCS Cloud' if self.is_cloud else 'a test cluster'
        return f'{where} ({", ".join(self.urls[n] for n in NODE_IDS)})'

    # --- plain calls ---

    def call(self, node: int, method: str, path: str, body: dict | None = None,
             timeout: float = 60.0, headers: dict | None = None) -> Response:
        return http(method, self.urls[node] + path, body, headers, timeout)

    def get(self, node: int, path: str, timeout: float = 30.0) -> Response:
        return self.call(node, 'GET', path, timeout=timeout)

    def post(self, node: int, path: str, body: dict, timeout: float = 60.0) -> Response:
        return self.call(node, 'POST', path, body, timeout)

    def patch(self, node: int, path: str, body: dict, timeout: float = 60.0) -> Response:
        return self.call(node, 'PATCH', path, body, timeout)

    def delete(self, node: int, path: str, timeout: float = 60.0) -> Response:
        return self.call(node, 'DELETE', path, timeout=timeout)

    # --- what the apps report ---

    def status(self, via: int) -> dict | None:
        """GET /api/status on one app: its view of every node (refreshed every 2 s)."""
        r = self.get(via, '/api/status', timeout=10)
        return r.body if r.ok else None

    def node_status(self, via: int) -> dict[int, str]:
        body = self.status(via)
        return {n['id']: n['status'] for n in body['nodes']} if body else {}

    def owed(self, via: int, node: int) -> dict:
        """Writes waiting in the replication logs for `node` ({pending, missed})."""
        body = self.status(via)
        if not body:
            return {'pending': None, 'missed': None}
        return next(n.get('owed') or {} for n in body['nodes'] if n['id'] == node)

    def consistency(self, via: int = 1) -> dict:
        """GET /api/consistency: Node 1 vs Node 2 + Node 3, per store (rows, total, checksum)."""
        r = self.get(via, '/api/consistency', timeout=30)
        return r.body if r.ok else {'ok': False, 'error': r.describe()}

    def compare(self, payment_id: int, via: int = 1) -> dict:
        """GET /api/consistency/:id: every copy of one payment, side by side."""
        r = self.get(via, f'/api/consistency/{payment_id}', timeout=30)
        return r.body if r.ok else {'match': None, 'copies': [], 'error': r.describe()}

    # --- test data ---

    def create_payment(self, store: int, amount: str = '10.00', customer: int = 1, via: int = 1) -> int:
        r = self.post(via, '/api/payments', {'store_id': store, 'customer_id': customer, 'amount': amount})
        if not r.ok:
            raise RuntimeError(f'Could not create a test payment in store {store}: {r.describe()}')
        return int(r.body['paymentId'])

    def delete_payment(self, payment_id: int, via: int = 1) -> Response:
        return self.delete(via, f'/api/payments/{payment_id}')

    # --- is everything healthy? ---

    def health_problems(self) -> list[str]:
        """Empty when every app answers, sees every node UP, no log owes anything, and copies match."""
        problems = []
        for app in NODE_IDS:
            body = self.status(app)
            if not body:
                problems.append(f"Node {app}'s app does not answer at {self.urls[app]}")
                continue
            if body.get('app', {}).get('nodeId') != app:
                problems.append(f'{self.urls[app]} is not Node {app}\'s app (it says NODE_ID={body.get("app", {}).get("nodeId")})')
            for n in body['nodes']:
                if n['status'] != 'UP':
                    problems.append(f"Node {n['id']} is {n['status']} (as seen by Node {app}'s app)")
                elif (n.get('owed') or {}).get('pending'):
                    problems.append(f"{n['owed']['pending']} write(s) still waiting in the logs for Node {n['id']}")
        if not problems:
            check = self.consistency(1)
            if not check.get('ok'):
                problems.append(f'The consistency check is not OK: {summarise_consistency(check)}')
        return sorted(set(problems))

    def wait_healthy(self, timeout: float = 60.0) -> list[str]:
        """Waits up to `timeout` seconds for health_problems() to be empty; returns what is left."""
        problems: list[str] = []

        def healthy():
            nonlocal problems
            problems = self.health_problems()
            return not problems

        wait_until(healthy, timeout, interval=1.0)
        return problems

    # --- failure injection (CLAUDE.md §5.7) ---

    def check_admin(self, via: int) -> str | None:
        """None if the admin token works. Node 0 doesn't exist: a good token gets a harmless 404."""
        if self.kill_cmd:
            return None
        if not self.admin_token:
            return 'No admin token. Set MCO2_ADMIN_TOKEN, or ADMIN_TOKEN in the repo\'s .env.'
        r = self.call(via, 'POST', '/api/admin/nodes/0/mysql/check', headers={'X-Admin-Token': self.admin_token}, timeout=15)
        return None if r.status == 404 else r.describe()

    def set_mysql(self, node: int, action: str, via: int) -> tuple[bool, float, str]:
        """Stops ('stop') or starts ('start') MySQL on `node`. Returns (ok, seconds, message).

        On the VMs this is the status page's Kill / Restore: POST /api/admin/nodes/:id/mysql/stop|start
        on any app, which runs `systemctl stop|start mysql` on that node. On a test cluster without
        systemctl, --kill-cmd / --restore-cmd give a command to run instead.
        """
        started = time.perf_counter()
        template = self.kill_cmd if action == 'stop' else self.restore_cmd
        if template:
            done = subprocess.run(template.format(node=node), shell=True, capture_output=True, text=True, timeout=90)
            message = (done.stdout or done.stderr).strip().splitlines()[-1:] or ['']
            return done.returncode == 0, round(time.perf_counter() - started, 2), message[0]
        r = self.call(via, 'POST', f'/api/admin/nodes/{node}/mysql/{action}',
                      headers={'X-Admin-Token': self.admin_token or ''}, timeout=60)
        message = f"MySQL is {r.body.get('mysql')}" if r.ok else r.describe()
        return r.ok, round(time.perf_counter() - started, 2), message


def summarise_consistency(check: dict) -> str:
    if check.get('error'):
        return check['error']
    parts = []
    for s in check.get('stores', []):
        central, fragment = s.get('central') or {}, s.get('fragment') or {}
        parts.append(
            f"store {s['store']}: Node 1 {central.get('rows', '?')} rows / {central.get('total', '?')}, "
            f"Node {s['homeNode']} {fragment.get('rows', '?')} rows / {fragment.get('total', '?')}"
            f" ({'match' if s.get('match') else 'DIFFERENT'})"
        )
    if check.get('misplaced'):
        parts.append(f"{len(check['misplaced'])} row(s) on the wrong fragment")
    if check.get('complete') is False:
        parts.append('not every node could be checked')
    return '; '.join(parts) or 'no answer'


def money(value) -> str:
    return 'no row' if value is None else f'{float(value):.2f}'


def percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return ordered[max(0, math.ceil(p / 100 * len(ordered)) - 1)]


def q(value: str) -> str:
    return urllib.parse.quote(value)


# ---------- command line ----------

def base_parser(description: str) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=description, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--urls', default=','.join(CLOUD_URLS[n] for n in NODE_IDS),
                        help='the three apps, Node 1 first, comma-separated (default: the CCS Cloud)')
    parser.add_argument('--runs', type=int, default=3, help='runs per test case (default 3, the spec minimum)')
    parser.add_argument('--yes', action='store_true', help="don't ask before changing data")
    parser.add_argument('--keep-rows', action='store_true', help="don't delete the test payments afterwards")
    return parser


def parse_urls(text: str) -> dict[int, str]:
    urls = [u.strip().rstrip('/') for u in text.split(',') if u.strip()]
    if len(urls) != 3:
        sys.exit('--urls needs exactly three URLs: Node 1, Node 2, Node 3')
    return dict(zip(NODE_IDS, urls))


def read_env_value(path: Path, key: str) -> str | None:
    """Reads KEY=value from a .env file (the repo's .env is git-ignored, like every secret)."""
    if not path.exists():
        return None
    for line in path.read_text(encoding='utf-8', errors='replace').splitlines():
        name, sep, value = line.partition('=')
        if sep and name.strip() == key:
            value = value.strip()
            if value[:1] in ('"', "'"):
                return value[1:value.find(value[0], 1)] or None
            return value.split(' #')[0].strip() or None
    return None


def admin_token() -> str | None:
    token = os.environ.get('MCO2_ADMIN_TOKEN') or read_env_value(REPO / '.env', 'ADMIN_TOKEN')
    if not token and sys.stdin.isatty():
        token = getpass.getpass('ADMIN_TOKEN (the same value as in /opt/mco2/.env on the VMs): ').strip()
    return token or None


def confirm(args, lines: list[str]) -> None:
    print('\n'.join(lines))
    if args.yes:
        return
    if not sys.stdin.isatty():
        sys.exit('Add --yes to run without asking.')
    if input('Continue? [y/N] ').strip().lower() not in ('y', 'yes'):
        sys.exit('Cancelled.')


def require_healthy(cluster: Cluster, timeout: float = 60.0) -> None:
    print('Checking that every node is UP and the copies match...', flush=True)
    problems = cluster.wait_healthy(timeout)
    if problems:
        sys.exit('Not starting, because the cluster is not healthy:\n  - ' + '\n  - '.join(problems)
                 + '\nFix this first (e.g. Restore a node on the status page), then run the script again.')


# ---------- results: test-script format (STSWENG) ----------

@dataclass
class TestCase:
    id: str
    title: str
    spec: str  # the spec's own wording of the case
    preconditions: list[str]
    steps: list[str]


@dataclass
class RunResult:
    case: str
    variant: str  # e.g. the isolation level
    run: int
    data: str  # test data
    expected: str
    actual: str
    passed: bool
    metrics: dict = field(default_factory=dict)


class Report:
    """Writes tests/results/<date>_<kind>/:
         summary.md     one table per test case: run, test data, expected, actual, pass/fail
         runs.csv       one line per run with the measurements, for the report's tables
         responses.raw  every API answer the checks used (git-ignored, for debugging)
    Both files are rewritten after every run, so an interrupted session keeps what it did."""

    def __init__(self, kind: str, title: str, settings: list[str]):
        self.started = datetime.now()
        self.folder = RESULTS_DIR / f"{self.started.strftime('%Y-%m-%d_%H%M%S')}_{kind}"
        self.folder.mkdir(parents=True, exist_ok=True)
        self.title = title
        self.settings = settings
        self.cases: dict[str, TestCase] = {}
        self.runs: list[RunResult] = []
        self.extra: list[str] = []
        self._raw = open(self.folder / 'responses.raw', 'a', encoding='utf-8')
        self._lock = threading.Lock()

    def case(self, tc: TestCase) -> None:
        self.cases[tc.id] = tc

    def raw(self, label: str, data) -> None:
        with self._lock:
            self._raw.write(json.dumps({'at': datetime.now().isoformat(timespec='milliseconds'), 'label': label, 'data': data}, default=str) + '\n')
            self._raw.flush()

    def add(self, result: RunResult) -> None:
        self.runs.append(result)
        mark = 'PASS' if result.passed else 'FAIL'
        print(f'  {mark}  {result.case} {result.variant} run {result.run}: {result.actual}', flush=True)
        self.write()

    def write(self) -> None:
        self._write_markdown()
        self._write_csv()

    def close(self) -> None:
        self.write()
        self._raw.close()
        passed = sum(r.passed for r in self.runs)
        print(f'\n{passed}/{len(self.runs)} runs passed. Results: {self.folder}', flush=True)

    def _write_markdown(self) -> None:
        passed = sum(r.passed for r in self.runs)
        out = [f'# {self.title}', '']
        out.append(f"- **Date:** {self.started.strftime('%Y-%m-%d %H:%M')} to {datetime.now().strftime('%H:%M')}")
        out += [f'- {line}' for line in self.settings]
        out.append(f'- **Result:** {passed} of {len(self.runs)} runs passed')
        out += ['', '## Summary', '', '| Test case | Variant | Runs | Passed |', '|---|---|---|---|']
        groups: dict[tuple[str, str], list[RunResult]] = {}
        for r in self.runs:
            groups.setdefault((r.case, r.variant), []).append(r)
        for (case, variant), runs in groups.items():
            out.append(f'| {case} | {variant} | {len(runs)} | {sum(r.passed for r in runs)} |')
        for section in self.extra:
            out += ['', section]
        for tc in self.cases.values():
            runs = [r for r in self.runs if r.case == tc.id]
            if not runs:
                continue
            out += ['', f'## {tc.id}: {tc.title}', '', f'**Spec:** {tc.spec}', '', '**Pre-conditions:**', '']
            out += [f'- {p}' for p in tc.preconditions]
            out += ['', '**Test steps:**', '']
            out += [f'{i}. {s}' for i, s in enumerate(tc.steps, 1)]
            out += ['', '| Run | Variant | Test data | Expected result | Actual result | Status |', '|---|---|---|---|---|---|']
            for r in runs:
                out.append(f'| {r.run} | {cell(r.variant)} | {cell(r.data)} | {cell(r.expected)} | {cell(r.actual)} | {"Pass" if r.passed else "**Fail**"} |')
        (self.folder / 'summary.md').write_text('\n'.join(out) + '\n', encoding='utf-8')

    def _write_csv(self) -> None:
        keys: list[str] = []
        for r in self.runs:
            keys += [k for k in r.metrics if k not in keys]
        with open(self.folder / 'runs.csv', 'w', newline='', encoding='utf-8') as f:
            writer = csv.writer(f)
            writer.writerow(['case', 'variant', 'run', 'status', 'test_data', 'expected', 'actual', *keys])
            for r in self.runs:
                writer.writerow([r.case, r.variant, r.run, 'Pass' if r.passed else 'Fail', r.data, r.expected, r.actual,
                                 *[json.dumps(r.metrics[k]) if isinstance(r.metrics.get(k), (list, dict)) else r.metrics.get(k, '') for k in keys]])


def cell(text: str) -> str:
    """Markdown table cells can't hold pipes or line breaks."""
    return str(text).replace('|', '\\|').replace('\n', '<br>')
