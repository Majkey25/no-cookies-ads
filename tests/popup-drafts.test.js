const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function popup() {
  const details = { open: false };
  const elements = new Map();
  const element = () => ({ value: '', dataset: {}, textContent: '', checked: false, children: [],
    closest(selector) { return selector === 'details' ? details : this; },
    setAttribute() {},
    replaceChildren() { this.children = []; },
    appendChild(child) { this.children.push(child); },
    append(...children) { this.children.push(...children); },
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...(child.dataset.filterId && (!selector.endsWith(':checked') || child.checked) ? [child] : []),
        ...child.querySelectorAll(selector)
      ]);
    } });
  const getElement = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  let state;
  let accept;
  let rejectSave = false;
  const sandbox = {
    URL,
    matchMedia: () => ({ matches: false }),
    addEventListener() {},
    document: { documentElement: element(), getElementById: getElement, querySelectorAll: () => [], createElement: element },
    chrome: { runtime: { async sendMessage(message) {
      if (message.type === 'GET_ADGUARD_STATE') return structuredClone(state);
      if (message.type === 'APPLY_ADGUARD_SETTINGS') {
        if (rejectSave) throw new Error('Fixture save rejected');
        return new Promise(resolve => {
          accept = () => {
            Object.assign(state.settings.adguard, message.adguard);
            resolve(structuredClone(state));
          };
        });
      }
      throw new Error(`Unexpected request: ${message.type}`);
    } } }
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  const root = path.resolve(__dirname, '..');
  // Execute shipped state/render/apply code. The DOM plumbing does not test layout.
  for (const file of ['lib/settings.js', 'lib/adguard-utils.js', 'lib/adguard-filters.js', 'popup.js', 'popup-adguard.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  state = { ok: true, settings: structuredClone(context.ProtectionSettings.DEFAULT_SETTINGS),
    engineRunning: true, currentTabId: 1, currentHostname: 'fixture.invalid' };
  state.settings.adguard.allowlist = ['saved.fixture.invalid'];
  state.settings.adguard.rules = ['saved.fixture.invalid##.saved'];
  context.PopupApp.setSettings(state.settings);
  vm.runInContext('renderSettings()', context);
  return {
    elements, context,
    run(source) { return vm.runInContext(source, context); },
    rejectSave(value) { rejectSave = value; },
    acceptSave() { assert.equal(typeof accept, 'function'); accept(); }
  };
}

function sitePopup({ maxEnabledStaticRulesets, savedSettings, privacy, rejectStart = false } = {}) {
  const fixture = popup();
  const tab = { id: 1, url: 'https://first.example/page' };
  let settings = structuredClone(savedSettings ?? fixture.context.PopupApp.getSettings());
  if (!savedSettings) settings.adguard.braveEnabled = false;
  let onMessage;
  let onChanged;
  const engine = {
    getMessageHandler() {},
    onAssistantCreateRule: { subscribe() {} },
    onRequestBlocked: { addListener(listener) { engine.block = listener; } },
    rejectStart,
    async start(config) {
      if (this.active) throw new Error('Already started');
      this.active = config;
      // api-mv3 checks static filter errors after TsWebExtension has started.
      if (this.rejectStart) throw new Error('Failed to enable rulesets');
      return config;
    },
    async stop() { this.active = null; },
    async configure(config) { this.active = config; return config; }
  };
  const worker = vm.createContext({
    console, URL,
    AdguardApi: { async create() { return engine; } },
    localScriptRulesJs: [], MESSAGE_HANDLER_NAME: 'fixture',
    ProtectionSettings: fixture.context.ProtectionSettings,
    AdguardUtils: fixture.context.AdguardUtils,
    AdblockConfig: require('../lib/adblock-config.js'),
    BraveRules: require('../lib/brave-rules.js'),
    async fetch() { return { ok: true, async text() { return '||brave.fixture.invalid^'; } }; },
    PrivacySettings: require('../lib/privacy-settings.js'),
    chrome: {
      privacy,
      tabs: { async query() { return [{ ...tab }]; } },
      declarativeNetRequest: {
        MAX_NUMBER_OF_ENABLED_STATIC_RULESETS: maxEnabledStaticRulesets,
        async getEnabledRulesets() { return engine.enabledRulesets ?? []; },
        async getDynamicRules() { return engine.dynamicRules ?? []; },
        async getSessionRules() { return engine.sessionRules ?? []; }
      },
      runtime: { getURL: name => name, onMessage: { addListener(listener) { onMessage = listener; } } },
      storage: {
        onChanged: { addListener(listener) { onChanged = listener; } },
        local: {
          async get() { return { settings: structuredClone(settings) }; },
          async set(value) {
            const oldValue = settings;
            settings = structuredClone(value.settings);
            onChanged({ settings: { oldValue, newValue: settings } }, 'local');
          }
        }
      }
    }
  });
  // Skip the bundle imports, then connect the popup to the worker's real message listener.
  const background = fs.readFileSync(path.join(__dirname, '../src/background.js'), 'utf8');
  vm.runInContext(background.slice(background.indexOf('const MAX_BLOCKED_REQUESTS')), worker);
  const send = message => new Promise(resolve => onMessage(message, {}, resolve));
  fixture.context.chrome.runtime.sendMessage = send;
  fixture.context.chrome.storage = worker.chrome.storage;
  return { ...fixture, tab, send, engine, stored: () => settings, allowlist: () => settings.adguard.allowlist };
}

test('the worker sends bounded log snapshots and clears both the log and count', async () => {
  const { engine, send } = sitePopup();
  await send({ type: 'GET_ADGUARD_STATE' });
  for (let i = 0; i < 200; i++) engine.block({ requestId: String(i), tabId: 7 });
  engine.block({ requestId: '0', tabId: undefined, rule: 'new' });
  engine.block({ requestId: '200' });
  const { log } = await send({ type: 'GET_ADGUARD_LOG' });
  assert.equal((await send({ type: 'GET_ADGUARD_STATE' })).blockedRequestCount, 200);
  assert.equal(log.length, 200);
  assert.equal(log[0].requestId, '2');
  assert.equal(log.at(-2).requestId, '0');
  assert.equal(log.at(-2).tabId, 7);
  assert.equal(log.at(-2).rule, 'new');
  assert.equal(log.at(-1).requestId, '200');
  await send({ type: 'CLEAR_ADGUARD_LOG' });
  assert.equal((await send({ type: 'GET_ADGUARD_STATE' })).blockedRequestCount, 0);
  assert.equal((await send({ type: 'GET_ADGUARD_LOG' })).log.length, 0);
  assert.equal(log.length, 200);
});

async function currentTabLog() {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  // Same-ID changes must be detected even within one millisecond.
  fixture.run('Date.now = () => 1700000000000');
  const log = fixture.elements.get('requestLog');
  const scope = fixture.elements.get('requestLogScope');
  scope.value = 'current';
  log.closest('details').open = true;
  return { ...fixture, log, scope };
}

test('other tabs leave current rows intact but are available immediately in all tabs', async () => {
  const { engine, log, scope, run } = await currentTabLog();
  engine.block({ requestId: 'a', tabId: 1, requestUrl: 'https://first.example/' });
  await run('refreshRuntimeOnly()');
  const [first] = log.children;
  await run('refreshRuntimeOnly()');
  assert.equal(log.children[0], first);
  engine.block({ requestId: 'b', tabId: 2, requestUrl: 'https://other.example/' });
  await run('refreshRuntimeOnly()');
  assert.equal(log.children[0], first);
  scope.value = 'all';
  run('renderRequestLog()');
  assert.deepEqual(log.children.map(row => row.children[1].textContent),
    ['https://other.example/', 'https://first.example/']);

  scope.value = 'current';
  run('renderRequestLog()');
  engine.block({ requestId: 'a', assumedFilterId: 17 });
  await run('refreshRuntimeOnly()');
  assert.equal(log.children[0].children[2].textContent, 'Filter 17');
  for (let i = 0; i < 200; i++) engine.block({ requestId: String(i), tabId: 2 });
  await run('refreshRuntimeOnly()');
  assert.equal(log.children[0].textContent, 'No blocked requests in this view yet.');
});

test('a failed log refresh on a tab switch retries against the last rendered rows', async () => {
  const { context, engine, log, run, send, tab } = await currentTabLog();
  engine.block({ requestId: 'a', tabId: 1, requestUrl: 'https://first.example/' });
  engine.block({ requestId: 'b', tabId: 2, requestUrl: 'https://other.example/' });
  await run('refreshRuntimeOnly()');
  tab.id = 2;
  context.chrome.runtime.sendMessage = message => message.type === 'GET_ADGUARD_LOG'
    ? { ok: false, error: 'Log unavailable' } : send(message);
  await run('refreshRuntimeOnly()');
  assert.equal(log.children[0].children[1].textContent, 'https://first.example/');
  context.chrome.runtime.sendMessage = send;
  await run('refreshRuntimeOnly()');
  assert.equal(log.children[0].children[1].textContent, 'https://other.example/');
});

test('a late log reply cannot restore cleared rows or prevent the same rows from returning', async () => {
  const fixture = await currentTabLog();
  const { engine, log, run } = fixture;
  const entry = { requestId: 'a', tabId: 1, requestUrl: 'https://first.example/' };
  engine.block(entry);
  await run('refreshRuntimeOnly()');
  const reply = holdNextReply(fixture);
  const pending = run('refreshRequestLog()');
  await reply.held;
  await run('clearRequestLog()');
  reply.release();
  await pending;
  assert.equal(log.children[0].textContent, 'No blocked requests in this view yet.');
  engine.block(entry);
  await run('refreshRuntimeOnly()');
  assert.equal(log.children[0].children[1].textContent, entry.requestUrl);
});

test('a slow disable cannot finish after a newer enable and turn filtering back off', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let filtering;
  fixture.engine.configure = async config => {
    if (!config.filteringEnabled) {
      started.resolve();
      await release.promise;
    }
    filtering = config.filteringEnabled;
  };
  const toggle = fixture.elements.get('adguardEnabled');
  toggle.checked = false;
  const first = fixture.run('applyControls()');
  await started.promise;
  toggle.checked = true;
  const second = fixture.run('applyControls()');
  // Give the second message a full turn while the first engine change is blocked.
  await new Promise(setImmediate);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(filtering, true);
  assert.equal(fixture.stored().adguard.enabled, true);
  assert.equal(toggle.checked, true);
});

