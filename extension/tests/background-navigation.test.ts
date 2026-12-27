import { describe, expect, it, vi } from 'vitest';

type Listener = (...args: unknown[]) => void;

function event() {
  const listeners = new Set<Listener>();
  return {
    addListener: (listener: Listener) => listeners.add(listener),
    removeListener: (listener: Listener) => listeners.delete(listener),
    emit: (...args: unknown[]) => listeners.forEach((listener) => listener(...args)),
  };
}

function storageArea(store: Record<string, unknown>) {
  return {
    get: async (keys: string[] | null) => Object.fromEntries((keys ?? Object.keys(store)).filter((key) => key in store).map((key) => [key, store[key]])),
    set: async (values: Record<string, unknown>) => Object.assign(store, values),
    remove: async (key: string) => delete store[key],
  };
}

async function loadBackground(connectionReadFails = false) {
  const onUpdated = event();
  const onRemoved = event();
  const localStorage = storageArea({
    'overseer.connection.enabled.v1': false,
    'overseer.site.unlimited.v2': true,
  });
  const backgroundReady = Promise.withResolvers<void>();
  const getLocalValues = localStorage.get;
  const sessionStorage = storageArea({});
  const getSessionValues = sessionStorage.get;
  sessionStorage.get = async (keys: string[] | null) => {
    const result = await getSessionValues(keys);
    if (Array.isArray(keys) && keys.includes('overseer.takeover.requested.v1')) {
      queueMicrotask(() => backgroundReady.resolve());
    }
    return result;
  };
  if (connectionReadFails) {
    localStorage.get = async (keys: string[]) => {
      if (keys.includes('overseer.connection.enabled.v1')) throw new Error('storage unavailable');
      return getLocalValues(keys);
    };
  }
  const browserStub = {
    storage: { local: localStorage, session: sessionStorage },
    tabs: {
      onUpdated,
      onRemoved,
      get: vi.fn(async (id: number) => ({ id, windowId: 1, url: 'https://example.test/next' })),
      create: vi.fn(async () => ({ id: 8, windowId: 1, url: 'https://example.test/next', status: 'loading' as const })),
      update: vi.fn(async (id: number, updates: chrome.tabs.UpdateProperties) => ({ id, windowId: 1, ...updates })),
      query: vi.fn<() => Promise<chrome.tabs.Tab[]>>(async () => []),
    },
    runtime: {
      onMessage: event(),
      connectNative: vi.fn(),
      getURL: (path: string) => path,
    },
    windows: {
      get: async (id: number) => ({ id }),
      create: async () => ({ id: 1, tabs: [{ id: 7, windowId: 1, url: 'about:blank' }] }),
    },
    scripting: { executeScript: vi.fn() },
    permissions: { contains: vi.fn(async () => true), remove: vi.fn(async () => true) },
    userScripts: { getScripts: vi.fn(async () => []) },
  };
  vi.stubGlobal('browser', browserStub);
  vi.stubGlobal('chrome', browserStub);
  vi.stubGlobal('defineBackground', (callback: () => void) => callback());
  vi.resetModules();
  const background = await import('../entrypoints/background');
  return { background, onUpdated, onRemoved, browserStub, backgroundReady: backgroundReady.promise };
}

