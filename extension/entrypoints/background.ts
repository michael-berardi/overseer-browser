import { DebuggerBridge, trustedDebuggerPopup } from '../src/debugger_bridge';
import { queryDom, validateDomQuery } from '../src/dom_query';
import { handleRecordingAlarm, recordCommand, recordingPopup, recordingCleanup } from '../src/recording_bridge';
import {
  COMMANDS,
  EXTENSION_ID,
  MAX_NATIVE_FRAME_BYTES,
  MAX_UPLOAD_BYTES,
  NATIVE_HOST_NAME,
  type Command,
  type MeetingDetection,
  type NativeOutbound,
  type NativeRequest,
  type UpdateAction,
  type UpdateStatus,
  isBoundedNativeFrame,
  isMeetingDetection,
  isNativeHandshakeAck,
  isNativeHostError,
  isNativeMeetingAck,
  isUpdateAction,
  isUpdateStatus,
  parseNativeRequest,
  responseError,
  responseOk,
  serializedFrameBytes,
} from '../src/protocol';
import { AutomationError, runChooserUpload, runInIsolatedWorld, runPageEvaluation, runWaitFor, type AutomationAction, type SnapshotNode } from '../src/automation';
import { ObserveDeltaStore, computeObserveDelta } from '../src/observe_delta';
import { WaitError, parseWaitTarget } from '../src/wait';
import { getPermissionState, isNavigableUrl, normalizeSiteAccess } from '../src/permissions';
import { MeetingDeduper, PendingMeetingQueue, parseMeetingUrl } from '../src/meeting';
import { SessionError, normalizeMobileWindow, type MobileWindowRequest, type SessionState } from '../src/session';
import { SessionRegistry, normalizeSessionKey } from '../src/session_registry';
import { captureScreenshot, requireActiveScreenshotTarget, runWithVisibleOwnedWindowBestEffort, ScreenshotError } from '../src/screenshot';

const COMMAND_TIMEOUT_MS = 45_000;
const NATIVE_HANDSHAKE_TIMEOUT_MS = 5_000;
const NAVIGATION_TIMEOUT_MS = 15_000;
const MAX_BATCH_ACTIONS = 20;
const MAX_PARALLEL_BATCH_ACTIONS = 8;
const MAX_UPLOAD_FILES = 16;
const MAX_UPLOAD_CHUNKS = 32;
const MAX_UPLOAD_CHUNK_BYTES = 256 * 1024;
export const MAX_INCOMPLETE_UPLOADS = 8;
export const MAX_INCOMPLETE_UPLOAD_BYTES = 32 * 1024 * 1024;
const UPLOAD_TTL_MS = 60_000;
const MEETING_RETRY_MS = 5_000;
const CONSOLE_LEASE_MS = 60_000;
export const NETWORK_LEASE_MS = 60_000;
export const MAX_BEACON_ENTRIES = 100;
const CAPABILITY_STORAGE_KEY = 'overseer.capability.evaluate.v1';
const CONNECTION_STORAGE_KEY = 'overseer.connection.enabled.v1';
const NATIVE_RECONNECT_ALARM = 'overseer.native.reconnect.v1';
const UPDATE_CHECK_ID = 'update-check-v1';
// The host answers from a small local file; its own 24 h cache bounds the network check.
const UPDATE_STATUS_REFRESH_MS = 10_000;
const TAKEOVER_STORAGE_KEY = 'overseer.takeover.requested.v1';
const BATCHABLE_COMMANDS: ReadonlySet<Command> = new Set([
  'windows.resize', 'tabs.list', 'tabs.create', 'tabs.select', 'tabs.focus', 'tabs.close', 'tabs.return',
  'navigate', 'back', 'forward', 'reload', 'snapshot', 'observe', 'click', 'hover', 'fill',
  'type', 'select', 'press', 'scroll', 'evaluate', 'console.start', 'console.read',
  'console.stop', 'network.read', 'screenshot.visible', 'screenshot.element',
]);
// network.start and network.stop are session-scoped setup, not batchable page actions.
const PARALLEL_BATCH_COMMANDS: ReadonlySet<Command> = new Set([
  'tabs.list', 'snapshot', 'observe', 'network.read',
]);
type TimerHandle = number | NodeJS.Timeout;


interface InflightRequest {
  cancelled: boolean;
  sessionKey?: string;
  deadlineAt?: number;
  timedOut?: boolean;
  cancelSignal?: Promise<never>;
  cancelSignalReject?: (error: DispatchError) => void;
}
interface NormalizedDispatchError {
  code: string;
  message: string;
  reason?: string;
  fallback?: string;
}

interface BatchAction {
  command: Command;
  params?: Record<string, unknown>;
}

type BatchResult =
  | { ok: true; result: unknown }
  | { ok: false; error: NormalizedDispatchError };


interface UploadFilePayload {
  filename: string;
  mimeType: string;
  contentBase64: string;
}

interface UploadFileState {
  filename: string;
  mimeType: string;
  total: number;
  nextIndex: number;
  chunks: Uint8Array[];
}

interface UploadState {
  tabId: number;
  ref: string;
  fileTotal: number;
  nextFileIndex: number;
  current?: UploadFileState;
  files: UploadFilePayload[];
  bytes: number;
  chunks: number;
  expiresAt: number;
}

export class UploadAssembler {
  private readonly uploads = new Map<string, UploadState>();
  private retainedByteCount = 0;
  private pruneTimer: TimerHandle | undefined;
  constructor(private readonly uploadTtlMs = UPLOAD_TTL_MS) {}


  get size(): number {
    return this.uploads.size;
  }

  dropTab(tabId: number): void {
    for (const [key, state] of this.uploads) if (state.tabId === tabId) this.deleteUpload(key);
    this.schedulePrune();
  }

  get retainedBytes(): number {
    return this.retainedByteCount;
  }
  addChunk(params: Record<string, unknown>, tabId = -1, ref = typeof params.ref === 'string' ? params.ref : '', sessionKey = 'default'):
    | { complete: false; received: number; total: number; filesReceived: number; fileTotal: number }
    | { complete: true; files: UploadFilePayload[] } {
    const uploadId = JSON.stringify([sessionKey, readString(params, 'upload_id', 128)]);
    const fileIndex = optionalInteger(params, 'file_index') ?? 0;
    const fileTotal = optionalInteger(params, 'file_total') ?? 1;
    if (fileIndex < 0 || fileIndex >= fileTotal || fileTotal < 1 || fileTotal > MAX_UPLOAD_FILES) {
      throw new DispatchError('invalid_upload', `Uploads must contain 1–${MAX_UPLOAD_FILES} files in declared order.`);
    }
    const index = readInteger(params, 'index', 0, MAX_UPLOAD_CHUNKS - 1);
    const total = readInteger(params, 'total', 1, MAX_UPLOAD_CHUNKS);
    const filename = readString(params, 'filename', 255);
    const mimeType = readString(params, 'mime_type', 128);
    const chunk = params.chunk === '' && index === 0 && total === 1
      ? ''
      : readString(params, 'chunk', MAX_UPLOAD_CHUNK_BYTES * 2);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(chunk) || chunk.length % 4 !== 0) {
      throw new DispatchError('invalid_upload', 'Upload chunks must be base64 encoded.');
    }
    const decoded = decodeBase64(chunk);
    if (decoded.byteLength > MAX_UPLOAD_CHUNK_BYTES) {
      throw new DispatchError('upload_chunk_too_large', 'Upload chunk exceeds the 256 KiB limit.');
    }
    if (index >= total) throw new DispatchError('invalid_upload', 'Upload chunk index is outside total.');
    this.prune();
    let state = this.uploads.get(uploadId);
    if (!state) {
      if (this.uploads.size >= MAX_INCOMPLETE_UPLOADS) {
        throw new DispatchError('upload_capacity_exceeded', 'Too many incomplete uploads; finish or retry later.');
      }
      if (fileIndex !== 0 || index !== 0) {
        throw new DispatchError('invalid_upload_order', 'Upload chunks and files must arrive in declared order.');
      }
      state = {
        tabId,
        ref,
        fileTotal,
        nextFileIndex: 0,
        files: [],
        bytes: 0,
        chunks: 0,
        expiresAt: Date.now() + this.uploadTtlMs,
      };
      this.uploads.set(uploadId, state);
    }
    if (state.tabId !== tabId || state.ref !== ref) {
      this.deleteUpload(uploadId);
      this.schedulePrune();
      throw new DispatchError('upload_context_mismatch', 'Upload continuation does not match its original tab and element.');
    }
    if (state.fileTotal !== fileTotal || fileIndex !== state.nextFileIndex) {
      this.deleteUpload(uploadId);
      this.schedulePrune();
      throw new DispatchError('invalid_upload_order', 'Upload chunks and files must arrive in declared order.');
    }
    state.current ??= { filename, mimeType, total, nextIndex: 0, chunks: [] };
    const current = state.current;
    if (
      current.filename !== filename ||
      current.mimeType !== mimeType ||
      current.total !== total ||
      current.nextIndex !== index
    ) {
      this.deleteUpload(uploadId);
      this.schedulePrune();
      throw new DispatchError('invalid_upload_order', 'Upload chunks and metadata must remain stable and arrive in order.');
    }
    if (this.retainedByteCount + decoded.byteLength > MAX_INCOMPLETE_UPLOAD_BYTES) {
      this.deleteUpload(uploadId);
      this.schedulePrune();
      throw new DispatchError('upload_memory_limit', 'Incomplete uploads reached the 32 MiB memory limit; retry after active uploads finish.');
    }
    current.chunks.push(decoded);
    this.retainedByteCount += decoded.byteLength;
    current.nextIndex += 1;
    state.bytes += decoded.byteLength;
    state.chunks += 1;
    state.expiresAt = Date.now() + this.uploadTtlMs;
    this.schedulePrune();
    if (state.bytes > MAX_UPLOAD_BYTES) {
      this.deleteUpload(uploadId);
      this.schedulePrune();
      throw new DispatchError('upload_too_large', 'Upload file set exceeds the 8 MiB limit.');
    }
    if (state.chunks > MAX_UPLOAD_CHUNKS) {
      this.deleteUpload(uploadId);
      this.schedulePrune();
      throw new DispatchError('upload_too_many_chunks', `Upload file sets are limited to ${MAX_UPLOAD_CHUNKS} chunks.`);
    }
    if (current.nextIndex < current.total) {
      return {
        complete: false,
        received: current.nextIndex,
        total: current.total,
        filesReceived: state.files.length,
        fileTotal,
      };
    }
    const bytes = new Uint8Array(current.chunks.reduce((sum, part) => sum + part.byteLength, 0));
    let offset = 0;
    for (const part of current.chunks) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    state.files.push({ filename, mimeType, contentBase64: encodeBase64(bytes) });
    state.current = undefined;
    state.nextFileIndex += 1;
    if (state.nextFileIndex < state.fileTotal) {
      return {
        complete: false,
        received: 0,
        total: 0,
        filesReceived: state.files.length,
        fileTotal,
      };
    }
    this.deleteUpload(uploadId);
    this.schedulePrune();
    return { complete: true, files: state.files };
  }

  clear(): void {
    this.uploads.clear();
    this.retainedByteCount = 0;
    clearTimeout(this.pruneTimer);
    this.pruneTimer = undefined;
  }
  private prune(): void {
    const now = Date.now();
    for (const [key, state] of this.uploads) {
      if (state.expiresAt <= now) this.deleteUpload(key);
    }
    this.schedulePrune();
  }

  private deleteUpload(uploadId: string): void {
    const state = this.uploads.get(uploadId);
    if (!state) return;
    this.retainedByteCount = Math.max(0, this.retainedByteCount - state.bytes);
    this.uploads.delete(uploadId);
  }

  private schedulePrune(): void {
    if (this.pruneTimer !== undefined) clearTimeout(this.pruneTimer);
    this.pruneTimer = undefined;
    if (this.uploads.size === 0) return;
    const nextExpiry = Math.min(...[...this.uploads.values()].map((state) => state.expiresAt));
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = undefined;
      this.prune();
    }, Math.max(1, nextExpiry - Date.now()));
  }
}
function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, Math.min(index + 0x8000, bytes.length)));
  }
  return btoa(binary);
}

// Tabs with a live in-page console capture. Restoration only pays for a
// page-world script call when a capture was actually installed; lease expiry
// or navigation may leave a stale entry, which costs one harmless no-op
// cleanup call and is then removed.
const CONSOLE_CAPTURE_KEYS_STORAGE_KEY = 'overseer.console.captureKeys.v1';
const NETWORK_CAPTURE_KEYS_STORAGE_KEY = 'overseer.network.captureKeys.v1';
const consoleCaptureTabs = new Set<number>();
const networkCaptureTabs = new Set<number>();
const consoleCaptureKeys = new Map<number, string>();
const networkCaptureKeys = new Map<number, string>();
let captureKeysRestored = false;
let captureKeysRestorePromise: Promise<void> | undefined;
let captureKeysPersistChain: Promise<void> = Promise.resolve();