test('a stored preference can change back while an earlier notification is still configuring', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  const { local } = fixture.context.chrome.storage;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let filtering;
  fixture.engine.configure = async config => {
    started.resolve();
    await release.promise;
    filtering = config.filteringEnabled;
  };
  const { settings } = await local.get();
  settings.adguard.enabled = false;
  await local.set({ settings });
  await started.promise;
  settings.adguard.enabled = true;
  await local.set({ settings });
  release.resolve();
  const state = await fixture.send({ type: 'GET_ADGUARD_STATE' });
  assert.equal(state.settings.adguard.enabled, true);
  assert.equal(filtering, true);
});

test('a rejected configuration restores the working rules before the next queued edit', async () => {
  const fixture = sitePopup();
  const type = 'APPLY_ADGUARD_SETTINGS';
  const initial = await fixture.send({ type, adguard: { filterIds: [2, 18], braveEnabled: true } });
  assert.equal(initial.ok, true);
  const working = fixture.engine.active;
  let beforeEdit;
  fixture.engine.configure = async config => {
    if (config.rules.includes('bad.example##.reject')) {
      // AdGuard can update the allowlist and cosmetic rules before reporting a static filter error.
      fixture.engine.active = config;
      throw new Error('Rejected fixture');
    }
    if (config.filteringEnabled) await new Promise(setImmediate);
    else beforeEdit = fixture.engine.active;
    fixture.engine.active = config;
    return config;
  };
  const [rejected, saved] = await Promise.all([
    fixture.send({ type, adguard: {
      rules: ['bad.example##.reject'], allowlist: ['first.example'], filterIds: [3], braveEnabled: false
    } }),
    fixture.send({ type, adguard: { enabled: false } })
  ]);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /Rejected fixture/);
  assert.deepEqual(beforeEdit, working);
  assert.equal(saved.ok, true);
  assert.equal(fixture.engine.active.filteringEnabled, false);
  assert.equal(fixture.stored().adguard.enabled, false);
  assert.deepEqual(fixture.stored().adguard.rules, ['saved.fixture.invalid##.saved']);
});

