// ================================================================
// background.js — MV3 Service Worker for InputDTE Bridge
// Manages chrome.storage.local queue, badge, and InputSoft tab
// ================================================================
const STORAGE_KEY = 'reconPendingGuia';
const DEFAULT_INPUTSOFT_URL = 'https://apps.inputsoft.cl/AppWeb/Appdtebo/w_master-pages';
const INPUTSOFT_QUERY_PATTERN = 'https://apps.inputsoft.cl/*';

async function getSettings() {
  const res = await chrome.storage.sync.get({
    inputsoftUrl: DEFAULT_INPUTSOFT_URL,
    stepDelayMs: 350,
    autoFillHeader: true
  });
  return res;
}

async function updateBadge(state) {
  try {
    if (!state || state.status === 'completed' || state.status === 'cancelled') {
      await chrome.action.setBadgeText({ text: '' });
      return;
    }
    if (state.status === 'paused_between_guias') {
      await chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
      await chrome.action.setBadgeText({
        text: `${(state.currentBatchIndex || 0) + 1}/${state.totalBatches || 1}`
      });
      return;
    }
    await chrome.action.setBadgeBackgroundColor({ color: '#0d6efd' });
    await chrome.action.setBadgeText({
      text: `${(state.currentBatchIndex || 0) + 1}/${state.totalBatches || 1}`
    });
  } catch (e) {
    // Ignore badge errors
  }
}

async function findInputSoftTab() {
  const tabs = await chrome.tabs.query({ url: INPUTSOFT_QUERY_PATTERN });
  if (!tabs || tabs.length === 0) return null;
  const activeInCurrent = tabs.find((t) => t.active);
  return activeInCurrent || tabs[0];
}

async function focusAndTriggerTab(tab) {
  if (!tab || !tab.id) return;
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  await chrome.tabs.update(tab.id, { active: true });
  chrome.tabs.sendMessage(tab.id, { action: 'TRIGGER_INPUTDTE_FILL' }).catch(() => {
    // Content script may still be loading; document_idle will read storage automatically
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.action === 'QUEUE_GUIA_PAYLOAD') {
    (async () => {
      try {
        const settings = await getSettings();
        const payload = message.payload;
        const totalBatches = Array.isArray(payload.batches) ? payload.batches.length : 0;

        const state = {
          requestId: message.requestId,
          payload,
          currentBatchIndex: 0,
          currentItemIndex: 0,
          totalBatches,
          status: 'pending',
          headerApplied: false,
          refsApplied: false,
          warnings: [],
          createdAt: new Date().toISOString()
        };

        await chrome.storage.local.set({ [STORAGE_KEY]: state });
        await updateBadge(state);

        const existingTab = await findInputSoftTab();
        if (existingTab) {
          await focusAndTriggerTab(existingTab);
        } else {
          const targetUrl = settings.inputsoftUrl || payload.targetUrl || DEFAULT_INPUTSOFT_URL;
          await chrome.tabs.create({ url: targetUrl, active: true });
        }

        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err.message || 'Queue error' });
      }
    })();
    return true;
  }

  if (message.action === 'RESUME_NEXT_GUIA' || message.action === 'FILL_ACTIVE_TAB') {
    (async () => {
      try {
        const data = await chrome.storage.local.get(STORAGE_KEY);
        const state = data[STORAGE_KEY];
        if (!state) {
          sendResponse({ ok: false, error: 'No Guía payload in queue' });
          return;
        }

        if (message.action === 'RESUME_NEXT_GUIA' && state.status === 'paused_between_guias') {
          state.status = 'pending';
          state.currentItemIndex = 0;
          state.headerApplied = false;
          state.refsApplied = false;
          await chrome.storage.local.set({ [STORAGE_KEY]: state });
          await updateBadge(state);
        }

        let targetTab = null;
        if (sender && sender.tab && sender.tab.id) {
          targetTab = sender.tab;
        } else {
          const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
          const active = activeTabs && activeTabs[0];
          if (active && active.url && active.url.includes('apps.inputsoft.cl')) {
            targetTab = active;
          } else {
            targetTab = await findInputSoftTab();
          }
        }

        if (!targetTab) {
          sendResponse({ ok: false, error: 'No open InputSoft tab found. Open InputSoft first.' });
          return;
        }

        await focusAndTriggerTab(targetTab);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.action === 'STATE_UPDATED') {
    updateBadge(message.state);
    sendResponse({ ok: true });
    return false;
  }

  if (message.action === 'CLEAR_QUEUE') {
    (async () => {
      await chrome.storage.local.remove(STORAGE_KEY);
      await updateBadge(null);
      sendResponse({ ok: true });
    })();
    return true;
  }

  return false;
});