function loadCaptureKeyMap(raw: unknown, prefix: string, keys: Map<number, string>, tabs: Set<number>): void {
  if (!raw || typeof raw !== 'object') return;
  for (const [rawTabId, key] of Object.entries(raw as Record<string, unknown>)) {
    const tabId = Number(rawTabId);
    if (!Number.isInteger(tabId) || tabId < 0) continue;
    if (typeof key !== 'string' || !key.startsWith(`${prefix}:`)) continue;
    if (!keys.has(tabId)) keys.set(tabId, key);
    tabs.add(tabId);
  }
}

async function restoreCaptureKeys(): Promise<void> {
  if (captureKeysRestored) return;
  const sessionStorage = chrome.storage?.session;
  if (!sessionStorage) {
    captureKeysRestored = true;
    return;
  }
  captureKeysRestorePromise ??= (async () => {
    try {
      const stored = await sessionStorage.get([CONSOLE_CAPTURE_KEYS_STORAGE_KEY, NETWORK_CAPTURE_KEYS_STORAGE_KEY]);
      loadCaptureKeyMap(stored[CONSOLE_CAPTURE_KEYS_STORAGE_KEY], 'overseer.console', consoleCaptureKeys, consoleCaptureTabs);
      loadCaptureKeyMap(stored[NETWORK_CAPTURE_KEYS_STORAGE_KEY], 'overseer.network', networkCaptureKeys, networkCaptureTabs);
    } catch {
      // Session storage restore is best-effort.
    } finally {
      captureKeysRestored = true;
    }
  })();
  await captureKeysRestorePromise;
}

function serializeCaptureKeys(keys: Map<number, string>): Record<string, string> {
  return Object.fromEntries([...keys.entries()].map(([tabId, key]) => [String(tabId), key]));
}

function persistCaptureKeys(): Promise<void> {
  const sessionStorage = chrome.storage?.session;
  if (!sessionStorage) return Promise.resolve();
  const write = async (): Promise<void> => {
    try {
      const consoleObj = serializeCaptureKeys(consoleCaptureKeys);
      const networkObj = serializeCaptureKeys(networkCaptureKeys);
      const updates: Record<string, Record<string, string>> = {};
      const removals: string[] = [];
      if (Object.keys(consoleObj).length > 0) updates[CONSOLE_CAPTURE_KEYS_STORAGE_KEY] = consoleObj;
      else removals.push(CONSOLE_CAPTURE_KEYS_STORAGE_KEY);
      if (Object.keys(networkObj).length > 0) updates[NETWORK_CAPTURE_KEYS_STORAGE_KEY] = networkObj;
      else removals.push(NETWORK_CAPTURE_KEYS_STORAGE_KEY);
      if (Object.keys(updates).length > 0) await sessionStorage.set(updates);
      for (const key of removals) await sessionStorage.remove(key);
    } catch {
      // Session storage persistence is best-effort.
    }
  };
  const next = captureKeysPersistChain.then(write, write);
  captureKeysPersistChain = next.then(() => undefined, () => undefined);
  return next;
}

function getOrCreateCaptureKey(store: Map<number, string>, tabId: number, prefix: string): { key: string; created: boolean } {
  const existing = store.get(tabId);
  if (existing) return { key: existing, created: false };
  const key = `${prefix}:${crypto.randomUUID()}`;
  store.set(tabId, key);
  return { key, created: true };
}

const sessionRegistry = new SessionRegistry(async (tabId) => {
  await debuggerBridge.revoke(tabId);
  uploads.dropTab(tabId);
  observeDeltas.drop(tabId);
  await restoreCaptureKeys();
  const hadConsole = consoleCaptureTabs.delete(tabId) || consoleCaptureKeys.has(tabId);
  const hadNetwork = networkCaptureTabs.delete(tabId) || networkCaptureKeys.has(tabId);
  if (!hadConsole && !hadNetwork) {
    return;
  }
  try {
    if (hadConsole) await restorePageConsole(tabId);
  } finally {
    try {
      if (hadNetwork) await restorePageNetwork(tabId);
    } finally {
      const deletedConsole = consoleCaptureKeys.delete(tabId);
      const deletedNetwork = networkCaptureKeys.delete(tabId);
      if (deletedConsole || deletedNetwork) await persistCaptureKeys();
    }
  }
});
// Disabled until the operator approves Chrome's required installation permission.
const debuggerBridge = new DebuggerBridge(async (session, tabId) => (await sessionRegistry.get(session)).ownsTab(tabId));
const deduper = new MeetingDeduper();
const pendingMeetings = new PendingMeetingQueue();
const uploads = new UploadAssembler();
const observeDeltas = new ObserveDeltaStore();
const tabMutationQueues = new Map<number, Promise<unknown>>();
const MUTATING_ACTION_KINDS: ReadonlySet<string> = new Set([
  'click', 'hover', 'fill', 'type', 'select', 'press', 'scroll', 'element_rect', 'upload',
]);

/**
 * Serialize mutations per tab so concurrent agents driving one browser cannot
 * interleave clicks, fills, and navigations on the same tab. Reads
 * (snapshot/observe/console/network) and waits stay concurrent, and mutations
 * on distinct tabs still run in parallel. Queue entries run even when the
 * predecessor failed, and the entry is dropped once it is the settled tail.
 */
export function enqueueTabMutation<T>(tabId: number, work: () => Promise<T>): Promise<T> {
  const tail = tabMutationQueues.get(tabId) ?? Promise.resolve();
  const result = tail.then(work, work);
  tabMutationQueues.set(tabId, result);
  const release = (): void => {
    if (tabMutationQueues.get(tabId) === result) tabMutationQueues.delete(tabId);
  };
  void result.then(release, release);
  return result;
}
const inflight = new Map<string, InflightRequest>();
let nativeEnabled = false;
let nativePort: chrome.runtime.Port | null = null;
let nativeHandshakeTimer: TimerHandle | undefined;
let updateStatus: UpdateStatus | null = null;
let updateRequestedAtMs = 0;
let reconnectTimer: TimerHandle | undefined;
let reconnectDelayMs = 250;
let meetingRetryTimer: TimerHandle | undefined;
let connected = false;
let lastNativeError: { code: string; message: string; reason?: string; fallback?: string } | null = null;
let evaluateEnabled = false;
let takeoverRequested = false;
const meetingSessionStore = chrome.storage.session;
let meetingStateReady: Promise<void> = Promise.resolve();
let meetingPersistChain: Promise<void> = Promise.resolve();
let backgroundStateReady: Promise<void> = Promise.resolve();

const COMMAND_PARAM_KEYS: Record<Command | 'debugger.input' | 'debugger.network' | 'debugger.status', readonly string[]> = {
  'debugger.input': ['tab_id', 'op', 'x', 'y', 'key', 'text'],
  'debugger.network': ['tab_id', 'action'],
  'debugger.status': ['tab_id'],
  'health.status': ['capabilities_only'],
  'sessions.start': ['name', 'mobile', 'width', 'height', 'user_window'],
  'sessions.stop': [],
  'sessions.list': [],
  'windows.resize': ['width', 'height', 'left', 'top'],
  'tabs.list': [],
  'tabs.create': ['url', 'wait_until', 'window', 'focus'],
  'tabs.select': ['tab_id'],
  'tabs.focus': ['tab_id'],
  'tabs.close': ['tab_id'],
  'tabs.borrow': ['tab_id'],
  'tabs.return': ['tab_id'],
  navigate: ['tab_id', 'url', 'wait_until', 'focus', 'window'],
  back: ['tab_id', 'wait_until'],
  forward: ['tab_id', 'wait_until'],
  reload: ['tab_id', 'wait_until'],
  snapshot: ['tab_id', 'max_nodes'],
  observe: ['tab_id', 'max_nodes', 'changes'],
  'wait.for': ['tab_id', 'timeout_ms', 'ready', 'url_contains', 'text', 'absent', 'selector', 'state', 'dom_stable_ms'],
  click: ['tab_id', 'ref'],
  hover: ['tab_id', 'ref'],
  fill: ['tab_id', 'ref', 'value'],
  type: ['tab_id', 'ref', 'text'],
  select: ['tab_id', 'ref', 'value'],
  press: ['tab_id', 'ref', 'key', 'code'],
  scroll: ['tab_id', 'ref', 'x', 'y'],
  evaluate: ['tab_id', 'source'],
  'dom.query': ['tab_id', 'query'],
  'screenshot.visible': ['tab_id', 'format'],
  'screenshot.element': ['tab_id', 'ref', 'format'],
  upload: ['tab_id', 'ref', 'upload_id', 'index', 'total', 'chunk', 'filename', 'mime_type', 'file_index', 'file_total', 'via'],
  batch: ['actions', 'stop_on_error', 'max_parallel'],
  'console.start': ['tab_id', 'clear'],
  'console.read': ['tab_id', 'clear'],
  'console.stop': ['tab_id', 'clear'],
  'network.start': ['tab_id'],
  'network.stop': ['tab_id'],
  'network.read': ['tab_id', 'limit'],
  'takeover.prompt': [],
  'takeover.resume': [],
  'extension.reload': [],
  cancel: ['request_id'],
  'record.start': ['fps', 'seconds', 'max_bytes'],
  'record.restart': ['fps', 'seconds', 'max_bytes'],
  'record.status': [], 'record.stop': [], 'record.chunk': ['index'], 'record.clear': [],
  'capture.start': [],
  'capture.stop': [],
};

export function assertKnownCommandParams(command: Command | 'debugger.input' | 'debugger.network' | 'debugger.status', params: Record<string, unknown>): void {
  const allowed = COMMAND_PARAM_KEYS[command];
  if (Object.keys(params).some((key) => !allowed.includes(key))) {
    throw new DispatchError('invalid_params', 'The request contains unsupported parameters for this command.');
  }
}

export function connectionEnabledFromStored(stored: unknown): boolean {
  return stored !== false;
}

async function restoreBackgroundState(): Promise<void> {
  const [localResult, sessionResult] = await Promise.all([
    browser.storage.local.get([CONNECTION_STORAGE_KEY, CAPABILITY_STORAGE_KEY]).then(
      (values) => ({ ok: true as const, values }),
      () => ({ ok: false as const, values: {} as Record<string, unknown> }),
    ),
    browser.storage.session.get([TAKEOVER_STORAGE_KEY]).then(
      (values) => ({ ok: true as const, values }),
      () => ({ ok: false as const, values: {} as Record<string, unknown> }),
    ),
  ]);
  nativeEnabled = localResult.ok ? connectionEnabledFromStored(localResult.values[CONNECTION_STORAGE_KEY]) : false;
  evaluateEnabled = localResult.ok && localResult.values[CAPABILITY_STORAGE_KEY] === true;
  takeoverRequested = sessionResult.ok && sessionResult.values[TAKEOVER_STORAGE_KEY] === true;
}

function configureReconnectAlarm(enabled: boolean): void {
  if (!chrome.alarms) return;
  if (enabled) {
    chrome.alarms.create(NATIVE_RECONNECT_ALARM, { periodInMinutes: 1 });
  } else {
    void chrome.alarms.clear(NATIVE_RECONNECT_ALARM);
  }
}

