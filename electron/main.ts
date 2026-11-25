import { app, BrowserWindow, dialog, ipcMain, session } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createOperationIdentity } from '../functions/src/domain/operations';
import { OperationJournal } from './journal/operation-journal';
import { createManagerApplication } from './application';
import { APP_DEFAULTS, createAppConfig } from './config/app-config';
import { createFirebaseClients } from './config/firebase-bootstrap';

import { BackupFacade } from './backup/backup-facade';
import { FirestoreRestoreTarget, FirestoreSnapshotSource } from './backup/firestore-snapshot';
import { MaintenanceLock } from './backup/maintenance-lock';
import { DRUG_MANAGER_API_VERSION } from './ipc/api';
import { IPC_CHANNELS } from './ipc/channels';
import { createIpcHandlers } from './ipc/handlers/application-handlers';
import { createBackupHandlers } from './ipc/handlers/backup-handlers';
import {
  type RepositoryContext,
  FirestoreMedicinesRepository,
  FirestoreOrderRequestsRepository,
  FirestoreOrdersRepository,
  FirestoreSettingsRepository,
  FirestoreStockLogsRepository,
  FirestoreUsersRepository,
  createInboundStockTransactionFactory,
  createOrderProcessingTransactionFactory,
} from './repositories';
import { createAppStatusProvider } from './services/app-status';
import { FirebaseAuthService } from './services/firebase-auth';
import { FirestoreRestClient, generateAutoId } from './services/firestore-rest';
import { FirestoreOrderProcessingService } from './services/order-processing.service';
import { containsArabicCharacters, toCodePoints } from './util/text';
import { assertSecureWebPreferences, createSecureWebPreferences, createWindowOptions } from './window/security';

/**
 * Electron main process - Stage 7 (application / IPC boundary).
 *
 * Responsibilities:
 *  - create the hardened application window
 *  - compose the Stage 7 application layer over the Stage 5B repositories
 *  - register the named IPC channels (auth + five application operations)
 *  - own the Firestore REST access layer (typed client, no SDK at all)
 *  - block every navigation / new window / webview
 *  - optionally run a machine verifiable self-test (--self-test)
 *
 * REST-only rules (Stage 2 + Stage 3):
 *  - only the public REST APIs are used (built-in fetch)
 *  - all tokens (ID token, refresh token) remain strictly in Main process memory
 *  - Renderer receives only safe sanitized auth state; no token and no Firestore
 *    payload ever crosses the IPC bridge
 *  - Firestore authorization comes exclusively from Firebase Security Rules:
 *    every request carries the signed-in user's ID token
 *
 * WHAT THIS PROCESS IS, AND IS NOT, RESPONSIBLE FOR (Stage 7)
 *  - It OWNS the authentication session: the ID token, the refresh token and the
 *    expiry live here and nowhere else.
 *  - It WIRES the use cases; it does not contain them. The logic lives in
 *    `application/`, and this file only constructs the concrete repositories and
 *    hands them to `createManagerApplication`.
 *  - It never DECIDES authorization. A 403 from firestore.rules becomes an
 *    `AUTHORIZATION_DENIED` code that is reported to the renderer, not a verdict
 *    that is produced here. The single local check is session PRESENCE, which
 *    grants nothing.
 *  - It NEVER LETS AN INTERNAL FAILURE ESCAPE. Every application operation
 *    resolves with an `ApplicationResult`, so a rejected `invoke` - which
 *    Electron would populate from an Error's own enumerable properties - cannot
 *    happen.
 */

const SELF_TEST_FLAG = '--self-test';
const SELF_TEST_TIMEOUT_MS = 15000;

/** Stage 36A2A - single-instance ownership, acquired before any other work. */
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

/** The single main window, accessible by the `second-instance` handler. */
let mainWindow: BrowserWindow | null = null;
let secondInstanceNeedsFocus = false;

/** Focuses and restores the existing window when a second instance launches. */
function focusMainWindow(): void {
  const window = mainWindow;
  if (!window || window.isDestroyed()) {
    secondInstanceNeedsFocus = true;
    return;
  }
  secondInstanceNeedsFocus = false;
  if (window.isMinimized()) {
    window.restore();
  }
  if (!window.isVisible()) {
    window.show();
  }
  window.focus();
}

app.on('second-instance', () => {
  focusMainWindow();
});

