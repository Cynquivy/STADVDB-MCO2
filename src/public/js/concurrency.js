// Concurrency Simulation page: configuration, execution, and results display.
const els = {
  appNode: document.getElementById('app-node'),
  banner: document.getElementById('banner'),
  form: document.getElementById('config-form'),
  caseSelect: document.getElementById('concurrency-case'),
  isolationSelect: document.getElementById('isolation-level'),
  storeSelect: document.getElementById('target-store'),
  paymentIdInput: document.getElementById('payment-id'),
  operationSelect: document.getElementById('write-operation'),
  holdDurationInput: document.getElementById('transaction-hold'),
  runBtn: document.getElementById('run-simulation'),
  resetBtn: document.getElementById('reset-data'),
  nodeCards: document.getElementById('node-cards'),
  resultsPanel: document.getElementById('results-panel'),
};

// State
let currentConfig = null;
let testPaymentId = null;

// Initialize
async function init() {
  await fetchAppNode();
  setupEventListeners();
}

async function fetchAppNode() {
  try {
    const res = await fetch('/api/whoami', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      els.appNode.textContent = `App on ${data.name}`;
    }
  } catch (err) {
    els.appNode.textContent = 'App not reachable';
  }
}

function setupEventListeners() {
  els.caseSelect.addEventListener('change', onCaseChange);
  els.storeSelect.addEventListener('change', onStoreChange);
  els.runBtn.addEventListener('click', runSimulation);
  els.resetBtn.addEventListener('click', resetTestData);
}

function onCaseChange() {
  const caseType = els.caseSelect.value;
  if (!caseType) {
    els.operationSelect.disabled = true;
    els.operationSelect.value = '';
    return;
  }

  if (caseType === 'READ-READ') {
    els.operationSelect.disabled = true;
    els.operationSelect.value = '';
  } else {
    els.operationSelect.disabled = false;
    els.operationSelect.value = caseType === 'WRITE-READ' ? 'UPDATE' : 'UPDATE';
  }
}

function onStoreChange() {
  const store = els.storeSelect.value;
  if (!store) {
    testPaymentId = null;
    els.paymentIdInput.value = '';
  } else {
    // Generate a test payment ID based on store
    // Store 1: use ID 1, Store 2: use ID 2 (or query to get a real one)
    testPaymentId = Number(store);
    els.paymentIdInput.value = String(testPaymentId);
  }
}

function showBanner(message, isError = true) {
  els.banner.textContent = message;
  els.banner.className = isError ? 'banner' : 'banner banner-success';
  els.banner.hidden = false;
}

function hideBanner() {
  els.banner.hidden = true;
}

async function validateConfig() {
  const caseType = els.caseSelect.value;
  const isolation = els.isolationSelect.value;
  const store = els.storeSelect.value;
  const paymentId = els.paymentIdInput.value;

  if (!caseType || !isolation || !store || !paymentId) {
    showBanner('Please select all required fields.');
    return null;
  }

  const nodeCheckboxes = document.querySelectorAll('input[name="nodes"]:checked');
  if (nodeCheckboxes.length < 2) {
    showBanner('Select at least 2 participating nodes.');
    return null;
  }

  const participatingNodes = Array.from(nodeCheckboxes).map((cb) => Number(cb.value));

  return {
    case: caseType,
    isolationLevel: isolation,
    store: Number(store),
    paymentId: Number(paymentId),
    operation: els.operationSelect.value || null,
    nodes: participatingNodes,
    holdDuration: Number(els.holdDurationInput.value) || 5,
  };
}

async function runSimulation() {
  hideBanner();
  const config = await validateConfig();
  if (!config) return;

  currentConfig = config;
  els.runBtn.disabled = true;
  els.resetBtn.disabled = true;

  try {
    showBanner('Running simulation...', false);

    const response = await fetch('/api/concurrency/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
      cache: 'no-store',
    });

    const result = await response.json();

    if (!response.ok) {
      showBanner(`Simulation failed: ${result.error || 'Unknown error'}`, true);
      return;
    }

    hideBanner();
    displayResults(result);
  } catch (err) {
    showBanner(`Network error: ${err.message}`, true);
  } finally {
    els.runBtn.disabled = false;
    els.resetBtn.disabled = false;
  }
}

async function resetTestData() {
  if (!currentConfig) {
    showBanner('No simulation has been run yet.', true);
    return;
  }

  const confirmed = window.confirm(
    `Reset test payment ${currentConfig.paymentId} on Store ${currentConfig.store}? ` +
      'This will restore it to its initial state.',
  );
  if (!confirmed) return;

  els.runBtn.disabled = true;
  els.resetBtn.disabled = true;

  try {
    showBanner('Resetting test data...', false);

    const response = await fetch('/api/concurrency/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        paymentId: currentConfig.paymentId,
        store: currentConfig.store,
      }),
      cache: 'no-store',
    });

    const result = await response.json();

    if (!response.ok) {
      showBanner(`Reset failed: ${result.error || 'Unknown error'}`, true);
      return;
    }

    showBanner(`Test data reset for payment ${currentConfig.paymentId}`, false);
  } catch (err) {
    showBanner(`Network error: ${err.message}`, true);
  } finally {
    els.runBtn.disabled = false;
    els.resetBtn.disabled = false;
  }
}

function displayResults(result) {
  if (!result) return;

  // Display node cards
  displayNodeCards(result);

  // Display results
  displayTransactionSummary(result);
  displayObservedValues(result);
  displayExecutionTiming(result);
  displayDatabaseConsistency(result);
  displayReplicationStatus(result);
  displayVerification(result);

  els.nodeCards.hidden = false;
  els.resultsPanel.hidden = false;
}