function startBackground(): void {
  meetingStateReady = Promise.allSettled([
    deduper.restore(meetingSessionStore),
    pendingMeetings.restore(meetingSessionStore),
  ]).then(() => undefined);
  backgroundStateReady = restoreBackgroundState();
  if (chrome.alarms) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === NATIVE_RECONNECT_ALARM) {
        void backgroundStateReady.then(() => {
          if (nativeEnabled && !connected) connectNative();
        });
      } else {
        void handleRecordingAlarm(alarm.name).catch(() => {});
      }
    });
  }
  chrome.runtime.onStartup?.addListener(() => {
    void backgroundStateReady.then(() => {
      configureReconnectAlarm(nativeEnabled);
      if (nativeEnabled && !connected) connectNative();
    });
  });
  chrome.runtime.onInstalled?.addListener(() => {
    const legacyPrefix = 'overseer.telemetry.';
    void browser.storage.local.remove([
      'consent.v2', 'install-id.v2', 'heartbeat-day.v2',
      'usage-day.v2', 'pending-usage.v2', 'inflight-usage.v2',
    ].map((key) => legacyPrefix + key)).catch(() => {
      console.error('Could not remove obsolete local privacy data.');
    });
    void normalizeSiteAccess().catch(() => {
      // Keep the secure default if normalization cannot complete during install/update.
    });
    void backgroundStateReady.then(() => {
      configureReconnectAlarm(nativeEnabled);
      if (nativeEnabled && !connected) connectNative();
    });
  });
  void backgroundStateReady.then(() => {
    configureReconnectAlarm(nativeEnabled);
    if (nativeEnabled) connectNative();
  });
  // Observation deltas are per document: a navigation or tab removal
  // invalidates the stored baseline without retaining any page data.
  if (chrome.runtime.getManifest?.()?.permissions?.includes('debugger')) {
    debuggerBridge.listen();
  }
  chrome.tabs.onUpdated.addListener((updatedTabId, changeInfo) => {
    if (changeInfo.url !== undefined || changeInfo.status === 'loading') observeDeltas.drop(updatedTabId);
  });
  chrome.tabs.onRemoved.addListener((removedTabId) => {
    observeDeltas.drop(removedTabId);
    uploads.dropTab(removedTabId);
    void recordingCleanup(removedTabId).catch(() => {});
    void (async () => {
      await restoreCaptureKeys();
      consoleCaptureTabs.delete(removedTabId);
      networkCaptureTabs.delete(removedTabId);
      const deletedConsole = consoleCaptureKeys.delete(removedTabId);
      const deletedNetwork = networkCaptureKeys.delete(removedTabId);
      if (deletedConsole || deletedNetwork) await persistCaptureKeys();
    })();
  });
  chrome.windows?.onRemoved?.addListener((removedWindowId) => {
    void sessionRegistry.handleWindowRemoved(removedWindowId).catch(() => {});
  });
  chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;
    const value = message as Record<string, unknown>;
    if (typeof value.kind === 'string' && value.kind.startsWith('debugger_')) {
      if (!isTrustedPopupSender(_sender) || !trustedDebuggerPopup(_sender)) return false;
      void (async () => {
        if (value.kind === 'debugger_remove') { await debuggerBridge.revokeAll(); return { ok: true }; }
        const session = normalizeSessionKey(value.session_key);
        const tabId = readInteger(value, 'tab_id', 1);
        const owner = await sessionRegistry.get(session);
        if (!await owner.ownsTab(tabId)) throw new Error('Tab is not session-owned.');
        if (value.kind === 'debugger_revoke') { await debuggerBridge.revoke(tabId); return { ok: true }; }
        if (value.kind === 'debugger_authorize') {
          const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          if (active?.id !== tabId || await owner.getSelectedTabId() !== tabId) throw new Error('Activate the session-selected tab and review consent again.');
          await debuggerBridge.authorize(session, tabId, readString(value, 'origin', 4096));
        } else if (value.kind !== 'debugger_status') throw new Error('Unknown debugger popup action.');
        return { ok: true, ...await debuggerBridge.status(session, tabId) };
      })().then(sendResponse, e => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    if (typeof value.kind === 'string' && ['record_pending', 'record_approve', 'record_deny'].includes(value.kind)) {
      if (!isTrustedPopupSender(_sender)) return false;
      void recordingPopup(value, async p => {
        const owner = await sessionRegistry.get(p.session);
        const [active] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
        return await owner.ownsTab(p.tabId) && active?.id === p.tabId && await owner.getSelectedTabId() === p.tabId;
      }).then(sendResponse, e => sendResponse({error: String(e)}));
      return true;
    }
    if (value.kind === 'meeting_detected_local') {
      if (!isTrustedMeetingSender(_sender)) return false;
      const candidate = value.payload;
      const payload = candidate && typeof candidate === 'object'
        ? {
            version: 1 as const,
            detection_id: (candidate as Record<string, unknown>).detection_id,
            provider: (candidate as Record<string, unknown>).provider,
            meeting_key: (candidate as Record<string, unknown>).meeting_key,
            detected_at_ms: (candidate as Record<string, unknown>).detected_at_ms,
          }
        : candidate;
      if (isMeetingDetection(payload)) {
        void meetingStateReady.then(async () => {
          if (deduper.accept(payload)) {
            pendingMeetings.enqueue(payload);
            await persistMeetingState();
            flushPendingMeetings();
            sendResponse({ ok: true, queued: true });
          } else {
            sendResponse({ ok: true, suppressed: true });
          }
        });
      } else {
        sendResponse({ ok: false, error: 'invalid_detection' });
      }
      return true;
    }
    if (!isTrustedPopupSender(_sender)) return false;
    if (value.kind === 'set_connection' && typeof value.enabled === 'boolean') {
      void setConnectionEnabled(value.enabled)
        .then(() => sendResponse({ enabled: nativeEnabled, native_enabled: nativeEnabled, connected, native_error: lastNativeError }))
        .catch(() => sendResponse({ enabled: nativeEnabled, native_enabled: nativeEnabled, connected, native_error: lastNativeError }));
      return true;
    }
    if (value.kind === 'popup_state') {
      requestUpdateStatus('status');
      void popupState().then(sendResponse);
      return true;
    }
    if (value.kind === 'update_action' && isUpdateAction(value.action)) {
      sendResponse(requestUpdateStatus(value.action)
        ? { ok: true }
        : { ok: false, error: { message: 'The local host is not connected.' } });
      return true;
    }
    if (value.kind === 'popup_borrow_active') {
      void popupBorrowActive(value.session_key).then(sendResponse);
      return true;
    }
    if (value.kind === 'popup_return_active') {
      void popupReturnActive(value.session_key).then(sendResponse);
      return true;
    }
    if (value.kind === 'set_takeover' && typeof value.enabled === 'boolean') {
      void setTakeoverRequested(value.enabled)
        .then(() => sendResponse({ takeover_requested: takeoverRequested }))
        .catch(() => sendResponse({ takeover_requested: takeoverRequested }));
      return true;
    }
    if (value.kind === 'set_capability' && value.capability === 'evaluate' && typeof value.enabled === 'boolean') {
      const nextEnabled = value.enabled;
      void backgroundStateReady
        .then(async () => {
          evaluateEnabled = nextEnabled;
          await browser.storage.local.set({ [CAPABILITY_STORAGE_KEY]: evaluateEnabled });
          sendResponse({ enabled: evaluateEnabled });
        })
        .catch(() => sendResponse({ enabled: evaluateEnabled }));
      return true;
    }
    return false;
  });
}

function isTrustedPopupSender(sender: chrome.runtime.MessageSender): boolean {
  return typeof chrome.runtime.id === 'string' &&
    chrome.runtime.id.length > 0 &&
    sender.id === chrome.runtime.id &&
    !sender.tab &&
    sender.url === chrome.runtime.getURL('popup.html');
}

function isTrustedMeetingSender(sender: chrome.runtime.MessageSender): boolean {
  return typeof chrome.runtime.id === 'string' &&
    chrome.runtime.id.length > 0 &&
    sender.id === chrome.runtime.id &&
    (sender.frameId === undefined || sender.frameId === 0) &&
    typeof sender.tab?.url === 'string' &&
    parseMeetingUrl(sender.tab.url) !== null;
}

function cancelAllInflight(): void {
  for (const req of inflight.values()) markCancelled(req);
}

function persistMeetingState(): Promise<void> {
  meetingPersistChain = meetingPersistChain.then(async () => {
    await Promise.all([
      deduper.persist(meetingSessionStore),
      pendingMeetings.persist(meetingSessionStore),
    ]);
  }).catch(() => undefined);
  return meetingPersistChain;
}

async function setConnectionEnabled(enabled: boolean): Promise<void> {
  await backgroundStateReady;
  await browser.storage.local.set({ [CONNECTION_STORAGE_KEY]: enabled });
  nativeEnabled = enabled;
  configureReconnectAlarm(enabled);
  if (!enabled) {
    await cleanupSessionCaptures();
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    if (nativeHandshakeTimer !== undefined) {
      clearTimeout(nativeHandshakeTimer);
      nativeHandshakeTimer = undefined;
    }
    if (meetingRetryTimer !== undefined) {
      clearTimeout(meetingRetryTimer);
      meetingRetryTimer = undefined;
    }
    if (nativePort) nativePort.disconnect();
    nativePort = null;
    connected = false;
    cancelAllInflight();
    uploads.clear();
    return;
  }
  connectNative();
}

async function setTakeoverRequested(enabled: boolean): Promise<void> {
  await backgroundStateReady;
  if (enabled) {
    takeoverRequested = true;
    await cleanupSessionCaptures();
    try {
      await browser.storage.session.set({ [TAKEOVER_STORAGE_KEY]: true });
    } catch {
      // Keep takeover active in memory if session persistence is temporarily unavailable.
    }
    return;
  }
  try {
    await browser.storage.session.remove(TAKEOVER_STORAGE_KEY);
    takeoverRequested = false;
  } catch {
    // Keep takeover active when clearing persisted state fails.
  }
}

function connectNative(): void {
  if (!nativeEnabled || nativePort) return;
  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    nativePort = port;
    connected = false;
    port.onMessage.addListener((message: unknown) => {
      const handshake = classifyNativeHandshake(message);
      if (handshake.status === 'accepted') {
        if (nativePort !== port) return;
        clearNativeHandshakeTimer();
        connected = true;
        reconnectDelayMs = 250;
        lastNativeError = null;
        configureReconnectAlarm(false);
        flushPendingMeetings();
        return;
      }
      if (handshake.status === 'rejected') {
        failNativeConnection(port, {
          code: 'handshake_rejected',
          message: handshake.message,
          fallback: 'Verify the installed native host and extension versions match.',
        });
        return;
      }
      if (isUpdateStatus(message) && message.request_id === UPDATE_CHECK_ID) {
        updateStatus = message.result;
        return;
      }
      if (isNativeMeetingAck(message)) {
        void meetingStateReady.then(async () => {
          pendingMeetings.acknowledge(message.detection_id, message.delivered);
          await persistMeetingState();
          if (pendingMeetings.size > 0) scheduleMeetingRetry();
        });
        return;
      }
      if (isNativeHostError(message)) {
        failNativeConnection(port, message.error);
        return;
      }
      const parsed = parseNativeRequest(message);
      if (!parsed.ok || !connected || nativePort !== port) return;
      void handleRequest(parsed.request);
    });
    port.onDisconnect.addListener(() => {
      const runtimeError = chrome.runtime.lastError;
      if (nativePort !== port) return;
      clearNativeHandshakeTimer();
      nativePort = null;
      connected = false;
      updateRequestedAtMs = 0;
      cancelAllInflight();
      uploads.clear();
      void recordingCleanup().catch(() => {});
      observeDeltas.clear();
      if (runtimeError?.message) {
        lastNativeError = {
          code: 'native_disconnected',
          message: runtimeError.message,
          fallback: 'Reconnect the local host from the extension popup.',
        };
      }
      scheduleReconnect();
    });
    const hello: NativeOutbound = { version: 1, kind: 'handshake', extension_id: EXTENSION_ID, capabilities: [...COMMANDS, 'multi_session'] };
    if (!isBoundedNativeFrame(hello)) throw new Error('Native handshake exceeds the frame limit.');
    port.postMessage(hello);
    nativeHandshakeTimer = setTimeout(() => {
      if (nativePort === port && !connected) {
        failNativeConnection(port, {
          code: 'handshake_timeout',
          message: 'The native host did not acknowledge the extension handshake.',
          fallback: 'Reconnect the local host from the extension popup.',
        });
      }
    }, NATIVE_HANDSHAKE_TIMEOUT_MS);
  } catch (error) {
    nativePort = null;
    connected = false;
    lastNativeError = {
      code: 'native_connect_failed',
      message: error instanceof Error ? error.message : 'The native host connection failed.',
      fallback: 'Verify the local native host is installed, then reconnect from the extension popup.',
    };
    scheduleReconnect();
  }
}
function clearNativeHandshakeTimer(): void {
  if (nativeHandshakeTimer === undefined) return;
  clearTimeout(nativeHandshakeTimer);
  nativeHandshakeTimer = undefined;
}

function failNativeConnection(
  port: chrome.runtime.Port,
  error: { code: string; message: string; reason?: string; fallback?: string },
): void {
  clearNativeHandshakeTimer();
  lastNativeError = error;
  connected = false;
  updateRequestedAtMs = 0;
  cancelAllInflight();
  uploads.clear();
  void recordingCleanup().catch(() => {});
  observeDeltas.clear();
  if (nativePort === port) nativePort = null;
  try {
    port.disconnect();
  } finally {
    scheduleReconnect();
  }
}
export function classifyNativeHandshake(message: unknown):
  | { status: 'accepted' }
  | { status: 'rejected'; message: string }
  | { status: 'ignored' } {
  if (!isNativeHandshakeAck(message)) return { status: 'ignored' };
  if (message.ok) return { status: 'accepted' };
  return { status: 'rejected', message: message.error ?? 'The native host rejected the extension handshake.' };
}



function scheduleReconnect(): void {
  if (!nativeEnabled) return;
  if (!connected) configureReconnectAlarm(true);
  if (reconnectTimer !== undefined) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connectNative();
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, 10_000);
  }, reconnectDelayMs);
}

export function resetReconnectDelayOnHandshakeAck(currentDelayMs: number, message: unknown): number {
  return classifyNativeHandshake(message).status === 'accepted' ? 250 : currentDelayMs;
}