test('disabling filtering requires Chrome to clear all extension rules before saving', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  const working = fixture.engine.active;
  const toggle = fixture.elements.get('adguardEnabled');
  for (const [collection, rule] of [
    ['enabledRulesets', 'ruleset_2'], ['dynamicRules', { id: 1 }], ['sessionRules', { id: 2 }]
  ]) {
    fixture.engine[collection] = [rule];
    toggle.checked = false;
    await fixture.run('applyControls()');
    assert.equal(fixture.stored().adguard.enabled, true, collection);
    assert.deepEqual(fixture.engine.active, working);
    assert.equal(toggle.checked, true);
    assert.equal(fixture.elements.get('adguardStatus').dataset.type, 'error');
    fixture.engine[collection] = [];
  }
  toggle.checked = false;
  await fixture.run('applyControls()');
  assert.equal(fixture.stored().adguard.enabled, false);
  assert.equal(fixture.engine.active.filteringEnabled, false);
});

test('a disabled configuration cannot be confirmed after incomplete rollback or startup', async t => {
  const fixture = sitePopup();
  const type = 'APPLY_ADGUARD_SETTINGS';
  const disabled = await fixture.send({ type, adguard: { enabled: false } });
  assert.equal(disabled.ok, true);
  fixture.engine.dynamicRules = [{ id: 1 }];
  failNextStorage(t, fixture, 'set');
  assert.equal((await fixture.send({ type, adguard: { enabled: true } })).ok, false);
  const state = await fixture.send({ type: 'GET_ADGUARD_STATE' });
  assert.equal(state.filteringUnconfirmed, true);
  assert.deepEqual(state.settings, disabled.settings);
  assert.equal((await fixture.send({ type: 'STOP_ADGUARD' })).ok, false);

  const reloaded = sitePopup({ savedSettings: fixture.stored() });
  reloaded.engine.enabledRulesets = ['ruleset_2'];
  const startup = await reloaded.send({ type: 'GET_ADGUARD_STATE' });
  assert.equal(startup.filteringUnconfirmed, true);
  reloaded.engine.enabledRulesets = [];
  assert.equal((await reloaded.send({ type: 'START_ADGUARD' })).filteringUnconfirmed, false);
});