const operationJournal = new OperationJournal(
  join(app.getPath('userData'), 'operation-journal'),
);

const isDevelopment = !app.isPackaged;
const isSelfTestRun = process.argv.includes(SELF_TEST_FLAG);

const config = createAppConfig({
  projectRoot: app.getAppPath(),
  isDevelopment,
  defaults: APP_DEFAULTS,
});

const { authService, firestoreClient } = createFirebaseClients(
  isDevelopment,
  process.env,
  (firebaseAuthConfig) => new FirebaseAuthService(firebaseAuthConfig),
  (firestoreConfig, auth) => new FirestoreRestClient({
    config: firestoreConfig,
    getAccessToken: () => (auth as FirebaseAuthService).getValidIdToken(),
  }),
);

/**
 * Stage 7: the application layer, wired to the repositories.
 *
 * Every repository is constructed here and nowhere else, and the application
 * layer receives only the Stage 5B CONTRACTS through `createManagerApplication`.
 * The order-processing service is the Stage 6 `FirestoreOrderProcessingService`,
 * bound to the REST client through the Stage 6 transaction factory: the R1-R4 /
 * W1-W5 sequence, the business rules and the bounded retry are used exactly as
 * they were and are not re-implemented for the UI.
 */
const repositoryContext: RepositoryContext = {
  client: firestoreClient,
  onWarning: (message) => log(`repository warning: ${message}`),
};

/** One shared users repository: the application layer and the backup admin gate read the same profiles. */
const usersRepository = new FirestoreUsersRepository(repositoryContext);

const orderProcessingService = new FirestoreOrderProcessingService(
  createOrderProcessingTransactionFactory(firestoreClient, {
    onWarning: (message) => log(`transaction warning: ${message}`),
  }),
  { onWarning: (message) => log(`processing warning: ${message}`) },
);

const application = createManagerApplication({
  session: authService,
  usersRepository,
  medicinesRepository: new FirestoreMedicinesRepository(repositoryContext),
  settingsRepository: new FirestoreSettingsRepository(repositoryContext),
  orderRequestsRepository: new FirestoreOrderRequestsRepository(repositoryContext),
  operationJournal,
  createOrderRequestIdentity: (uid, items) => {
    const operationId = randomUUID();
    const requestId = generateAutoId();
    return {
      operation: createOperationIdentity(operationId, 'reserve', {
        orderId: requestId,
        userId: uid,
        items,
      }),
      requestId,
    };
  },
  // Stage 12: READ-ONLY. The orders history/audit screen reads through this; the
  // repository exposes no create/update/delete, so nothing here can write an order.
  // Orders are created only by the Stage 6 transaction below.
  ordersRepository: new FirestoreOrdersRepository(repositoryContext),
  // Stage 14: READ-ONLY. The inventory movement audit screen reads through this;
  // the contract exposes only two list methods, so nothing here can write a
  // movement. Movements are produced by the Stage 6 transaction below and by the
  // mobile app - never by a Windows screen.
  stockLogsRepository: new FirestoreStockLogsRepository(repositoryContext),
  // Stage 15: the INBOUND STOCK RECEIPT. A factory, not a transaction, because a
  // retried receipt must re-read the medicine inside a fresh transaction.
  inboundStockTransactionFactory: createInboundStockTransactionFactory(firestoreClient),
  orderProcessing: orderProcessingService,
  onDiagnostic: (message) => log(`application: ${message}`),
});

/** Label describing the Firestore target without ever leaking credentials. */
function describeFirestoreTarget(): string {
  if (!firestoreClient.isConfigured()) {
    return 'unconfigured';
  }
  return firestoreClient.getConfig().emulatorHost !== undefined ? 'local-emulator' : 'configured-target';
}

const preloadPath = join(__dirname, 'preload.js');

const statusProvider = createAppStatusProvider({
  appName: config.appName,
  version: app.getVersion(),
  electronVersion: process.versions.electron ?? 'unknown',
  nodeVersion: process.versions.node,
  locale: 'ar',
  rtl: true,
  startedAt: new Date(),
});

function log(message: string): void {
  console.log(`[drug-manager] ${message}`);
}