function sendNative(message: NativeOutbound): boolean {
  if (!nativeEnabled) return false;
  if (!nativePort) {
    connectNative();
    return false;
  }
  if (!connected) return false;
  const port = nativePort;
  try {
    if (!isBoundedNativeFrame(message)) {
      if (message.kind === 'response') {
        port.postMessage(responseError(message.request_id, { code: 'response_too_large', message: 'Response exceeds the bounded native frame limit.', fallback: 'Request a smaller snapshot, screenshot, or evaluation result.' }));
        return true;
      }
      return false;
    }
    port.postMessage(message);
    return true;
  } catch {
    failNativeConnection(port, {
      code: 'native_disconnected',
      message: 'The native host disconnected while sending a message.',
      fallback: 'Reconnect the local host from the extension popup.',
    });
    return false;
  }
}

function flushPendingMeetings(): void {
  if (!nativeEnabled) return;
  if (!connected) {
    connectNative();
    if (pendingMeetings.size > 0) scheduleMeetingRetry();
    return;
  }
  void meetingStateReady.then(async () => {
    if (!nativeEnabled || !connected) return;
    const sizeBeforePruning = pendingMeetings.size;
    const payloads = pendingMeetings.values();
    if (pendingMeetings.size !== sizeBeforePruning) await persistMeetingState();
    for (const payload of payloads) {
      if (!sendNative({ version: 1, kind: 'meeting_detected', payload })) break;
    }
    if (pendingMeetings.size > 0) scheduleMeetingRetry();
  });
}
 

function scheduleMeetingRetry(): void {
  if (!nativeEnabled || meetingRetryTimer !== undefined) return;
  meetingRetryTimer = setTimeout(() => {
    meetingRetryTimer = undefined;
    flushPendingMeetings();
  }, MEETING_RETRY_MS);
}

export async function handleRequest(request: NativeRequest): Promise<void> {
  const state: InflightRequest = { cancelled: false, sessionKey: normalizeSessionKey(request.session_key), deadlineAt: Date.now() + COMMAND_TIMEOUT_MS };
  inflight.set(request.request_id, state);
  try {
    const result = await dispatchWithinDeadline(request, state);
    if (!state.cancelled) sendNative(responseOk(request.request_id, result));
    else if (connected && nativePort) sendNative(responseError(request.request_id, { code: 'cancelled', message: 'Request was cancelled.' }));
  } catch (error) {
    if (connected && nativePort) sendNative(responseError(request.request_id, normalizeError(error)));
  } finally {
    inflight.delete(request.request_id);
  }
}

export async function dispatch(request: NativeRequest, state: InflightRequest): Promise<unknown> {
  return dispatchCommand(request, state);
}

async function dispatchCommand(request: NativeRequest, state: InflightRequest): Promise<unknown> {
  await backgroundStateReady;
  if (state.deadlineAt === undefined) state.deadlineAt = Date.now() + COMMAND_TIMEOUT_MS;
  if (['debugger.input', 'debugger.network', 'debugger.status'].includes(request.command)) {
    const session = normalizeSessionKey(request.session_key);
    if (state.sessionKey !== undefined && state.sessionKey !== session) throw new DispatchError('session_context_mismatch', 'Session mismatch.');
    state.sessionKey = session;
    const params = request.params ?? {};
    assertKnownCommandParams(request.command as 'debugger.input' | 'debugger.network' | 'debugger.status', params);
    const tabId = await ownedTab(params, state);
    const owner = await sessionRegistry.get(session);
    const guard = () => { assertNotCancelled(state); if (takeoverRequested) throw new Error('Operator takeover active.'); };
    if (request.command !== 'debugger.status' && (await owner.requireState()).paused) throw new Error('Session takeover active.');
    return enqueueTabMutation(tabId, () => debuggerBridge.command(session, tabId, request.command, params, guard));
  }
  if (!COMMANDS.includes(request.command as Command)) throw new DispatchError('unsupported_command', `Unsupported command: ${request.command}`, 'Use health.status or help from the CLI.');
  const command = request.command as Command;
  const params = request.params ?? {};
  const sessionKey = normalizeSessionKey(request.session_key);
  if (state.sessionKey !== undefined && state.sessionKey !== sessionKey) throw new DispatchError('session_context_mismatch', 'A request cannot change its session context.');
  state.sessionKey = sessionKey;
  const sessions = await sessionRegistry.get(sessionKey);
  assertKnownCommandParams(command, params);
  if (command === 'cancel') {
    const target = readString(params, 'request_id', 128);
    const targetState = inflight.get(target);
    if (!targetState || targetState.sessionKey !== sessionKey) return { cancelled: false, request_id: target };
    markCancelled(targetState);
    return { cancelled: true, request_id: target };
  }
  assertNotCancelled(state);
  if (isPausedCommand(command) && (takeoverRequested || (await sessions.requireState()).paused)) throw new DispatchError('human_takeover_active', 'Automation is paused for human takeover.', 'Resume this session with takeover resume; an operator-wide pause must be resumed in the popup.');
  if (command === 'health.status') {
    if (params.capabilities_only !== undefined) {
      if (params.capabilities_only !== true) throw new DispatchError('invalid_params', 'capabilities_only must be true when supplied.');
      return { multi_session: true, session_key: sessionKey, extension_version: browser.runtime.getManifest().version };
    }
    const currentUrl = async (): Promise<string | undefined> => {
      try {
        const selectedTabId = await sessions.getSelectedTabId();
        return (await browser.tabs.get(selectedTabId)).url;
      } catch {
        return undefined;
      }
    };
    const [permissions, scriptsAvailable, sessionsState] = await Promise.all([
      currentUrl().then((url) => getPermissionState(url)),
      userScriptsAvailable(),
      sessionRegistry.list(),
    ]);
    return {
      version: 1,
      connected,
      extension_version: browser.runtime.getManifest().version,
      extension_id: EXTENSION_ID,
      evaluate_enabled: evaluateEnabled,
      takeover_requested: takeoverRequested,
      permissions,
      user_scripts_available: scriptsAvailable,
      sessions: sessionsState,
      session_key: sessionKey,
      multi_session: true,
      session_takeover_requested: sessionsState.find((session) => session.sessionKey === sessionKey)?.paused === true,
      runtime: {
        inflight_requests: Math.max(0, inflight.size - 1),
        incomplete_uploads: uploads.size,
        incomplete_upload_bytes: uploads.retainedBytes,
      },
    };
  }
  if (command.startsWith('record.')) {
    const action = command.slice(7);
    const tabId = ['start', 'restart'].includes(action) ? await sessions.getSelectedTabId() : -1;
    if (tabId !== -1) {
      const tab = await chrome.tabs.get(tabId);
      await requireActiveScreenshotTarget(tabId, tab.windowId);
    }
    return recordCommand(action, sessionKey, tabId, params);
  }
  if (command === 'sessions.start') return sessionRegistry.start(sessionKey, optionalString(params, 'name'), optionalMobileWindow(params), { userWindow: optionalBoolean(params, 'user_window') === true });
  if (command === 'sessions.stop') {
    for (const other of inflight.values()) if (other !== state && other.sessionKey === sessionKey) markCancelled(other);
    try { await recordCommand('clear', sessionKey, -1, {}); } catch { /* peer recorder must not be touched */ }
    return sessionRegistry.stop(sessionKey);
  }
  if (command === 'sessions.list') return sessionRegistry.list();
  if (command === 'windows.resize') return sessions.resize({ width: optionalInteger(params, 'width'), height: optionalInteger(params, 'height'), left: optionalInteger(params, 'left'), top: optionalInteger(params, 'top') });
  if (command === 'tabs.list') return sessions.listTabs();
  if (command === 'tabs.create') {
    const url = optionalString(params, 'url');
    const windowTarget = optionalWindowTarget(params);
    const focus = optionalBoolean(params, 'focus');
    const sessionState = await sessions.requireState();
    const inUserWindow = windowTarget === 'user' || (windowTarget === undefined && sessionState.userWindow === true);
    if (inUserWindow) {
      return createUserWindowTab(sessions, url, params, focus === true, state);
    }
    if (url === undefined) return sessions.createTab(undefined, { focus: focus === true });
    if (!isNavigableUrl(url)) throw new DispatchError('invalid_url', 'Only http and https navigation is allowed.');
    const tab = await sessions.createTab(undefined, { focus: focus === true });
    if (tab.id === undefined) throw new DispatchError('tab_required', 'Chrome did not return the new tab id.');
    const navigation = await prepareNavigationWait(tab.id, params, state);
    try {
      await browser.tabs.update(tab.id, { url });
      return await navigation.promise;
    } catch (error) {
      navigation.cancel();
      throw error;
    }
  }
  if (command === 'tabs.select') return sessions.selectTab(readInteger(params, 'tab_id', 1));
  if (command === 'tabs.focus') return sessions.focusTab(optionalTabId(params));
  if (command === 'tabs.close') return sessions.closeTab(readInteger(params, 'tab_id', 1));
  if (command === 'tabs.borrow') return borrowExistingTab(readInteger(params, 'tab_id', 1), sessionKey);
  if (command === 'tabs.return') {
    const tabId = readInteger(params, 'tab_id', 1);
    const result = await sessions.returnTab(tabId);
    if (result.returned) observeDeltas.drop(tabId);
    return result;
  }
  if (command === 'navigate') {
    const url = readString(params, 'url', 4_096);
    if (!isNavigableUrl(url)) throw new DispatchError('invalid_url', 'Only http and https navigation is allowed.');
    const windowTarget = optionalWindowTarget(params);
    const focus = optionalBoolean(params, 'focus');
    const sessionState = await sessions.requireState();
    const requestedTabId = optionalTabId(params);
    if (requestedTabId === undefined && (windowTarget === 'user' || (sessionState.userWindow === true && sessionState.borrowedTabIds.length === 0))) {
      let reusableUserTabId: number | undefined;
      if (sessionState.selectedTabId !== undefined && sessionState.borrowedTabIds.includes(sessionState.selectedTabId) && await sessions.ownsTab(sessionState.selectedTabId)) {
        reusableUserTabId = sessionState.selectedTabId;
      } else if (sessionState.userWindow === true && sessionState.borrowedTabIds.length > 0) {
        for (const candidateId of sessionState.borrowedTabIds) {
          if (await sessions.ownsTab(candidateId)) {
            reusableUserTabId = candidateId;
            break;
          }
        }
      }
      if (reusableUserTabId === undefined) {
        return createUserWindowTab(sessions, url, params, focus === true, state);
      }
      await assertUserWindowAccess(url);
      return enqueueTabMutation(reusableUserTabId, async () => {
        assertNotCancelled(state);
        await sessions.cleanupTab(reusableUserTabId!);
        const navigation = await prepareNavigationWait(reusableUserTabId!, params, state);
        try {
          if (focus === true) await sessions.focusTab(reusableUserTabId!);
          await browser.tabs.update(reusableUserTabId!, { url });
          return await navigation.promise;
        } catch (error) {
          navigation.cancel();
          throw error;
        }
      });
    }
    const tabId = await ownedTab(params, state);
    if (sessionState.agentWindowId === null || sessionState.borrowedTabIds.includes(tabId)) {
      await assertUserWindowAccess(url);
    }
    return enqueueTabMutation(tabId, async () => {
      assertNotCancelled(state);
      await sessions.cleanupTab(tabId);
      const navigation = await prepareNavigationWait(tabId, params, state);
      try {
        if (focus === true) await sessions.focusTab(tabId);
        await browser.tabs.update(tabId, { url });
        return await navigation.promise;
      } catch (error) {
        navigation.cancel();
        throw error;
      }
    });
  }
  if (command === 'back' || command === 'forward' || command === 'reload') {
    const { tabId } = await targetTab(params, state);
    return enqueueTabMutation(tabId, async () => {
      assertNotCancelled(state);
      await sessions.cleanupTab(tabId);
      const navigation = await prepareNavigationWait(tabId, params, state);
      try {
        if (command === 'reload') {
          await browser.tabs.reload(tabId);
        } else {
          const delta = command === 'back' ? -1 : 1;
          await runHistoryNavigation(tabId, delta);
        }
        return await navigation.promise;
      } catch (error) {
        navigation.cancel();
        throw error;
      }
    });
  }
  if (command === 'snapshot' || command === 'observe') {
    if (params.changes !== undefined && params.changes !== true) throw new DispatchError('invalid_params', 'changes must be true when supplied.');
    if (command === 'observe' && params.changes === true) {
      const resolved = await targetTab(params, state);
      const nodes = await runAction(params, { kind: 'observe', maxNodes: optionalInteger(params, 'max_nodes') }, state, resolved) as SnapshotNode[];
      const { delta, next } = computeObserveDelta(observeDeltas.read(resolved.tabId), nodes);
      observeDeltas.write(resolved.tabId, next);
      return delta;
    }
    return runAction(params, { kind: command, maxNodes: optionalInteger(params, 'max_nodes') }, state);
  }
  if (command === 'wait.for') {
    const { tabId } = await targetTab(params, state);
    const target = parseWaitTarget(params);
    assertNotCancelled(state);
    const remainingMs = state.deadlineAt === undefined ? target.timeoutMs : state.deadlineAt - Date.now();
    if (remainingMs <= 0) throw timeoutError();
    const timeoutMs = Math.min(target.timeoutMs, remainingMs);
    if (target.kind === 'page') {
      const result = await runWaitFor(tabId, target.condition, timeoutMs);
      assertNotCancelled(state);
      return result;
    }
    return waitForTabState(tabId, target, timeoutMs, state);
  }
  if (command === 'click' || command === 'hover') return runAction(params, { kind: command, ref: readString(params, 'ref', 128) }, state);
  if (command === 'fill') return runAction(params, { kind: 'fill', ref: readString(params, 'ref', 128), value: readStringAllowEmpty(params, 'value', 32_000) }, state);
  if (command === 'type') return runAction(params, { kind: 'type', ref: readString(params, 'ref', 128), text: readString(params, 'text', 32_000) }, state);
  if (command === 'select') return runAction(params, { kind: 'select', ref: readString(params, 'ref', 128), value: readString(params, 'value', 2_000) }, state);
  if (command === 'press') return runAction(params, { kind: 'press', ref: optionalString(params, 'ref'), key: readString(params, 'key', 64), code: optionalString(params, 'code') }, state);
  if (command === 'scroll') {
    const resolved = await targetTab(params, state);
    return withVisibleOwnedWindowIfNeeded(resolved, state, () => runAction(params, { kind: 'scroll', ref: optionalString(params, 'ref'), x: optionalInteger(params, 'x'), y: optionalInteger(params, 'y') }, state, resolved));
  }
  if (command === 'dom.query') {
    if (request.session_key === undefined) throw new DispatchError('invalid_params', 'dom.query requires an explicit session_key.');
    let query;
    try { query = validateDomQuery(params.query); }
    catch { throw new DispatchError('invalid_params', 'Invalid bounded DOM query data.'); }
    const { tabId } = await targetTab(params, state);
    assertNotCancelled(state);
    const results = await browser.scripting.executeScript({target: {tabId, frameIds: [0]}, world: 'ISOLATED', func: queryDom, args: [query]});
    assertNotCancelled(state);
    if (!results[0]?.result) throw new DispatchError('query_failed', 'DOM inspection returned no result.');
    return results[0].result;
  }
  if (command === 'evaluate') {
    const resolved = await targetTab(params, state);
    const isOwnedAgentTab = resolved.sessionState.agentWindowId !== null && resolved.tab.windowId === resolved.sessionState.agentWindowId;
    if (!evaluateEnabled && !isOwnedAgentTab) throw new DispatchError('capability_required', 'Evaluate is disabled. Grant this site or enable unlimited access in the popup.', 'Open the popup and choose the intended access scope.');
    return withVisibleOwnedWindowIfNeeded(resolved, state, () => enqueueTabMutation(resolved.tabId, () => {
      assertNotCancelled(state);
      return runPageEvaluation(resolved.tabId, readString(params, 'source', 32_000));
    }));
  }
  if (command === 'network.start' || command === 'network.stop') {
    const { tabId } = await targetTab(params, state);
    return runNetworkCommand(tabId, command);
  }
  if (command === 'console.start' || command === 'console.read' || command === 'console.stop') {
    const { tabId } = await targetTab(params, state);
    return runConsoleCommand(tabId, command, params.clear === true);
  }
  if (command === 'network.read') {
    const { tabId } = await targetTab(params, state);
    return readNetworkMetadata(tabId, optionalInteger(params, 'limit') ?? 100);
  }
  if (command === 'screenshot.visible' || command === 'screenshot.element') {
    const resolved = await targetTab(params, state);
    const { tabId, tab, sessionState } = resolved;
    if (tab.windowId === undefined) throw new DispatchError('window_required', 'Target tab is not attached to a window.');
    const requestedFormat = params.format === undefined ? 'jpeg' : readString(params, 'format', 16);
    if (requestedFormat !== 'jpeg' && requestedFormat !== 'png') {
      throw new DispatchError('invalid_params', 'Screenshot format must be jpeg or png.');
    }
    if (command === 'screenshot.element') {
      // element_rect scrolls the page as a side effect; reject non-active
      // targets before touching the page. captureScreenshot re-checks anyway.
      await requireActiveScreenshotTarget(tabId, tab.windowId);
    }
    const rect = command === 'screenshot.element' ? (await runAction(params, { kind: 'element_rect', ref: readString(params, 'ref', 128) }, state, resolved) as { left: number; top: number; width: number; height: number }) : undefined;
    const ownedWindow = sessionState.agentWindowId !== null && tab.windowId === sessionState.agentWindowId;
    return captureScreenshot(tabId, tab.windowId, rect, requestedFormat, () => assertNotCancelled(state), { ownedWindow });
  }
  if (command === 'upload') return runUpload(params, state);
  if (command === 'batch') return runBatch(params, state);
  if (command === 'extension.reload') {
    // Rereads the unpacked folder Chrome loaded, so `refresh-extension` finishes without a
    // manual Reload click. Operator-wide: only the explicit default session may ask.
    if (sessionKey !== 'default') {
      throw new DispatchError('operator_scope_required', 'Reloading the extension is operator-wide; use the explicit default session.');
    }
    const from = chrome.runtime.getManifest().version;
    setTimeout(() => chrome.runtime.reload(), 300);
    return { reloading: true, from_version: from };
  }
  if (command === 'takeover.prompt') {
    await sessions.setPaused(true);
    for (const other of inflight.values()) if (other !== state && other.sessionKey === sessionKey) markCancelled(other);
    return { requested: true, session_key: sessionKey, state: 'human_takeover_required', message: 'This session is paused until control is returned.' };
  }
  if (command === 'takeover.resume') {
    try { await sessions.setPaused(false); }
    catch { throw new DispatchError('takeover_resume_failed', 'The session remains paused because its state could not be persisted.'); }
    return { resumed: !takeoverRequested, session_key: sessionKey, takeover_requested: takeoverRequested, message: takeoverRequested ? 'Operator-wide pause remains active; resume it in the popup.' : 'This browser session has resumed.' };
  }
  if ((command === 'capture.start' || command === 'capture.stop') && sessionKey !== 'default') {
    throw new DispatchError('operator_scope_required', 'Meeting capture controls are operator-wide; use the explicit default session only for authorized capture changes.');
  }
  if (command === 'capture.start') {
    await meetingStateReady;
    deduper.setCaptureActive(true);
    await persistMeetingState();
    return { capture_active: true };
  }
  if (command === 'capture.stop') {
    await meetingStateReady;
    deduper.setCaptureActive(false);
    await persistMeetingState();
    return { capture_active: false };
  }
  throw new DispatchError('unsupported_command', `Unsupported command: ${command}`);
}
function isPausedCommand(command: Command): boolean {
  return command === 'navigate' || command === 'back' || command === 'forward' || command === 'reload' ||
    command === 'snapshot' || command === 'observe' || command === 'click' || command === 'hover' ||
    command === 'fill' || command === 'type' || command === 'select' || command === 'press' ||
    command === 'scroll' || command === 'dom.query' || command === 'evaluate' || command === 'console.start' ||
    command === 'console.read' || command === 'console.stop' || command === 'network.start' ||
    command === 'network.stop' || command === 'network.read' ||
    command === 'screenshot.visible' || command === 'screenshot.element' || command === 'upload' ||
    command === 'batch' || command === 'wait.for';
}