test('a rejected site change and failed restore warn the popup without erasing a newer draft', async t => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  const editor = fixture.elements.get('allowlistEditor');
  t.mock.method(fixture.engine, 'configure', async config => {
    if (config.allowlist.includes('first.example')) fixture.engine.active = config;
    throw new Error('Fixture configure failed');
  }, { times: 2 });
  editor.value = 'first.example';
  const pending = fixture.run('applyAllowlist()');
  editor.value = 'next.example';
  await pending;
  assert.deepEqual(fixture.engine.active.allowlist, ['first.example']);
  assert.deepEqual(fixture.allowlist(), ['saved.fixture.invalid']);
  assert.equal(editor.value, 'next.example');
  assert.equal(fixture.elements.get('currentSiteProtection').checked, false);
  assert.equal(fixture.elements.get('currentSiteProtection').disabled, true);
  assert.match(fixture.elements.get('adguardStatus').textContent, /restore.*reload/i);
  assert.match(fixture.elements.get('adguardEngineState').textContent, /unknown/i);

  await fixture.run('applyAllowlist()');
  assert.deepEqual(fixture.allowlist(), ['next.example']);
  assert.deepEqual(fixture.engine.active.allowlist, ['next.example']);
  assert.equal(fixture.elements.get('currentSiteProtection').checked, true);
});

test('a restore that applies different filters cannot confirm protection', async () => {
  const fixture = sitePopup();
  const previous = await fixture.send({ type: 'GET_ADGUARD_STATE' });
  fixture.engine.configure = async config => {
    fixture.engine.active = { ...config, filters: [2] };
    if (!config.filteringEnabled) throw new Error('Fixture disable failed');
    return fixture.engine.active;
  };
  const rejected = await fixture.send({ type: 'APPLY_ADGUARD_SETTINGS', adguard: { enabled: false } });
  assert.equal(rejected.ok, false);
  const current = await fixture.send({ type: 'GET_ADGUARD_STATE' });
  assert.equal(current.filteringUnconfirmed, true);
  assert.equal(current.currentSiteProtected, false);
  assert.equal(current.lastConfiguredAt, previous.lastConfiguredAt);
  assert.deepEqual(current.settings, previous.settings);
});

function failNextStorage(t, fixture, method) {
  t.mock.method(fixture.context.chrome.storage.local, method, async () => {
    throw new Error(`Fixture storage ${method} failed`);
  }, { times: 1 });
}

test('a failed site exception write restores the working configuration before and after reload', async t => {
  const fixture = sitePopup();
  const state = await fixture.send({ type: 'APPLY_ADGUARD_SETTINGS', adguard: { filterIds: [2, 18] } });
  const working = fixture.engine.active;
  failNextStorage(t, fixture, 'set');
  const result = await fixture.send({
    type: 'SET_CURRENT_SITE_PROTECTION', hostname: 'first.example', protected: false
  });
  assert.equal(result.ok, false);
  assert.deepEqual(fixture.engine.active, working);
  assert.deepEqual(fixture.stored(), structuredClone(state.settings));
  const current = await fixture.send({ type: 'GET_ADGUARD_STATE' });
  assert.equal(current.currentSiteProtected, true);
  assert.equal(current.lastConfiguredAt, state.lastConfiguredAt);
  assert.equal(current.lastConfigurationError, result.error);

  const reloaded = sitePopup({ savedSettings: fixture.stored() });
  const restarted = await reloaded.send({ type: 'GET_ADGUARD_STATE' });
  assert.deepEqual(reloaded.engine.active, working);
  assert.equal(restarted.currentSiteProtected, true);
  assert.equal(restarted.lastConfigurationError, null);
});

test('a failed storage read after disabling filtering restores it before the next queued edit', async t => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  let filteringBeforeEdit;
  fixture.engine.configure = async config => {
    if (!config.filteringEnabled) {
      failNextStorage(t, fixture, 'get');
    } else if (config.rules.includes('first.example##.new')) {
      filteringBeforeEdit = fixture.engine.active.filteringEnabled;
    } else {
      // An unawaited restore would overwrite the queued edit on the next turn.
      await new Promise(setImmediate);
    }
    fixture.engine.active = config;
    return config;
  };
  const type = 'APPLY_ADGUARD_SETTINGS';
  const [failed, saved] = await Promise.all([
    fixture.send({ type, adguard: { enabled: false } }),
    fixture.send({ type, adguard: { rules: ['first.example##.new'] } })
  ]);
  assert.equal(failed.ok, false);
  assert.equal(filteringBeforeEdit, true);
  assert.equal(saved.ok, true);
  assert.equal(saved.lastConfigurationError, null);
  assert.deepEqual(fixture.stored().adguard.rules, ['first.example##.new']);
  assert.ok(fixture.engine.active.rules.includes('first.example##.new'));
});

