import { AdguardApi, MESSAGE_HANDLER_NAME } from '@adguard/api-mv3';
import { RuleParser } from '@adguard/agtree-runtime';
import { localScriptRules as localScriptRulesJs } from '../.build/filters/local_script_rules.js';
import '../lib/settings.js';
import '../lib/privacy-settings.js';
import '../lib/adblock-config.js';
import '../lib/brave-rules.js';
import '../lib/adguard-utils.js';

const MAX_BLOCKED_REQUESTS = 200;
const DASHBOARD_MESSAGES = new Set([
  'GET_ADGUARD_STATE',
  'APPLY_ADGUARD_SETTINGS',
  'APPLY_PRIVACY_SETTINGS',
  'SET_THEME',
  'START_ADGUARD',
  'STOP_ADGUARD',
  'OPEN_ADGUARD_ASSISTANT',
  'CLOSE_ADGUARD_ASSISTANT',
  'GET_ADGUARD_LOG',
  'CLEAR_ADGUARD_LOG',
  'SET_CURRENT_SITE_PROTECTION'
]);

let adguardApi = null;
let adguardMessageHandler = null;
let adguardRunning = false;
let filteringUnconfirmed = false;
let lastAppliedSettings = null;
let lastAppliedPrivacy = null;
let lastConfiguredAt = null;
let lastConfigurationError = null;
let privacyStatus = null;
const blockedRequests = new Map();
let braveRules = [];

const protectionReady = initializeProtection().catch((error) => {
  lastConfigurationError = errorMessage(error);
  console.error('[No Cookies & Ads] Protection failed to initialize', error);
  return null;
});

// All writers share one storage key. Include the read and engine update in each turn.
let settingsQueue = protectionReady;

function queueSettings(change) {
  const result = settingsQueue.then(change);
  // Report errors to the caller without blocking later changes.
  settingsQueue = result.then(() => {}, () => {});
  return result;
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes.settings) {
    return;
  }

  void queueSettings(() => syncStoredSettings(changes.settings.newValue)).catch((error) => {
    console.error('[No Cookies & Ads] Failed to sync stored settings', error);
  });
});

async function syncStoredSettings(value) {
  const changed = ProtectionSettings.sanitizeSettings(value);
  if (sameSettings(changed.adguard, lastAppliedSettings) && sameSettings(changed.privacy, lastAppliedPrivacy)) {
    return;
  }
  // The notification may have been superseded while a save was running.
  const stored = await chrome.storage.local.get('settings');
  const next = ProtectionSettings.sanitizeSettings(stored.settings);
  if (adguardApi && !sameSettings(next.adguard, lastAppliedSettings)) {
    try {
      await applyAdguardConfiguration(next.adguard, false);
    } catch (error) {
      console.error('[No Cookies & Ads] Failed to apply stored filter settings', error);
      const current = await chrome.storage.local.get('settings');
      const settings = ProtectionSettings.sanitizeSettings(current.settings);
      if (lastAppliedSettings && sameSettings(settings.adguard, next.adguard)) {
        settings.adguard = cloneAdguardSettings(lastAppliedSettings);
        await chrome.storage.local.set({ settings });
      }
    }
  }

  if (!sameSettings(next.privacy, lastAppliedPrivacy)) {
    await applyPrivacyConfiguration(next.privacy);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.handlerName === MESSAGE_HANDLER_NAME) {
    protectionReady
      .then(() => adguardMessageHandler?.(message, sender))
      .then(sendResponse)
      .catch((error) => {
        console.error('[No Cookies & Ads] AdGuard message failed', error);
        sendResponse(undefined);
      });
    return true;
  }

  if (message?.type && DASHBOARD_MESSAGES.has(message.type)) {
    handleDashboardMessage(message)
      .then(sendResponse)
      .catch((error) => {
        // A storage outage can also prevent the popup from reading the recovery state.
        if (message.type === 'GET_ADGUARD_STATE' && filteringUnconfirmed) {
          sendResponse({ ok: false, error: lastConfigurationError, filteringUnconfirmed });
          return;
        }
        sendResponse({ ok: false, error: errorMessage(error) });
      });
    return true;
  }

  return undefined;
});

