const adguardEnabledInput = document.getElementById('adguardEnabled');
const braveEnabledInput = document.getElementById('braveEnabled');
const blockThirdPartyCookiesInput = document.getElementById('blockThirdPartyCookies');
const disableRelatedWebsiteSetsInput = document.getElementById('disableRelatedWebsiteSets');
const privacyState = document.getElementById('privacyState');
const currentSiteProtectionInput = document.getElementById('currentSiteProtection');
const currentSiteLabel = document.getElementById('currentSiteLabel');
const engineStateLabel = document.getElementById('adguardEngineState');
const filterPreset = document.getElementById('filterPreset');
const filterPresetHelp = document.getElementById('filterPresetHelp');
const filterSearchInput = document.getElementById('filterSearch');
const filterList = document.getElementById('filterList');
const enabledFilterCount = document.getElementById('enabledFilterCount');
const rulesCount = document.getElementById('rulesCount');
const rulesetQuota = document.getElementById('rulesetQuota');
const allowlistEditor = document.getElementById('allowlistEditor');
const allowlistApplyButton = document.getElementById('allowlistApply');
const allowlistCurrentSiteButton = document.getElementById('allowlistCurrentSite');
const allowlistCopyButton = document.getElementById('allowlistCopy');
const userRulesEditor = document.getElementById('userRulesEditor');
const userRulesApplyButton = document.getElementById('userRulesApply');
const userRulesResetButton = document.getElementById('userRulesReset');
const userRulesCopyButton = document.getElementById('userRulesCopy');
const assistantOpenButton = document.getElementById('assistantOpen');
const assistantCloseButton = document.getElementById('assistantClose');
const requestLog = document.getElementById('requestLog');
const requestLogDetails = requestLog.closest('details');
const requestLogScope = document.getElementById('requestLogScope');
const requestLogClearButton = document.getElementById('requestLogClear');
const diagnostics = document.getElementById('adguardDiagnostics');
const copyDiagnosticsButton = document.getElementById('copyDiagnostics');
const adguardStartButton = document.getElementById('adguardStart');
const adguardStopButton = document.getElementById('adguardStop');

const PRESET_HELP = Object.freeze({
  minimal: 'Core ad blocking with the smallest ruleset footprint.',
  recommended: 'Balanced ads, tracking protection, URL tracking cleanup, and Czech/Slovak coverage.',
  strict: 'Recommended plus cookie notices, popups, mobile app banners, other annoyances, and widgets. May break more sites.',
  custom: 'Your manually selected filter combination.'
});

let dashboardState = null;
let catalog = [];
let blockedLog = [];
let renderedLogJson = null;
let refreshTimer = null;
let stateRevision = 0;
let logRevision = 0;
let pendingSave = null;
let pendingFilterIds = null;
const editorRevisions = new WeakMap();

window.PopupAdguard = {
  init,
  renderSettings
};

async function init() {
  wireEvents();
  await loadCatalog();
  await refreshDashboard();
  renderFilters();
  refreshTimer = setInterval(refreshRuntimeOnly, 2000);
  window.addEventListener('unload', () => clearInterval(refreshTimer), { once: true });
}

function wireEvents() {
  adguardEnabledInput.addEventListener('change', applyControls);
  braveEnabledInput.addEventListener('change', applyControls);
  blockThirdPartyCookiesInput.addEventListener('change', applyPrivacyControls);
  disableRelatedWebsiteSetsInput.addEventListener('change', applyPrivacyControls);
  currentSiteProtectionInput.addEventListener('change', toggleCurrentSiteProtection);
  filterPreset.addEventListener('change', applyFilterPreset);
  filterSearchInput.addEventListener('input', renderFilters);
  filterList.addEventListener('change', handleFilterChange);
  allowlistApplyButton.addEventListener('click', applyAllowlist);
  allowlistCurrentSiteButton.addEventListener('click', () => setCurrentSiteProtection(false));
  allowlistCopyButton.addEventListener('click', () => copyText(allowlistEditor.value, 'Allowlist copied'));
  userRulesApplyButton.addEventListener('click', applyUserRules);
  userRulesResetButton.addEventListener('click', resetUserRules);
  userRulesCopyButton.addEventListener('click', () => copyText(userRulesEditor.value, 'User rules copied'));
  assistantOpenButton.addEventListener('click', () => runCommand('OPEN_ADGUARD_ASSISTANT', 'Assistant opened'));
  assistantCloseButton.addEventListener('click', () => runCommand('CLOSE_ADGUARD_ASSISTANT', 'Assistant closed'));
  requestLogScope.addEventListener('change', renderRequestLog);
  requestLogDetails.addEventListener('toggle', () => {
    if (requestLogDetails.open) refreshRequestLog();
  });
  requestLogClearButton.addEventListener('click', clearRequestLog);
  copyDiagnosticsButton.addEventListener('click', copyDiagnostics);
  adguardStartButton.addEventListener('click', () => runCommand('START_ADGUARD', 'AdGuard engine started'));
  adguardStopButton.addEventListener('click', () => runCommand('STOP_ADGUARD', 'AdGuard engine stopped'));
}