function displayNodeCards(result) {
  if (!result.nodes) return;

  const nodeMap = {
    1: { el: 'node-1-card', prefix: 'n1' },
    2: { el: 'node-2-card', prefix: 'n2' },
    3: { el: 'node-3-card', prefix: 'n3' },
  };

  for (const [nodeId, info] of Object.entries(result.nodes)) {
    const mapping = nodeMap[nodeId];
    if (!mapping) continue;

    const card = document.getElementById(mapping.el);
    if (!card) continue;

    const transaction = info.transaction || {};
    const status = transaction.status || 'NOT PARTICIPATING';

    document.getElementById(`${mapping.prefix}-availability`).textContent =
      info.available ? 'Available' : 'Down';
    document.getElementById(`${mapping.prefix}-transaction`).textContent =
      currentConfig.nodes.includes(Number(nodeId)) ? `Transaction ${transaction.id || '--'}` : 'Not participating';
    document.getElementById(`${mapping.prefix}-operation`).textContent =
      transaction.operation || '--';
    document.getElementById(`${mapping.prefix}-isolation`).textContent =
      currentConfig.isolationLevel || '--';
    document.getElementById(`${mapping.prefix}-status`).textContent =
      status;
    document.getElementById(`${mapping.prefix}-accessed`).textContent =
      `Node ${nodeId}` || '--';
  }
}

function displayTransactionSummary(result) {
  const summary = result.summary || {};
  const html = `
    <div>
      <span class="label">Case:</span>
      <span class="value">${esc(currentConfig.case)}</span>
    </div>
    <div>
      <span class="label">Payment ID:</span>
      <span class="value">${esc(String(currentConfig.paymentId))}</span>
    </div>
    <div>
      <span class="label">Store:</span>
      <span class="value">${esc(String(currentConfig.store))}</span>
    </div>
    <div>
      <span class="label">Transactions:</span>
      <span class="value">${esc(String(summary.transactionCount || 0))}</span>
    </div>
    <div>
      <span class="label">Nodes Participating:</span>
      <span class="value">${esc(currentConfig.nodes.join(', '))}</span>
    </div>
  `;
  document.getElementById('tx-summary').innerHTML = html;
}

function displayObservedValues(result) {
  const observations = result.observations || {};
  let html = '';

  for (const [txnId, values] of Object.entries(observations)) {
    html += `
      <div>
        <span class="label">Txn ${esc(String(txnId).slice(0, 8))}:</span>
        <span class="value">${esc(JSON.stringify(values))}</span>
      </div>
    `;
  }

  if (!html) {
    html = '<div><span class="label">-</span><span class="value">No observations recorded</span></div>';
  }

  document.getElementById('observed-values').innerHTML = html;
}

function displayExecutionTiming(result) {
  const timing = result.timing || {};
  const html = `
    <div>
      <span class="label">Total Duration:</span>
      <span class="value">${esc(String(Math.round(timing.totalMs || 0)))} ms</span>
    </div>
    <div>
      <span class="label">Begin Phase:</span>
      <span class="value">${esc(String(Math.round(timing.beginMs || 0)))} ms</span>
    </div>
    <div>
      <span class="label">Hold Phase:</span>
      <span class="value">${esc(String(Math.round(timing.holdMs || 0)))} ms</span>
    </div>
    <div>
      <span class="label">Commit Phase:</span>
      <span class="value">${esc(String(Math.round(timing.commitMs || 0)))} ms</span>
    </div>
  `;
  document.getElementById('execution-timing').innerHTML = html;
}

function displayDatabaseConsistency(result) {
  const consistency = result.consistency || {};
  const html = `
    <div>
      <span class="label">Initial Value:</span>
      <span class="value">${esc(JSON.stringify(consistency.before))}</span>
    </div>
    <div>
      <span class="label">Final Value (Node 1):</span>
      <span class="value">${esc(JSON.stringify(consistency.afterCentral))}</span>
    </div>
    <div>
      <span class="label">Final Value (Home):</span>
      <span class="value">${esc(JSON.stringify(consistency.afterHome))}</span>
    </div>
    <div>
      <span class="label">Copies Match:</span>
      <span class="value">${consistency.match ? 'Yes' : 'No'}</span>
    </div>
  `;
  document.getElementById('db-consistency').innerHTML = html;
}

function displayReplicationStatus(result) {
  const replication = result.replication || {};
  const html = `
    <div>
      <span class="label">Pending Writes:</span>
      <span class="value">${esc(String(replication.pendingWrites || 0))}</span>
    </div>
    <div>
      <span class="label">Replicated To:</span>
      <span class="value">${esc((replication.replicatedTo || []).join(', ') || 'None')}</span>
    </div>
    <div>
      <span class="label">Still Owed:</span>
      <span class="value">${esc((replication.stillOwed || []).join(', ') || 'None')}</span>
    </div>
  `;
  document.getElementById('replication-status').innerHTML = html;
}

function displayVerification(result) {
  const passed = result.passed === true;
  const badge = passed
    ? '<span class="pass-badge">PASS</span>'
    : '<span class="fail-badge">FAIL</span>';

  const html = `
    <div>
      <span class="label">Result:</span>
      <span class="value">${badge}</span>
    </div>
    <div>
      <span class="label">Message:</span>
      <span class="value">${esc(result.message || 'Simulation completed')}</span>
    </div>
  `;
  document.getElementById('verification-result').innerHTML = html;
}

function esc(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// Start
init();