async function initializeProtection() {
  const stored = await chrome.storage.local.get('settings');
  const settings = ProtectionSettings.sanitizeSettings(stored.settings);
  if (settings.adguard.braveEnabled) {
    braveRules = await loadBraveRules();
  }

  adguardApi = await AdguardApi.create({ localScriptRulesJs });
  adguardMessageHandler = adguardApi.getMessageHandler();
  adguardApi.onAssistantCreateRule.subscribe(rule => queueSettings(() => handleAssistantRule(rule)));
  adguardApi.onRequestBlocked.addListener(handleBlockedRequest);

  try {
    await startEngine(settings.adguard);
  } finally {
    await applyPrivacyConfiguration(settings.privacy);
  }
  settings.adguard = lastAppliedSettings;
  if (JSON.stringify(stored.settings) !== JSON.stringify(settings)) {
    await chrome.storage.local.set({ settings });
  }

  return adguardApi;
}

async function handleDashboardMessage(message) {
  await protectionReady;

  switch (message.type) {
    case 'GET_ADGUARD_STATE':
      await settingsQueue;
      return getAdguardState();
    case 'APPLY_ADGUARD_SETTINGS':
      return queueSettings(() => applyDashboardSettings(message.adguard));
    case 'APPLY_PRIVACY_SETTINGS':
      return queueSettings(() => applyDashboardPrivacy(message.privacy));
    case 'SET_THEME':
      return queueSettings(() => setTheme(message.theme));
    case 'START_ADGUARD':
      return queueSettings(startAdguard);
    case 'STOP_ADGUARD':
      return queueSettings(stopAdguard);
    case 'OPEN_ADGUARD_ASSISTANT':
      return openAssistant();
    case 'CLOSE_ADGUARD_ASSISTANT':
      return closeAssistant();
    case 'GET_ADGUARD_LOG':
      return getBlockedRequestLog();
    case 'CLEAR_ADGUARD_LOG':
      blockedRequests.clear();
      return { ok: true };
    case 'SET_CURRENT_SITE_PROTECTION':
      return queueSettings(() => setCurrentSiteProtection(message));
    default:
      return { ok: false, error: 'Unsupported protection command' };
  }
}

async function getAdguardState() {
  const stored = await chrome.storage.local.get('settings');
  const settings = ProtectionSettings.sanitizeSettings(stored.settings);
  const tab = await getActiveTab();
  const hostname = hostnameFromTab(tab);
  const enabledRulesets = await safeEnabledRulesets();
  const availableStaticRuleCount = await safeAvailableStaticRuleCount();

  return {
    ok: true,
    settings,
    privacyStatus,
    engineRunning: adguardRunning,
    filteringUnconfirmed,
    rulesCount: adguardApi?.getRulesCount?.() ?? 0,
    blockedRequestCount: blockedRequests.size,
    lastConfiguredAt,
    lastConfigurationError,
    currentTabId: tab?.id ?? null,
    currentHostname: hostname,
    currentSiteProtected: adguardRunning && !filteringUnconfirmed && currentSiteProtected(settings.adguard, hostname),
    enabledRulesetIds: enabledRulesets,
    availableStaticRuleCount,
    maxEnabledStaticRulesets:
      chrome.declarativeNetRequest.MAX_NUMBER_OF_ENABLED_STATIC_RULESETS ?? null,
    maxStaticRulesets: chrome.declarativeNetRequest.MAX_NUMBER_OF_STATIC_RULESETS ?? null
  };
}

async function applyDashboardSettings(adguardInput) {
  const stored = await chrome.storage.local.get('settings');
  const current = ProtectionSettings.sanitizeSettings(stored.settings);
  const next = { ...current.adguard, ...adguardInput };
  if (adguardInput?.filter) {
    next.filterIds = ProtectionSettings.updateFilterIds(current.adguard.filterIds, adguardInput.filter);
    const maxEnabled = chrome.declarativeNetRequest.MAX_NUMBER_OF_ENABLED_STATIC_RULESETS;
    if (Number.isInteger(maxEnabled) && next.filterIds.length > maxEnabled) {
      throw new Error(`Chrome allows at most ${maxEnabled} enabled static rulesets`);
    }
  }
  await applyAdguardConfiguration(next, true);
  return getAdguardState();
}