async function loadCatalog() {
  try {
    const response = await fetch(chrome.runtime.getURL('filters/catalog.json'));
    if (!response.ok) {
      throw new Error(`Filter catalog returned HTTP ${response.status}`);
    }
    const payload = await response.json();
    catalog = Array.isArray(payload.filters) ? payload.filters : [];
  } catch (error) {
    catalog = [];
    PopupApp.setStatus(error.message || 'Failed to load filter catalog', 'error');
  }
}

function refreshRuntimeOnly() {
  return refreshDashboard(false);
}

async function refreshDashboard(includeSettings = true) {
  if (pendingSave) return;
  const revision = ++stateRevision;
  try {
    const state = await sendMessage({ type: 'GET_ADGUARD_STATE' });
    if (revision !== stateRevision) return;
    if (state.filteringUnconfirmed && !dashboardState?.filteringUnconfirmed) {
      PopupApp.setStatus(state.lastConfigurationError, 'error');
    }
    dashboardState = state;
    PopupApp.setSettings(state.settings);
    if (includeSettings) renderSettings();
    else renderRuntime();
    if (requestLogDetails.open) await refreshRequestLog();
  } catch (error) {
    if (revision !== stateRevision) return;
    if (error.filteringUnconfirmed) {
      dashboardState = {
        ...dashboardState, filteringUnconfirmed: true, currentSiteProtected: false,
        lastConfigurationError: error.message
      };
    }
    if (includeSettings) renderSettings();
    else if (error.filteringUnconfirmed) renderRuntime();
    PopupApp.setStatus(error.message || 'Failed to refresh AdGuard state', 'error');
  }
}

async function refreshRequestLog() {
  const revision = ++logRevision;
  try {
    const response = await sendMessage({ type: 'GET_ADGUARD_LOG' });
    if (revision !== logRevision || !requestLogDetails.open) return;
    blockedLog = Array.isArray(response.log) ? response.log : [];
    renderRequestLog();
  } catch (error) {
    if (revision !== logRevision || !requestLogDetails.open) return;
    PopupApp.setStatus(error.message || 'Failed to refresh request log', 'error');
  }
}

function renderEditor(editor, value) {
  if (editor.dataset.savedValue === undefined || editor.value === editor.dataset.savedValue) {
    editor.value = value;
  }
  editor.dataset.savedValue = value;
}

function renderSettings() {
  stateRevision += 1;
  // Storage notifications for earlier saves must not reset controls still being edited.
  if (pendingSave) return;
  const allSettings = PopupApp.getSettings();
  const settings = allSettings.adguard;
  adguardEnabledInput.checked = settings.enabled;
  braveEnabledInput.checked = settings.braveEnabled;
  blockThirdPartyCookiesInput.checked = allSettings.privacy.blockThirdPartyCookies;
  disableRelatedWebsiteSetsInput.checked = allSettings.privacy.disableRelatedWebsiteSets;
  renderEditor(allowlistEditor, settings.allowlist.join('\n'));
  renderEditor(userRulesEditor, settings.rules.join('\n'));
  const presetName = AdguardFilters.presetForFilterIds(settings.filterIds);
  filterPreset.value = presetName;
  filterPresetHelp.textContent = PRESET_HELP[presetName] || PRESET_HELP.custom;
  renderFilterSelection();
  renderRuntime();
}