/**
 * Registers the IPC handlers.
 *
 * Stage 7: the three authentication channels keep their Stage 2/3 behaviour -
 * the same `SignInResult` shape, the same `AuthenticationError` codes, the same
 * Arabic wording - but they now call the application service instead of the auth
 * service directly, so a successful sign-in also establishes the advisory display
 * name and role from the backend.
 *
 * The five data channels come from the handler factory, which is where the
 * "handlers call application services, never repositories" rule is enforced.
 */
function registerIpcHandlers(backupFacade: BackupFacade, maintenance: MaintenanceLock): void {
  ipcMain.handle(IPC_CHANNELS.appStatus, () => statusProvider());

  /**
   * Native directory picker for the administrator.
   *
   * It returns a PATH and nothing else. Choosing a directory cannot change a
   * setting by itself: `backup.configure` is a separate, admin-gated call that
   * re-validates the path (absolute, writable, not the key location).
   */
  ipcMain.handle(
    IPC_CHANNELS.backupChooseDirectory,
    async (): Promise<BackupOperationResult<string | null>> => {
      try {
        const result = mainWindow === null || mainWindow.isDestroyed()
          ? await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
          : await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'] });
        if (result.canceled || result.filePaths.length === 0) {
          return { ok: true, value: null };
        }
        return { ok: true, value: result.filePaths[0] ?? null };
      } catch (error: unknown) {
        log(`backup: directory picker failed: ${error instanceof Error ? error.message : 'unknown error'}`);
        return {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: 'the directory picker could not be opened',
          detail: 'DIALOG_FAILED',
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.authSignIn, async (_event, credentials: unknown) => {
    return application.auth.signIn(credentials);
  });

  ipcMain.handle(IPC_CHANNELS.authSignOut, async () => {
    application.auth.signOut();
  });

  ipcMain.handle(IPC_CHANNELS.authGetState, async () => {
    return application.auth.getState();
  });

  const applicationHandlers = createIpcHandlers({
    application,
    onDiagnostic: (message) => log(`ipc: ${message}`),
    isWriteBlocked: () => maintenance.isActive(),
  });
  for (const [channel, handler] of Object.entries(applicationHandlers)) {
    ipcMain.handle(channel, handler);
  }

  const backupHandlers = createBackupHandlers({
    facade: backupFacade,
    onDiagnostic: (message) => log(`ipc: ${message}`),
  });
  for (const [channel, handler] of Object.entries(backupHandlers)) {
    ipcMain.handle(channel, handler);
  }

  log(
    `ipc handlers registered: status + auth channels + ${Object.keys(applicationHandlers).length} application channels `
    + `+ backup (${Object.keys(backupHandlers).length} channels + directory picker)`,
  );
}

/** Denies every optional permission (camera, geolocation, notifications, ...). */
function hardenSession(): void {
  const defaultSession = session.defaultSession;
  defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    log(`denied permission request: ${permission}`);
    callback(false);
  });
  defaultSession.setPermissionCheckHandler(() => false);
  log('session hardening applied (all permission requests denied)');
}

/** Blocks navigation, pop-up windows and webview attachment for every web contents. */
function installContentGuards(): void {
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      log(`blocked window.open request: ${url}`);
      return { action: 'deny' };
    });
    contents.on('will-navigate', (event, url) => {
      event.preventDefault();
      log(`blocked navigation request: ${url}`);
    });
    contents.on('will-attach-webview', (event) => {
      event.preventDefault();
      log('blocked webview attachment');
    });
  });
}

/** Creates the single hardened manager window and loads the local UI. */
function createMainWindow(): BrowserWindow {
  const webPreferences = createSecureWebPreferences({ preloadPath, isDevelopment });
  assertSecureWebPreferences(webPreferences);

  const window = new BrowserWindow(createWindowOptions(config, webPreferences));

  window.once('ready-to-show', () => {
    window.show();
    log('window shown');
  });
  window.on('closed', () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
    log('window closed');
  });

  void window.loadFile(config.indexPath);
  log(`loading local UI: ${config.indexPath}`);
  return window;
}

/**
 * Records every request that is NOT a local file request. During the
 * self-test this list must stay empty unless mock endpoints are invoked.
 */
function installNetworkObserver(observedExternalRequests: string[]): void {
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    if (!details.url.startsWith('file:')) {
      observedExternalRequests.push(details.url);
      log(`observed external request: ${details.url}`);
    }
    callback({});
  });
}