async function applyDashboardPrivacy(privacyInput) {
  const stored = await chrome.storage.local.get('settings');
  const settings = ProtectionSettings.sanitizeSettings(stored.settings);
  settings.privacy = PrivacySettings.sanitizePrivacySettings({ ...settings.privacy, ...privacyInput });
  // Chrome reports policy restrictions separately. Save the preference before changing any overrides.
  await chrome.storage.local.set({ settings });
  await applyPrivacyConfiguration(settings.privacy);
  return getAdguardState();
}

async function setTheme(theme) {
  if (!ProtectionSettings.THEMES.includes(theme)) {
    return { ok: false, error: 'Choose a supported theme.' };
  }
  const stored = await chrome.storage.local.get('settings');
  const settings = ProtectionSettings.sanitizeSettings(stored.settings);
  settings.theme = theme;
  await chrome.storage.local.set({ settings });
  return { ok: true };
}

async function applyAdguardConfiguration(adguardSettings, persist) {
  if (!adguardApi) {
    throw new Error('Filtering engine is unavailable');
  }
  if (!adguardRunning && filteringUnconfirmed) {
    // Saving while stopped is safe only when no partial startup can still be filtering.
    throw new Error(lastConfigurationError);
  }

  const safe = ProtectionSettings.sanitizeSettings({ adguard: adguardSettings }).adguard;
  const previous = lastAppliedSettings;
  let configuration;

  try {
    if (safe.braveEnabled && braveRules.length === 0) {
      braveRules = await loadBraveRules();
    }
    if (adguardRunning) {
      configuration = createConfiguration(safe);
      const applied = await adguardApi.configure(configuration);
      if (!safe.enabled) await verifyFilteringDisabled();
      if (applied?.filters) {
        safe.filterIds = [...applied.filters].sort((a, b) => a - b);
      }
    }

    lastAppliedSettings = cloneAdguardSettings(safe);
    if (persist) {
      await saveAdguardSettings();
    }

    filteringUnconfirmed = false;
    lastConfiguredAt = new Date().toISOString();
    lastConfigurationError = null;
    return safe;
  } catch (error) {
    lastAppliedSettings = previous;
    if (configuration) {
      // AdGuard can replace rules before reporting a static filter error. Finish recovery in this queue turn.
      filteringUnconfirmed = !(await restoreAdguardConfiguration(previous));
      if (filteringUnconfirmed) {
        lastConfigurationError = 'Could not restore filtering settings. Reload the extension to reapply saved settings.';
        throw new Error(lastConfigurationError);
      }
    }
    lastConfigurationError = errorMessage(error);
    throw error;
  }
}

async function restoreAdguardConfiguration(previous) {
  try {
    const expected = createConfiguration(previous);
    const restored = await adguardApi.configure(expected);
    if (!previous.enabled) await verifyFilteringDisabled();
    return restored.filteringEnabled === previous.enabled
      && sameSettings([...restored.filters].sort((a, b) => a - b), previous.filterIds)
      && sameSettings(restored.allowlist, previous.allowlist)
      && sameSettings(restored.rules, expected.rules);
  } catch {
    return false;
  }
}

async function saveAdguardSettings() {
  try {
    const stored = await chrome.storage.local.get('settings');
    const settings = ProtectionSettings.sanitizeSettings(stored.settings);
    settings.adguard = lastAppliedSettings;
    await chrome.storage.local.set({ settings });
  } catch {
    throw new Error('Could not save filtering settings. Try again.');
  }
}

async function applyPrivacyConfiguration(privacy) {
  privacyStatus = await PrivacySettings.applyPrivacySettings(chrome.privacy, privacy);
  lastAppliedPrivacy = { ...privacy };
}

