// Concurrency page: pick a case (C1–C3), an isolation level, a payment and the nodes, then
// POST /api/concurrency/run. The server sends each node's transaction to that node's own app and
// returns what every transaction did, in time order, plus both copies of the payment afterwards.
const els = {
  appNode: document.getElementById('app-node'),
  banner: document.getElementById('banner'),
  caseSelect: document.getElementById('concurrency-case'),
  isolation: document.getElementById('isolation-level'),
  store: document.getElementById('target-store'),
  paymentId: document.getElementById('payment-id'),
  newPayment: document.getElementById('new-payment'),
  operation: document.getElementById('write-operation'),
  nodeBoxes: [...document.querySelectorAll('input[name="nodes"]')],
  writerField: document.getElementById('writer-field'),
  writer: document.getElementById('writer-node'),
  failureField: document.getElementById('failure-field'),
  failure: document.getElementById('writer-failure'),
  hold: document.getElementById('transaction-hold'),
  planText: document.getElementById('plan-text'),
  run: document.getElementById('run-simulation'),
  reset: document.getElementById('reset-data'),
  nodeCards: document.getElementById('node-cards'),
  results: document.getElementById('results-panel'),
  verification: document.getElementById('verification-result'),
  copies: document.getElementById('db-consistency'),
  timeline: document.getElementById('timeline'),
};

let lastRun = null; // the last result, so Reset knows what the payment looked like before it

// ---------- configuration ----------

function config() {
  const nodes = els.nodeBoxes.filter((b) => b.checked).map((b) => Number(b.value));
  return {
    case: els.caseSelect.value,
    isolation: els.isolation.value,
    paymentId: Number(els.paymentId.value.trim()),
    nodes,
    writer: Number(els.writer.value) || nodes[0],
    operation: els.operation.value,
    holdMs: Math.round(Number(els.hold.value) * 1000),
    failAt: els.caseSelect.value === 'C2' && els.failure.value ? els.failure.value : null, // C2's writer only
  };
}

// Mirrors planScenario in src/ddb/concurrency.js, so the page can say what is about to happen.
function describePlan() {
  const c = config();
  const H = c.holdMs / 1000;
  const s = (x) => `${(Math.round(x * 100) / 100).toString()} s`;
  const nodes = (list) => list.map((n) => `Node ${n}`).join(', ');
  const op = c.operation === 'DELETE' ? 'deletes it' : 'adds 1.00 to its amount';
  if (c.case === 'C1') {
    return `${nodes(c.nodes)} each open a transaction and read the payment at 0 s and again at ${s(H)}.`;
  }
  if (c.case === 'C2') {
    const readers = c.nodes.filter((n) => n !== c.writer);
    const end = {
      'before-commit': `then FAILS before committing: every copy (and its log entry) is rolled back`,
      'after-source-commit': `then commits its first copy and its app "crashes" before committing the second; the recovery worker must replay it (the page waits for that)`,
    }[c.failAt] ?? 'before committing';
    return `Node ${c.writer} ${op} at ${s(0.2 * H)} and holds its transaction open until about ${s(0.8 * H)}, ${end}. ` +
      `${nodes(readers)} read the payment at 0 s (before the write), ${s(0.5 * H)} (during the hold) and ${s(1.2 * H)} (after it ends), all in one transaction.`;
  }
  return `${nodes(c.nodes)} all try at 0 s: each ${op}, holding its transaction open ${s(H / 2)} before committing.`;
}

function onConfigChange() {
  const c = config();
  els.operation.disabled = c.case === 'C1';
  els.writerField.hidden = c.case !== 'C2';
  els.failureField.hidden = c.case !== 'C2';
  // The writer must be one of the chosen nodes.
  const current = Number(els.writer.value);
  els.writer.innerHTML = c.nodes.map((n) => `<option value="${n}">Node ${n}</option>`).join('');
  if (c.nodes.includes(current)) els.writer.value = String(current);
  els.planText.textContent = c.nodes.length < 2 ? 'Choose at least 2 nodes.' : describePlan();
  els.run.disabled = c.nodes.length < 2;
}

