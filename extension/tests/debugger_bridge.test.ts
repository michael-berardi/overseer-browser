import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { DebuggerBridge, RecoverableDebuggerError, redactDebuggerEvent, trustedDebuggerPopup } from '../src/debugger_bridge';

const event = () => ({ addListener: vi.fn() });
let api: any;
let bridge: DebuggerBridge;
let sessionStore: Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers();
  sessionStore = {};
  api = {
    runtime: { id: 'ext', getURL: (p: string) => `chrome-extension://ext/${p}` },
    tabs: { get: vi.fn(async () => ({ url: 'https://example.com/a' })), onUpdated: event(), onRemoved: event() },
    scripting: {
      executeScript: vi.fn(async (injection: { args?: unknown[] }) => {
        const [x, y, , click] = (injection?.args ?? []) as [number, number, string, boolean];
        if (click && (x >= 800 || y >= 600)) return [{ result: 'out_of_viewport' }];
        return [{ result: true }];
      }),
    },
    permissions: { contains: vi.fn(async () => true), onRemoved: event() },
    storage: {
      session: {
        get: vi.fn(async (key: string) => ({ [key]: sessionStore[key] })),
        set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(sessionStore, items); }),
        remove: vi.fn(async (key: string) => { delete sessionStore[key]; }),
      },
    },
    debugger: {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async () => ({})),
      getTargets: vi.fn(async () => [{ tabId: 1, type: 'page', attached: false }]),
      onDetach: event(),
      onEvent: event(),
    },
  };
  vi.stubGlobal('chrome', api);
  bridge = new DebuggerBridge(async (s, id) => s === 'one' && [1, 2].includes(id), true);
  bridge.listen();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const grant = () => bridge.authorize('one', 1, 'https://example.com');