/** Result of the DOM probe executed inside the renderer during the self-test. */
interface SelfTestProbe {
  readonly statusText: string;
  readonly statusCodePoints: readonly number[];
  readonly appTitleText: string;
  readonly documentDir: string | null;
  readonly documentLang: string | null;
  readonly apiVersion: string | null;
  readonly infoRowCount: number;
  readonly authModuleExposed: boolean;
  readonly authStateIsSafe: boolean;
  readonly nodeGlobalsAbsent: boolean;
}

/** Read-only DOM probe used by the self-test (it never modifies the UI). */
const SELF_TEST_PROBE_SCRIPT = `(async () => {
  const statusElement = document.getElementById('status-value');
  const titleElement = document.getElementById('app-title');
  const infoList = document.getElementById('info-list');
  const api = window.drugManager ? window.drugManager : null;
  const statusText = statusElement && statusElement.textContent ? statusElement.textContent : '';
  const authModuleExposed = !!(api && api.auth && typeof api.auth.signIn === 'function' && typeof api.auth.signOut === 'function');
  let authStateIsSafe = false;
  if (authModuleExposed) {
    try {
      const state = await api.auth.getState();
      authStateIsSafe = typeof state === 'object' && state !== null && typeof state.authenticated === 'boolean' && typeof state.refreshToken === 'undefined';
    } catch (e) {
      authStateIsSafe = false;
    }
  }
  return {
    statusText,
    statusCodePoints: Array.from(statusText, (character) => character.codePointAt(0) || 0),
    appTitleText: titleElement && titleElement.textContent ? titleElement.textContent : '',
    documentDir: document.documentElement.getAttribute('dir'),
    documentLang: document.documentElement.getAttribute('lang'),
    apiVersion: api ? api.apiVersion : null,
    infoRowCount: infoList ? infoList.querySelectorAll('dd').length : 0,
    authModuleExposed,
    authStateIsSafe,
    nodeGlobalsAbsent: typeof window.require === 'undefined' && typeof window.process === 'undefined'
  };
})()`;

/** Resolves as soon as the local UI finished loading, or rejects after a timeout. */
function waitForRendererReady(mainWindow: BrowserWindow, timeoutMs: number): Promise<void> {
  const { webContents } = mainWindow;
  if (!webContents.isLoadingMainFrame()) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onFinished = (): void => {
      clearTimeout(timer);
      webContents.removeListener('did-finish-load', onFinished);
      resolve();
    };
    const timer = setTimeout(() => {
      webContents.removeListener('did-finish-load', onFinished);
      reject(new Error(`renderer did not finish loading within ${timeoutMs} ms (url=${webContents.getURL()})`));
    }, timeoutMs);
    webContents.once('did-finish-load', onFinished);
  });
}

/** Waits until the window is actually visible (polls, so it cannot miss the event). */
async function waitForWindowShown(mainWindow: BrowserWindow, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!mainWindow.isDestroyed() && mainWindow.isVisible()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !mainWindow.isDestroyed() && mainWindow.isVisible();
}

/** Runs the machine-verifiable self-test, then exits with a status code. */
async function runSelfTest(mainWindow: BrowserWindow, observedExternalRequests: readonly string[]): Promise<void> {
  await waitForRendererReady(mainWindow, SELF_TEST_TIMEOUT_MS);
  const windowShown = await waitForWindowShown(mainWindow, 5000);

  const probe = (await mainWindow.webContents.executeJavaScript(SELF_TEST_PROBE_SCRIPT, true)) as SelfTestProbe;
  const payload = statusProvider();
  const expectedStatusText = `${payload.heading}: ${payload.label}`;

  const checks: Record<string, boolean> = {
    windowCreated: !mainWindow.isDestroyed(),
    windowVisible: windowShown,
    documentIsRtl: probe.documentDir === 'rtl',
    documentIsArabic: probe.documentLang === 'ar',
    appTitleRenderedAsArabic: containsArabicCharacters(probe.appTitleText),
    statusRenderedAsArabic: containsArabicCharacters(probe.statusText),
    statusTextComesFromMainViaIpc: probe.statusText === expectedStatusText,
    preloadApiVersionMatches: probe.apiVersion === DRUG_MANAGER_API_VERSION,
    infoRowsRenderedFromIpc: probe.infoRowCount > 0,
    authModuleExposedToRenderer: probe.authModuleExposed,
    authStateIsSafeAndTokensHidden: probe.authStateIsSafe,
    rendererHasNoNodeGlobals: probe.nodeGlobalsAbsent,
    noExternalNetworkRequests: observedExternalRequests.length === 0,
  };

  const failedChecks = Object.keys(checks).filter((name) => checks[name] !== true);
  const allPassed = failedChecks.length === 0;

  console.log(JSON.stringify({
    selfTest: allPassed ? 'PASS' : 'FAIL',
    failedChecks,
    checks,
    windowTitleCodePoints: toCodePoints(config.windowTitle),
    expectedStatusTextCodePoints: toCodePoints(expectedStatusText),
    actualStatusTextCodePoints: probe.statusCodePoints,
    observedExternalRequests,
    appName: payload.appName,
    appVersion: payload.version,
    electronVersion: payload.electronVersion,
    nodeVersion: payload.nodeVersion,
    indexPath: config.indexPath,
  }, null, 2));

  setTimeout(() => {
    app.exit(allPassed ? 0 : 1);
  }, 300);
}