// Use the newest payment of the chosen store (a test payment, if one was created).
async function pickPayment() {
  els.paymentId.value = '';
  els.paymentId.placeholder = 'Loading…';
  try {
    const res = await fetch(`/api/payments?store=${els.store.value}&limit=1`, { cache: 'no-store' });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    els.paymentId.value = body.rows[0]?.payment_id ?? '';
    els.paymentId.placeholder = 'e.g. 16051';
  } catch (err) {
    els.paymentId.placeholder = 'type an ID';
    showBanner(`Couldn't load a payment for store ${els.store.value}: ${err.message}`);
  }
}

// A fresh payment, so runs never change the original Sakila rows. It is added through the normal
// write path, so both copies get it.
async function newTestPayment() {
  els.newPayment.disabled = true;
  try {
    const res = await fetch('/api/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ store_id: Number(els.store.value), customer_id: 1, amount: '10.00' }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    els.paymentId.value = body.paymentId;
    showBanner(`Created test payment ${body.paymentId} in store ${body.storeId} (amount 10.00), committed on Node ${body.committed.join(' + Node ')}.`, 'ok');
  } catch (err) {
    showBanner(`Couldn't create a test payment: ${err.message}`);
  } finally {
    els.newPayment.disabled = false;
  }
}

// ---------- run and reset ----------

async function runSimulation() {
  const c = config();
  if (!Number.isInteger(c.paymentId) || c.paymentId < 1) return showBanner('Enter a payment ID, or click "New test payment".');
  // A simulated crash also waits for the recovery worker (the grace period, then a replay).
  const seconds = Math.ceil((c.holdMs * 2.2) / 1000) + (c.failAt === 'after-source-commit' ? 8 : 0);
  setBusy(true, `Running ${c.case} under ${c.isolation}… (about ${seconds} s)`);
  try {
    const res = await fetch('/api/concurrency/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(c),
    });
    const result = await res.json().catch(() => ({}));
    if (result.app?.name) els.appNode.textContent = `App on ${result.app.name}`;
    if (!res.ok) return showBanner(result.error || `HTTP ${res.status}`);
    lastRun = result;
    els.reset.disabled = false;
    showBanner(null);
    render(result);
  } catch (err) {
    showBanner(`Lost contact with this app (${err.message}).`);
  } finally {
    setBusy(false);
  }
}

