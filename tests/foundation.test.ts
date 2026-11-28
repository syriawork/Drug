import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  APP_DEFAULTS,
  AppConfigError,
  createAppConfig,
  resolveRendererIndexPath,
} from '../electron/config/app-config';
import { DRUG_MANAGER_API_VERSION, createDrugManagerApi } from '../electron/ipc/api';
import { IPC_CHANNELS, listIpcChannelNames } from '../electron/ipc/channels';
import {
  APP_STATUS_HEADING,
  APP_STATUS_LABEL,
  AppStatusError,
  createAppStatusPayload,
  createAppStatusProvider,
} from '../electron/services/app-status';
import { containsArabicCharacters, countArabicCharacters } from '../electron/util/text';
import {
  SECURITY_INVARIANTS,
  SecurityPolicyError,
  assertSecureWebPreferences,
  createSecureWebPreferences,
} from '../electron/window/security';

/** These tests need no file system access, no network access and no Electron runtime. */
const FAKE_PROJECT_ROOT = 'X:\\drug-manager';
const FAKE_PRELOAD_PATH = 'X:\\drug-manager\\dist\\electron\\preload.js';

function createTestStatusPayload(): AppStatusPayload {
  return createAppStatusPayload({
    appName: 'drug-manager',
    version: '0.1.0',
    electronVersion: '44.4.5',
    nodeVersion: '24.19.0',
    locale: 'ar',
    rtl: true,
    startedAt: new Date('2026-01-01T00:00:00.000Z'),
  });
}

describe('application configuration', () => {
  it('describes an Arabic RTL manager window', () => {
    const config = createAppConfig({
      projectRoot: FAKE_PROJECT_ROOT,
      isDevelopment: true,
      defaults: APP_DEFAULTS,
    });

    assert.equal(config.appName, 'drug-manager');
    assert.equal(config.windowTitle, 'مدير نظام الطلبات والمخزون');
    assert.ok(containsArabicCharacters(config.windowTitle));
    assert.equal(config.isDevelopment, true);
    assert.equal(config.windowBounds.width, APP_DEFAULTS.width);
    assert.equal(config.windowBounds.minHeight, APP_DEFAULTS.minHeight);
    assert.ok(config.indexPath.endsWith('index.html'));
    assert.ok(config.indexPath.includes('dist'));
    assert.ok(config.indexPath.includes('renderer'));
    assert.ok(Object.isFrozen(config));
  });

  it('rejects an empty project root', () => {
    assert.throws(() => resolveRendererIndexPath('   '), AppConfigError);
  });

  it('rejects unusable window bounds', () => {
    assert.throws(() => createAppConfig({
      projectRoot: FAKE_PROJECT_ROOT,
      isDevelopment: false,
      defaults: { ...APP_DEFAULTS, width: 0 },
    }), AppConfigError);

    assert.throws(() => createAppConfig({
      projectRoot: FAKE_PROJECT_ROOT,
      isDevelopment: false,
      defaults: { ...APP_DEFAULTS, height: -10 },
    }), AppConfigError);

    assert.throws(() => createAppConfig({
      projectRoot: FAKE_PROJECT_ROOT,
      isDevelopment: false,
      defaults: { ...APP_DEFAULTS, width: 9999, minWidth: 20000 },
    }), AppConfigError);

    assert.throws(() => createAppConfig({
      projectRoot: FAKE_PROJECT_ROOT,
      isDevelopment: false,
      defaults: { ...APP_DEFAULTS, minHeight: 12.5 },
    }), AppConfigError);

    assert.doesNotThrow(() => createAppConfig({
      projectRoot: FAKE_PROJECT_ROOT,
      isDevelopment: false,
      defaults: { ...APP_DEFAULTS, width: 1000, height: 700, minWidth: 900, minHeight: 600 },
    }));
  });
});