test('a failed restore warns the popup and stops claiming protection until recovery', async t => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  const toggle = fixture.elements.get('adguardEnabled');
  const site = fixture.elements.get('currentSiteProtection');
  failNextStorage(t, fixture, 'set');
  fixture.engine.configure = async config => {
    if (config.filteringEnabled) throw new Error('Fixture restore failed');
    fixture.engine.active = config;
  };
  toggle.checked = false;
  await fixture.run('applyControls()');
  const state = await fixture.send({ type: 'GET_ADGUARD_STATE' });
  assert.equal(state.engineRunning, true);
  assert.equal(state.settings.adguard.enabled, true);
  assert.equal(fixture.engine.active.filteringEnabled, false);
  assert.equal(state.currentSiteProtected, false);
  assert.match(state.lastConfigurationError, /restore.*reload/i);
  assert.equal(fixture.elements.get('adguardStatus').textContent, state.lastConfigurationError);
  await fixture.run('refreshRuntimeOnly()');
  assert.equal(site.checked, false);
  assert.equal(site.disabled, true);
  assert.match(fixture.elements.get('adguardEngineState').textContent, /unknown|unconfirmed/i);
  assert.doesNotMatch(fixture.elements.get('adguardDiagnostics').textContent, /Filtering: enabled/);

  fixture.engine.configure = async config => { fixture.engine.active = config; };
  await fixture.run('applyControls()');
  assert.equal(fixture.engine.active.filteringEnabled, true);
  assert.equal(site.checked, true);
  assert.equal(site.disabled, false);
  assert.equal(fixture.elements.get('adguardEngineState').textContent, 'Engine running');
});

test('a failed restore stays visible when storage also prevents refreshing the dashboard', async t => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  fixture.engine.configure = async config => {
    if (config.filteringEnabled) throw new Error('Fixture restore failed');
    fixture.engine.active = config;
    t.mock.method(fixture.context.chrome.storage.local, 'get', async () => {
      throw new Error('Fixture storage unavailable');
    });
  };
  fixture.elements.get('adguardEnabled').checked = false;
  await fixture.run('applyControls()');
  await fixture.run('refreshRuntimeOnly()');
  assert.equal(fixture.elements.get('currentSiteProtection').checked, false);
  assert.equal(fixture.elements.get('currentSiteProtection').disabled, true);
  assert.match(fixture.elements.get('adguardStatus').textContent, /restore.*reload/i);
});

test('a failed write while stopped leaves the engine stopped and restart uses saved settings', async t => {
  const fixture = sitePopup();
  await fixture.send({ type: 'STOP_ADGUARD' });
  failNextStorage(t, fixture, 'set');
  const failed = await fixture.send({ type: 'APPLY_ADGUARD_SETTINGS', adguard: { enabled: false } });
  assert.equal(failed.ok, false);
  assert.equal(fixture.engine.active, null);
  const started = await fixture.send({ type: 'START_ADGUARD' });
  assert.equal(started.currentSiteProtected, true);
  assert.equal(fixture.engine.active.filteringEnabled, true);
});

test('a failed worker startup preserves existing rules and blocks unapplied edits until recovery', async () => {
  const fixture = sitePopup({ rejectStart: true });
  const saved = structuredClone(fixture.stored());
  await fixture.run('refreshDashboard()');
  assert.equal(fixture.engine.active.filteringEnabled, true);
  assert.match(fixture.elements.get('adguardEngineState').textContent, /unknown/i);
  assert.match(fixture.elements.get('adguardDiagnostics').textContent, /Engine: unknown/);
  assert.equal(fixture.elements.get('currentSiteProtection').disabled, true);
  const edit = await fixture.send({ type: 'APPLY_ADGUARD_SETTINGS', adguard: { enabled: false } });
  assert.equal(edit.ok, false);
  assert.deepEqual(fixture.stored(), saved);
  const state = await fixture.send({ type: 'GET_ADGUARD_STATE' });
  assert.equal(state.filteringUnconfirmed, true);
  assert.equal(state.currentSiteProtected, false);
  assert.equal(state.lastConfiguredAt, null);
  assert.match(state.lastConfigurationError, /start engine/i);
  assert.equal(fixture.elements.get('adguardStatus').textContent, state.lastConfigurationError);
  assert.equal(state.privacyStatus.thirdPartyCookies.desiredBlocked, true);

  fixture.engine.rejectStart = false;
  await fixture.run("runCommand('START_ADGUARD', 'Started')");
  assert.equal(fixture.elements.get('currentSiteProtection').checked, true);
  assert.equal(fixture.engine.active.filteringEnabled, true);
});

test('a rejected popup start restores the stopped engine and permits retry', async () => {
  const fixture = sitePopup();
  const stopped = await fixture.send({ type: 'STOP_ADGUARD' });
  fixture.engine.rejectStart = true;
  await fixture.run("runCommand('START_ADGUARD', 'Started')");
  assert.equal(fixture.engine.active, null);
  const state = await fixture.send({ type: 'GET_ADGUARD_STATE' });
  assert.equal(state.engineRunning, false);
  assert.equal(state.filteringUnconfirmed, false);
  assert.equal(state.lastConfiguredAt, stopped.lastConfiguredAt);
  assert.deepEqual(state.settings, stopped.settings);
  assert.match(state.lastConfigurationError, /start/i);
  assert.equal(fixture.elements.get('adguardStatus').textContent, state.lastConfigurationError);
  assert.match(fixture.elements.get('adguardDiagnostics').textContent, /Filtering: disabled/);

  fixture.engine.rejectStart = false;
  const retry = await fixture.send({ type: 'START_ADGUARD' });
  assert.equal(retry.currentSiteProtected, true);
  assert.equal(retry.lastConfigurationError, null);
});

