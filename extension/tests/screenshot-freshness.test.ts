import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureScreenshot, FRAME_PROBE_WAIT_MS } from '../src/screenshot';
import type { ScreenshotFrameState } from '../src/screenshot';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A JPEG payload that decodes to the page top; the stale frame a hidden tab re-serves. */
const TOP_OF_PAGE_JPEG = `data:image/jpeg;base64,${btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0))}`;

function frame(overrides: Partial<ScreenshotFrameState> = {}): ScreenshotFrameState {
  return { visibility: 'visible', painted: true, scroll: { x: 0, y: 0 }, frame_at_ms: 1_700_000_000_000, ...overrides };
}

/**
 * A scrolled tab (y=1753) whose isolated-world frame probe answers `frames` in
 * call order (the last entry answers any further probe), while the capture API
 * still returns the last painted frame (the top of the page).
 */
function stubScrolledTab(frames: ScreenshotFrameState[]) {
  const query = vi.fn(async () => [{ id: 21, windowId: 7, active: true }]);
  const captureVisibleTab = vi.fn(async () => TOP_OF_PAGE_JPEG);
  let probes = 0;
  const executeScript = vi.fn(async (injection: { args?: unknown[] }) => {
    const args = injection.args ?? [];
    if (args.length === 1 && typeof args[0] === 'number') {
      const state = frames[Math.min(probes, frames.length - 1)]!;
      probes += 1;
      return [{ result: state }];
    }
    return [{ result: { ok: true, value: { width: 800, height: 600, devicePixelRatio: 1 } } }];
  });
  vi.stubGlobal('browser', { tabs: { query } });
  vi.stubGlobal('chrome', { tabs: { captureVisibleTab }, scripting: { executeScript } });
  return { query, captureVisibleTab, executeScript };
}

function stubJpegEncoding() {
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 800, height: 600, close: vi.fn() })));
  vi.stubGlobal('OffscreenCanvas', vi.fn(function () {
    return {
      getContext: vi.fn(() => ({ drawImage: vi.fn() })),
      convertToBlob: vi.fn(async () => ({ arrayBuffer: async () => JPEG.buffer })),
    };
  }));
}