describe('renderer security policy', () => {
  it('keeps every security invariant on the hardened preferences', () => {
    const preferences = createSecureWebPreferences({
      preloadPath: FAKE_PRELOAD_PATH,
      isDevelopment: true,
    });

    assert.equal(preferences.contextIsolation, SECURITY_INVARIANTS.contextIsolation);
    assert.equal(preferences.nodeIntegration, SECURITY_INVARIANTS.nodeIntegration);
    assert.equal(preferences.sandbox, SECURITY_INVARIANTS.sandbox);
    assert.equal(preferences.webSecurity, SECURITY_INVARIANTS.webSecurity);
    assert.equal(preferences.webviewTag, SECURITY_INVARIANTS.webviewTag);
    assert.equal(preferences.allowRunningInsecureContent, false);
    assert.equal(preferences.preload, FAKE_PRELOAD_PATH);
    assert.equal(preferences.devTools, true);
    assert.doesNotThrow(() => assertSecureWebPreferences(preferences));

    const productionPreferences = createSecureWebPreferences({
      preloadPath: FAKE_PRELOAD_PATH,
      isDevelopment: false,
    });
    assert.equal(productionPreferences.devTools, false);
  });

  it('refuses a missing preload script', () => {
    assert.throws(
      () => createSecureWebPreferences({ preloadPath: '  ', isDevelopment: true }),
      SecurityPolicyError,
    );
  });

  it('detects a weakened configuration', () => {
    const preferences = createSecureWebPreferences({
      preloadPath: FAKE_PRELOAD_PATH,
      isDevelopment: true,
    });

    const weakenedOverrides: readonly Partial<typeof preferences>[] = [
      { contextIsolation: false },
      { nodeIntegration: true },
      { sandbox: false },
      { webSecurity: false },
      { webviewTag: true },
      { allowRunningInsecureContent: true },
      { preload: '' },
    ];

    for (const override of weakenedOverrides) {
      assert.throws(
        () => assertSecureWebPreferences({ ...preferences, ...override }),
        SecurityPolicyError,
      );
    }
  });
});

describe('ipc bridge', () => {
  it('exposes exactly the minimal frozen API surface', () => {
    const api = createDrugManagerApi(async () => createTestStatusPayload());

    // One entry per NAMED namespace on the frozen bridge. The assertion stays
    // exhaustive on purpose: a new key appearing here is a security decision that
    // must be made deliberately, so it may not arrive silently alongside a feature.
    assert.deepEqual(Object.keys(api).sort(), [
      'apiVersion',
      'auth',
      // Administrator-only LOCAL backup and restore, introduced after Stage 7.
      'backup',
      'getAppStatus',
      'medicines',
      'orderRequests',
      'orders',
      'settings',
      // Stage 14 adds the READ-ONLY movement audit namespace. The assertion stays
      // exhaustive on purpose: a new key appearing here is a security decision
      // that must be made deliberately.
      'stockLogs',
      'users',
    ]);
    assert.equal(api.apiVersion, DRUG_MANAGER_API_VERSION);
    assert.ok(Object.isFrozen(api));
    // Stage 7: the whole tree is frozen, so a renderer cannot replace an operation.
    assert.ok(Object.isFrozen(api.auth));
    assert.ok(Object.isFrozen(api.users));
    assert.ok(Object.isFrozen(api.medicines));
    assert.ok(Object.isFrozen(api.orderRequests));
    assert.ok(Object.isFrozen(api.settings));
    assert.ok(Object.isFrozen(api.orders));
    // Stage 14: the movement namespace is frozen on the same terms - a renderer
    // must not be able to replace the read with something of its own.
    assert.ok(Object.isFrozen(api.stockLogs));
    // Backup is the highest-privilege namespace on the bridge, so it is frozen on
    // exactly the same terms: a renderer cannot swap a restore for its own call.
    assert.ok(Object.isFrozen(api.backup));
    assert.deepEqual(Object.keys(api.medicines).sort(), [
      'addInboundStock',
      'list',
      'updateMaxQuantity',
    ]);
    // `channels.ts` is the authoritative surface, so these assertions are DERIVED
    // from it instead of duplicating its contents: a hand-maintained copy of the
    // registry is a second source of truth that rots silently (it went stale by
    // eight backup channels, then by two recovery channels). What is checked here
    // are the properties of that surface - well-formed, unique, contained in the
    // known namespaces, and present in the two namespaces a reviewer must never
    // lose from this list.
    const registered = [...listIpcChannelNames()].sort();
    assert.equal(new Set(registered).size, registered.length, 'channel names must be unique');
    for (const channel of registered) {
      assert.match(
        channel,
        /^drug-manager:[a-z-]+:[a-z-]+$/,
        `channel ${channel} does not follow the <app>:<area>:<verb> convention`,
      );
    }
    // An unknown AREA means an operation was added outside the reviewed contract;
    // a missing one means a whole namespace was silently dropped. Both fail here.
    const areas = new Set(registered.map((channel) => channel.split(':')[1] ?? ''));
    assert.deepEqual([...areas].sort(), [
      'app-status',
      'auth',
      'backup',
      'medicines',
      'order-requests',
      'orders',
      'settings',
      'stock-logs',
      'users',
    ]);
    // The eight backup channels are asserted BY NAME: they are the administrator-
    // only surface, they have no other suite, and a rename or a deletion is exactly
    // the regression this test exists to catch. No count is hard-coded.
    for (const channel of [
      IPC_CHANNELS.backupStatus,
      IPC_CHANNELS.backupConfigure,
      IPC_CHANNELS.backupChooseDirectory,
      IPC_CHANNELS.backupRun,
      IPC_CHANNELS.backupVerify,
      IPC_CHANNELS.backupRestorePreview,
      IPC_CHANNELS.backupRestore,
      IPC_CHANNELS.backupEvaluateSchedule,
    ]) {
      assert.ok(registered.includes(channel), `the backup channel ${channel} is not registered`);
    }
    // The recovery pair is asserted separately: both are Stage 16 operations and
    // both cross a durable local journal, so neither may vanish from the registry.
    for (const channel of [IPC_CHANNELS.orderRequestsListUnresolved, IPC_CHANNELS.orderRequestsResume]) {
      assert.ok(registered.includes(channel), `the recovery channel ${channel} is not registered`);
    }
  });

  it('routes getAppStatus through the registered channel', async () => {
    const usedChannels: string[] = [];
    const expectedPayload = createTestStatusPayload();

    const api = createDrugManagerApi(async (channel: string) => {
      usedChannels.push(channel);
      return expectedPayload;
    });

    const payload = await api.getAppStatus();

    assert.deepEqual(usedChannels, [IPC_CHANNELS.appStatus]);
    assert.deepEqual(payload, expectedPayload);
  });
});