describe('background navigation waits', () => {
  it('resolves on same-document URL updates without a complete status', async () => {
    vi.useFakeTimers();
    const { background, onUpdated, browserStub } = await loadBackground();
    const pending = background.createTabNavigationWait(7).promise;

    onUpdated.emit(7, { url: 'https://example.test/next#section' });
    await expect(pending).resolves.toEqual(expect.objectContaining({ id: 7 }));
    expect(browserStub.tabs.get).toHaveBeenCalledWith(7);
    vi.useRealTimers();
  });

  it('waits for complete after an early cross-document loading URL event', async () => {
    vi.useFakeTimers();
    const { background, onUpdated, browserStub } = await loadBackground();
    const pending = background.createTabNavigationWait(7).promise;

    onUpdated.emit(7, { status: 'loading', url: 'https://cross-origin.test/previous' });
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    onUpdated.emit(7, { status: 'complete' });
    await expect(pending).resolves.toEqual(expect.objectContaining({ id: 7 }));
    expect(browserStub.tabs.get).toHaveBeenCalledWith(7);
    vi.useRealTimers();
  });

  it('waits for a newly created URL tab to finish loading', async () => {
    const { background, onUpdated, browserStub } = await loadBackground();
    browserStub.tabs.get.mockResolvedValueOnce(
      { id: 8, windowId: 1, url: 'https://example.test/next', status: 'complete' },
    );
    await background.dispatch({ version: 1, kind: 'request', request_id: 'start', command: 'sessions.start' }, { cancelled: false });

    const pending = background.dispatch({
      version: 1,
      kind: 'request',
      request_id: 'new-tab',
      command: 'tabs.create',
      params: { url: 'https://example.test/next' },
    }, { cancelled: false });
    await vi.waitFor(() => expect(browserStub.tabs.update).toHaveBeenCalledWith(8, { url: 'https://example.test/next' }));
    onUpdated.emit(8, { status: 'complete' });

    await expect(pending).resolves.toMatchObject({ id: 8, status: 'complete' });
  });
  it('allows fill to clear an existing field value', async () => {
    const { background, browserStub } = await loadBackground();
    browserStub.scripting.executeScript.mockResolvedValueOnce([{ result: { ok: true, value: { changed: true } } }]);
    await background.dispatch({ version: 1, kind: 'request', request_id: 'start', command: 'sessions.start' }, { cancelled: false });

    await expect(background.dispatch({
      version: 1,
      kind: 'request',
      request_id: 'clear-field',
      command: 'fill',
      params: { ref: 'osr-field', value: '' },
    }, { cancelled: false })).resolves.toEqual({ changed: true });
    expect(browserStub.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({
      args: [{ kind: 'fill', ref: 'osr-field', value: '' }, null],
    }));
  });


  it('uses isolated-world history traversal for back and forward navigation', async () => {
    const { background, browserStub } = await loadBackground();

    await background.runHistoryNavigation(7, -1);
    await background.runHistoryNavigation(7, 1);

    expect(browserStub.scripting.executeScript).toHaveBeenNthCalledWith(1, expect.objectContaining({ target: { tabId: 7 }, world: 'ISOLATED', args: [-1] }));
    expect(browserStub.scripting.executeScript).toHaveBeenNthCalledWith(2, expect.objectContaining({ target: { tabId: 7 }, world: 'ISOLATED', args: [1] }));
  });

  it('preserves tab-close and navigation-timeout errors', async () => {
    vi.useFakeTimers();
    const { background, onRemoved } = await loadBackground();
    const closed = background.createTabNavigationWait(8).promise;
    onRemoved.emit(8);
    await expect(closed).rejects.toMatchObject({ code: 'tab_closed' });

    const timedOut = background.createTabNavigationWait(9).promise;
    vi.advanceTimersByTime(15_000);
    await expect(timedOut).rejects.toMatchObject({ code: 'navigation_timeout' });
    vi.useRealTimers();
  });

  it('rejects unknown command parameters instead of silently ignoring them', async () => {
    const { background } = await loadBackground();

    await expect(background.dispatch({
      version: 1,
      kind: 'request',
      request_id: 'invalid-observe-param',
      command: 'observe',
      params: { maxNodes: 500 },
    }, { cancelled: false })).rejects.toMatchObject({
      code: 'invalid_params',
      message: 'The request contains unsupported parameters for this command.',
    });
  });


  it('connects a fresh install automatically while preserving explicit disconnect', async () => {
    const { background } = await loadBackground();

    expect(background.connectionEnabledFromStored(undefined)).toBe(true);
    expect(background.connectionEnabledFromStored(true)).toBe(true);
    expect(background.connectionEnabledFromStored(false)).toBe(false);
  });

  it('does not connect when the persisted disconnect preference cannot be read', async () => {
    const { browserStub, backgroundReady } = await loadBackground(true);
    await backgroundReady;

    expect(browserStub.runtime.connectNative).not.toHaveBeenCalled();
  });

  it('resumes only its session after persisted takeover state clears', async () => {
    const { background } = await loadBackground();
    await background.dispatch({ version: 1, kind: 'request', request_id: 'start-pause', command: 'sessions.start' }, { cancelled: false });

    await expect(background.dispatch({
      version: 1,
      kind: 'request',
      request_id: 'pause',
      command: 'takeover.prompt',
    }, { cancelled: false })).resolves.toMatchObject({ requested: true });

    const persist = vi.spyOn(browser.storage.session, 'set').mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(background.dispatch({
      version: 1,
      kind: 'request',
      request_id: 'failed-resume',
      command: 'takeover.resume',
    }, { cancelled: false })).rejects.toMatchObject({ code: 'takeover_resume_failed' });
    persist.mockRestore();

    await expect(background.dispatch({
      version: 1,
      kind: 'request',
      request_id: 'resume',
      command: 'takeover.resume',
    }, { cancelled: false })).resolves.toMatchObject({ resumed: true, takeover_requested: false });
  });
});