test('failed cleanup cannot silently save filtering changes or make Stop a no-op', async t => {
  const fixture = sitePopup();
  const stopped = await fixture.send({ type: 'STOP_ADGUARD' });
  fixture.engine.rejectStart = true;
  t.mock.method(fixture.engine, 'stop', async () => {
    throw new Error('Fixture stop failed');
  }, { times: 1 });
  const [failed, edit] = await Promise.all([
    fixture.send({ type: 'START_ADGUARD' }),
    fixture.send({ type: 'SET_CURRENT_SITE_PROTECTION', hostname: 'first.example', protected: false })
  ]);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /stop engine/i);
  assert.equal(edit.ok, false);
  assert.deepEqual(fixture.stored(), structuredClone(stopped.settings));
  assert.equal(fixture.engine.active.filteringEnabled, true);
  await fixture.run('refreshDashboard()');
  assert.match(fixture.elements.get('adguardEngineState').textContent, /unknown/i);
  assert.equal(fixture.elements.get('currentSiteProtection').checked, false);

  // The pinned stop() can resolve despite a failed static ruleset update.
  fixture.engine.enabledRulesets = ['ruleset_2'];
  assert.equal((await fixture.send({ type: 'STOP_ADGUARD' })).ok, false);
  assert.equal((await fixture.send({ type: 'GET_ADGUARD_STATE' })).filteringUnconfirmed, true);
  fixture.engine.enabledRulesets = [];
  const recovered = await fixture.send({ type: 'STOP_ADGUARD' });
  assert.equal(fixture.engine.active, null);
  assert.equal(recovered.filteringUnconfirmed, false);
  assert.equal(recovered.lastConfigurationError, null);
});

test('a failed privacy save keeps the cookie override in sync with the saved choice', async t => {
  let override;
  const thirdPartyCookiesAllowed = {
    async get() {
      return { value: override ?? true, levelOfControl: override === undefined
        ? 'controllable_by_this_extension' : 'controlled_by_this_extension' };
    },
    async set({ value }) { override = value; },
    async clear() { override = undefined; }
  };
  const fixture = sitePopup({ privacy: { websites: { thirdPartyCookiesAllowed } } });
  await fixture.run('refreshDashboard()');
  assert.equal(override, false);
  failNextStorage(t, fixture, 'set');
  const change = { type: 'APPLY_PRIVACY_SETTINGS', privacy: { blockThirdPartyCookies: false } };
  assert.equal((await fixture.send(change)).ok, false);
  const state = await fixture.send({ type: 'GET_ADGUARD_STATE' });
  assert.equal(state.settings.privacy.blockThirdPartyCookies, true);
  assert.equal(override, false);
  assert.equal(state.privacyStatus.thirdPartyCookies.desiredBlocked, true);
  assert.equal((await fixture.send(change)).ok, true);
  assert.equal(override, undefined);
});

test('overlapping editor, site, filter and privacy saves preserve each separate change', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  fixture.elements.get('userRulesEditor').value = 'first.example##.advert';
  fixture.elements.get('blockThirdPartyCookies').checked = false;
  const pending = [
    fixture.run('applyUserRules()'),
    fixture.run('setCurrentSiteProtection(false)'),
    fixture.run('applyPrivacyControls()')
  ];
  fixture.run("catalog = [{ id: 2, name: 'Base' }, { id: 3, name: 'Tracking' }]");
  for (const search of ['Base', 'Tracking']) {
    fixture.elements.get('filterSearch').value = search;
    fixture.run('renderFilters()');
    const [checkbox] = fixture.elements.get('filterList').querySelectorAll('input[data-filter-id]');
    checkbox.checked = false;
    pending.push(fixture.run('handleFilterChange({ target: filterList.querySelectorAll("input[data-filter-id]")[0] })'));
  }
  await Promise.all(pending);
  const { adguard, privacy } = fixture.stored();
  assert.deepEqual(adguard.filterIds, [17, 18, 19, 20, 21, 22, 105]);
  assert.deepEqual(adguard.rules, ['first.example##.advert']);
  assert.deepEqual(adguard.allowlist, ['first.example', 'saved.fixture.invalid']);
  assert.equal(privacy.blockThirdPartyCookies, false);
  assert.equal(privacy.disableRelatedWebsiteSets, true);
});

function holdNextReply(fixture) {
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  fixture.context.chrome.runtime.sendMessage = async message => {
    fixture.context.chrome.runtime.sendMessage = fixture.send;
    const response = await fixture.send(message);
    held.resolve();
    await release.promise;
    return response;
  };
  return { held: held.promise, release: release.resolve };
}

test('late save replies cannot replace a newer choice or overwrite the next edit', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  const reply = holdNextReply(fixture);
  const toggle = fixture.elements.get('adguardEnabled');
  toggle.checked = false;
  const first = fixture.run('applyControls()');
  await reply.held;
  toggle.checked = true;
  await fixture.run('applyControls()');
  reply.release();
  await first;
  assert.equal(toggle.checked, true);
  fixture.elements.get('allowlistEditor').value = 'different.example';
  await fixture.run('applyAllowlist()');
  assert.equal(fixture.stored().adguard.enabled, true);
});