describe('application status service', () => {
  it('reports an Arabic ready status', () => {
    const payload = createTestStatusPayload();

    assert.equal(payload.state, 'ready');
    assert.equal(payload.heading, APP_STATUS_HEADING);
    assert.equal(payload.label, APP_STATUS_LABEL);
    assert.ok(containsArabicCharacters(`${payload.heading}: ${payload.label}`));
    assert.equal(payload.rtl, true);
    assert.equal(payload.locale, 'ar');
    assert.equal(payload.startedAtIso, '2026-01-01T00:00:00.000Z');
    assert.ok(Object.isFrozen(payload));
  });

  it('returns a stable snapshot from the provider', () => {
    const provider = createAppStatusProvider({
      appName: 'drug-manager',
      version: '0.1.0',
      electronVersion: '44.4.5',
      nodeVersion: '24.19.0',
      locale: 'ar',
      rtl: true,
      startedAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    const first = provider();
    const second = provider();

    assert.equal(first, second);
    assert.equal(first.startedAtIso, second.startedAtIso);
  });

  it('rejects empty metadata and invalid dates', () => {
    assert.throws(() => createAppStatusPayload({
      appName: '',
      version: '0.1.0',
      electronVersion: '44.4.5',
      nodeVersion: '24.19.0',
      locale: 'ar',
      rtl: true,
      startedAt: new Date(),
    }), AppStatusError);

    assert.throws(() => createAppStatusPayload({
      appName: 'drug-manager',
      version: '0.1.0',
      electronVersion: '44.4.5',
      nodeVersion: '24.19.0',
      locale: 'ar',
      rtl: true,
      startedAt: new Date('not-a-date'),
    }), AppStatusError);
  });
});

describe('arabic text helpers', () => {
  it('detects and counts Arabic characters', () => {
    assert.equal(containsArabicCharacters('حالة التطبيق: يعمل'), true);
    assert.equal(containsArabicCharacters('drug-manager'), false);
    assert.ok(countArabicCharacters('حالة التطبيق') > 0);
    assert.equal(countArabicCharacters('drug-manager'), 0);
  });
});
