const STORAGE_KEY = 'reconPendingGuia';

async function renderPopup() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  const state = res[STORAGE_KEY];

  const badge = document.getElementById('statusBadge');
  const details = document.getElementById('statusDetails');
  const btnAction = document.getElementById('btnAction');
  const btnClear = document.getElementById('btnClear');

  if (!state || !state.payload) {
    badge.className = 'status-pill bg-idle';
    badge.textContent = 'Idle';
    details.textContent = 'No Guía payload queued. Click "Enviar a InputDTE" in RECON ERP.';
    btnAction.disabled = true;
    btnClear.disabled = true;
    return;
  }

  btnClear.disabled = false;
  const batchIdx = (state.currentBatchIndex || 0) + 1;
  const totalBatches = state.totalBatches || 1;
  const totalItems = state.payload.totalItems || 0;
  const batch = state.payload.batches && state.payload.batches[state.currentBatchIndex || 0];

  if (state.status === 'paused_between_guias') {
    badge.className = 'status-pill bg-paused';
    badge.textContent = `Paused (Ready for Guía ${batchIdx}/${totalBatches})`;
    details.textContent = `Open a new blank Guía in InputSoft, then click below to fill lines ${batch ? batch.itemRange : ''}.`;
    btnAction.className = 'btn btn-warning';
    btnAction.textContent = `Resume Guía ${batchIdx} of ${totalBatches}`;
    btnAction.disabled = false;
    btnAction.onclick = () => {
      chrome.runtime.sendMessage({ action: 'RESUME_NEXT_GUIA' }, () => window.close());
    };
  } else if (state.status === 'completed') {
    badge.className = 'status-pill bg-done';
    badge.textContent = 'Completed';
    details.textContent = `All ${totalItems} item(s) across ${totalBatches} Guía(s) populated. Remember to save the Guía No(s) in RECON ERP.`;
    btnAction.className = 'btn btn-primary';
    btnAction.textContent = 'Completed';
    btnAction.disabled = true;
  } else {
    badge.className = 'status-pill bg-pending';
    badge.textContent = `${state.status === 'in_progress' ? 'In Progress' : 'Pending'} (${batchIdx}/${totalBatches})`;
    details.textContent = `${totalItems} total item(s). Item ${(state.currentItemIndex || 0)}/${batch ? batch.items.length : 0} in current batch.`;
    btnAction.className = 'btn btn-primary';
    btnAction.textContent = 'Fill Active InputSoft Tab Now';
    btnAction.disabled = false;
    btnAction.onclick = () => {
      chrome.runtime.sendMessage({ action: 'FILL_ACTIVE_TAB' }, () => window.close());
    };
  }
}

document.getElementById('btnClear').addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'CLEAR_QUEUE' }, renderPopup);
});

document.getElementById('btnOptions').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

renderPopup();
