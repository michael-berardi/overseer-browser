import { recordingOptions } from './recording';
export const CONSENT_MS = 60_000;
export const RETENTION_MS = 5 * 60_000;
export const RECORDING_EXPIRY_ALARM = 'overseer.recording.expiry.v1';
export const RECORDING_PENDING_STORAGE_KEY = 'overseer.recording.pending.v1';
type Pending = ReturnType<typeof recordingOptions> & { session: string; tabId: number; phase: string; token: string; expires: number };
let pending: Pending | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;
let restored = false;
let restorePromise: Promise<void> | undefined;

function isPending(value: unknown): value is Pending {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<Pending>;
  return typeof candidate.session === 'string' &&
    Number.isInteger(candidate.tabId) &&
    typeof candidate.phase === 'string' &&
    typeof candidate.token === 'string' &&
    typeof candidate.expires === 'number' && Number.isFinite(candidate.expires) &&
    typeof candidate.fps === 'number' && Number.isFinite(candidate.fps) &&
    typeof candidate.seconds === 'number' && Number.isFinite(candidate.seconds) &&
    typeof candidate.max_bytes === 'number' && Number.isFinite(candidate.max_bytes);
}

async function restorePending(): Promise<void> {
  if (restored || pending !== undefined) {
    restored = true;
    return;
  }
  const sessionStorage = chrome.storage?.session;
  if (!sessionStorage) {
    restored = true;
    return;
  }
  restorePromise ??= (async () => {
    try {
      const stored = (await sessionStorage.get([RECORDING_PENDING_STORAGE_KEY]))[RECORDING_PENDING_STORAGE_KEY];
      if (pending === undefined && isPending(stored)) pending = stored;
    } catch {
      // Session restoration is best-effort.
    } finally {
      restored = true;
    }
  })();
  await restorePromise;
}

async function persistPending(): Promise<void> {
  try {
    const sessionStorage = chrome.storage?.session;
    if (!sessionStorage) return;
    if (pending) await sessionStorage.set({ [RECORDING_PENDING_STORAGE_KEY]: pending });
    else await sessionStorage.remove(RECORDING_PENDING_STORAGE_KEY);
  } catch {
    // Session persistence is best-effort.
  }
}

function clearExpirySchedule(): void {
  clearTimeout(expiry);
  expiry = undefined;
  try {
    void chrome.alarms?.clear?.(RECORDING_EXPIRY_ALARM);
  } catch {
    // Alarms API may be unavailable in minimal unit-test harnesses.
  }
}

function scheduleExpiry(delayMs: number, onExpire: () => void): void {
  clearExpirySchedule();
  const boundedDelay = Math.max(1, delayMs);
  expiry = setTimeout(onExpire, boundedDelay);
  try {
    chrome.alarms?.create?.(RECORDING_EXPIRY_ALARM, { when: Date.now() + boundedDelay });
  } catch {
    // Alarms API may be unavailable in minimal unit-test harnesses.
  }
}