// Puts the payment back as it was before the last run, through the normal write path (so both
// copies change and the replication log records it). A deleted payment is added again, with a new ID.
async function resetTestData() {
  if (!lastRun) return;
  const before = lastRun.payment.before;
  setBusy(true, 'Resetting…');
  try {
    const exists = await fetch(`/api/payments/${before.payment_id}`, { cache: 'no-store' }).then((r) => r.ok);
    const res = exists
      ? await fetch(`/api/payments/${before.payment_id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ amount: Number(before.amount).toFixed(2), customer_id: before.customer_id, payment_date: before.payment_date }),
        })
      : await fetch('/api/payments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ store_id: before.store_id, customer_id: before.customer_id, amount: Number(before.amount).toFixed(2), payment_date: before.payment_date }),
        });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    els.paymentId.value = body.paymentId;
    showBanner(exists
      ? `Payment ${body.paymentId} is back to amount ${Number(before.amount).toFixed(2)} on Node ${body.committed.join(' + Node ')}.`
      : `Payment ${before.payment_id} was deleted, so it was added again as payment ${body.paymentId}.`, 'ok');
    els.reset.disabled = true;
    lastRun = null;
  } catch (err) {
    showBanner(`Reset failed: ${err.message}`);
  } finally {
    setBusy(false);
  }
}

// ---------- rendering ----------

function render(r) {
  els.nodeCards.innerHTML = r.transactions.map(transactionCard).join('');
  els.nodeCards.hidden = false;
  els.verification.innerHTML = verificationHtml(r);
  els.copies.innerHTML = copiesHtml(r);
  els.timeline.innerHTML = timelineRows(r);
  els.results.hidden = false;
}

function transactionCard(t) {
  const status = t.status === 'COMMITTED'
    ? '<span class="badge badge-up"><span class="dot"></span>Committed</span>'
    : t.status === 'ROLLED BACK'
      ? '<span class="badge badge-recovering"><span class="dot"></span>Rolled back</span>'
      : `<span class="badge badge-down"><span class="dot"></span>${esc(t.error && /not found/i.test(t.error) ? 'Nothing to do' : 'Failed')}</span>`;
  const rows = [['Ran on', esc(t.ranOn ?? '—')]];
  const nodes = (ids) => ids.map((n) => `Node ${esc(n)}`).join(' + ');
  if (t.role === 'reader') {
    if (t.copy) rows.push(['Read from', `Node ${esc(t.copy)}'s copy`]);
    if (t.reads?.length) {
      rows.push(['Values read', t.reads.map((x) => `${money(x.amount)} <span class="muted">at ${secs(x.at)}${x.waitedMs >= 50 ? `, waited ${x.waitedMs} ms` : ''}</span>`).join('<br>')]);
    }
  } else if (t.status === 'ROLLED BACK' && t.write) {
    // T1: wrote every copy, then failed before committing.
    rows.push(['Wrote, then failed', t.op === 'DELETE' ? 'a DELETE' : `amount ${money(t.write.attempted?.amount)} (never committed)`]);
    rows.push(['Rolled back on', `${nodes(t.write.rolledBack)}, log entry included`]);
    rows.push(['Waited for lock', t.write.waitedMs >= 50 ? `${t.write.waitedMs} ms` : 'no']);
    rows.push(['Rolled back at', secs(t.write.rolledBackAt)]);
  } else if (t.write) {
    rows.push(['Committed on', nodes(t.write.committed)]);
    if (t.write.simulatedFailure === 'after-source-commit') rows.push(['Then', 'its app "crashed" before the second commit']);
    if (t.write.pending.length) rows.push(['Still owed to', t.write.pending.map((p) => `Node ${esc(p.node)} (${esc(p.why)})`).join(', ')]);
    rows.push(['Result', t.op === 'DELETE' ? 'deleted' : `amount ${money(t.write.amountAfter)}`]);
    rows.push(['Waited for lock', t.write.waitedMs >= 50 ? `${t.write.waitedMs} ms` : 'no']);
    rows.push(['Committed at', secs(t.write.commitAt)]);
  }
  if (t.error) rows.push(['Error', esc(t.error)]);
  return `
    <article class="node-card">
      <header class="node-head">
        <h3>Node ${esc(t.asNode)} <span class="tag">${t.role === 'reader' ? 'Reader' : `Writer · ${esc(t.op)}`}</span></h3>
        ${status}
      </header>
      <div class="card-content">
        ${rows.map(([label, value]) => `<div class="card-row"><span class="label">${label}</span><span class="value">${value}</span></div>`).join('')}
      </div>
    </article>`;
}

function verificationHtml(r) {
  const badge = r.passed ? '<span class="pass-badge">PASS</span>' : '<span class="fail-badge">FAIL</span>';
  const icon = { ok: '✓', warn: '!', info: '•' };
  const failure = { 'before-commit': ' · writer fails before commit', 'after-source-commit': ' · writer\'s app crashes' }[r.failAt] ?? '';
  return `
    <div><span class="label">Result</span><span class="value">${badge}</span></div>
    <div><span class="label">Case</span><span class="value">${esc(r.case)}${esc(failure)} · ${esc(r.isolationLevel)} · payment ${esc(r.payment.paymentId)} (store ${esc(r.payment.storeId)})</span></div>
    <div><span class="label">Expected</span><span class="value">${esc(r.expected)}</span></div>
    <ul class="notes">${r.notes.map((n) => `<li class="note-${n.kind}"><span aria-hidden="true">${icon[n.kind]}</span> ${esc(n.text)}</li>`).join('')}</ul>`;
}

function copiesHtml(r) {
  const a = r.after;
  const match = a.match === true
    ? '<span class="pass-badge">Copies match</span>'
    : a.match === false ? '<span class="fail-badge">Copies differ</span>' : '<span class="fail-badge">Not compared</span>';
  const copyLine = (c) => (!c.reachable ? 'unreachable' : c.row ? `amount ${money(c.row.amount)}` : 'no row');
  const shown = a.copies.filter((c) => (a.expectedNodes ?? []).includes(c.node) || c.row);
  const lines = shown.map((c) => `<div><span class="label">Node ${c.node}</span><span class="value">${copyLine(c)}</span></div>`);
  const owes = (pending) => (pending.length
    ? pending.map((p) => `Node ${p.forNode} (${p.op}${p.lastError ? `, ${p.lastError}` : ', no error recorded'})`).join(', ')
    : 'none');
  // After a simulated crash: how the copies looked right after it, and how long the replay took.
  let crash = '';
  if (r.crash) {
    const at = r.crash.atCrash;
    const then = at.copies.filter((c) => (at.expectedNodes ?? []).includes(c.node)).map((c) => `Node ${c.node} ${copyLine(c)}`).join(' · ');
    const replay = r.crash.matchedAfterMs == null ? '<span class="fail-badge">not replayed yet</span>' : `${secs(r.crash.matchedAfterMs)} after the source commit`;
    crash = `
      <div><span class="label">Right after the crash</span><span class="value">${esc(then)}; log owed ${esc(owes(at.pending))}</span></div>
      <div><span class="label">Copies matched again</span><span class="value">${replay}</span></div>`;
  }
  return `
    <div><span class="label">Before</span><span class="value">amount ${money(r.payment.before.amount)}</span></div>
    ${crash}
    ${lines.join('')}
    <div><span class="label">Check</span><span class="value">${match}</span></div>
    <div><span class="label">Log still owes</span><span class="value">${esc(owes(a.pending))}</span></div>`;
}

// Every step of every transaction, in time order.
function timelineRows(r) {
  const steps = r.transactions.flatMap((t) =>
    t.events.map((e) => ({ ...e, who: `Node ${t.asNode} · ${t.role === 'reader' ? 'reader' : `writer (${t.op})`}` })),
  );
  steps.sort((x, y) => x.at - y.at);
  if (steps.length === 0) return '<tr><td class="empty" colspan="4">No steps recorded.</td></tr>';
  return steps.map((s) => `<tr>
      <td class="num">${secs(s.at)}</td>
      <td>${esc(s.who)}</td>
      <td>Node ${esc(s.node)}</td>
      <td class="step-text">${esc(s.text)}</td>
    </tr>`).join('');
}

// ---------- helpers ----------

function setBusy(busy, text) {
  els.run.disabled = busy;
  els.newPayment.disabled = busy;
  if (busy) {
    els.reset.disabled = true;
    showBanner(text, 'info');
  } else {
    els.reset.disabled = !lastRun;
    onConfigChange();
  }
}

function showBanner(message, kind = 'error') {
  els.banner.hidden = !message;
  els.banner.textContent = message ?? '';
  els.banner.classList.toggle('banner-success', kind === 'ok');
  els.banner.classList.toggle('banner-info', kind === 'info');
}

const money = (v) => (v === null || v === undefined ? 'no row' : Number(v).toFixed(2));
const secs = (ms) => (ms === null || ms === undefined ? '—' : `${(ms / 1000).toFixed(2)} s`);

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

async function init() {
  try {
    const res = await fetch('/api/whoami', { cache: 'no-store' });
    const me = await res.json();
    els.appNode.textContent = `App on ${me.name}`;
  } catch {
    els.appNode.textContent = 'App not reachable';
  }
  for (const el of [els.caseSelect, els.operation, els.writer, els.failure, els.hold, ...els.nodeBoxes]) {
    el.addEventListener('change', onConfigChange);
  }
  els.hold.addEventListener('input', onConfigChange);
  els.store.addEventListener('change', pickPayment);
  els.newPayment.addEventListener('click', newTestPayment);
  els.run.addEventListener('click', runSimulation);
  els.reset.addEventListener('click', resetTestData);
  onConfigChange();
  await pickPayment();
}

init();