describe('screenshot freshness', () => {
  it('rejects a scrolled, non-painting tab instead of returning its stale top-of-page frame', async () => {
    const stale = frame({ visibility: 'hidden', painted: false, scroll: { x: 0, y: 1753 } });
    const { captureVisibleTab, executeScript } = stubScrolledTab([stale]);

    await expect(captureScreenshot(21, 7)).rejects.toMatchObject({
      code: 'screenshot_tab_not_painting',
      message: expect.stringContaining('hidden'),
      fallback: expect.stringMatching(/managed/),
    });
    // The stale frame the capture API would have re-served is never requested.
    expect(captureVisibleTab).not.toHaveBeenCalled();
    expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({ world: 'ISOLATED', args: [FRAME_PROBE_WAIT_MS] }));
  });

  it('returns a verified frame and reports the scroll offset it was captured at', async () => {
    const verified = frame({ scroll: { x: 0, y: 1753 } });
    const { captureVisibleTab, executeScript } = stubScrolledTab([verified, verified]);
    stubJpegEncoding();

    const result = await captureScreenshot(21, 7);

    expect(captureVisibleTab).toHaveBeenCalledTimes(1);
    expect(result.frame).toEqual(verified);
    expect(result.frame?.painted).toBe(true);
    expect(result.frame?.visibility).toBe('visible');
    expect(result.frame?.scroll.y).toBe(1753);
    // Pre-capture probe waits for paint; the post-capture probe reads the same scroll without waiting.
    expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({ world: 'ISOLATED', args: [FRAME_PROBE_WAIT_MS] }));
    expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({ world: 'ISOLATED', args: [0] }));
  });

  it('rejects a frame whose viewport moved underneath the capture', async () => {
    const before = frame({ scroll: { x: 0, y: 1753 } });
    const after = frame({ scroll: { x: 0, y: 1907 } });
    const { captureVisibleTab } = stubScrolledTab([before, after]);

    await expect(captureScreenshot(21, 7)).rejects.toMatchObject({
      code: 'screenshot_viewport_changed',
      message: expect.stringContaining('viewport'),
      fallback: expect.stringContaining('retry'),
    });
    expect(captureVisibleTab).toHaveBeenCalledTimes(1);
  });

  it('captures a visible tab that paints on the second bounded probe', async () => {
    const verified = frame({ scroll: { x: 0, y: 1753 } });
    const missed = frame({ painted: false, scroll: verified.scroll });
    const { captureVisibleTab, executeScript } = stubScrolledTab([missed, verified, verified]);
    stubJpegEncoding();

    const result = await captureScreenshot(21, 7);

    const probes = executeScript.mock.calls.flatMap(([{ args }], index) =>
      args?.length === 1 && typeof args[0] === 'number'
        ? [{ wait: args[0], order: executeScript.mock.invocationCallOrder[index]! }]
        : [],
    );
    expect(probes.map(({ wait }) => wait)).toEqual([FRAME_PROBE_WAIT_MS, FRAME_PROBE_WAIT_MS, 0]);
    expect(captureVisibleTab).toHaveBeenCalledTimes(1);
    const captureOrder = captureVisibleTab.mock.invocationCallOrder[0]!;
    expect(captureOrder).toBeGreaterThan(probes[1]!.order);
    expect(captureOrder).toBeLessThan(probes[2]!.order);
    expect(result.frame).toEqual(verified);
  });

  it('gives a busy but visible page a second bounded wait before refusing it', async () => {
    // visibilityState stays "visible" yet no frame is served: a page too busy to paint.
    const busy = frame({ painted: false, scroll: { x: 0, y: 1753 } });
    const { captureVisibleTab, executeScript } = stubScrolledTab([busy]);

    await expect(captureScreenshot(21, 7)).rejects.toMatchObject({
      code: 'screenshot_tab_not_painting',
      message: expect.stringContaining('did not paint'),
    });
    expect(captureVisibleTab).not.toHaveBeenCalled();
    // Two bounded waits, not one: only a page that misses both is refused.
    expect(
      executeScript.mock.calls.filter((call) => {
        const args = (call[0] as { args?: unknown[] }).args ?? [];
        return args.length === 1 && args[0] === FRAME_PROBE_WAIT_MS;
      }),
    ).toHaveLength(2);
  });

  describe('hidden owned Agent Window', () => {
    /** A window the OS reports as covered at its origin but visible once moved clear of the cover. */
    function stubHiddenWindow(visibleAt: (left: number, top: number) => boolean, rejectAt: (left: number, top: number) => boolean = () => false, initialState = 'normal') {
      let pos = { left: 0, top: 0 };
      let state = initialState;
      const verified = frame({ scroll: { x: 0, y: 40 } });
      const hidden = frame({ visibility: 'hidden', painted: false, scroll: verified.scroll });
      const query = vi.fn(async () => [{ id: 21, windowId: 7, active: true }]);
      const captureVisibleTab = vi.fn(async () => TOP_OF_PAGE_JPEG);
      const update = vi.fn(async (_id: number, info: { left?: number; top?: number; focused?: boolean; state?: string }) => {
        // Real Chrome rejects a maximized state combined with bounds.
        if (info.state === 'maximized' && (info.left !== undefined || info.top !== undefined)) throw new Error('Invalid value for state');
        if (info.state) state = info.state;
        if (rejectAt(info.left ?? pos.left, info.top ?? pos.top)) throw new Error('Invalid value for bounds');
        pos = { left: info.left ?? pos.left, top: info.top ?? pos.top };
        return { id: 7, ...pos };
      });
      let getDelay = 0;
      const get = vi.fn(async () => {
        const snapshot = { id: 7, ...pos, width: 800, height: 600, state };
        if (getDelay) await new Promise<void>((resolve) => setTimeout(resolve, getDelay));
        return snapshot;
      });
      const executeScript = vi.fn(async (injection: { args?: unknown[] }) => {
        const args = injection.args ?? [];
        if (args.length === 1 && typeof args[0] === 'number') return [{ result: visibleAt(pos.left, pos.top) ? verified : hidden }];
        return [{ result: { ok: true, value: { width: 800, height: 600, devicePixelRatio: 1 } } }];
      });
      vi.stubGlobal('browser', { tabs: { query }, windows: { get, update } });
      vi.stubGlobal('chrome', { tabs: { captureVisibleTab }, scripting: { executeScript } });
      return { captureVisibleTab, update, get, verified, position: () => pos, state: () => state, setPosition: (next: { left: number; top: number }) => { pos = next; }, delayGet: (ms: number) => { getDelay = ms; } };
    }

    it('moves the owned window clear of its cover without focusing it, captures, and restores its position', async () => {
      const { captureVisibleTab, update, verified, position } = stubHiddenWindow((left) => left >= 1000);
      stubJpegEncoding();

      const result = await captureScreenshot(21, 7, undefined, 'jpeg', () => undefined, { ownedWindow: true });

      expect(result.frame).toEqual(verified);
      expect(captureVisibleTab).toHaveBeenCalledTimes(1);
      expect(update.mock.calls.every(([, info]) => info.focused === undefined && !('width' in info) && !('height' in info))).toBe(true);
      expect(position()).toEqual({ left: 0, top: 0 });
    });

    it('skips positions Chrome refuses for a large window and uses the next one', async () => {
      const { captureVisibleTab, position } = stubHiddenWindow((left, top) => left === 1500 && top === 600, (left, top) => left === 3000 || top === 800);
      stubJpegEncoding();

      const result = await captureScreenshot(21, 7, undefined, 'jpeg', () => undefined, { ownedWindow: true });

      expect(result.frame?.visibility).toBe('visible');
      expect(captureVisibleTab).toHaveBeenCalledTimes(1);
      expect(position()).toEqual({ left: 0, top: 0 });
    });

    it('still refuses an owned window that stays hidden everywhere, and restores its position', async () => {
      const { captureVisibleTab, position } = stubHiddenWindow(() => false);

      await expect(captureScreenshot(21, 7, undefined, 'jpeg', () => undefined, { ownedWindow: true })).rejects.toMatchObject({
        code: 'screenshot_tab_not_painting',
        message: expect.stringContaining('hidden'),
      });
      expect(captureVisibleTab).not.toHaveBeenCalled();
      expect(position()).toEqual({ left: 0, top: 0 });
    }, 20_000);

    it('stops moving the window when the request is cancelled, and restores it', async () => {
      const { position } = stubHiddenWindow(() => false);
      let cancelled = false;
      const check = () => { if (cancelled) throw new Error('cancelled'); };
      const pending = captureScreenshot(21, 7, undefined, 'jpeg', check, { ownedWindow: true });
      setTimeout(() => { cancelled = true; }, 200);
      await expect(pending).rejects.toThrow('cancelled');
      expect(position()).toEqual({ left: 0, top: 0 });
    });

    it('serializes concurrent captures so the original position is restored exactly', async () => {
      // The window needs 300 ms at the cleared position before it reports visible, as Chrome's occlusion tracking does.
      let movedAt = 0;
      let lastLeft = 120;
      const { position, setPosition, get, update } = stubHiddenWindow((left) => {
        if (left !== lastLeft) { lastLeft = left; movedAt = Date.now(); }
        return left >= 1000 && Date.now() - movedAt >= 300;
      });
      setPosition({ left: 120, top: 80 });
      stubJpegEncoding();
      const first = captureScreenshot(21, 7, undefined, 'jpeg', () => undefined, { ownedWindow: true });
      // The second capture starts after the first has already moved the window.
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
      const second = captureScreenshot(21, 7, undefined, 'jpeg', () => undefined, { ownedWindow: true });
      await Promise.all([first, second]);
      // Without serialization the second capture reads the first one's temporary position as the original.
      expect(position()).toEqual({ left: 120, top: 80 });
      // The second capture reads the window's position only after the first has restored it.
      const firstRestore = update.mock.invocationCallOrder.find((_, index) => update.mock.calls[index]![1].left === 120)!;
      expect(get.mock.invocationCallOrder[1]!).toBeGreaterThan(firstRestore);
    });

    it('moves a maximized owned window as a normal window and maximizes it again afterwards', async () => {
      const { captureVisibleTab, position, state } = stubHiddenWindow((left) => left >= 1000, () => false, 'maximized');
      stubJpegEncoding();

      await captureScreenshot(21, 7, undefined, 'jpeg', () => undefined, { ownedWindow: true });

      expect(captureVisibleTab).toHaveBeenCalledTimes(1);
      expect(state()).toBe('maximized');
      expect(position()).toEqual({ left: 0, top: 0 });
    });

    it('refuses an element capture in a hidden maximized window instead of changing its layout', async () => {
      const { captureVisibleTab, update } = stubHiddenWindow((left) => left >= 1000, () => false, 'maximized');
      await expect(captureScreenshot(21, 7, { left: 1, top: 1, width: 10, height: 10 }, 'jpeg', () => undefined, { ownedWindow: true })).rejects.toMatchObject({ code: 'screenshot_tab_not_painting' });
      expect(update).not.toHaveBeenCalled();
      expect(captureVisibleTab).not.toHaveBeenCalled();
    });

    it('refuses a minimized or fullscreen owned window without moving it', async () => {
      for (const initial of ['minimized', 'fullscreen']) {
        const { captureVisibleTab, update } = stubHiddenWindow((left) => left >= 1000, () => false, initial);
        await expect(captureScreenshot(21, 7, undefined, 'jpeg', () => undefined, { ownedWindow: true })).rejects.toMatchObject({ code: 'screenshot_tab_not_painting' });
        expect(update).not.toHaveBeenCalled();
        expect(captureVisibleTab).not.toHaveBeenCalled();
      }
    });

    it('never moves a window that is not an owned Agent Window', async () => {
      const { captureVisibleTab, update } = stubHiddenWindow((left) => left >= 1000);

      await expect(captureScreenshot(21, 7)).rejects.toMatchObject({ code: 'screenshot_tab_not_painting' });
      expect(update).not.toHaveBeenCalled();
      expect(captureVisibleTab).not.toHaveBeenCalled();
    });
  });
});