async function closeOffscreenBestEffort(): Promise<void> {
  try {
    if (await chrome.offscreen?.hasDocument?.()) {
      try { await recorderMessage('clear'); } catch { /* ignore */ }
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // Best-effort cleanup when offscreen API or document is unavailable.
  }
}

export async function recorderMessage(action: string, extra = {}) {
  const result = await chrome.runtime.sendMessage({ destination: 'recorder', action, ...extra });
  if (!result || result.phase === 'error') throw new Error(result?.reason || 'Recorder unavailable');
  return result;
}

export async function recordingCleanup(tabId?: number) {
  await restorePending();
  if (tabId !== undefined && pending?.tabId !== tabId) return;
  pending = undefined;
  clearExpirySchedule();
  await persistPending();
  if (await chrome.offscreen?.hasDocument?.()) {
    try { await recorderMessage('clear'); } finally { await chrome.offscreen.closeDocument(); }
  }
}

async function expire(): Promise<void> {
  if (!pending || Date.now() < pending.expires) return;
  const expired = pending;
  if (expired.phase === 'consent_required') {
    expired.phase = 'expired';
    clearExpirySchedule();
    // Consent has no media; eagerly discard any prior recorder buffers and reclaim offscreen RAM.
    await persistPending();
    if (pending === expired || !pending) await closeOffscreenBestEffort();
    return;
  }
  if (expired.phase === 'recording' || expired.phase === 'stopped') {
    // Clear pending synchronously before async teardown so concurrent commands never see stale state.
    pending = undefined;
    clearExpirySchedule();
    await persistPending();
    if (!pending) await closeOffscreenBestEffort();
  }
}

export async function handleRecordingAlarm(alarmName: string): Promise<void> {
  if (alarmName !== RECORDING_EXPIRY_ALARM) return;
  await restorePending();
  if (!pending) return;
  if (Date.now() < pending.expires) return;
  if (pending.phase === 'consent_required') {
    await expire();
  } else {
    await recordingCleanup();
  }
}

export async function recordCommand(action: string, session: string, tabId: number, params: Record<string, unknown>) {
  if (!restored && pending === undefined && chrome.storage?.session) await restorePending();
  await expire();
  if (pending && pending.session !== session) throw new Error('recording_wrong_session');
  if (action === 'start' || action === 'restart') {
    const options = recordingOptions(params);
    if (pending && ['preparing', 'approving'].includes(pending.phase)) throw new Error('Recorder busy');
    if (pending && action === 'start') throw new Error('recording_exists: stop/export/clear or restart');
    // Reserve ownership before the first await, preventing competing start requests.
    const request: Pending = { ...options, session, tabId, phase: 'preparing', token: crypto.randomUUID(), expires: Date.now() + CONSENT_MS };
    pending = request;
    clearExpirySchedule();
    try {
      if (await chrome.offscreen.hasDocument()) await recorderMessage('clear');
      else await chrome.offscreen.createDocument({ url: 'recorder.html', reasons: [chrome.offscreen.Reason.USER_MEDIA], justification: 'Explicitly approved owned-tab video capture' });
      if (pending !== request) throw new Error('Consent cancelled');
      request.phase = 'consent_required';
      await persistPending();
      scheduleExpiry(CONSENT_MS, () => { void expire().catch(() => {}); });
      return { ...request, operator_action: 'Open toolbar popup on requested tab and approve. Restart always requires fresh consent.' };
    } catch (e) {
      if (pending === request) {
        pending.phase = 'error';
        clearExpirySchedule();
        await closeOffscreenBestEffort();
        await persistPending();
      }
      throw e;
    }
  }
  if (!pending) return { phase: 'idle' };
  if (action === 'clear') { await recordingCleanup(); return { phase: 'idle' }; }
  if (action === 'stop' && ['consent_required', 'approving'].includes(pending.phase)) {
    pending.phase = 'cancelled';
    clearExpirySchedule();
    await closeOffscreenBestEffort();
    await persistPending();
  }
  if (!['recording', 'stopped'].includes(pending.phase)) return pending;
  const request = pending;
  const result = await recorderMessage(action, { ...request, index: params.index });
  if (pending === request && result.phase) {
    request.phase = result.phase;
    await persistPending();
  }
  return result;
}

export async function recordingPopup(message: any, validate: (p: Pending) => Promise<boolean>) {
  if (!restored && pending === undefined && chrome.storage?.session) await restorePending();
  await expire();
  if (message.kind === 'record_pending') return pending?.phase === 'consent_required' && await validate(pending) ? pending : null;
  const request = pending;
  if (!request || message.token !== request.token || request.phase !== 'consent_required') throw new Error('No matching consent request');
  if (!await validate(request)) {
    request.phase = 'cancelled';
    clearExpirySchedule();
    await closeOffscreenBestEffort();
    await persistPending();
    throw new Error('Target ownership/active tab changed');
  }
  await expire();
  if (pending !== request || request.phase !== 'consent_required') throw new Error('Consent cancelled');
  if (message.kind === 'record_deny') {
    request.phase = 'denied';
    clearExpirySchedule();
    await closeOffscreenBestEffort();
    await persistPending();
    return request;
  }
  if (message.kind !== 'record_approve') throw new Error('Invalid consent action');
  request.phase = 'approving';
  try {
    const streamId = await new Promise<string>((resolve, reject) => chrome.tabCapture.getMediaStreamId({ targetTabId: request.tabId }, id => {
      if (chrome.runtime.lastError || !id) reject(new Error(chrome.runtime.lastError?.message || 'Capture denied')); else resolve(id);
    }));
    if (pending !== request || request.phase !== 'approving' || Date.now() >= request.expires || !await validate(request)) throw new Error('Consent cancelled');
    const result = await recorderMessage('start', { ...request, streamId });
    if (pending !== request || request.phase !== 'approving') {
      if (pending === request || !pending) await closeOffscreenBestEffort();
      throw new Error('Consent cancelled');
    }
    request.phase = result.phase;
    const retentionDelayMs = request.seconds * 1000 + RETENTION_MS;
    request.expires = Date.now() + retentionDelayMs;
    await persistPending();
    scheduleExpiry(retentionDelayMs, () => { void expire().catch(() => {}); });
    return result;
  } catch (e) {
    if (pending === request) {
      request.phase = 'denied';
      clearExpirySchedule();
      await closeOffscreenBestEffort();
      await persistPending();
    }
    throw e;
  }
}