async function ownedTab(params: Record<string, unknown>, state: InflightRequest): Promise<number> {
  const sessions = await sessionRegistry.get(state.sessionKey);
  const requested = optionalTabId(params);
  if (requested === undefined) return sessions.getSelectedTabId();
  if (!(await sessions.ownsTab(requested))) throw new DispatchError('tab_not_owned', 'Target tab is not owned or borrowed by the active session.');
  return requested;
}

export async function borrowExistingTab(tabId: number, sessionKey?: string): Promise<chrome.tabs.Tab> {
  const sessions = await sessionRegistry.get(sessionKey);
  const session = await sessions.requireState();
  const tab = await browser.tabs.get(tabId);
  const existing = session.ownedTabIds.includes(tabId) || session.borrowedTabIds.includes(tabId) || (session.agentWindowId !== null && tab.windowId === session.agentWindowId);
  if (!existing) {
    throw new DispatchError('operator_approval_required', 'Borrowing a normal browser tab requires confirmation in the extension popup.', 'Use the popup to borrow the active tab.');
  }
  return sessionRegistry.borrow(sessionKey, tabId);
}

interface ResolvedTargetTab {
  tabId: number;
  tab: Browser.tabs.Tab;
  sessionState: SessionState;
}

/**
 * Try to make only the session's own, active, normal Agent Window visible for
 * page work. Other windows, inactive tabs and non-normal windows keep their
 * existing visibility and layout; if uncovering fails, the work still runs.
 */
async function withVisibleOwnedWindowIfNeeded<T>(target: ResolvedTargetTab, state: InflightRequest, work: () => Promise<T>): Promise<T> {
  const { tabId, tab, sessionState } = target;
  const agentWindowId = sessionState.agentWindowId;
  if (agentWindowId === null || tab.windowId === undefined || tab.windowId !== agentWindowId || tab.active !== true) return work();
  const window = await browser.windows.get(tab.windowId);
  if (window.state !== undefined && window.state !== 'normal') return work();
  assertNotCancelled(state);
  return runWithVisibleOwnedWindowBestEffort(tabId, tab.windowId, () => assertNotCancelled(state), work);
}

async function targetTab(params: Record<string, unknown>, state: InflightRequest): Promise<ResolvedTargetTab> {
  if (params.frame_id !== undefined) throw new DispatchError('unsupported_frame', 'Only the top frame is supported by this extension.', 'Use a top-frame ref or a browser fallback for nested frames.');
  const sessions = await sessionRegistry.get(state.sessionKey);
  const requested = optionalTabId(params);
  let tabId: number;
  let tab: Browser.tabs.Tab;
  let sessionState: SessionState;
  if (requested === undefined) {
    const selected = await sessions.getSelectedTab();
    tabId = selected.tabId;
    tab = selected.tab;
    sessionState = selected.state;
  } else {
    sessionState = await sessions.requireState();
    try {
      tab = await browser.tabs.get(requested);
    } catch {
      await sessions.ownsTab(requested);
      throw new DispatchError('tab_not_owned', 'Target tab is not owned or borrowed by the active session.');
    }
    if (!(await sessions.ownsTab(requested, tab))) {
      throw new DispatchError('tab_not_owned', 'Target tab is not owned or borrowed by the active session.');
    }
    tabId = requested;
  }
  if (!tab.url || !isNavigableUrl(tab.url)) throw new DispatchError('unsupported_page', 'This page cannot receive isolated automation.', 'Navigate to an http or https page.');
  // Tabs inside the session's own agent window (the dedicated isolated browser)
  // are agent-sovereign: no operator site-access grant is required. Only
  // borrowed tabs from the operator's browser pass through the consent gate.
  const agentWindowId = sessionState.agentWindowId;
  if (agentWindowId === null || tab.windowId !== agentWindowId) {
    const permissions = await getPermissionState(tab.url);
    if (!permissions.currentOriginAccess) {
      throw new DispatchError('site_access_required', 'This site has not been granted to OverSeer Browser.', 'Open the popup and grant the current site or enable unlimited access.');
    }
  }
  return { tabId, tab, sessionState };
}

async function runAction(params: Record<string, unknown>, action: AutomationAction, state: InflightRequest, resolved?: ResolvedTargetTab): Promise<unknown> {
  const { tabId } = resolved ?? (await targetTab(params, state));
  assertNotCancelled(state);
  if (!MUTATING_ACTION_KINDS.has(action.kind)) return runInIsolatedWorld(tabId, action);
  return enqueueTabMutation(tabId, async () => {
    assertNotCancelled(state);
    const result = await runInIsolatedWorld(tabId, action);
    assertNotCancelled(state);
    return result;
  });
}

async function runUpload(params: Record<string, unknown>, state: InflightRequest): Promise<unknown> {
  const resolved = await targetTab(params, state);
  const { tabId } = resolved;
  assertNotCancelled(state);
  const ref = readString(params, 'ref', 128);
  const assembled = uploads.addChunk(params, tabId, ref, state.sessionKey);
  if (!assembled.complete) return assembled;
  if (params.via === true) {
    // The ref is a trigger (e.g. a "Media" button) that opens a file picker
    // from the page's own script; intercept that picker instead of a DOM input.
    return enqueueTabMutation(tabId, async () => {
      assertNotCancelled(state);
      const result = await runChooserUpload(tabId, ref, assembled.files);
      assertNotCancelled(state);
      return result;
    });
  }
  return runAction(params, { kind: 'upload', ref, files: assembled.files }, state, resolved);
}