describe('screenshot probe & uncover optimizations', () => {
  it('aborts isolatedFrameProbe immediately on mid-probe visibilitychange and reports viewport', async () => {
    vi.useFakeTimers();
    try {
      let capturedFunc: ((waitMs: number) => Promise<ScreenshotFrameState>) | undefined;
      const query = vi.fn(async () => [{ id: 21, windowId: 7, active: true }]);
      const executeScript = vi.fn(async (injection: { func?: (waitMs: number) => Promise<ScreenshotFrameState>; args?: unknown[] }) => {
        capturedFunc = injection.func;
        return [{ result: { visibility: 'hidden', painted: false, scroll: { x: 0, y: 0 }, frame_at_ms: 1 } }];
      });
      vi.stubGlobal('browser', { tabs: { query } });
      vi.stubGlobal('chrome', { tabs: { captureVisibleTab: vi.fn() }, scripting: { executeScript } });

      await expect(captureScreenshot(21, 7)).rejects.toMatchObject({ code: 'screenshot_tab_not_painting' });
      expect(capturedFunc).toBeTypeOf('function');

      let visibilityState = 'visible';
      const listeners = new Set<() => void>();
      vi.stubGlobal('document', {
        get visibilityState() { return visibilityState; },
        addEventListener: (_event: string, fn: () => void) => { listeners.add(fn); },
        removeEventListener: (_event: string, fn: () => void) => { listeners.delete(fn); },
      });
      vi.stubGlobal('window', { scrollX: 12, scrollY: 34, innerWidth: 1024, innerHeight: 768, devicePixelRatio: 2 });
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));

      const probePromise = capturedFunc!(500);
      // Occlude the document mid-probe before any rAF fires or the 500ms timer expires.
      visibilityState = 'hidden';
      for (const fn of [...listeners]) fn();

      const state = await probePromise;
      expect(state).toMatchObject({
        visibility: 'hidden',
        painted: false,
        scroll: { x: 12, y: 34 },
        viewport: { width: 1024, height: 768, devicePixelRatio: 2 },
      });
      expect(listeners.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses the initial visibility probe and avoids duplicate active checks when owned window is already visible', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 1000);
    try {
    const viewport = { width: 800, height: 600, devicePixelRatio: 1 };
    const verified = frame({ scroll: { x: 0, y: 0 }, viewport });
    const query = vi.fn(async () => [{ id: 21, windowId: 7, active: true }]);
    const captureVisibleTab = vi.fn(async () => TOP_OF_PAGE_JPEG);
    const executeScript = vi.fn(async () => [{ result: verified }]);
    vi.stubGlobal('browser', { tabs: { query }, windows: { get: vi.fn(), update: vi.fn() } });
    vi.stubGlobal('chrome', { tabs: { captureVisibleTab }, scripting: { executeScript } });
    stubJpegEncoding();

    await captureScreenshot(21, 7, undefined, 'jpeg', () => undefined, { ownedWindow: true });

    // 1 pre-capture probe (reused from uncover check) + 1 post-capture probe = 2 executeScript calls.
    expect(executeScript).toHaveBeenCalledTimes(2);
    // 1 pre-capture active check + 1 post-capture active check = 2 tabs.query calls.
    expect(query).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('does not call restore when every uncover window update fails', async () => {
    const hidden = frame({ visibility: 'hidden', painted: false });
    const query = vi.fn(async () => [{ id: 21, windowId: 91, active: true }]);
    const get = vi.fn(async () => ({ id: 91, left: 10, top: 20, width: 800, height: 600, state: 'normal' }));
    const update = vi.fn(async () => { throw new Error('Invalid value for bounds'); });
    const executeScript = vi.fn(async () => [{ result: hidden }]);
    vi.stubGlobal('browser', { tabs: { query }, windows: { get, update } });
    vi.stubGlobal('chrome', { tabs: { captureVisibleTab: vi.fn() }, scripting: { executeScript } });

    await expect(captureScreenshot(21, 91, undefined, 'jpeg', () => undefined, { ownedWindow: true })).rejects.toMatchObject({
      code: 'screenshot_tab_not_painting',
    });
    // Exactly 4 failed uncover moves and ZERO restore call because moved stayed false.
    expect(update).toHaveBeenCalledTimes(4);
  });

  it('caches the last working uncover position per windowId and clears it when the window closes', async () => {
    let pos = { left: 0, top: 0 };
    const onRemovedListeners: Array<(windowId: number) => void> = [];
    const verified = frame({ scroll: { x: 0, y: 0 }, viewport: { width: 800, height: 600, devicePixelRatio: 1 } });
    const hidden = frame({ visibility: 'hidden', painted: false });
    const query = vi.fn(async () => [{ id: 21, windowId: 92, active: true }]);
    const get = vi.fn(async () => ({ id: 92, ...pos, width: 800, height: 600, state: 'normal' }));
    const update = vi.fn(async (_id: number, info: { left?: number; top?: number }) => {
      if (info.left === 3000 || info.top === 800) throw new Error('Invalid value for bounds');
      pos = { left: info.left ?? pos.left, top: info.top ?? pos.top };
      return { id: 92, ...pos };
    });
    const executeScript = vi.fn(async () => [{ result: pos.left === 1500 && pos.top === 600 ? verified : hidden }]);
    vi.stubGlobal('browser', { tabs: { query }, windows: { get, update } });
    vi.stubGlobal('chrome', {
      tabs: { captureVisibleTab: vi.fn(async () => TOP_OF_PAGE_JPEG) },
      scripting: { executeScript },
      windows: { onRemoved: { addListener: (fn: (windowId: number) => void) => { onRemovedListeners.push(fn); } } },
    });
    stubJpegEncoding();

    // First capture discovers index 2 ({1500, 600}) after 2 rejected positions + 1 move + 1 restore = 4 calls.
    await captureScreenshot(21, 92, undefined, 'jpeg', () => undefined, { ownedWindow: true });
    expect(update).toHaveBeenCalledTimes(4);

    // Second capture tries cached {1500, 600} FIRST: 1 move + 1 restore = 2 calls!
    update.mockClear();
    await captureScreenshot(21, 92, undefined, 'jpeg', () => undefined, { ownedWindow: true });
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[0]?.[1]).toEqual({ left: 1500, top: 600 });

    // Closing the window evicts its cached uncover index.
    for (const listener of onRemovedListeners) listener(92);
    update.mockClear();
    await captureScreenshot(21, 92, undefined, 'jpeg', () => undefined, { ownedWindow: true });
    expect(update.mock.calls[0]?.[1]).toEqual({ left: 3000, top: 200 });
  });
});