function reportSelfTestFailure(error: unknown): void {
  console.log(JSON.stringify({
    selfTest: 'FAIL',
    error: error instanceof Error ? error.message : String(error),
  }, null, 2));
  setTimeout(() => {
    app.exit(1);
  }, 300);
}

app.on('window-all-closed', () => {
  backupFacade?.stop();
  app.quit();
});

/** Set once the window and the backup scheduler are alive. */
let backupFacade: BackupFacade | null = null;

void app.whenReady().then(async () => {
  await operationJournal.initialize();

  log(`starting ${config.appName} ${app.getVersion()} (electron ${process.versions.electron ?? 'unknown'}, dev=${String(isDevelopment)})`);

  const observedExternalRequests: string[] = [];
  if (isSelfTestRun) {
    installNetworkObserver(observedExternalRequests);
  }

  const maintenance = new MaintenanceLock();
  const firestoreConfig = firestoreClient.getConfig();
  const facade = new BackupFacade({
    settingsPath: join(app.getPath('userData'), 'backup', 'settings.json'),
    workDirectory: join(app.getPath('userData'), 'backup'),
    // A visible, ordinary folder: a backup the operator cannot find is not a backup.
    defaultPrimaryPath: join(app.getPath('documents'), 'Drug Manager Backups'),
    // Deliberately OUTSIDE every backup destination, and outside the backup work
    // directory, so copying backups never copies the key that decrypts them.
    defaultKeyFilePath: join(app.getPath('userData'), 'backup-key', 'backup-key.json'),
    journalDirectory: join(app.getPath('userData'), 'operation-journal'),
    appVersion: app.getVersion(),
    projectId: firestoreConfig.projectId,
    databaseId: firestoreConfig.databaseId,
    snapshotSource: new FirestoreSnapshotSource({
      client: firestoreClient,
      onDiagnostic: (message) => log(`backup: ${message}`),
    }),
    restoreTarget: new FirestoreRestoreTarget({ client: firestoreClient }),
    session: authService,
    profiles: usersRepository,
    maintenance,
    onDiagnostic: (message) => log(`backup: ${message}`),
  });
  try {
    await facade.initialize();
    backupFacade = facade;
  } catch (error: unknown) {
    // A broken settings file must not stop the application from opening; the
    // backup view reports the failure and the administrator can fix it.
    log(`backup: local backup could not be initialised: ${error instanceof Error ? error.message : 'unknown error'}`);
    backupFacade = facade;
  }

  installContentGuards();
  hardenSession();
  registerIpcHandlers(facade, maintenance);

  mainWindow = createMainWindow();
  if (secondInstanceNeedsFocus) {
    mainWindow.once('ready-to-show', focusMainWindow);
  }

  if (isSelfTestRun) {
    runSelfTest(mainWindow, observedExternalRequests).catch(reportSelfTestFailure);
    return;
  }

  log('stage 7 ready - application layer + IPC boundary over Firebase Auth REST + Firestore REST');
  log(`firestore target: ${describeFirestoreTarget()} (rules-enforced REST, no SDK, no privileged credentials)`);
}).catch((error: unknown) => {
  log(`startup failed: ${error instanceof Error ? error.message : String(error)}`);
  app.quit();
});