interface TabNavigationWait {
  promise: Promise<chrome.tabs.Tab>;
  cancel: () => void;
}

const INTERACTIVE_PROBE_BACKOFF_MS = [25, 50, 150] as const;

/**
 * Marks the current document before a navigation is triggered. Interactive
 * probes accept only documents WITHOUT the mark, so a probe can never
 * resolve against the pre-navigation page.
 */
export async function stampNavigationMark(tabId: number, mark: string): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    injectImmediately: true,
    func: (value: string) => {
      // Without a document element the mark cannot be applied; throwing here
      // degrades the caller to load-wait semantics instead of letting probes
      // resolve against the unmarked pre-navigation page.
      if (!document.documentElement) throw new Error('no document element to mark');
      document.documentElement.setAttribute('data-overseer-nav', value);
    },
    args: [mark],
  });
}

/**
 * Best-effort removal of a navigation mark after a cancelled or failed
 * navigation, so the page does not retain the attribute permanently.
 */
async function clearNavigationMark(tabId: number, mark: string): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: (value: string) => {
        if (document.documentElement?.getAttribute('data-overseer-nav') === value) {
          document.documentElement.removeAttribute('data-overseer-nav');
        }
      },
      args: [mark],
    });
  } catch {
    // The tab may already hold a new document or be gone; residue is cosmetic.
  }
}

/**
 * Resolves as soon as the post-navigation document reports readyState
 * interactive. Probes use immediate injection so they run while the page is
 * still loading; failures mean no committed document yet and are retried
 * until the caller's load-based wait resolves or times out.
 */
export function createTabInteractiveWait(tabId: number, mark: string): TabNavigationWait {
  let settled = false;
  let timer: TimerHandle | undefined;
  let resolveWait: (tab: chrome.tabs.Tab) => void = () => undefined;
  let rejectWait: (error: unknown) => void = () => undefined;
  const promise = new Promise<chrome.tabs.Tab>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  const probe = async (): Promise<void> => {
    let attempt = 0;
    while (!settled) {
      try {
        const [result] = await chrome.scripting.executeScript({
          target: { tabId },
          world: 'ISOLATED',
          injectImmediately: true,
          func: (value: string) => (
            document.documentElement?.getAttribute('data-overseer-nav') === value ? 'pending' : document.readyState
          ),
          args: [mark],
        });
        if (result?.result === 'interactive' || result?.result === 'complete') {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          void browser.tabs.get(tabId).then(resolveWait, rejectWait);
          return;
        }
      } catch {
        // No committed document yet, or the probe raced a navigation commit.
      }
      const delayMs = INTERACTIVE_PROBE_BACKOFF_MS[Math.min(attempt, INTERACTIVE_PROBE_BACKOFF_MS.length - 1)]!;
      attempt += 1;
      await new Promise<void>((resolve) => {
        timer = setTimeout(resolve, delayMs);
      });
    }
  };
  void probe();
  return {
    promise,
    cancel: () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
    },
  };
}

/**
 * Navigation wait honoring `wait_until`: 'load' keeps the historical
 * complete-status semantics; 'interactive' resolves at DOM readiness, but
 * only when the old document was successfully marked first — otherwise the
 * wait degrades to load semantics so a stale document can never satisfy it.
 * The losing arm is always cancelled so no listeners or probes outlive the wait.
 */
export function createNavigationWait(tabId: number, waitUntil: 'load' | 'interactive', mark?: string): TabNavigationWait {
  const loadWait = createTabNavigationWait(tabId);
  if (waitUntil !== 'interactive' || mark === undefined) return loadWait;
  const interactiveWait = createTabInteractiveWait(tabId, mark);
  return {
    promise: Promise.race([loadWait.promise, interactiveWait.promise]).finally(() => {
      loadWait.cancel();
      interactiveWait.cancel();
    }),
    cancel: () => {
      loadWait.cancel();
      interactiveWait.cancel();
    },
  };
}

function readWaitUntil(params: Record<string, unknown>): 'load' | 'interactive' {
  if (params.wait_until === undefined) return 'load';
  const value = readString(params, 'wait_until', 16);
  if (value !== 'load' && value !== 'interactive') {
    throw new DispatchError('invalid_params', 'wait_until must be load or interactive.');
  }
  return value;
}

interface PreparedNavigationWait extends TabNavigationWait {
  mark?: string;
}

/**
 * Builds the navigation wait for a dispatch site. For 'interactive', the
 * current document is marked BEFORE the navigation is triggered; when the
 * mark cannot be applied, the wait degrades to load semantics. The mark is
 * always scrubbed once the wait settles or is cancelled, covering
 * same-document (hash) navigations where the old document survives.
 */
async function prepareNavigationWait(tabId: number, params: Record<string, unknown>, state?: InflightRequest): Promise<PreparedNavigationWait> {
  const wireCancellation = (prepared: PreparedNavigationWait): PreparedNavigationWait => {
    if (state) {
      void cancellationSignal(state).catch(() => prepared.cancel());
    }
    return prepared;
  };
  const waitUntil = readWaitUntil(params);
  if (waitUntil !== 'interactive') return wireCancellation(createNavigationWait(tabId, waitUntil));
  const mark = crypto.randomUUID();
  try {
    await stampNavigationMark(tabId, mark);
  } catch {
    return wireCancellation(createNavigationWait(tabId, 'load'));
  }
  const wait = createNavigationWait(tabId, waitUntil, mark);
  const cancel = wait.cancel;
  const scrub = (): void => {
    void clearNavigationMark(tabId, mark);
  };
  return wireCancellation({
    // The inner race cancels both arms before this finally runs, so no probe
    // can resolve from the scrubbed mark afterwards.
    promise: wait.promise.finally(scrub),
    mark,
    cancel: () => {
      cancel();
      scrub();
    },
  });
}

export function createTabNavigationWait(tabId: number): TabNavigationWait {
  let settled = false;
  let loading = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = (): void => {
    clearTimeout(timer);
    timer = undefined;
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
  };
  let resolveWait: (tab: chrome.tabs.Tab) => void = () => undefined;
  let rejectWait: (error: unknown) => void = () => undefined;
  const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo): void => {
    if (updatedTabId !== tabId || settled) return;
    if (changeInfo.status === 'loading') {
      loading = true;
      return;
    }
    // A loading URL event starts a new document. Do not resolve until Chrome
    // reports that document complete, even if a later URL event omits status.
    if (changeInfo.status === 'complete' || (typeof changeInfo.url === 'string' && !loading)) {
      settled = true;
      cleanup();
      void browser.tabs.get(tabId).then(resolveWait, rejectWait);
    }
  };
  const onRemoved = (removedTabId: number): void => {
    if (removedTabId !== tabId || settled) return;
    settled = true;
    cleanup();
    rejectWait(new DispatchError('tab_closed', 'The target tab closed during navigation.'));
  };
  const promise = new Promise<chrome.tabs.Tab>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DispatchError('navigation_timeout', 'The page did not finish navigating before the timeout.', 'Retry after the page settles or use observe to inspect its current state.'));
    }, NAVIGATION_TIMEOUT_MS);
  });
  return {
    promise,
    cancel: () => {
      if (settled) return;
      settled = true;
      cleanup();
    },
  };
}
/**
 * Event-driven wait on tab URL or load status. Listeners and timers are
 * released on match, timeout, tab close, or outer request cancellation;
 * `timeoutMs` is pre-capped at the remaining request deadline.
 */
async function waitForTabState(
  tabId: number,
  target: { kind: 'url'; urlContains: string; timeoutMs: number } | { kind: 'ready'; timeoutMs: number },
  timeoutMs: number,
  state: InflightRequest,
): Promise<unknown> {
  const matchesTab = (tab: chrome.tabs.Tab): boolean =>
    target.kind === 'url' ? (tab.url?.includes(target.urlContains) ?? false) : tab.status === 'complete';
  let settled = false;
  let timer: TimerHandle | undefined;
  // Executor form: the shipped tsconfig pins ES2022, before Promise.withResolvers.
  let resolveWait!: (value: unknown) => void;
  let rejectWait!: (error: unknown) => void;
  const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
    resolveWait = resolvePromise;
    rejectWait = rejectPromise;
  });
  const cleanup = (): void => {
    clearTimeout(timer);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
  };
  const check = (): void => {
    if (settled) return;
    void browser.tabs.get(tabId).then((tab) => {
      if (settled || !matchesTab(tab)) return;
      settled = true;
      cleanup();
      resolveWait({ matched: true, ...(tab.url ? { url: tab.url.slice(0, 2_048) } : {}) });
    }, () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectWait(new DispatchError('tab_closed', 'The target tab closed during the wait.'));
    });
  };
  const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo): void => {
    if (updatedTabId !== tabId || settled) return;
    if (changeInfo.url !== undefined || changeInfo.status !== undefined) check();
  };
  const onRemoved = (removedTabId: number): void => {
    if (removedTabId !== tabId || settled) return;
    settled = true;
    cleanup();
    rejectWait(new DispatchError('tab_closed', 'The target tab closed during the wait.'));
  };
  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectWait(new WaitError('wait_timeout', 'The wait condition was not met before its timeout.', 'Observe the page to inspect its current state, then retry with a longer timeout_ms.'));
  }, timeoutMs);
  void cancellationSignal(state).catch(() => {
    if (settled) return;
    settled = true;
    cleanup();
  });
  // The initial state check runs only after listeners are attached: a tab
  // update landing between the check and registration can never be missed.
  check();
  return promise;
}

export async function runHistoryNavigation(tabId: number, delta: -1 | 1): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: (historyDelta: number) => globalThis.history.go(historyDelta),
      args: [delta],
    });
  } catch {
    const command = delta < 0 ? 'goBack' : 'goForward';
    throw new DispatchError('navigation_unavailable', `Unable to ${command} in this tab's history.`);
  }
}

async function runConsoleCommand(
  tabId: number,
  command: 'console.start' | 'console.read' | 'console.stop',
  clear: boolean,
): Promise<unknown> {
  await restoreCaptureKeys();
  const keyInfo = command === 'console.start'
    ? getOrCreateCaptureKey(consoleCaptureKeys, tabId, 'overseer.console')
    : { key: consoleCaptureKeys.get(tabId) ?? '', created: false };
  const stateKey = keyInfo.key;
  if (!stateKey) {
    return command === 'console.read' ? { installed: false, entries: [] } : { installed: false, stopped: false };
  }
  let result: chrome.scripting.InjectionResult | undefined;
  try {
    [result] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: (operation: string, shouldClear: boolean, leaseMs: number, captureKey: string): unknown => {
      type ConsoleLevel = 'debug' | 'info' | 'log' | 'warn' | 'error';
      type ConsoleEntry = { level: ConsoleLevel; timestamp: number; text: string };
      type ConsoleState = {
        entries: ConsoleEntry[];
        originals: Record<ConsoleLevel, (...args: unknown[]) => void>;
        expiresAt: number;
        timer?: ReturnType<typeof setTimeout>;
      };
      const slot = Symbol.for(captureKey);
      const root = globalThis as Record<PropertyKey, unknown>;
      const readState = (): ConsoleState | undefined => root[slot] as ConsoleState | undefined;
      const levels: ConsoleLevel[] = ['debug', 'info', 'log', 'warn', 'error'];
      const restore = (state: ConsoleState): void => {
        if (readState() !== state) return;
        clearTimeout(state.timer);
        state.timer = undefined;
        for (const level of levels) console[level] = state.originals[level];
        Reflect.deleteProperty(root, slot);
      };
      if (operation === 'console.start') {
        const existing = readState();
        if (existing && existing.expiresAt > Date.now()) return { installed: true, entries: existing.entries.length };
        if (existing) restore(existing);
        const state: ConsoleState = {
          entries: [],
          originals: Object.fromEntries(levels.map((level) => [level, console[level]])) as ConsoleState['originals'],
          expiresAt: Date.now() + leaseMs,
        };
        const format = (value: unknown): string => {
          if (typeof value === 'string') return value.slice(0, 2_000);
          if (value instanceof Error) return `${value.name}: ${value.message}`.slice(0, 2_000);
          try {
            return (JSON.stringify(value, (_key, item: unknown) => typeof item === 'bigint' ? `${item}n` : item) ?? String(value)).slice(0, 2_000);
          } catch {
            return String(value).slice(0, 2_000);
          }
        };
        for (const level of levels) {
          console[level] = (...args: unknown[]): void => {
            state.entries.push({ level, timestamp: Date.now(), text: args.map(format).join(' ').slice(0, 4_000) });
            if (state.entries.length > 100) state.entries.splice(0, state.entries.length - 100);
            state.originals[level].apply(console, args);
          };
        }
        Object.defineProperty(root, slot, { value: state, enumerable: false, configurable: true, writable: false });
        state.timer = setTimeout(() => restore(state), leaseMs);
        return { installed: true, entries: 0 };
      }
      const state = readState();
      if (operation === 'console.read') {
        if (!state || state.expiresAt <= Date.now()) {
          if (state) restore(state);
          return { installed: false, entries: [] };
        }
        const entries = state.entries.slice();
        if (shouldClear) state.entries.length = 0;
        return { installed: true, entries };
      }
      if (state) restore(state);
      return { installed: false, stopped: Boolean(state) };
    },
    args: [command, clear, CONSOLE_LEASE_MS, stateKey],
  });
  } catch (error) {
    if (command === 'console.start' && keyInfo.created) {
      consoleCaptureKeys.delete(tabId);
    }
    throw error;
  }
  if (command === 'console.start') {
    consoleCaptureTabs.add(tabId);
    if (keyInfo.created) await persistCaptureKeys();
  } else if (command === 'console.stop') {
    consoleCaptureTabs.delete(tabId);
    if (consoleCaptureKeys.delete(tabId)) await persistCaptureKeys();
  }
  return result?.result;
}