async function startEngine(settings, { wasStopped = false } = {}) {
  const configuration = createConfiguration(settings);
  let applied;
  try {
    applied = await adguardApi.start(configuration);
    if (!settings.enabled) await verifyFilteringDisabled();
  } catch {
    // api-mv3 can reject a static ruleset after the engine has already started.
    if (wasStopped) {
      await stopEngine();
      lastConfigurationError = 'Could not start filtering. Check your filters and try Start engine again.';
    } else {
      // On worker wake, stopping would also remove rules that survived the previous worker.
      filteringUnconfirmed = true;
      lastConfigurationError = 'Could not confirm filtering. Use Start engine to retry or Stop engine before editing filters.';
    }
    throw new Error(lastConfigurationError);
  }
  adguardRunning = true;
  filteringUnconfirmed = false;
  lastAppliedSettings = cloneAdguardSettings(settings);
  if (applied?.filters) {
    lastAppliedSettings.filterIds = [...applied.filters].sort((a, b) => a - b);
  }
  lastConfiguredAt = new Date().toISOString();
  lastConfigurationError = null;
}

async function startAdguard() {
  if (!adguardApi) {
    throw new Error('Filtering engine is unavailable');
  }
  if (adguardRunning) {
    return getAdguardState();
  }

  const stored = await chrome.storage.local.get('settings');
  const settings = ProtectionSettings.sanitizeSettings(stored.settings);
  if (settings.adguard.braveEnabled && braveRules.length === 0) {
    braveRules = await loadBraveRules();
  }
  if (filteringUnconfirmed) await stopEngine();
  await startEngine(settings.adguard, { wasStopped: true });
  return getAdguardState();
}

async function verifyFilteringDisabled() {
  // AdGuard can resolve a disable request even when Chrome rejected ruleset removal.
  const dnr = chrome.declarativeNetRequest;
  const remaining = await Promise.all([
    dnr.getEnabledRulesets(), dnr.getDynamicRules(), dnr.getSessionRules()
  ]);
  if (remaining.some(rules => rules.length > 0)) {
    throw new Error('Chrome still has active filtering rules. Try disabling filtering again.');
  }
}

async function stopEngine() {
  try {
    await adguardApi.stop();
    await verifyFilteringDisabled();
    filteringUnconfirmed = false;
  } catch {
    filteringUnconfirmed = true;
  }
  adguardRunning = false;
  if (filteringUnconfirmed) {
    lastConfigurationError = 'Could not confirm that filtering stopped. Try Stop engine again or reload the extension.';
    throw new Error(lastConfigurationError);
  }
  lastConfigurationError = null;
}

async function stopAdguard() {
  if (!adguardApi) {
    throw new Error('Filtering engine is unavailable');
  }
  if (adguardRunning || filteringUnconfirmed) {
    await stopEngine();
  }
  return getAdguardState();
}

async function openAssistant() {
  const tab = await requireSupportedActiveTab();
  await adguardApi.openAssistant(tab.id);
  return { ok: true };
}

async function closeAssistant() {
  const tab = await requireSupportedActiveTab();
  await adguardApi.closeAssistant(tab.id);
  return { ok: true };
}

async function setCurrentSiteProtection({ protected: protectedState, hostname: requestedHost, tabId }) {
  const hostname = AdguardUtils.normalizeHostname(requestedHost);
  if (!hostname) {
    return { ok: false, error: 'This page does not have a supported hostname' };
  }
  if (typeof protectedState !== 'boolean') {
    return { ok: false, error: 'Choose whether to protect this site.' };
  }

  const stored = await chrome.storage.local.get('settings');
  const settings = ProtectionSettings.sanitizeSettings(stored.settings);
  // Only the popup targets an active tab. The blocking page names the blocked destination.
  if (tabId !== undefined) {
    const tab = await getActiveTab();
    if (tab?.id !== tabId || hostnameFromTab(tab) !== hostname) {
      return { ok: false, error: 'The active page changed. Check the site and try again.' };
    }
  }
  if (protectedState && (!adguardRunning || !settings.adguard.enabled)) {
    return { ok: false, error: 'Start the engine and enable filtering to protect this site.' };
  }

  const allowlist = new Set(
    settings.adguard.allowlist.map(AdguardUtils.normalizeHostname).filter(Boolean)
  );
  if (protectedState === false) {
    allowlist.add(hostname);
  } else {
    allowlist.delete(hostname);
  }

  settings.adguard.allowlist = [...allowlist].sort();
  await applyAdguardConfiguration(settings.adguard, true);
  return getAdguardState();
}