test('a late reply cannot erase a new draft that matches an older submission', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  const reply = holdNextReply(fixture);
  const editor = fixture.elements.get('allowlistEditor');
  editor.value = 'first.example';
  const first = fixture.run('applyAllowlist()');
  await reply.held;
  editor.value = 'second.example';
  await fixture.run('applyAllowlist()');
  editor.value = 'first.example';
  reply.release();
  await first;
  assert.equal(editor.value, 'first.example');
  assert.deepEqual(fixture.allowlist(), ['second.example']);
});

test('an earlier submitted editor follows later site changes when its text was left alone', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  const editor = fixture.elements.get('allowlistEditor');
  editor.value = 'HTTPS://Example.org/path';
  await Promise.all([fixture.run('applyAllowlist()'), fixture.run('setCurrentSiteProtection(false)')]);
  assert.equal(editor.value, 'example.org\nfirst.example');
});

test('the most recently requested refresh wins even when the older snapshot arrives first', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  const old = await fixture.send({ type: 'GET_ADGUARD_STATE' });
  const firstReply = Promise.withResolvers();
  fixture.context.chrome.runtime.sendMessage = () => firstReply.promise;
  const first = fixture.run('refreshRuntimeOnly()');
  fixture.tab.url = 'https://other.example/';
  fixture.context.chrome.runtime.sendMessage = fixture.send;
  const second = fixture.run('refreshRuntimeOnly()');
  firstReply.resolve(old);
  await Promise.all([first, second]);
  assert.equal(fixture.elements.get('currentSiteLabel').textContent, 'other.example');
});

test('changing theme from a stale popup keeps a newly allowed destination', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  await fixture.send({ type: 'SET_CURRENT_SITE_PROTECTION', hostname: 'blocked.example', protected: false });
  await fixture.run("saveTheme({ currentTarget: { dataset: { themeValue: 'dark' } } })");
  assert.equal(fixture.stored().theme, 'dark');
  assert.deepEqual(fixture.allowlist(), ['blocked.example', 'saved.fixture.invalid']);
});

test('a single filter change preserves a newer selection hidden by search', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  fixture.elements.get('filterSearch').value = 'Base';
  fixture.run("catalog = [{ id: 2, name: 'Base' }, { id: 3, name: 'Tracking' }]; renderFilters()");
  const [base] = fixture.elements.get('filterList').querySelectorAll('input[data-filter-id]');
  const adguard = { ...fixture.stored().adguard, filterIds: [2, 18] };
  await fixture.send({ type: 'APPLY_ADGUARD_SETTINGS', adguard });
  base.checked = false;
  await fixture.run('handleFilterChange({ target: filterList.querySelectorAll("input[data-filter-id]")[0] })');
  assert.deepEqual(fixture.stored().adguard.filterIds, [18]);
});

test('the worker checks the filter quota against the saved selection', async () => {
  const fixture = sitePopup({ maxEnabledStaticRulesets: 9 });
  const change = filter => fixture.send({ type: 'APPLY_ADGUARD_SETTINGS', adguard: { filter } });
  const overQuota = await change({ id: 999, enabled: true });
  assert.equal(overQuota.ok, false);
  assert.match(overQuota.error, /at most 9/);
  assert.equal((await change({ id: 2, enabled: 'false' })).ok, false);
  assert.deepEqual(fixture.stored().adguard.filterIds, [2, 3, 17, 18, 19, 20, 21, 22, 105]);
  assert.equal((await change({ id: 2, enabled: false })).ok, true);
  assert.equal((await change({ id: 999, enabled: true })).ok, true);
  assert.deepEqual(fixture.stored().adguard.filterIds, [3, 17, 18, 19, 20, 21, 22, 105, 999]);
});

test('site controls reject navigation to another host and work after refreshing the label', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  const toggle = fixture.elements.get('currentSiteProtection');
  const label = fixture.elements.get('currentSiteLabel');
  assert.equal(label.textContent, 'first.example');
  assert.equal(toggle.checked, true);

  fixture.tab.url = 'https://second.example/';
  toggle.checked = false;
  await fixture.run('toggleCurrentSiteProtection()');
  assert.deepEqual(fixture.allowlist(), ['saved.fixture.invalid']);
  assert.equal(fixture.elements.get('adguardStatus').dataset.type, 'error');
  assert.equal(label.textContent, 'second.example');
  assert.equal(toggle.checked, true);

  fixture.tab.id = 2;
  await fixture.run('setCurrentSiteProtection(false)');
  assert.deepEqual(fixture.allowlist(), ['saved.fixture.invalid']);

  fixture.tab.url = 'https://second.example/next';
  await fixture.run('setCurrentSiteProtection(false)');
  assert.deepEqual(fixture.allowlist(), ['saved.fixture.invalid', 'second.example']);
  assert.equal(toggle.checked, false);
  toggle.checked = true;
  await fixture.run('toggleCurrentSiteProtection()');
  assert.deepEqual(fixture.allowlist(), ['saved.fixture.invalid']);
  assert.equal(toggle.checked, true);
});