describe('extension self-reload', () => {
  it('reloads from the default session and refuses agent sessions', async () => {
    vi.useFakeTimers();
    const { background, browserStub } = await loadBackground();
    const reload = vi.fn();
    Object.assign(browserStub.runtime, { reload, getManifest: () => ({ version: '0.9.2' }) });
    await expect(background.dispatch({
      version: 1, kind: 'request', request_id: 'agent-reload', session_key: 'agent-a', command: 'extension.reload',
    }, { cancelled: false })).rejects.toMatchObject({ code: 'operator_scope_required' });
    await expect(background.dispatch({
      version: 1, kind: 'request', request_id: 'reload', command: 'extension.reload',
    }, { cancelled: false })).resolves.toMatchObject({ reloading: true, from_version: '0.9.2' });
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(reload).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});

describe('background request cancellation', () => {
  it('stops a batch before its next action after the outer timeout cancels state', async () => {
    vi.useFakeTimers();
    const { background, browserStub } = await loadBackground();
    let releaseFirstAction!: () => void;
    const state = { cancelled: false };
    const firstAction = new Promise<chrome.tabs.Tab[]>((resolve) => { releaseFirstAction = resolve; });
    const query = browserStub.tabs.query;
    query.mockReturnValueOnce(firstAction).mockResolvedValue([]);
    await background.dispatch({ version: 1, kind: 'request', request_id: 'start', command: 'sessions.start' }, state);
    const batch = background.dispatch({
      version: 1,
      kind: 'request',
      request_id: 'batch',
      command: 'batch',
      params: { actions: [{ command: 'tabs.list' }, { command: 'tabs.list' }] },
    }, state);
    const timedOut = background.withTimeout(batch, 100, () => { state.cancelled = true; });

    for (let tick = 0; tick < 100 && query.mock.calls.length === 0; tick += 1) await Promise.resolve();
    expect(query).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    await expect(timedOut).rejects.toMatchObject({ code: 'timeout' });
    releaseFirstAction();
    await expect(batch).rejects.toMatchObject({ code: 'cancelled' });
    expect(query).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('interrupts a single slow command when cancellation is requested', async () => {
    const { background, browserStub } = await loadBackground();
    const state = { cancelled: false, deadlineAt: Date.now() + 45_000 };
    let release!: () => void;
    browserStub.tabs.query.mockReturnValueOnce(new Promise<chrome.tabs.Tab[]>((resolve) => {
      release = () => resolve([]);
    }));
    const pending = background.dispatchWithinDeadline({
      version: 1,
      kind: 'request',
      request_id: 'slow-list',
      command: 'tabs.list',
    }, state);
    await Promise.resolve();

    background.markCancelled(state);

    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    release();
  });
});

describe('runtime security, cold-start, and lifecycle hardening', () => {
  async function loadHardenedBackground(opts?: { takeover?: boolean; delayStorage?: boolean; nativeEnabled?: boolean; sessionData?: Record<string, unknown> }) {
    const onUpdated = event();
    const onRemoved = event();
    const onWindowRemoved = event();
    let onMessageListener: ((msg: unknown, sender: chrome.runtime.MessageSender, reply: (r: unknown) => void) => boolean) | undefined;
    let releaseStorage: (() => void) | undefined;
    const storageGate = opts?.delayStorage ? new Promise<void>((resolve) => { releaseStorage = resolve; }) : Promise.resolve();

    const localData: Record<string, unknown> = {
      'overseer.connection.enabled.v1': opts?.nativeEnabled ?? false,
      'overseer.capability.evaluate.v1': true,
      'overseer.site.unlimited.v2': true,
    };
    const sessionData: Record<string, unknown> = opts?.sessionData ?? (opts?.takeover ? { 'overseer.takeover.requested.v1': true } : {});
    const localArea = storageArea(localData);
    const sessionArea = storageArea(sessionData);
    const rawSessionGet = sessionArea.get;
    sessionArea.get = async (keys: string[] | null) => {
      await storageGate;
      return rawSessionGet(keys);
    };

    const port = {
      onMessage: event(),
      onDisconnect: event(),
      postMessage: vi.fn(),
      disconnect: vi.fn(),
    };
    const alarmsCreate = vi.fn();
    const alarmsClear = vi.fn(async () => true);
    const windowsGet = vi.fn(async (id: number) => ({ id, state: 'normal' }));
    const tabsGet = vi.fn(async (id: number) => ({ id, windowId: 1, url: 'https://example.test/page', active: true }));
    const tabsQuery = vi.fn(async () => [{ id: 7, windowId: 1, url: 'https://example.test/page', active: true }]);

    const browserStub = {
      storage: { local: localArea, session: sessionArea },
      tabs: {
        onUpdated,
        onRemoved,
        get: tabsGet,
        query: tabsQuery,
        create: vi.fn(async () => ({ id: 8, windowId: 1, url: 'https://example.test/next' })),
        update: vi.fn(async (id: number, updates: chrome.tabs.UpdateProperties) => ({ id, windowId: 1, ...updates })),
      },
      windows: {
        onRemoved: onWindowRemoved,
        get: windowsGet,
        create: vi.fn(async () => ({ id: 1, tabs: [{ id: 7, windowId: 1, url: 'https://example.test/page', active: true }] })),
        remove: vi.fn(async () => undefined),
      },
      alarms: {
        create: alarmsCreate,
        clear: alarmsClear,
        onAlarm: event(),
      },
      runtime: {
        id: 'test-ext-id',
        onMessage: {
          addListener: (fn: typeof onMessageListener) => { onMessageListener = fn; },
        },
        onInstalled: event(),
        onStartup: event(),
        connectNative: vi.fn(() => port),
        getURL: (path: string) => `chrome-extension://test-ext-id/${path}`,
        getManifest: () => ({ version: '0.12.0', permissions: ['tabs'] }),
      },
      scripting: { executeScript: vi.fn(async (details: { world?: string }) => details.world === 'MAIN' ? [{ result: { installed: true, token: 't' } }] : [{ result: { ok: true, value: { clicked: true } } }]) },
      permissions: { contains: vi.fn(async () => true), remove: vi.fn(async () => true) },
      userScripts: { getScripts: vi.fn(async () => []) },
    };
    vi.stubGlobal('browser', browserStub);
    vi.stubGlobal('chrome', browserStub);
    vi.stubGlobal('defineBackground', (callback: () => void) => callback());
    vi.resetModules();
    const background = await import('../entrypoints/background');
    return { background, browserStub, port, alarmsCreate, alarmsClear, windowsGet, tabsGet, onUpdated, onRemoved, onMessageListener: onMessageListener!, releaseStorage, sessionData };
  }

  it('enforces exact popup and meeting sender origins on chrome.runtime.onMessage', async () => {
    const { onMessageListener } = await loadHardenedBackground();
    const reply = vi.fn();

    // Content script or forged extension page cannot call privileged popup handlers.
    const contentSender: chrome.runtime.MessageSender = { id: 'test-ext-id', tab: { id: 1, url: 'https://meet.google.com/abc-defg-hij' } as chrome.tabs.Tab, url: 'https://meet.google.com/abc-defg-hij' };
    const otherPageSender: chrome.runtime.MessageSender = { id: 'test-ext-id', url: 'chrome-extension://test-ext-id/agent-window.html' };
    const foreignExtSender: chrome.runtime.MessageSender = { id: 'evil-ext', url: 'chrome-extension://test-ext-id/popup.html' };
    const popupSender: chrome.runtime.MessageSender = { id: 'test-ext-id', url: 'chrome-extension://test-ext-id/popup.html' };

    for (const kind of ['set_capability', 'set_takeover', 'set_connection', 'popup_state', 'popup_borrow_active', 'record_pending', 'debugger_status']) {
      const msg = { kind, capability: 'evaluate', enabled: true };
      expect(onMessageListener(msg, contentSender, reply)).toBe(false);
      expect(onMessageListener(msg, otherPageSender, reply)).toBe(false);
      expect(onMessageListener(msg, foreignExtSender, reply)).toBe(false);
    }

    // Non-meeting tab and subframes cannot spoof meeting_detected_local.
    const nonMeetingSender: chrome.runtime.MessageSender = { id: 'test-ext-id', tab: { id: 2, url: 'https://example.test/' } as chrome.tabs.Tab };
    const subframeMeetingSender: chrome.runtime.MessageSender = { id: 'test-ext-id', frameId: 1, tab: { id: 1, url: 'https://meet.google.com/abc-defg-hij' } as chrome.tabs.Tab };
    const topFrameMeetingSender: chrome.runtime.MessageSender = { id: 'test-ext-id', frameId: 0, tab: { id: 1, url: 'https://meet.google.com/abc-defg-hij' } as chrome.tabs.Tab };
    expect(onMessageListener({ kind: 'meeting_detected_local', payload: {} }, nonMeetingSender, reply)).toBe(false);
    expect(onMessageListener({ kind: 'meeting_detected_local', payload: {} }, subframeMeetingSender, reply)).toBe(false);
    expect(onMessageListener({ kind: 'meeting_detected_local', payload: {} }, contentSender, reply)).toBe(true);
    expect(onMessageListener({ kind: 'meeting_detected_local', payload: {} }, topFrameMeetingSender, reply)).toBe(true);

    // Exact popup sender is accepted.
    expect(onMessageListener({ kind: 'popup_state' }, popupSender, reply)).toBe(true);
    await vi.waitFor(() => expect(reply).toHaveBeenCalledWith(expect.objectContaining({ evaluate_enabled: true })));
  });

  it('rejects unknown parameters on debugger.* commands via assertKnownCommandParams', async () => {
    const { background } = await loadHardenedBackground();
    await expect(background.dispatch({
      version: 1, kind: 'request', request_id: 'dbg-bad', command: 'debugger.input',
      params: { op: 'click', x: 1, y: 2, method: 'Runtime.evaluate' },
    }, { cancelled: false })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  it('awaits cold-start backgroundStateReady before dispatching so takeover cannot be bypassed', async () => {
    const { background, releaseStorage } = await loadHardenedBackground({ takeover: true, delayStorage: true });
    const pending = background.dispatch({
      version: 1, kind: 'request', request_id: 'cold-click', command: 'click', params: { ref: 'osr-1' },
    }, { cancelled: false });
    releaseStorage!();
    await expect(pending).rejects.toMatchObject({ code: 'human_takeover_active' });
  });

  it('clears reconnect alarm on handshake accept, recreates it and cancels inflight on disconnect', async () => {
    const { background, port, alarmsCreate, alarmsClear, browserStub } = await loadHardenedBackground({ nativeEnabled: true });
    await vi.waitFor(() => expect(browserStub.runtime.connectNative).toHaveBeenCalledTimes(1));

    alarmsClear.mockClear();
    port.onMessage.emit({ version: 1, kind: 'handshake_ack', ok: true });
    expect(alarmsClear).toHaveBeenCalledWith('overseer.native.reconnect.v1');

    // Start an inflight request and disconnect the native port.
    await background.dispatch({ version: 1, kind: 'request', request_id: 's1', command: 'sessions.start' }, { cancelled: false });
    let releaseExec!: () => void;
    browserStub.scripting.executeScript.mockImplementationOnce(() => new Promise((resolve) => { releaseExec = () => resolve([{ result: { ok: true, value: {} } }]); }));
    const reqPromise = background.handleRequest({ version: 1, kind: 'request', request_id: 'inflight-1', command: 'click', params: { ref: 'osr-1' } });
    await vi.waitFor(() => expect(browserStub.scripting.executeScript).toHaveBeenCalledTimes(1));

    alarmsCreate.mockClear();
    browserStub.runtime.connectNative.mockClear();
    port.onDisconnect.emit();
    expect(alarmsCreate).toHaveBeenCalledWith('overseer.native.reconnect.v1', { periodInMinutes: 1 });
    await reqPromise;
    // Cancelled inflight error must not trigger an immediate unwanted connectNative() call.
    expect(browserStub.runtime.connectNative).not.toHaveBeenCalled();
    releaseExec();
  });

  it('drops incomplete uploads when their tab closes and avoids redundant windows.get/tabs.get during click dispatch', async () => {
    const { background, windowsGet, tabsGet, onRemoved } = await loadHardenedBackground();
    await background.dispatch({ version: 1, kind: 'request', request_id: 's1', command: 'sessions.start' }, { cancelled: false });
    windowsGet.mockClear();
    tabsGet.mockClear();

    await background.dispatch({ version: 1, kind: 'request', request_id: 'c1', command: 'fill', params: { ref: 'osr-1', value: 'ok' } }, { cancelled: false });
    expect(windowsGet).not.toHaveBeenCalled();
    expect(tabsGet).not.toHaveBeenCalled();

    // Queue an incomplete upload chunk on tab 7, then remove tab 7.
    await background.dispatch({
      version: 1, kind: 'request', request_id: 'u1', command: 'upload',
      params: { ref: 'osr-file', upload_id: 'up-1', index: 0, total: 2, filename: 'a.txt', mime_type: 'text/plain', chunk: btoa('hello') },
    }, { cancelled: false });
    const before = await background.dispatch({ version: 1, kind: 'request', request_id: 'h1', command: 'health.status' }, { cancelled: false }) as { runtime: { incomplete_uploads: number } };
    expect(before.runtime.incomplete_uploads).toBe(1);

    onRemoved.emit(7);
    const after = await background.dispatch({ version: 1, kind: 'request', request_id: 'h2', command: 'health.status' }, { cancelled: false }) as { runtime: { incomplete_uploads: number } };
    expect(after.runtime.incomplete_uploads).toBe(0);
  });

  it('cleans up navigation wait listeners when markTimedOut fires on deadline timeout', async () => {
    vi.useFakeTimers();
    try {
      const { background, browserStub } = await loadHardenedBackground();
      await background.dispatch({ version: 1, kind: 'request', request_id: 's1', command: 'sessions.start' }, { cancelled: false });
      const addUpdated = vi.spyOn(browserStub.tabs.onUpdated, 'addListener');
      const removeUpdated = vi.spyOn(browserStub.tabs.onUpdated, 'removeListener');
      const removeTabRemoved = vi.spyOn(browserStub.tabs.onRemoved, 'removeListener');

      const state = { cancelled: false, deadlineAt: Date.now() + 25 };
      const pending = background.dispatchWithinDeadline({
        version: 1, kind: 'request', request_id: 'nav-timeout', command: 'navigate',
        params: { url: 'https://example.test/hang', wait_until: 'load' },
      }, state);
      const handled = pending.catch((error) => error);
      await vi.advanceTimersByTimeAsync(50);
      const err = await handled;
      expect(err).toMatchObject({ code: 'timeout' });
      expect(addUpdated).toHaveBeenCalledTimes(1);
      expect(removeUpdated).toHaveBeenCalledTimes(1);
      expect(removeTabRemoved).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('persists console and network capture keys in storage.session across SW restarts and restores them on read/stop/cleanup', async () => {
    const sharedSession: Record<string, unknown> = {};
    const first = await loadHardenedBackground({ sessionData: sharedSession });
    await first.background.dispatch({ version: 1, kind: 'request', request_id: 's1', command: 'sessions.start' }, { cancelled: false });
    await first.background.dispatch({ version: 1, kind: 'request', request_id: 'c1', command: 'console.start' }, { cancelled: false });
    await first.background.dispatch({ version: 1, kind: 'request', request_id: 'n1', command: 'network.start' }, { cancelled: false });

    const consoleStartArgs = first.browserStub.scripting.executeScript.mock.calls.find((call: any[]) => call[0]?.args?.[0] === 'console.start')?.[0]?.args;
    const networkStartArgs = first.browserStub.scripting.executeScript.mock.calls.find((call: any[]) => call[0]?.args?.[0] === 'network.start')?.[0]?.args;
    const consoleKey = consoleStartArgs?.[3];
    const networkKey = networkStartArgs?.[3];
    expect(consoleKey).toMatch(/^overseer\.console:/);
    expect(networkKey).toMatch(/^overseer\.network:/);
    expect(sharedSession['overseer.console.captureKeys.v1']).toEqual({ '7': consoleKey });
    expect(sharedSession['overseer.network.captureKeys.v1']).toEqual({ '7': networkKey });

    // Simulate MV3 Service Worker suspension & restart with fresh module memory but shared chrome.storage.session.
    const second = await loadHardenedBackground({ sessionData: sharedSession });
    await second.background.dispatch({ version: 1, kind: 'request', request_id: 'c2', command: 'console.read' }, { cancelled: false });
    await second.background.dispatch({ version: 1, kind: 'request', request_id: 'n2', command: 'network.read' }, { cancelled: false });

    const consoleReadArgs = second.browserStub.scripting.executeScript.mock.calls.find((call: any[]) => call[0]?.args?.[0] === 'console.read')?.[0]?.args;
    const networkReadArgs = second.browserStub.scripting.executeScript.mock.calls.find((call: any[]) => typeof call[0]?.args?.[2] === 'string' && call[0].args[2].startsWith('overseer.network:'))?.[0]?.args;
    expect(consoleReadArgs?.[3]).toBe(consoleKey);
    expect(networkReadArgs?.[2]).toBe(networkKey);

    // Stopping the session after SW restart still invokes console.stop and network.stop with the persisted keys and clears storage.
    await second.background.dispatch({ version: 1, kind: 'request', request_id: 'stop', command: 'sessions.stop' }, { cancelled: false });
    const consoleStopArgs = second.browserStub.scripting.executeScript.mock.calls.find((call: any[]) => call[0]?.args?.[0] === 'console.stop')?.[0]?.args;
    const networkStopArgs = second.browserStub.scripting.executeScript.mock.calls.find((call: any[]) => call[0]?.args?.[0] === 'network.stop')?.[0]?.args;
    expect(consoleStopArgs?.[3]).toBe(consoleKey);
    expect(networkStopArgs?.[3]).toBe(networkKey);
    expect(sharedSession['overseer.console.captureKeys.v1']).toBeUndefined();
    expect(sharedSession['overseer.network.captureKeys.v1']).toBeUndefined();
  });
});