describe('optional debugger boundary', () => {
  it('denies by default, peers and other owned tabs; status does not attach', async () => {
    expect((await bridge.status('one', 1)).authorized).toBe(false);
    await grant();
    await expect(bridge.command('one', 2, 'debugger.input', { op: 'text', text: 'hi' })).rejects.toThrow();
    await expect(bridge.command('peer', 1, 'debugger.input', { op: 'text', text: 'hi' })).rejects.toThrow();
    expect(api.debugger.attach).not.toHaveBeenCalled();
  });

  it('permission alone is not consent and fresh worker restores no grants', async () => {
    await grant();
    expect((await new DebuggerBridge(async () => true).status('one', 1)).authorized).toBe(false);
  });

  it('accepts only the exact popup sender', () => {
    expect(trustedDebuggerPopup({ id: 'ext', url: 'chrome-extension://ext/popup.html' })).toBe(true);
    expect(trustedDebuggerPopup({ id: 'ext', url: 'https://example.com' })).toBe(false);
    expect(trustedDebuggerPopup({ id: 'other', url: 'chrome-extension://ext/popup.html' })).toBe(false);
  });

  it('validates bounded input and forbids raw CDP', async () => {
    await grant();
    for (const p of [{ op: 'click', x: -1, y: 2 }, { op: 'text', text: 'x'.repeat(4097) }, { op: 'key', key: 'F12' }, { op: 'key', key: 'toString' }, { op: 'text', text: 'hi', method: 'Runtime.evaluate' }]) {
      await expect(bridge.command('one', 1, 'debugger.input', p)).rejects.toThrow();
    }
    expect(api.debugger.attach).not.toHaveBeenCalled();
  });

  it('dispatches fixed input with mouseMoved and revokes navigation', async () => {
    await grant();
    await bridge.command('one', 1, 'debugger.input', { op: 'click', x: 2, y: 3 });
    expect(api.debugger.sendCommand.mock.calls.map((c: any[]) => [c[1], c[2]])).toEqual([
      ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 3 }],
      ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 2, y: 3, button: 'left', clickCount: 1 }],
      ['Input.dispatchMouseEvent', { type: 'mouseReleased', x: 2, y: 3, button: 'left', clickCount: 1 }],
    ]);
    api.tabs.onUpdated.addListener.mock.calls[0][0](1, { status: 'loading' });
    await bridge.revoke(1);
    expect(api.debugger.detach).toHaveBeenCalled();
    await expect(bridge.command('one', 1, 'debugger.input', { op: 'key', key: 'Enter' })).rejects.toThrow();
  });

  it('never detaches an existing DevTools attachment', async () => {
    await grant();
    api.debugger.getTargets.mockResolvedValue([{ tabId: 1, type: 'page', attached: true }]);
    await expect(bridge.command('one', 1, 'debugger.input', { op: 'key', key: 'Enter' })).rejects.toThrow();
    expect(api.debugger.detach).not.toHaveBeenCalled();
  });

  it('cleans up a late attach after revocation', async () => {
    await grant();
    let release!: () => void;
    api.debugger.attach.mockImplementation(() => new Promise<void>(r => { release = r; }));
    const work = bridge.command('one', 1, 'debugger.network', { action: 'start' });
    const rejected = expect(work).rejects.toThrow();
    for (let i = 0; i < 30 && !release; i++) await Promise.resolve();
    const revoke = bridge.revoke(1);
    release();
    await rejected;
    await revoke;
    expect(api.debugger.detach).toHaveBeenCalledTimes(1);
    expect(api.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it('rejects permission denial, origin drift and out-of-viewport dispatch', async () => {
    api.permissions.contains.mockResolvedValue(false);
    await expect(grant()).rejects.toThrow();
    api.permissions.contains.mockResolvedValue(true);
    await grant();
    api.tabs.get.mockResolvedValue({ url: 'https://other.example/' });
    await expect(bridge.command('one', 1, 'debugger.input', { op: 'text', text: 'hello' })).rejects.toThrow();
    api.tabs.get.mockResolvedValue({ url: 'https://example.com/' });
    await grant();
    await expect(bridge.command('one', 1, 'debugger.input', { op: 'click', x: 999, y: 3 })).rejects.toThrow();
    expect(api.debugger.sendCommand.mock.calls.some((c: any[]) => c[1].startsWith('Input.'))).toBe(false);
  });

  it('external detach revokes without attempting to detach DevTools', async () => {
    await grant();
    await bridge.command('one', 1, 'debugger.network', { action: 'start' });
    api.debugger.onDetach.addListener.mock.calls[0][0]({ tabId: 1 }, 'replaced_with_devtools');
    await bridge.revoke(1);
    expect(api.debugger.detach).not.toHaveBeenCalled();
    expect((await bridge.status('one', 1)).authorized).toBe(false);
  });

  it('permission removal and lease expiry revoke all grants', async () => {
    await grant();
    api.permissions.onRemoved.addListener.mock.calls[0][0]({ permissions: ['debugger'] });
    expect((await bridge.status('one', 1)).authorized).toBe(false);
    await grant();
    await vi.advanceTimersByTimeAsync(300001);
    expect((await bridge.status('one', 1)).authorized).toBe(false);
  });

  it('removes secrets, URLs paths, body data and bounds retained events', async () => {
    const params = { requestId: 'r', timestamp: 1, response: { url: 'https://u:pass@example.com/secret?q=token', status: 200, headers: { Authorization: 'secret', 'Set-Cookie': 'token', 'Content-Type': 'secret' }, body: 'secret' } };
    expect(JSON.stringify(redactDebuggerEvent('Network.responseReceived', params))).not.toMatch(/secret|token|pass|Authorization|Set-Cookie/);
    await grant();
    await bridge.command('one', 1, 'debugger.network', { action: 'start' });
    for (let i = 0; i < 250; i++) api.debugger.onEvent.addListener.mock.calls[0][0]({ tabId: 1 }, 'Network.responseReceived', params);
    expect((await bridge.command('one', 1, 'debugger.network', { action: 'logs' }) as any).entries).toHaveLength(200);
  });

  it('enforces wall-clock TTL across system sleep when setTimeout has not fired', async () => {
    await grant();
    await bridge.command('one', 1, 'debugger.input', { op: 'click', x: 10, y: 10 });
    expect((await bridge.status('one', 1)).attached).toBe(true);

    // Jump wall clock forward 6 minutes without firing pending timers (simulates host sleep).
    vi.setSystemTime(Date.now() + 360_000);
    await expect(bridge.command('one', 1, 'debugger.input', { op: 'click', x: 10, y: 10 })).rejects.toThrow();
    expect(api.debugger.detach).toHaveBeenCalledWith({ tabId: 1 });
    expect((await bridge.status('one', 1)).authorized).toBe(false);

    // Verify status() also revokes an expired grant directly.
    await grant();
    await bridge.command('one', 1, 'debugger.input', { op: 'click', x: 10, y: 10 });
    api.debugger.detach.mockClear();
    vi.setSystemTime(Date.now() + 300_000);
    expect((await bridge.status('one', 1)).authorized).toBe(false);
    expect(api.debugger.detach).toHaveBeenCalledWith({ tabId: 1 });
  });

  it('makes listen() idempotent and recovers orphaned attachments from chrome.storage.session', async () => {
    bridge.listen();
    bridge.listen();
    expect(api.tabs.onUpdated.addListener).toHaveBeenCalledTimes(1);
    expect(api.tabs.onRemoved.addListener).toHaveBeenCalledTimes(1);
    expect(api.permissions.onRemoved.addListener).toHaveBeenCalledTimes(1);
    expect(api.debugger.onDetach.addListener).toHaveBeenCalledTimes(1);
    expect(api.debugger.onEvent.addListener).toHaveBeenCalledTimes(1);

    await grant();
    await bridge.command('one', 1, 'debugger.input', { op: 'click', x: 5, y: 5 });
    expect(sessionStore['overseer.debugger.attachedTabs']).toEqual([1]);

    // Simulate MV3 service worker restart: fresh bridge with empty in-memory grants.
    api.debugger.detach.mockClear();
    const restarted = new DebuggerBridge(async () => true, true);
    restarted.listen();
    await vi.waitFor(() => {
      expect(api.debugger.detach).toHaveBeenCalledWith({ tabId: 1 });
    });
    expect(sessionStore['overseer.debugger.attachedTabs']).toBeUndefined();
  });

  it('preserves valid grants on recoverable input errors and revokes only on non-recoverable failures', async () => {
    await grant();
    await bridge.command('one', 1, 'debugger.input', { op: 'click', x: 10, y: 10 });
    expect((await bridge.status('one', 1)).attached).toBe(true);

    // Out-of-viewport click is recoverable: grant & attachment survive.
    await expect(bridge.command('one', 1, 'debugger.input', { op: 'click', x: 999, y: 10 })).rejects.toBeInstanceOf(RecoverableDebuggerError);
    expect((await bridge.status('one', 1)).authorized).toBe(true);
    expect(api.debugger.detach).not.toHaveBeenCalled();

    // Non-click nested iframe target gets accurate non-click error message and preserves grant.
    api.scripting.executeScript.mockResolvedValueOnce([{ result: 'nested_frame' }]);
    await expect(bridge.command('one', 1, 'debugger.input', { op: 'key', key: 'Enter' })).rejects.toThrow(/Focused target/);
    expect((await bridge.status('one', 1)).authorized).toBe(true);
    expect(api.debugger.detach).not.toHaveBeenCalled();

    // Cancellation via guard() preserves grant & attachment.
    await expect(bridge.command('one', 1, 'debugger.input', { op: 'key', key: 'Tab' }, () => { throw new Error('request_cancelled'); })).rejects.toThrow('request_cancelled');
    expect((await bridge.status('one', 1)).authorized).toBe(true);
    expect(api.debugger.detach).not.toHaveBeenCalled();

    // Subsequent valid command succeeds without re-authorizing or re-attaching.
    api.debugger.attach.mockClear();
    await expect(bridge.command('one', 1, 'debugger.input', { op: 'click', x: 20, y: 20 })).resolves.toMatchObject({ dispatched: true });
    expect(api.debugger.attach).not.toHaveBeenCalled();

    // Non-recoverable CDP transport failure revokes & detaches.
    api.debugger.sendCommand.mockRejectedValueOnce(new Error('Target closed'));
    await expect(bridge.command('one', 1, 'debugger.input', { op: 'key', key: 'Enter' })).rejects.toThrow('Target closed');
    expect(api.debugger.detach).toHaveBeenCalledWith({ tabId: 1 });
    expect((await bridge.status('one', 1)).authorized).toBe(false);
  });

  it('cuts per-click IPC/CDP hops on already-attached tabs and removes Page.getLayoutMetrics', async () => {
    await grant();
    await bridge.command('one', 1, 'debugger.input', { op: 'click', x: 10, y: 10 });

    api.permissions.contains.mockClear();
    api.tabs.get.mockClear();
    api.scripting.executeScript.mockClear();
    api.debugger.sendCommand.mockClear();

    await bridge.command('one', 1, 'debugger.input', { op: 'click', x: 25, y: 35 });

    // Entry check + pre-mousePressed check (down from 4+ checks), 1 executeScript, and 3 mouse CDP events (no Page.getLayoutMetrics).
    expect(api.permissions.contains).toHaveBeenCalledTimes(2);
    expect(api.tabs.get).toHaveBeenCalledTimes(2);
    expect(api.scripting.executeScript).toHaveBeenCalledTimes(1);
    expect(api.debugger.sendCommand.mock.calls.map((c: any[]) => c[1])).toEqual([
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
    ]);
  });

  it('dispatches full CDP key metadata (code, windowsVirtualKeyCode, text on keyDown only)', async () => {
    await grant();
    await bridge.command('one', 1, 'debugger.input', { op: 'key', key: 'Enter' });
    await bridge.command('one', 1, 'debugger.input', { op: 'key', key: 'Space' });
    await bridge.command('one', 1, 'debugger.input', { op: 'key', key: 'ArrowDown' });

    expect(api.debugger.sendCommand.mock.calls.map((c: any[]) => [c[1], c[2]])).toEqual([
      ['Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }],
      ['Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }],
      ['Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' }],
      ['Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 }],
      ['Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }],
      ['Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }],
    ]);
  });

  it('checks visualViewport bounds, origin, and nested iframes inside the injected probe', async () => {
    await grant();
    await bridge.command('one', 1, 'debugger.input', { op: 'click', x: 10, y: 10 });
    const probeFunc = api.scripting.executeScript.mock.calls[0][0].func as (x: number, y: number, origin: string, click: boolean) => unknown;

    vi.stubGlobal('location', { origin: 'https://example.com' });
    vi.stubGlobal('window', { visualViewport: { width: 400, height: 300 }, innerWidth: 800, innerHeight: 600 });
    vi.stubGlobal('document', {
      elementFromPoint: (x: number) => (x === 50 ? { tagName: 'IFRAME' } : { tagName: 'BUTTON' }),
      activeElement: { tagName: 'INPUT' },
    });

    expect(probeFunc(100, 100, 'https://example.com', true)).toBe(true);
    expect(probeFunc(450, 100, 'https://example.com', true)).toBe('out_of_viewport');
    expect(probeFunc(50, 100, 'https://example.com', true)).toBe('nested_frame');
    expect(probeFunc(100, 100, 'https://other.example', true)).toBe('origin_mismatch');
  });

  it('runs isolated target/viewport/iframe probe AFTER chrome.debugger.attach on first click and catches infobar layout shift', async () => {
    await grant();
    const order: string[] = [];
    let infobarShown = false;

    api.debugger.attach.mockImplementation(async () => {
      order.push('attach');
      infobarShown = true;
    });
    api.scripting.executeScript.mockImplementation(async (injection: { args?: unknown[] }) => {
      order.push('probe');
      const [, y, , click] = (injection?.args ?? []) as [number, number, string, boolean];
      // Simulate Chrome debugging infobar shrinking viewport from 600px to 560px on attach.
      const visibleHeight = infobarShown ? 560 : 600;
      if (click && y >= visibleHeight) return [{ result: 'out_of_viewport' }];
      return [{ result: true }];
    });
    api.debugger.sendCommand.mockImplementation(async (_target: unknown, method: string, params?: { type?: string }) => {
      order.push(`${method}:${params?.type ?? ''}`);
      return {};
    });

    // Click at y=580 was inside pre-attach 600px viewport, but falls out of bounds once attach() shows the infobar.
    await expect(bridge.command('one', 1, 'debugger.input', { op: 'click', x: 20, y: 580 }))
      .rejects.toBeInstanceOf(RecoverableDebuggerError);
    expect(order).toEqual(['attach', 'probe']);
    expect(api.debugger.sendCommand).not.toHaveBeenCalled();
    expect((await bridge.status('one', 1)).attached).toBe(true);

    // Subsequent click inside the post-attach viewport succeeds without re-attaching.
    order.length = 0;
    await expect(bridge.command('one', 1, 'debugger.input', { op: 'click', x: 20, y: 200 }))
      .resolves.toMatchObject({ dispatched: true });
    expect(order).toEqual([
      'probe',
      'Input.dispatchMouseEvent:mouseMoved',
      'Input.dispatchMouseEvent:mousePressed',
      'Input.dispatchMouseEvent:mouseReleased',
    ]);
  });

  it('re-verifies origin and pendingUrl before mousePressed so hover navigation cannot be clicked', async () => {
    await grant();
    await bridge.command('one', 1, 'debugger.input', { op: 'click', x: 10, y: 10 });
    api.debugger.sendCommand.mockClear();
    api.debugger.detach.mockClear();

    api.debugger.sendCommand.mockImplementation(async (_target: unknown, _method: string, params?: { type?: string }) => {
      if (params?.type === 'mouseMoved') {
        api.tabs.get.mockResolvedValue({ url: 'https://example.com/a', pendingUrl: 'https://evil.example/' });
      }
      return {};
    });

    await expect(bridge.command('one', 1, 'debugger.input', { op: 'click', x: 15, y: 15 }))
      .rejects.toThrow(/Target changed/);
    expect(api.debugger.sendCommand.mock.calls.map((c: any[]) => c[2]?.type)).toEqual(['mouseMoved']);
    expect(api.debugger.detach).toHaveBeenCalledWith({ tabId: 1 });
    expect((await bridge.status('one', 1)).authorized).toBe(false);
  });
});