test('site protection follows the engine when it stops and restarts', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  const toggle = fixture.elements.get('currentSiteProtection');
  const stopped = await fixture.send({ type: 'STOP_ADGUARD' });
  assert.equal(stopped.currentSiteProtected, false);
  await fixture.run('refreshRuntimeOnly()');
  assert.equal(toggle.checked, false);
  assert.equal(toggle.disabled, true);
  await fixture.run("runCommand('START_ADGUARD', 'Started')");
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, false);
});

test('turning off filtering prevents a stale site toggle from deleting an exception', async () => {
  const fixture = sitePopup();
  fixture.tab.url = 'https://saved.fixture.invalid/';
  await fixture.run('refreshDashboard()');
  const toggle = fixture.elements.get('currentSiteProtection');
  fixture.elements.get('adguardEnabled').checked = false;
  await fixture.run('applyControls()');
  await fixture.run('setCurrentSiteProtection(true)');
  assert.deepEqual(fixture.allowlist(), ['saved.fixture.invalid']);
  assert.equal(toggle.disabled, true);
  assert.equal(toggle.checked, false);
  assert.equal(fixture.elements.get('adguardStatus').dataset.type, 'error');
});

test('the blocking page can allow its destination without falling back to the active tab', async () => {
  const fixture = sitePopup();
  const type = 'SET_CURRENT_SITE_PROTECTION';
  const hostname = 'blocked.example';
  assert.equal((await fixture.send({ type, hostname, protected: false })).ok, true);
  assert.equal((await fixture.send({ type, hostname: 'bad host', protected: false })).ok, false);
  assert.equal((await fixture.send({ type, hostname })).ok, false);
  assert.deepEqual(fixture.allowlist(), ['blocked.example', 'saved.fixture.invalid']);
});

test('polls and asynchronous saves preserve independent unsubmitted editor text', async () => {
  const fixture = popup();
  const allowlist = fixture.elements.get('allowlistEditor');
  const rules = fixture.elements.get('userRulesEditor');
  allowlist.value = 'draft.fixture.invalid';
  rules.value = 'draft.fixture.invalid##.draft';

  await fixture.run('refreshRuntimeOnly()');
  assert.equal(allowlist.value, 'draft.fixture.invalid');
  assert.equal(rules.value, 'draft.fixture.invalid##.draft');

  fixture.rejectSave(true);
  await fixture.run('applyAllowlist()');
  assert.match(fixture.elements.get('adguardStatus').textContent, /save rejected/);
  assert.equal(allowlist.value, 'draft.fixture.invalid');
  assert.equal(rules.value, 'draft.fixture.invalid##.draft');

  fixture.rejectSave(false);
  allowlist.value = 'submitted.fixture.invalid';
  const pendingSave = fixture.run('applyAllowlist()');
  allowlist.value = 'newer.fixture.invalid';
  fixture.acceptSave();
  await pendingSave;
  assert.equal(allowlist.value, 'newer.fixture.invalid');
  assert.equal(rules.value, 'draft.fixture.invalid##.draft');
  assert.equal(fixture.context.PopupApp.getSettings().adguard.allowlist[0], 'submitted.fixture.invalid');
});

test('filter search preserves hidden selections when changing a filter or global control', async () => {
  const fixture = sitePopup();
  await fixture.run('refreshDashboard()');
  fixture.run(`catalog = [
    { id: 2, name: 'Base' }, { id: 3, name: 'Tracking' }, { id: 18, name: 'Cookies' }
  ]; renderFilters()`);
  const original = Array.from(fixture.context.PopupApp.getSettings().adguard.filterIds);
  fixture.elements.get('filterSearch').value = 'Base';
  fixture.run('renderFilters()');
  const [checkbox] = fixture.elements.get('filterList').querySelectorAll('input[data-filter-id]');
  checkbox.checked = false;
  await fixture.run('handleFilterChange({ target: filterList.querySelectorAll("input[data-filter-id]")[0] })');
  const expected = original.filter(id => id !== 2);
  assert.deepEqual(Array.from(fixture.context.PopupApp.getSettings().adguard.filterIds), expected);

  fixture.elements.get('filterSearch').value = 'no matching filter';
  fixture.run('renderFilters()');
  fixture.elements.get('adguardEnabled').checked = false;
  await fixture.run('applyControls()');
  assert.deepEqual(Array.from(fixture.context.PopupApp.getSettings().adguard.filterIds), expected);
  assert.equal(fixture.context.PopupApp.getSettings().adguard.enabled, false);
});

test('ruleset quota counts selected filters hidden by search', async () => {
  const fixture = popup();
  fixture.rejectSave(true);
  fixture.run(`catalog = [{ id: 999, name: 'Extra' }];
    dashboardState = { maxEnabledStaticRulesets: 9 }; renderFilters()`);
  const [checkbox] = fixture.elements.get('filterList').querySelectorAll('input[data-filter-id]');
  checkbox.checked = true;
  await fixture.run('handleFilterChange({ target: filterList.querySelectorAll("input[data-filter-id]")[0] })');
  assert.equal(checkbox.checked, false);
  assert.match(fixture.elements.get('adguardStatus').textContent, /at most 9/);
});