function renderRuntime() {
  const settings = PopupApp.getSettings().adguard;
  const { engineRunning, filteringUnconfirmed, currentHostname } = dashboardState || {};
  engineStateLabel.textContent = filteringUnconfirmed
    ? 'Filtering unknown'
    : engineRunning ? 'Engine running' : 'Engine stopped';
  currentSiteLabel.textContent = currentHostname || 'No supported page selected.';
  const canProtectSite = Boolean(currentHostname && engineRunning && !filteringUnconfirmed && settings.enabled);
  currentSiteProtectionInput.disabled = !canProtectSite;
  currentSiteProtectionInput.checked = canProtectSite && dashboardState.currentSiteProtected;
  allowlistCurrentSiteButton.disabled = !currentHostname;
  renderPrivacyStatus();
  enabledFilterCount.textContent = String(settings.filterIds.length);
  rulesCount.textContent = String(dashboardState?.rulesCount ?? 0);
  const maxEnabled = dashboardState?.maxEnabledStaticRulesets;
  rulesetQuota.textContent = `${settings.filterIds.length} / ${Number.isInteger(maxEnabled) ? maxEnabled : '?'}`;
  renderDiagnostics();
}

function renderFilterSelection() {
  // Keep the focused checkbox in place across saves and storage notifications.
  const selected = new Set(pendingFilterIds ?? PopupApp.getSettings().adguard.filterIds);
  for (const input of filterList.querySelectorAll('input[data-filter-id]')) {
    input.checked = selected.has(Number(input.dataset.filterId));
  }
}

function renderFilters() {
  const search = filterSearchInput.value.trim().toLowerCase();
  const visible = catalog.filter((filter) => {
    if (!search) {
      return true;
    }
    return `${filter.name || ''} ${filter.description || ''} ${filter.group || ''}`.toLowerCase().includes(search);
  });
  const groups = AdguardFilters.groupCatalog(visible);
  filterList.replaceChildren();

  if (visible.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'helper';
    empty.textContent = catalog.length === 0 ? 'No packaged filters are available.' : 'No filters match this search.';
    filterList.appendChild(empty);
    return;
  }

  for (const [groupName, filters] of Object.entries(groups)) {
    const group = document.createElement('section');
    group.className = 'filter-group';
    const heading = document.createElement('div');
    heading.className = 'filter-group-title';
    heading.textContent = groupName;
    group.appendChild(heading);

    for (const filter of filters) {
      const row = document.createElement('label');
      row.className = 'filter-row';
      const copy = document.createElement('span');
      copy.className = 'filter-copy';
      const name = document.createElement('strong');
      name.textContent = filter.name || `Filter ${filter.id}`;
      const description = document.createElement('small');
      description.textContent = filter.description || `Packaged filter ${filter.id}`;
      copy.append(name, description);

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.filterId = String(filter.id);
      checkbox.setAttribute('aria-label', `Enable ${name.textContent}`);
      row.append(copy, checkbox);
      group.appendChild(row);
    }
    filterList.appendChild(group);
  }
  renderFilterSelection();
}

async function handleFilterChange(event) {
  const checkbox = event.target.closest('input[data-filter-id]');
  if (!checkbox) {
    return;
  }

  const filter = { id: Number(checkbox.dataset.filterId), enabled: checkbox.checked };
  const currentIds = pendingFilterIds ?? PopupApp.getSettings().adguard.filterIds;
  const selectedIds = ProtectionSettings.updateFilterIds(currentIds, filter);
  const maxEnabled = dashboardState?.maxEnabledStaticRulesets;
  if (Number.isInteger(maxEnabled) && selectedIds.length > maxEnabled) {
    checkbox.checked = false;
    PopupApp.setStatus(`Chrome allows at most ${maxEnabled} enabled static rulesets`, 'error');
    return;
  }

  pendingFilterIds = selectedIds;
  await applyAdguard({ filter }, 'Filtering settings applied');
}

async function applyFilterPreset() {
  const presetName = filterPreset.value;
  if (presetName === 'custom') {
    return;
  }

  const desiredFilterIds = AdguardFilters.filterIdsForPreset(presetName);
  const availableFilterIds = new Set(catalog.map((filter) => filter.id));
  const filterIds = desiredFilterIds.filter((id) => availableFilterIds.has(id));

  if (filterIds.length !== desiredFilterIds.length) {
    renderSettings();
    PopupApp.setStatus('This preset is not fully available in the packaged filter catalog', 'error');
    return;
  }

  const maxEnabled = dashboardState?.maxEnabledStaticRulesets;
  if (Number.isInteger(maxEnabled) && filterIds.length > maxEnabled) {
    renderSettings();
    PopupApp.setStatus(`Chrome allows at most ${maxEnabled} enabled static rulesets`, 'error');
    return;
  }

  await applyAdguard({ filterIds }, `${presetLabel(presetName)} preset applied`);
}