async function restorePageConsole(tabId: number): Promise<void> {
  await runConsoleCommand(tabId, 'console.stop', false);
}

async function cleanupSessionCaptures(): Promise<void> {
  try {
    await sessionRegistry.cleanupConsoles();
  } catch {
    // Console restoration is best effort here; beacon restoration is handled by the session registry cleanup callback.
  }
}

export async function runNetworkCommand(tabId: number, command: 'network.start' | 'network.read' | 'network.stop'): Promise<unknown> {
  await restoreCaptureKeys();
  const keyInfo = command === 'network.start'
    ? getOrCreateCaptureKey(networkCaptureKeys, tabId, 'overseer.network')
    : { key: networkCaptureKeys.get(tabId) ?? '', created: false };
  const stateKey = keyInfo.key;
  if (!stateKey) {
    return command === 'network.read'
      ? { installed: false, beacons: [], dropped: 0 }
      : { installed: false, stopped: false, beacons: [], dropped: 0 };
  }
  let result: chrome.scripting.InjectionResult | undefined;
  try {
    [result] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: (operation: string, leaseMs: number, maxEntries: number, captureKey: string): unknown => {
      type BeaconEntry = {
        timestamp: number;
        kind: 'beacon';
        method: 'POST';
        url: string;
        content_type: string;
        body_bytes: number;
        source: 'navigator.sendBeacon';
      };
      type NetworkState = {
        beacons: BeaconEntry[];
        original: typeof navigator.sendBeacon;
        wrapper: typeof navigator.sendBeacon;
        ownProperty: boolean;
        expiresAt: number;
        dropped: number;
        timer?: ReturnType<typeof setTimeout>;
      };
      const slot = Symbol.for(captureKey);
      const root = globalThis as Record<PropertyKey, unknown>;
      const readState = (): NetworkState | undefined => root[slot] as NetworkState | undefined;
      const restore = (state: NetworkState): void => {
        if (readState() !== state) return;
        clearTimeout(state.timer);
        state.timer = undefined;
        // Restore only our own wrapper; a later page override is left alone.
        if (navigator.sendBeacon === state.wrapper) {
          if (state.ownProperty) navigator.sendBeacon = state.original;
          else Reflect.deleteProperty(navigator, 'sendBeacon');
        }
        Reflect.deleteProperty(root, slot);
      };
      const safeUrl = (raw: unknown): string => {
        try {
          const url = new URL(String(raw), location.href);
          if (url.protocol !== 'http:' && url.protocol !== 'https:') return '[redacted]';
          return `${url.origin}${url.pathname}`.slice(0, 2_000);
        } catch {
          return '[invalid-url]';
        }
      };
      const contentType = (data: unknown): string => {
        if (typeof data === 'string') return 'text/plain;charset=UTF-8';
        if (typeof Blob !== 'undefined' && data instanceof Blob) return (data.type || 'application/octet-stream').slice(0, 128);
        if (typeof URLSearchParams !== 'undefined' && data instanceof URLSearchParams) return 'application/x-www-form-urlencoded;charset=UTF-8';
        if (typeof FormData !== 'undefined' && data instanceof FormData) return 'multipart/form-data';
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return 'application/octet-stream';
        return 'none';
      };
      const bodyBytes = (data: unknown): number => {
        try {
          if (typeof data === 'string') return new TextEncoder().encode(data).length;
          if (typeof Blob !== 'undefined' && data instanceof Blob) return data.size;
          if (typeof URLSearchParams !== 'undefined' && data instanceof URLSearchParams) return new TextEncoder().encode(data.toString()).length;
          if (data instanceof ArrayBuffer) return data.byteLength;
          if (ArrayBuffer.isView(data)) return data.byteLength;
        } catch { /* Metadata only; an unreadable body is reported as zero bytes. */ }
        return 0;
      };
      if (operation === 'network.start') {
        const existing = readState();
        if (existing && existing.expiresAt > Date.now()) return { installed: true, beacons: existing.beacons.length, dropped: existing.dropped };
        if (existing) restore(existing);
        const original = navigator.sendBeacon;
        if (typeof original !== 'function') throw new Error('navigator.sendBeacon is unavailable in this page');
        const ownProperty = Object.prototype.hasOwnProperty.call(navigator, 'sendBeacon');
        let state!: NetworkState;
        const wrapper = function (this: Navigator, url: string | URL, data?: unknown): boolean {
          const entry: BeaconEntry = {
            timestamp: Date.now(), kind: 'beacon', method: 'POST', url: safeUrl(url),
            content_type: contentType(data), body_bytes: bodyBytes(data), source: 'navigator.sendBeacon',
          };
          state.beacons.push(entry);
          if (state.beacons.length > maxEntries) {
            state.dropped += state.beacons.length - maxEntries;
            state.beacons.splice(0, state.beacons.length - maxEntries);
          }
          return original.call(this, url, data as BodyInit | null | undefined);
        } as typeof navigator.sendBeacon;
        state = { beacons: [], original, wrapper, ownProperty, expiresAt: Date.now() + leaseMs, dropped: 0 };
        navigator.sendBeacon = wrapper;
        Object.defineProperty(root, slot, { value: state, enumerable: false, configurable: true, writable: false });
        state.timer = setTimeout(() => restore(state), leaseMs);
        return { installed: true, beacons: 0, dropped: 0 };
      }
      const state = readState();
      if (operation === 'network.read') {
        if (!state || state.expiresAt <= Date.now()) {
          if (state) restore(state);
          return { installed: false, beacons: [], dropped: state?.dropped ?? 0 };
        }
        return { installed: true, beacons: state.beacons.slice(), dropped: state.dropped };
      }
      const beacons = state?.beacons.slice() ?? [];
      const dropped = state?.dropped ?? 0;
      const stopped = Boolean(state);
      if (state) restore(state);
      return { installed: false, stopped, beacons, dropped };
    },
    args: [command, NETWORK_LEASE_MS, MAX_BEACON_ENTRIES, stateKey],
  });
  } catch (error) {
    if (command === 'network.start' && keyInfo.created) {
      networkCaptureKeys.delete(tabId);
    }
    throw error;
  }
  if (command === 'network.start') {
    networkCaptureTabs.add(tabId);
    if (keyInfo.created) await persistCaptureKeys();
  } else if (command === 'network.stop') {
    networkCaptureTabs.delete(tabId);
    if (networkCaptureKeys.delete(tabId)) await persistCaptureKeys();
  }
  return result?.result;
}

async function restorePageNetwork(tabId: number): Promise<void> {
  await runNetworkCommand(tabId, 'network.stop');
}

export function redactNetworkResourceUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return `${url.protocol}[redacted]`;
    return `${url.origin}${url.pathname}`.slice(0, 2_000);
  } catch {
    return '[invalid-url]';
  }
}

async function readNetworkMetadata(tabId: number, requestedLimit: number): Promise<unknown> {
  await restoreCaptureKeys();
  const limit = Math.min(Math.max(requestedLimit, 1), 200);
  const stateKey = networkCaptureKeys.get(tabId) ?? '';
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: (entryLimit: number, beaconLimit: number, captureKey: string): unknown => {
      const entries = performance.getEntriesByType('resource')
        .slice(-entryLimit)
        .map((entry) => {
          const resource = entry as PerformanceResourceTiming;
          return {
            url: resource.name.slice(0, 8_000),
            initiator_type: resource.initiatorType.slice(0, 64),
            start_time_ms: Math.round(resource.startTime * 100) / 100,
            duration_ms: Math.round(resource.duration * 100) / 100,
            transfer_size: Number.isFinite(resource.transferSize) ? resource.transferSize : 0,
            decoded_body_size: Number.isFinite(resource.decodedBodySize) ? resource.decodedBodySize : 0,
          };
        });
      const state = captureKey
        ? ((globalThis as Record<PropertyKey, unknown>)[Symbol.for(captureKey)] as { beacons: unknown[]; dropped: number; expiresAt: number } | undefined)
        : undefined;
      const live = Boolean(state && state.expiresAt > Date.now());
      return { entries, beacons: live ? state!.beacons.slice(-beaconLimit) : [], installed: live, dropped: state?.dropped ?? 0 };
    },
    args: [limit, MAX_BEACON_ENTRIES, stateKey],
  });
  const raw = (result as { result?: { entries?: unknown; beacons?: unknown; dropped?: unknown; installed?: unknown } } | undefined)?.result;
  const entries = Array.isArray(raw?.entries) ? raw.entries.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return null;
    const value = entry as Record<string, unknown>;
    if (typeof value.url !== 'string') return null;
    return { ...value, url: redactNetworkResourceUrl(value.url) };
  }).filter((entry) => entry !== null) : [];
  const beacons = Array.isArray(raw?.beacons) ? raw.beacons.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return null;
    const value = entry as Record<string, unknown>;
    if (typeof value.url !== 'string') return null;
    return {
      timestamp: typeof value.timestamp === 'number' ? value.timestamp : 0,
      kind: 'beacon',
      method: 'POST',
      url: redactNetworkResourceUrl(value.url),
      content_type: typeof value.content_type === 'string' ? value.content_type.slice(0, 128) : 'none',
      body_bytes: typeof value.body_bytes === 'number' && Number.isFinite(value.body_bytes) ? Math.max(0, Math.round(value.body_bytes)) : 0,
      source: 'navigator.sendBeacon',
    };
  }).filter((entry) => entry !== null) : [];
  const dropped = typeof raw?.dropped === 'number' && Number.isFinite(raw.dropped) ? Math.max(0, Math.round(raw.dropped)) : 0;
  return { entries, beacons, capture: { installed: raw?.installed === true, entries: beacons.length, dropped }, redaction: 'query_fragment_and_non_http_payload_values_and_headers_removed', response_bodies: false };
}

