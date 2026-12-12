const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
const themeButtons = document.querySelectorAll('[data-theme-value]');

let settings = ProtectionSettings.sanitizeSettings();
let pendingTheme = null;

window.PopupApp = {
  getSettings: () => settings,
  setSettings(next) {
    settings = ProtectionSettings.sanitizeSettings(next);
  },
  setStatus,
  applyTheme
};

window.addEventListener('DOMContentLoaded', init);

async function init() {
  const stored = await chrome.storage.local.get('settings');
  settings = ProtectionSettings.sanitizeSettings(stored.settings);

  renderTheme();
  for (const button of themeButtons) {
    button.addEventListener('click', saveTheme);
  }
  systemTheme.addEventListener('change', renderTheme);

  await window.PopupAdguard.init();
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes.settings) {
      return;
    }
    settings = ProtectionSettings.sanitizeSettings(changes.settings.newValue);
    renderTheme();
    window.PopupAdguard.renderSettings();
  });
}

async function saveTheme(event) {
  const change = { type: 'SET_THEME', theme: event.currentTarget.dataset.themeValue };
  pendingTheme = change;
  renderTheme();
  try {
    const response = await chrome.runtime.sendMessage(change);
    if (!response?.ok) throw new Error(response?.error || 'Theme could not be saved');
    if (pendingTheme === change) settings.theme = change.theme;
  } catch (error) {
    if (pendingTheme === change) setStatus(error.message || 'Theme could not be saved', 'error');
  } finally {
    if (pendingTheme === change) {
      pendingTheme = null;
      renderTheme();
    }
  }
}

function setStatus(message, type = 'info') {
  const status = document.getElementById('adguardStatus');
  status.textContent = message || '';
  status.dataset.type = type;
}

function applyTheme(theme) {
  const resolved = theme === 'system'
    ? (systemTheme.matches ? 'dark' : 'light')
    : theme;
  document.documentElement.dataset.theme = resolved;
}

function renderTheme() {
  const theme = pendingTheme?.theme ?? settings.theme;
  for (const button of themeButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.themeValue === theme));
  }
  applyTheme(theme);
}