function presetLabel(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function applyControls(event) {
  const change = event?.target === braveEnabledInput
    ? { braveEnabled: braveEnabledInput.checked }
    : { enabled: adguardEnabledInput.checked };
  return applyAdguard(change, 'Filtering settings applied');
}

function applyPrivacyControls(event) {
  const privacy = event?.target === disableRelatedWebsiteSetsInput
    ? { disableRelatedWebsiteSets: disableRelatedWebsiteSetsInput.checked }
    : { blockThirdPartyCookies: blockThirdPartyCookiesInput.checked };
  PopupApp.setStatus('Applying privacy settings...', 'info');
  return saveSettings({ type: 'APPLY_PRIVACY_SETTINGS', privacy },
    'Privacy settings applied', 'Privacy settings could not be changed');
}

async function applyAllowlist() {
  await applyAdguard({
    allowlist: AdguardUtils.parseDomainList(allowlistEditor.value)
  }, 'Allowlist applied', allowlistEditor);
}

async function applyUserRules() {
  const rules = userRulesEditor.value
    .split(/\r?\n/)
    .map((rule) => rule.trim())
    .filter(Boolean);
  await applyAdguard({ rules: [...new Set(rules)] }, 'User rules applied', userRulesEditor);
}

async function resetUserRules() {
  userRulesEditor.value = '';
  await applyUserRules();
}

function applyAdguard(adguard, successMessage, editor = null) {
  if (adguard.filterIds) {
    pendingFilterIds = adguard.filterIds;
    renderFilterSelection();
  }
  PopupApp.setStatus('Applying...', 'info');
  return saveSettings({ type: 'APPLY_ADGUARD_SETTINGS', adguard },
    successMessage, 'Filtering configuration failed', editor);
}

async function saveSettings(message, successMessage, errorMessage, editor = null) {
  const submittedValue = editor?.value;
  const revision = ++stateRevision;
  if (editor) editorRevisions.set(editor, revision);
  const request = sendMessage(message);
  pendingSave = request;
  let state;
  try {
    state = await request;
    if (editor && editorRevisions.get(editor) === revision && editor.value === submittedValue) {
      // Another control may already have rendered the saved, normalized text.
      if (pendingSave) editor.dataset.savedValue = submittedValue;
      else editor.value = editor.dataset.savedValue;
    }
  } catch (error) {
    if (pendingSave !== request) return;
    PopupApp.setStatus(error.message || errorMessage, 'error');
  }
  if (pendingSave !== request) return;
  pendingSave = null;
  pendingFilterIds = null;
  if (!state) return refreshDashboard();
  PopupApp.setStatus(successMessage, 'success');
  // Another page may have changed settings after the worker took its snapshot.
  if (revision !== stateRevision && JSON.stringify(state.settings) !== JSON.stringify(PopupApp.getSettings())) {
    return refreshDashboard();
  }
  dashboardState = state;
  PopupApp.setSettings(state.settings);
  renderSettings();
}

async function toggleCurrentSiteProtection() {
  await setCurrentSiteProtection(currentSiteProtectionInput.checked);
}

function setCurrentSiteProtection(protectedState) {
  const hostname = dashboardState?.currentHostname;
  return saveSettings({
    type: 'SET_CURRENT_SITE_PROTECTION',
    tabId: dashboardState?.currentTabId,
    hostname,
    protected: protectedState
  }, protectedState ? `${hostname} protected` : `${hostname} allowlisted`, 'Current-site protection could not be changed');
}

async function runCommand(type, successMessage) {
  if (type === 'START_ADGUARD' || type === 'STOP_ADGUARD') {
    return saveSettings({ type }, successMessage, 'Filtering command failed');
  }
  try {
    await sendMessage({ type });
    PopupApp.setStatus(successMessage, 'success');
  } catch (error) {
    PopupApp.setStatus(error.message || 'Filtering command failed', 'error');
  }
}

async function clearRequestLog() {
  try {
    logRevision += 1;
    await sendMessage({ type: 'CLEAR_ADGUARD_LOG' });
    logRevision += 1;
    stateRevision += 1;
    blockedLog = [];
    renderRequestLog();
    if (dashboardState) {
      dashboardState.blockedRequestCount = 0;
      renderDiagnostics();
    }
    PopupApp.setStatus('Request log cleared', 'success');
  } catch (error) {
    PopupApp.setStatus(error.message || 'Failed to clear request log', 'error');
  }
}

function renderRequestLog() {
  const currentTabOnly = requestLogScope.value === 'current';
  const tabId = dashboardState?.currentTabId;
  const entries = blockedLog
    .filter((entry) => !currentTabOnly || entry.tabId === tabId)
    .slice(-200)
    .reverse();

  // Keep the full log for scope changes, but compare only the rows in this view.
  const json = JSON.stringify(entries);
  if (json === renderedLogJson) return;
  renderedLogJson = json;
  requestLog.replaceChildren();

  if (entries.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'helper';
    empty.textContent = 'No blocked requests in this view yet.';
    requestLog.appendChild(empty);
    return;
  }

  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'request-row';
    const meta = document.createElement('div');
    meta.className = 'request-meta';
    const type = document.createElement('span');
    type.textContent = entry.requestType || 'OTHER';
    const time = document.createElement('span');
    time.textContent = new Date(entry.timestamp || Date.now()).toLocaleTimeString();
    meta.append(type, time);

    const url = document.createElement('div');
    url.className = 'request-url';
    url.textContent = entry.requestUrl || 'Unknown request';
    url.title = url.textContent;

    const source = document.createElement('small');
    const details = [];
    if (Number.isInteger(entry.assumedFilterId) && entry.assumedFilterId >= 0) {
      details.push(`Filter ${entry.assumedFilterId}`);
    }
    if (entry.companyCategoryName) {
      details.push(entry.companyCategoryName);
    }
    if (entry.referrerUrl) {
      details.push(`from ${entry.referrerUrl}`);
    }
    source.textContent = details.join(' · ');
    row.append(meta, url, source);
    requestLog.appendChild(row);
  }
}