async function runBatch(params: Record<string, unknown>, state: InflightRequest): Promise<unknown> {
  const rawActions = params.actions;
  if (!Array.isArray(rawActions) || rawActions.length < 1 || rawActions.length > MAX_BATCH_ACTIONS) {
    throw new DispatchError('invalid_batch', `Batch actions must contain 1–${MAX_BATCH_ACTIONS} operations.`);
  }
  if (params.stop_on_error !== undefined && typeof params.stop_on_error !== 'boolean') {
    throw new DispatchError('invalid_batch', 'stop_on_error must be boolean when supplied.');
  }
  const maxParallel = params.max_parallel === undefined
    ? 1
    : readInteger(params, 'max_parallel', 1, MAX_PARALLEL_BATCH_ACTIONS);
  const actions = rawActions.map((rawAction, index): BatchAction => {
    if (!rawAction || typeof rawAction !== 'object' || Array.isArray(rawAction)) {
      throw new DispatchError('invalid_batch', `Batch action ${index} must be an object.`);
    }
    const value = rawAction as Record<string, unknown>;
    if (Object.keys(value).some((key) => key !== 'command' && key !== 'params')) throw new DispatchError('invalid_batch', 'Batch actions may contain only command and params; session scope is inherited.');
    if (typeof value.command !== 'string' || !COMMANDS.includes(value.command as Command) || !BATCHABLE_COMMANDS.has(value.command as Command)) {
      throw new DispatchError('invalid_batch_command', `Batch action ${index} uses an unsupported command.`);
    }
    if (value.params !== undefined && (!value.params || typeof value.params !== 'object' || Array.isArray(value.params))) {
      throw new DispatchError('invalid_batch', `Batch action ${index} params must be an object.`);
    }
    return {
      command: value.command as Command,
      ...(value.params === undefined ? {} : { params: value.params as Record<string, unknown> }),
    };
  });
  if (maxParallel > 1) {
    if (params.stop_on_error !== false) {
      throw new DispatchError('invalid_batch_parallel', 'Parallel batches require stop_on_error=false because already-started actions cannot be rolled back.');
    }
    const targets = new Set<number | string>();
    for (const [index, action] of actions.entries()) {
      if (!PARALLEL_BATCH_COMMANDS.has(action.command)) {
        throw new DispatchError('invalid_batch_parallel', `Batch action ${index} is not safe for parallel execution.`);
      }
      const target = action.command === 'tabs.list'
        ? 'tabs.list'
        : readInteger(action.params ?? {}, 'tab_id', 1);
      if (targets.has(target)) {
        throw new DispatchError('invalid_batch_parallel', 'Parallel batch actions must target distinct tabs and may include tabs.list only once.');
      }
      targets.add(target);
    }
  }

  const execute = async (action: BatchAction, index: number): Promise<BatchResult> => {
    assertNotCancelled(state);
    try {
      const result = await dispatchWithinDeadline({
        version: 1,
        kind: 'request',
        request_id: `batch-${index}`,
        session_key: state.sessionKey,
        command: action.command,
        params: action.params,
      }, state);
      assertNotCancelled(state);
      return { ok: true, result };
    } catch (error) {
      if (state.timedOut) throw timeoutError();
      if (state.cancelled) throw cancellationError();
      return { ok: false, error: normalizeError(error) };
    }
  };

  let results: BatchResult[];
  if (maxParallel === 1) {
    results = [];
    let estimatedBytes = serializedFrameBytes(responseOk('batch', { results: [] }));
    for (const [index, action] of actions.entries()) {
      const result = await execute(action, index);
      results.push(result);
      if (!result.ok && params.stop_on_error !== false) break;
      const itemBytes = serializedFrameBytes(result);
      if (!Number.isFinite(itemBytes)) {
        throw new DispatchError('batch_result_too_large', 'Batch results exceed the native response limit.', 'Use fewer actions or smaller observation limits.');
      }
      estimatedBytes += itemBytes + (results.length > 1 ? 1 : 0);
      if (estimatedBytes > MAX_NATIVE_FRAME_BYTES) {
        throw new DispatchError('batch_result_too_large', 'Batch results exceed the native response limit.', 'Use fewer actions or smaller observation limits.');
      }
    }
  } else {
    results = new Array<BatchResult>(actions.length);
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < actions.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await execute(actions[index]!, index);
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(maxParallel, actions.length) },
      () => worker(),
    ));
  }
  const batchResult = { results, completed: results.length, requested: actions.length, max_parallel: maxParallel };
  if (!isBoundedNativeFrame(responseOk('batch', batchResult))) {
    throw new DispatchError('batch_result_too_large', 'Batch results exceed the native response limit.', 'Use fewer actions or smaller observation limits.');
  }
  return batchResult;
}

function popupTabDetails(tab: chrome.tabs.Tab, session?: { sessionKey?: string; ownedTabIds: number[]; borrowedTabIds: number[] }): Record<string, unknown> {
  const tabId = tab.id;
  return {
    id: tabId,
    window_id: tab.windowId,
    session_key: session?.sessionKey,
    url: tab.url,
    title: tab.title,
    owned: tabId !== undefined && session?.ownedTabIds.includes(tabId) === true,
    borrowed: tabId !== undefined && session?.borrowedTabIds.includes(tabId) === true,
  };
}

async function userScriptsAvailable(): Promise<boolean> {
  try {
    await chrome.userScripts.getScripts();
    return true;
  } catch {
    return false;
  }
}

function requestUpdateStatus(action: UpdateAction): boolean {
  if (!nativeEnabled || !connected) return false;
  if (action === 'status' && Date.now() - updateRequestedAtMs < UPDATE_STATUS_REFRESH_MS) return true;
  updateRequestedAtMs = Date.now();
  return sendNative({ version: 1, kind: 'update_check', request_id: UPDATE_CHECK_ID, action });
}

async function popupState(): Promise<unknown> {
  await backgroundStateReady;
  const [[activeTab], sessionsState, scriptsAvailable] = await Promise.all([
    browser.tabs.query({ active: true, lastFocusedWindow: true }),
    sessionRegistry.list(),
    userScriptsAvailable(),
  ]);
  const permissions = await getPermissionState(activeTab?.url);
  const session = sessionsState.find((candidate) => activeTab?.id !== undefined && (candidate.ownedTabIds.includes(activeTab.id) || candidate.borrowedTabIds.includes(activeTab.id)));
  return {
    connected,
    native_enabled: nativeEnabled,
    native_error: lastNativeError,
    evaluate_enabled: evaluateEnabled,
    user_scripts_available: scriptsAvailable,
    takeover_requested: takeoverRequested,
    permissions,
    sessions: sessionsState,
    active_tab: activeTab ? popupTabDetails(activeTab, session) : null,
    update: updateStatus,
  };
}

export async function popupBorrowActive(sessionKey?: unknown): Promise<unknown> {
  try {
    const sessions = await sessionRegistry.popupTarget(sessionKey === undefined ? undefined : normalizeSessionKey(sessionKey));
    const [activeTab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    if (activeTab?.id === undefined) throw new DispatchError('tab_required', 'The active browser tab could not be identified.');
    await sessionRegistry.borrow(sessions.sessionKey, activeTab.id);
    return { ok: true, state: await popupState() };
  } catch (error) {
    return { ok: false, error: normalizeError(error) };
  }
}

async function popupReturnActive(sessionKey?: unknown): Promise<unknown> {
  try {
    const sessions = await sessionRegistry.popupTarget(sessionKey === undefined ? undefined : normalizeSessionKey(sessionKey));
    const session = await sessions.requireState();
    const [activeTab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    if (activeTab?.id === undefined) throw new DispatchError('tab_required', 'The active browser tab could not be identified.');
    if (!session.borrowedTabIds.includes(activeTab.id)) {
      throw new DispatchError('tab_not_borrowed', 'The active tab is not borrowed by this session.');
    }
    await sessions.returnTab(activeTab.id);
    observeDeltas.drop(activeTab.id);
    return { ok: true, state: await popupState() };
  } catch (error) {
    return { ok: false, error: normalizeError(error) };
  }
}

function timeoutError(): DispatchError {
  return new DispatchError('timeout', 'Browser operation exceeded its bounded timeout.');
}

function cancellationError(): DispatchError {
  return new DispatchError('cancelled', 'Request was cancelled.');
}

function markTimedOut(state: InflightRequest): void {
  state.timedOut = true;
  state.cancelled = true;
  state.cancelSignalReject?.(timeoutError());
  state.cancelSignalReject = undefined;
}

export function markCancelled(state: InflightRequest): void {
  if (state.timedOut) return;
  state.cancelled = true;
  state.cancelSignalReject?.(cancellationError());
  state.cancelSignalReject = undefined;
}

function cancellationSignal(state: InflightRequest): Promise<never> {
  if (state.cancelSignal) return state.cancelSignal;
  state.cancelSignal = new Promise<never>((_resolve, reject) => {
    state.cancelSignalReject = reject;
  });
  return state.cancelSignal;
}

function assertNotCancelled(state: InflightRequest): void {
  if (state.cancelled) throw state.timedOut ? timeoutError() : cancellationError();
  if (state.deadlineAt !== undefined && Date.now() >= state.deadlineAt) {
    markTimedOut(state);
    throw timeoutError();
  }
}

export async function dispatchWithinDeadline(request: NativeRequest, state: InflightRequest): Promise<unknown> {
  assertNotCancelled(state);
  const remainingMs = state.deadlineAt === undefined ? COMMAND_TIMEOUT_MS : state.deadlineAt - Date.now();
  if (remainingMs <= 0) {
    markTimedOut(state);
    throw timeoutError();
  }
  const action = withTimeout(dispatch(request, state), remainingMs, () => markTimedOut(state));
  return Promise.race([action, cancellationSignal(state)]);
}

function normalizeError(error: unknown): NormalizedDispatchError {
  if (error instanceof DispatchError || error instanceof SessionError || error instanceof AutomationError || error instanceof ScreenshotError || error instanceof WaitError) {
    return { code: error.code, message: error.message, fallback: error.fallback };
  }
  if (error instanceof Error) return { code: 'operation_failed', message: error.message };
  return { code: 'operation_failed', message: 'The browser operation failed.' };
}

class DispatchError extends Error {
  constructor(readonly code: string, message: string, readonly fallback?: string) {
    super(message);
    this.name = 'DispatchError';
  }
}

function readString(params: Record<string, unknown>, key: string, maxLength: number): string {
  const value = params[key];
  if (typeof value !== 'string' || value.length < 1 || value.length > maxLength) throw new DispatchError('invalid_params', `${key} must be a non-empty string of at most ${maxLength} characters.`);
  return value;
}

function readStringAllowEmpty(params: Record<string, unknown>, key: string, maxLength: number): string {
  const value = params[key];
  if (typeof value !== 'string' || value.length > maxLength) throw new DispatchError('invalid_params', `${key} must be a string of at most ${maxLength} characters.`);
  return value;
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 4_096) throw new DispatchError('invalid_params', `${key} must be a string of at most 4096 characters.`);
  return value;
}

function readInteger(params: Record<string, unknown>, key: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  const value = params[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) throw new DispatchError('invalid_params', `${key} must be an integer between ${minimum} and ${maximum}.`);
  return value;
}

function optionalInteger(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  return readInteger(params, key, -10_000, 10_000);
}

/** `mobile: true` asks for a phone-width popup; `width`/`height` (CSS px) are only valid with it. */
function optionalMobileWindow(params: Record<string, unknown>): MobileWindowRequest | undefined {
  if (params.mobile === undefined || params.mobile === false) {
    if (params.width !== undefined || params.height !== undefined) throw new DispatchError('invalid_params', 'width and height apply only with mobile: true.');
    return undefined;
  }
  if (params.mobile !== true) throw new DispatchError('invalid_params', 'mobile must be a boolean.');
  return normalizeMobileWindow(optionalInteger(params, 'width'), optionalInteger(params, 'height'));
}

function optionalBoolean(params: Record<string, unknown>, key: string): boolean | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new DispatchError('invalid_params', `${key} must be a boolean.`);
  return value;
}

function optionalWindowTarget(params: Record<string, unknown>): 'agent' | 'user' | undefined {
  const value = params.window;
  if (value === undefined) return undefined;
  if (value === 'agent' || value === 'user') return value;
  throw new DispatchError('invalid_params', "window must be 'agent' or 'user'.");
}

async function assertUserWindowAccess(url?: string): Promise<void> {
  const permissions = await getPermissionState(url);
  const allowed = url !== undefined ? (permissions.allSiteAccess || permissions.currentOriginAccess) : permissions.allSiteAccess;
  if (!allowed) {
    throw new DispatchError(
      'site_access_required',
      'Opening or navigating a tab in your browser window requires site access in OverSeer Browser.',
      'Open the popup and grant this site or enable unlimited access.',
    );
  }
}

async function resolveUserWindowId(): Promise<number | undefined> {
  const agentIds = await sessionRegistry.agentWindowIds();
  try {
    const lastFocused = await browser.windows.getLastFocused?.({ windowTypes: ['normal'] });
    if (lastFocused?.id !== undefined && lastFocused.type === 'normal' && !agentIds.has(lastFocused.id)) {
      return lastFocused.id;
    }
  } catch {
    // Fall back to enumerating normal windows.
  }
  try {
    const windows = (await browser.windows.getAll?.({ windowTypes: ['normal'] })) ?? [];
    const focused = windows.find((win) => win.id !== undefined && win.focused && !agentIds.has(win.id));
    if (focused?.id !== undefined) return focused.id;
    const anyNormal = windows.find((win) => win.id !== undefined && !agentIds.has(win.id));
    return anyNormal?.id;
  } catch {
    return undefined;
  }
}

async function createUserWindowTab(
  sessions: Awaited<ReturnType<typeof sessionRegistry.get>>,
  url: string | undefined,
  params: Record<string, unknown>,
  focus: boolean,
  state?: InflightRequest,
): Promise<chrome.tabs.Tab> {
  if (url !== undefined && !isNavigableUrl(url)) {
    throw new DispatchError('invalid_url', 'Only http and https navigation is allowed.');
  }
  await assertUserWindowAccess(url);
  const targetWindowId = await resolveUserWindowId();
  const tab = await sessions.createTab(undefined, { windowId: targetWindowId, focus, trackAsBorrowed: true });
  if (url === undefined) return tab;
  if (tab.id === undefined) throw new DispatchError('tab_required', 'Chrome did not return the new tab id.');
  const navigation = await prepareNavigationWait(tab.id, params, state);
  try {
    await browser.tabs.update(tab.id, { url });
    return await navigation.promise;
  } catch (error) {
    navigation.cancel();
    throw error;
  }
}

function optionalTabId(params: Record<string, unknown>): number | undefined {
  if (params.tab_id === undefined) return undefined;
  return readInteger(params, 'tab_id', 1);
}
export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
  let timeout: TimerHandle | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(() => {
          onTimeout?.();
          reject(new DispatchError('timeout', 'Browser operation exceeded its bounded timeout.'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export default defineBackground(() => {
  startBackground();
});