async function handleAssistantRule(rule) {
  if (typeof rule !== 'string' || !rule.trim() || /[\r\n]/.test(rule)) {
    return;
  }

  try {
    const nextRule = rule.trim();
    const parsed = RuleParser.parse(nextRule);
    if (parsed.exception || !['NetworkRule', 'ElementHidingRule'].includes(parsed.type)
      || parsed.modifiers?.children.some((modifier) => modifier.name.value !== 'domain')) {
      console.warn('[No Cookies & Ads] Assistant returned a non-blocking rule');
      return;
    }
    const stored = await chrome.storage.local.get('settings');
    const settings = ProtectionSettings.sanitizeSettings(stored.settings);
    if (settings.adguard.rules.includes(nextRule)) {
      return;
    }
    settings.adguard.rules = [...settings.adguard.rules, nextRule];
    await applyAdguardConfiguration(settings.adguard, true);
  } catch (error) {
    console.error('[No Cookies & Ads] Failed to apply Assistant rule', error);
  }
}

function handleBlockedRequest(event) {
  AdguardUtils.recordBlockedRequest(blockedRequests, event, MAX_BLOCKED_REQUESTS);
}

async function getBlockedRequestLog() {
  const tab = await getActiveTab();
  return {
    ok: true,
    currentTabId: tab?.id ?? null,
    log: Array.from(blockedRequests.values(), (entry) => ({ ...entry }))
  };
}

function createConfiguration(adguardSettings) {
  return AdblockConfig.createAdguardConfiguration(adguardSettings, {
    documentBlockingPageUrl: chrome.runtime.getURL('blocking-page.html'),
    additionalRules: adguardSettings.braveEnabled ? braveRules : []
  });
}

async function loadBraveRules() {
  const response = await fetch(chrome.runtime.getURL('filters/brave-additions.txt'));
  if (!response.ok) {
    throw new Error(`Brave additions returned HTTP ${response.status}`);
  }
  return BraveRules.validateRules(BraveRules.parseRules(await response.text()));
}

async function safeEnabledRulesets() {
  try {
    const ids = await chrome.declarativeNetRequest.getEnabledRulesets();
    return ids
      .map((id) => Number(String(id).replace(/^ruleset_/, '')))
      .filter(Number.isInteger)
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

async function safeAvailableStaticRuleCount() {
  try {
    if (typeof chrome.declarativeNetRequest.getAvailableStaticRuleCount !== 'function') {
      return null;
    }
    return await chrome.declarativeNetRequest.getAvailableStaticRuleCount();
  } catch {
    return null;
  }
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

async function requireSupportedActiveTab() {
  const tab = await getActiveTab();
  if (!tab?.id || !tab.url) {
    throw new Error('No active browser tab is available');
  }

  let url;
  try {
    url = new URL(tab.url);
  } catch {
    throw new Error('The active page URL is invalid');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Element blocking works only on HTTP and HTTPS pages');
  }
  return tab;
}

function hostnameFromTab(tab) {
  return AdguardUtils.normalizeHostname(tab?.url || '');
}

function currentSiteProtected(adguardSettings, hostname) {
  if (!hostname || !adguardSettings.enabled) {
    return false;
  }
  return !adguardSettings.allowlist
    .map(AdguardUtils.normalizeHostname)
    .filter(Boolean)
    .includes(hostname);
}

function sameSettings(left, right) {
  return JSON.stringify(left || null) === JSON.stringify(right || null);
}

function cloneAdguardSettings(settings) {
  return {
    enabled: Boolean(settings.enabled),
    braveEnabled: Boolean(settings.braveEnabled),
    filterIds: [...settings.filterIds],
    allowlist: [...settings.allowlist],
    rules: [...settings.rules]
  };
}

function errorMessage(error) {
  const message = error?.message || String(error || 'Unknown error');
  return message.slice(0, 200);
}
