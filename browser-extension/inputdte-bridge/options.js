const DEFAULT_URL = 'https://apps.inputsoft.cl/AppWeb/Appdtebo/w_master-pages';

document.addEventListener('DOMContentLoaded', async () => {
  const cfg = await chrome.storage.sync.get({
    inputsoftUrl: DEFAULT_URL,
    stepDelayMs: 650
  });
  document.getElementById('inputsoftUrl').value = cfg.inputsoftUrl || DEFAULT_URL;
  document.getElementById('stepDelayMs').value = cfg.stepDelayMs || 650;
});

document.getElementById('btnSave').addEventListener('click', async () => {
  const inputsoftUrl = document.getElementById('inputsoftUrl').value.trim() || DEFAULT_URL;
  const stepDelayMs = Math.max(250, parseInt(document.getElementById('stepDelayMs').value, 10) || 650);

  await chrome.storage.sync.set({ inputsoftUrl, stepDelayMs });
  const msg = document.getElementById('savedMsg');
  msg.style.display = 'inline';
  setTimeout(() => { msg.style.display = 'none'; }, 2500);
});