function renderDiagnostics() {
  const allSettings = PopupApp.getSettings();
  const settings = allSettings.adguard;
  const { engineRunning, filteringUnconfirmed } = dashboardState || {};
  const cookies = dashboardState?.privacyStatus?.thirdPartyCookies;
  const related = dashboardState?.privacyStatus?.relatedWebsiteSets;
  const lines = [
    `Engine: ${engineRunning ? 'running' : filteringUnconfirmed ? 'unknown' : 'stopped'}`,
    `Filtering: ${filteringUnconfirmed ? 'unknown' : engineRunning && settings.enabled ? 'enabled' : 'disabled'}`,
    `Filters: ${settings.filterIds.length}`,
    `Filter IDs: ${settings.filterIds.join(', ') || 'none'}`,
    `Loaded rules: ${dashboardState?.rulesCount ?? 0}`,
    `Custom rules: ${settings.rules.length}`,
    `Allowlist entries: ${settings.allowlist.length}`,
    `Blocked this session: ${dashboardState?.blockedRequestCount ?? blockedLog.length}`,
    `Available static rules: ${dashboardState?.availableStaticRuleCount ?? 'unknown'}`,
    `Max enabled rulesets: ${dashboardState?.maxEnabledStaticRulesets ?? 'unknown'}`,
    `Third-party cookies blocked: ${privacyResult(cookies)}`,
    `Related Website Sets disabled: ${privacyResult(related)}`,
    `Last configured: ${dashboardState?.lastConfiguredAt || 'never'}`,
    `Last error: ${dashboardState?.lastConfigurationError || 'none'}`
  ];
  diagnostics.textContent = lines.join('\n');
}

function renderPrivacyStatus() {
  const cookies = dashboardState?.privacyStatus?.thirdPartyCookies;
  const related = dashboardState?.privacyStatus?.relatedWebsiteSets;
  privacyState.textContent = [
    `Third-party cookies: ${privacyResult(cookies)}`,
    `Related Website Sets: ${privacyResult(related)}`
  ].join(' · ');
}

function privacyResult(status) {
  if (!status) {
    return 'checking';
  }
  if (status.error) {
    return `error (${status.error})`;
  }
  if (!status.available) {
    return 'unsupported';
  }
  if (status.applied) {
    return status.desiredBlocked ? 'blocked' : 'browser default';
  }
  return `not controlled (${status.levelOfControl})`;
}

async function copyDiagnostics() {
  await copyText(diagnostics.textContent, 'Diagnostics copied');
}

async function copyText(text, successMessage) {
  try {
    await navigator.clipboard.writeText(text || '');
    PopupApp.setStatus(successMessage, 'success');
  } catch {
    PopupApp.setStatus('Clipboard access failed', 'error');
  }
}

async function sendMessage(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) {
    const error = new Error(response?.error || 'AdGuard operation failed');
    error.filteringUnconfirmed = response?.filteringUnconfirmed;
    throw error;
  }
  return response;
}
