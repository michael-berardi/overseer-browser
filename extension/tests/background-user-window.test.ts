import { afterEach, describe, expect, it, vi } from 'vitest';

function storageArea(store: Record<string, unknown>) {
  return {
    get: async (keys: string[] | null) =>
      Object.fromEntries((keys ?? Object.keys(store)).filter((key) => key in store).map((key) => [key, store[key]])),
    set: async (values: Record<string, unknown>) => Object.assign(store, values),
    remove: async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete store[key];
    },
  };
}

async function loadBackgroundHarness(initialUnlimited = true) {
  vi.resetModules();
  const localStore: Record<string, unknown> = {
    'overseer.connection.enabled.v1': true,
    'overseer.site.unlimited.v2': initialUnlimited,
  };
  const sessionStore: Record<string, unknown> = {};
  let nextTabId = 200;
  let nextWindowId = 30;
  const userWindowId = 500;
  const windows = new Map<number, chrome.windows.Window>([
    [userWindowId, { id: userWindowId, type: 'normal', focused: true, state: 'normal' } as chrome.windows.Window],
  ]);
  const tabs = new Map<number, chrome.tabs.Tab>([
    [501, { id: 501, windowId: userWindowId, url: 'https://personal.example/', title: 'Personal', active: true } as chrome.tabs.Tab],
  ]);
  const updatedListeners: Array<(tabId: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
  const removedListeners: Array<(tabId: number) => void> = [];
  const windowsCreate = vi.fn(async (createData?: chrome.windows.CreateData) => {
    const id = nextWindowId++;
    const tabId = nextTabId++;
    const tab: chrome.tabs.Tab = {
      id,
      windowId: id,
      url: typeof createData?.url === 'string' ? createData.url : 'about:blank',
      title: 'Window',
      active: true,
    } as chrome.tabs.Tab;
    tab.id = tabId;
    tabs.set(tabId, tab);
    const win: chrome.windows.Window = {
      id,
      type: (createData?.type as chrome.windows.windowTypeEnum) ?? 'normal',
      focused: createData?.focused ?? false,
      state: 'normal',
      tabs: [tab],
    } as chrome.windows.Window;
    windows.set(id, win);
    return win;
  });
  const windowsUpdate = vi.fn(async (id: number, updates: chrome.windows.UpdateInfo) => {
    const existing = windows.get(id) ?? ({ id, type: 'normal' } as chrome.windows.Window);
    const merged = { ...existing, ...updates };
    windows.set(id, merged);
    return merged;
  });
  const windowsRemove = vi.fn(async (id: number) => {
    windows.delete(id);
  });
  const tabsCreate = vi.fn(async (props: chrome.tabs.CreateProperties) => {
    const id = nextTabId++;
    const winId = props.windowId ?? userWindowId;
    const tab: chrome.tabs.Tab = {
      id,
      windowId: winId,
      url: props.url ?? 'about:blank',
      title: 'New Tab',
      active: props.active ?? true,
      status: 'complete',
    } as chrome.tabs.Tab;
    tabs.set(id, tab);
    return tab;
  });
  const tabsUpdate = vi.fn(async (id: number, updates: chrome.tabs.UpdateProperties) => {
    const existing = tabs.get(id) ?? ({ id, windowId: userWindowId } as chrome.tabs.Tab);
    const merged = { ...existing, ...updates, status: 'complete' } as chrome.tabs.Tab;
    tabs.set(id, merged);
    if (updates.url) {
      queueMicrotask(() => {
        for (const listener of [...updatedListeners]) {
          listener(id, { status: 'complete', url: updates.url }, merged);
        }
      });
    }
    return merged;
  });
  const port = {
    onMessage: { addListener: vi.fn() },
    onDisconnect: { addListener: vi.fn() },
    postMessage: vi.fn(),
    disconnect: vi.fn(),
  };
  const browserStub = {
    storage: { local: storageArea(localStore), session: storageArea(sessionStore) },
    permissions: {
      contains: async () => localStore['overseer.site.unlimited.v2'] === true,
      remove: async () => true,
    },
    windows: {
      create: windowsCreate,
      get: async (id: number) => {
        const found = windows.get(id);
        if (!found) throw new Error('window not found');
        return found;
      },
      getAll: async () => [...windows.values()],
      getLastFocused: async () => windows.get(userWindowId),
      remove: windowsRemove,
      update: windowsUpdate,
    },
    tabs: {
      onUpdated: {
        addListener: (fn: (tabId: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void) => updatedListeners.push(fn),
        removeListener: (fn: (tabId: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void) => {
          const i = updatedListeners.indexOf(fn);
          if (i >= 0) updatedListeners.splice(i, 1);
        },
      },
      onRemoved: {
        addListener: (fn: (tabId: number) => void) => removedListeners.push(fn),
        removeListener: (fn: (tabId: number) => void) => {
          const i = removedListeners.indexOf(fn);
          if (i >= 0) removedListeners.splice(i, 1);
        },
      },
      query: async (query: chrome.tabs.QueryInfo) =>
        [...tabs.values()].filter((tab) =>
          (query.windowId === undefined || tab.windowId === query.windowId) &&
          (query.active === undefined || tab.active === query.active),
        ),
      get: async (id: number) => {
        const found = tabs.get(id);
        if (!found) throw new Error('tab not found');
        return found;
      },
      create: tabsCreate,
      update: tabsUpdate,
      remove: async (id: number) => {
        tabs.delete(id);
      },
    },
    scripting: { executeScript: vi.fn(async () => [{ result: { ok: true, value: [] } }]) },
    userScripts: { getScripts: async () => [] },
    alarms: {
      create: vi.fn(),
      clear: vi.fn(),
      onAlarm: { addListener: vi.fn() },
    },
    runtime: {
      onMessage: { addListener: vi.fn() },
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      connectNative: () => port,
      getURL: (path: string) => path,
      getManifest: () => ({ version: '0.11.5' }),
    },
  };
  vi.stubGlobal('browser', browserStub);
  vi.stubGlobal('chrome', browserStub);
  vi.stubGlobal('defineBackground', (callback: () => void) => callback());
  const background = await import('../entrypoints/background');
  return { background, localStore, userWindowId, windows, tabs, windowsCreate, windowsUpdate, windowsRemove, tabsCreate, tabsUpdate };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('user-window sessions and tab focus', () => {
  it('starts a user-window session without spawning an Agent Window, opens a background tab in the user window, reuses it on navigate without taking focus, and leaves it open on stop', async () => {
    const h = await loadBackgroundHarness(true);
    const started = await h.background.dispatch(
      { version: 1, kind: 'request', request_id: 's1', session_key: 'co-browse', command: 'sessions.start', params: { name: 'co-browse', user_window: true } },
      { cancelled: false },
    ) as { agentWindowId: number | null; userWindow: boolean; started: boolean };
    expect(started.agentWindowId).toBeNull();
    expect(started.userWindow).toBe(true);
    expect(started.started).toBe(true);
    expect(h.windowsCreate).not.toHaveBeenCalled();

    const opened = await h.background.dispatch(
      { version: 1, kind: 'request', request_id: 'n1', session_key: 'co-browse', command: 'navigate', params: { url: 'https://example.test/start' } },
      { cancelled: false },
    ) as chrome.tabs.Tab;
    expect(opened.windowId).toBe(h.userWindowId);
    expect(opened.url).toBe('https://example.test/start');
    expect(h.tabsCreate).toHaveBeenCalledWith(expect.objectContaining({ windowId: h.userWindowId, active: false }));
    expect(h.windowsUpdate).not.toHaveBeenCalled();

    // Navigating again reuses the opened tab instead of creating another tab.
    const navigated = await h.background.dispatch(
      { version: 1, kind: 'request', request_id: 'n2', session_key: 'co-browse', command: 'navigate', params: { url: 'https://example.test/step2', window: 'user' } },
      { cancelled: false },
    ) as chrome.tabs.Tab;
    expect(navigated.id).toBe(opened.id);
    expect(navigated.url).toBe('https://example.test/step2');
    expect(h.tabsCreate).toHaveBeenCalledTimes(1);
    // The operator may be on another tab by now: a plain navigate neither switches to this one nor raises the window.
    expect(h.windowsUpdate).not.toHaveBeenCalled();
    expect(h.tabsUpdate).not.toHaveBeenCalledWith(opened.id, expect.objectContaining({ active: true }));

    // Only an explicit focus does.
    await h.background.dispatch(
      { version: 1, kind: 'request', request_id: 'n3', session_key: 'co-browse', command: 'navigate', params: { url: 'https://example.test/step3', focus: true } },
      { cancelled: false },
    );
    expect(h.tabsCreate).toHaveBeenCalledTimes(1);
    expect(h.tabsUpdate).toHaveBeenCalledWith(opened.id, { active: true });
    expect(h.windowsUpdate).toHaveBeenCalledWith(h.userWindowId, { focused: true });

    // tabs.focus activates and focuses the tab's window.
    h.windowsUpdate.mockClear();
    const focused = await h.background.dispatch(
      { version: 1, kind: 'request', request_id: 'f1', session_key: 'co-browse', command: 'tabs.focus' },
      { cancelled: false },
    ) as chrome.tabs.Tab;
    expect(focused.id).toBe(opened.id);
    expect(h.windowsUpdate).toHaveBeenCalledWith(h.userWindowId, { focused: true });

    // Stopping the session cleans up without closing the user's browser window or tab.
    const stopped = await h.background.dispatch(
      { version: 1, kind: 'request', request_id: 'stop1', session_key: 'co-browse', command: 'sessions.stop' },
      { cancelled: false },
    ) as { stopped: boolean; returnedTabIds: number[] };
    expect(stopped).toEqual({ stopped: true, returnedTabIds: [opened.id] });
    expect(h.windowsRemove).not.toHaveBeenCalled();
    expect(h.tabs.has(opened.id!)).toBe(true);
  });

  it('requires site access before opening a tab in the user window and still blocks borrowing existing personal tabs', async () => {
    const h = await loadBackgroundHarness(false);
    await h.background.dispatch(
      { version: 1, kind: 'request', request_id: 's1', session_key: 'restricted', command: 'sessions.start', params: { user_window: true } },
      { cancelled: false },
    );
    await expect(
      h.background.dispatch(
        { version: 1, kind: 'request', request_id: 'c1', session_key: 'restricted', command: 'tabs.create', params: { url: 'https://example.test/', window: 'user' } },
        { cancelled: false },
      ),
    ).rejects.toMatchObject({ code: 'site_access_required' });
    expect(h.tabsCreate).not.toHaveBeenCalled();

    // Even with unlimited site access, existing personal tabs still require popup approval.
    h.localStore['overseer.site.unlimited.v2'] = true;
    await expect(
      h.background.dispatch(
        { version: 1, kind: 'request', request_id: 'b1', session_key: 'restricted', command: 'tabs.borrow', params: { tab_id: 501 } },
        { cancelled: false },
      ),
    ).rejects.toMatchObject({ code: 'operator_approval_required' });

    // tabs.focus also refuses unowned personal tabs.
    await expect(
      h.background.dispatch(
        { version: 1, kind: 'request', request_id: 'f2', session_key: 'restricted', command: 'tabs.focus', params: { tab_id: 501 } },
        { cancelled: false },
      ),
    ).rejects.toMatchObject({ code: 'tab_not_owned' });
  });

  it('lets a normal Agent Window session open a focused tab in the user window without losing isolation defaults', async () => {
    const h = await loadBackgroundHarness(true);
    const started = await h.background.dispatch(
      { version: 1, kind: 'request', request_id: 's1', session_key: 'mixed', command: 'sessions.start', params: { name: 'mixed' } },
      { cancelled: false },
    ) as { agentWindowId: number };
    expect(started.agentWindowId).toBeTypeOf('number');

    const userTab = await h.background.dispatch(
      { version: 1, kind: 'request', request_id: 'c1', session_key: 'mixed', command: 'tabs.create', params: { url: 'https://example.test/handoff', window: 'user', focus: true } },
      { cancelled: false },
    ) as chrome.tabs.Tab;
    expect(userTab.windowId).toBe(h.userWindowId);
    expect(userTab.windowId).not.toBe(started.agentWindowId);
    expect(h.windowsUpdate).toHaveBeenCalledWith(h.userWindowId, { focused: true });

    // Without focus it opens in the background too, not only with focus: false.
    h.windowsUpdate.mockClear();
    h.tabsCreate.mockClear();
    const plainTab = await h.background.dispatch(
      { version: 1, kind: 'request', request_id: 'c1b', session_key: 'mixed', command: 'tabs.create', params: { url: 'https://example.test/plain', window: 'user' } },
      { cancelled: false },
    ) as chrome.tabs.Tab;
    expect(plainTab.windowId).toBe(h.userWindowId);
    expect(h.tabsCreate).toHaveBeenCalledWith(expect.objectContaining({ windowId: h.userWindowId, active: false }));
    expect(h.windowsUpdate).not.toHaveBeenCalled();

    // Respects focus: false when requested (keeps tab inactive and window unfocused).
    h.windowsUpdate.mockClear();
    h.tabsCreate.mockClear();
    const quietTab = await h.background.dispatch(
      { version: 1, kind: 'request', request_id: 'c2', session_key: 'mixed', command: 'tabs.create', params: { url: 'https://example.test/bg', window: 'user', focus: false } },
      { cancelled: false },
    ) as chrome.tabs.Tab;
    expect(quietTab.windowId).toBe(h.userWindowId);
    expect(h.tabsCreate).toHaveBeenCalledWith(expect.objectContaining({ windowId: h.userWindowId, active: false }));
    expect(h.windowsUpdate).not.toHaveBeenCalled();
  });
});
