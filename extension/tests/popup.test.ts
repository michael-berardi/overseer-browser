import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MEETING_HOST_POLICY,
  SITE_ACCESS_POLICY,
  connectionActionLabel,
  connectionStatusPresentation,
  formatPopupError,
  isFailedRuntimeReply,
  mountPopup,
  updateBannerPresentation,
  updateHeading,
  UPDATE_PRIVACY,
} from '../entrypoints/popup/App';

const readFile = (relPath: string): string => readFileSync(new URL(relPath, import.meta.url), 'utf8');

class FakeElement {
  tagName: string;
  id = '';
  className = '';
  hidden = false;
  disabled = false;
  checked = false;
  type = '';
  value = '';
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<() => void>>();
  ownerDocument: FakeDocument;
  private _text = '';

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this._text = String(value);
    this.children = [];
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.children.push(node);
    }
  }

  insertBefore(node: FakeElement, ref: FakeElement | null): FakeElement {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx === -1) this.children.push(node);
    else this.children.splice(idx, 0, node);
    return node;
  }

  removeChild(node: FakeElement): FakeElement {
    const idx = this.children.indexOf(node);
    if (idx !== -1) this.children.splice(idx, 1);
    node.parentNode = null;
    return node;
  }

  addEventListener(event: string, listener: () => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  removeEventListener(event: string, listener: () => void): void {
    const list = this.listeners.get(event);
    if (!list) return;
    this.listeners.set(event, list.filter((fn) => fn !== listener));
  }

  dispatch(event: string): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener();
    }
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const matches: FakeElement[] = [];
    const visit = (node: FakeElement): void => {
      if (predicate(node)) matches.push(node);
      for (const child of node.children) visit(child);
    };
    visit(this);
    return matches;
  }
}

class FakeWindow {
  listeners = new Map<string, Array<() => void>>();

  addEventListener(event: string, listener: () => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  removeEventListener(event: string, listener: () => void): void {
    const list = this.listeners.get(event);
    if (!list) return;
    this.listeners.set(event, list.filter((fn) => fn !== listener));
  }
}

class FakeDocument {
  visibilityState = 'visible';
  defaultView = new FakeWindow();
  listeners = new Map<string, Array<() => void>>();

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  addEventListener(event: string, listener: () => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  removeEventListener(event: string, listener: () => void): void {
    const list = this.listeners.get(event);
    if (!list) return;
    this.listeners.set(event, list.filter((fn) => fn !== listener));
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('popup meeting host disclosure', () => {
  it('names the exact Meet host and Zoom provider subdomains', () => {
    expect(MEETING_HOST_POLICY).toContain('meet.google.com');
    expect(MEETING_HOST_POLICY).toContain('Zoom provider subdomains');
    expect(MEETING_HOST_POLICY).toContain('us02web.zoom.us');
  });
});

describe('popup scoped site access disclosure', () => {
  it('states the secure default and both user-controlled access scopes', () => {
    expect(SITE_ACCESS_POLICY).toContain('off by default');
    expect(SITE_ACCESS_POLICY).toContain('current site');
    expect(SITE_ACCESS_POLICY).toContain('unlimited access');
    expect(SITE_ACCESS_POLICY).toContain('session-owned or explicitly borrowed tab');
  });
});

describe('popup connection status accessibility', () => {
  it('uses a live status presentation for connected and disconnected states', () => {
    expect(connectionStatusPresentation(true)).toEqual({
      label: 'Connected',
      role: 'status',
      ariaLive: 'polite',
      ariaAtomic: 'true',
    });
    expect(connectionStatusPresentation(false)).toEqual({
      label: 'Disconnected',
      role: 'status',
      ariaLive: 'polite',
      ariaAtomic: 'true',
    });
  });

  it('distinguishes disconnect, reconnect cancellation, and initial connection actions', () => {
    expect(connectionActionLabel(true, true)).toBe('Disconnect');
    expect(connectionActionLabel(false, true)).toBe('Stop reconnecting');
    expect(connectionActionLabel(false, false)).toBe('Connect local host');
  });
});

describe('popup updates section', () => {
  const status = {
    available: true, current: '0.11.3', latest: '0.12.0', notes: 'New release.', installing: false,
    installed: false, auto: false, checks: true, error: '', command: 'overseer-browser update',
  };

  it('offers Install, Skip and Later only for a newer release reported by the host', () => {
    expect(updateBannerPresentation(status)).toEqual({
      message: 'OverSeer Browser 0.12.0 is available — you have 0.11.3.',
      notes: 'New release.',
      actions: true,
    });
    expect(updateHeading(status)).toBe('Update available');
    expect(updateBannerPresentation(null)).toBeNull();
    expect(updateBannerPresentation({ ...status, available: false })).toBeNull();
    expect(updateBannerPresentation({ ...status, latest: null })).toBeNull();
  });

  it('hides actions while installing and asks for a reload once installed', () => {
    expect(updateBannerPresentation({ ...status, installing: true })?.actions).toBe(false);
    expect(updateHeading({ ...status, installing: true })).toBe('Installing 0.12.0…');
    expect(updateBannerPresentation({ ...status, installed: true })).toEqual({
      message: 'OverSeer Browser 0.12.0 is installed. Reload it in chrome://extensions to finish.', notes: '', actions: false,
    });
  });

  it('reports current, failed and unchecked states without flavor text', () => {
    expect(updateHeading({ ...status, available: false })).toBe('Up to date');
    expect(updateHeading({ ...status, available: false, error: 'HTTP 403 from the release server' })).toBe('Last check failed');
    expect(updateHeading(null)).toBe('Not checked yet');
    expect(UPDATE_PRIVACY).toContain('makes no request of its own');
  });
});

describe('popup runtime error handling', () => {
  it('recognizes negative runtime replies without enabling a control', () => {
    expect(isFailedRuntimeReply({ ok: false, error: { message: 'native host unavailable' } })).toBe(true);
    expect(isFailedRuntimeReply({ ok: true })).toBe(false);
    expect(isFailedRuntimeReply({ enabled: false })).toBe(false);
  });

  it('surfaces concise, bounded errors for live popup feedback', () => {
    expect(formatPopupError('Refresh failed', new Error('native host unavailable'))).toBe('Refresh failed: native host unavailable');
    expect(formatPopupError('Control failed', { message: 'x'.repeat(300) })).toHaveLength(160);
    expect(formatPopupError('Control failed', undefined)).toBe('Control failed.');
  });
});

describe('popup privacy, neutrality, zero-React, and WCAG invariants', () => {
  it('contains zero React imports, zero innerHTML, zero telemetry claims, and neutral local-host copy', () => {
    const app = readFile('../entrypoints/popup/App.ts');
    const main = readFile('../entrypoints/popup/main.ts');
    const html = readFile('../entrypoints/popup.html');

    expect(app).not.toMatch(/from\s+['"]react(?:-dom)?/);
    expect(main).not.toMatch(/from\s+['"]react(?:-dom)?/);
    expect(app).not.toContain('innerHTML');
    expect(main).not.toContain('innerHTML');
    expect(html).toContain('./popup/main.ts');

    expect(app).toContain('local-only, zero telemetry');
    expect(app).not.toContain('optional anonymous metrics');
    expect(app).toContain('Recording still requires explicit confirmation in the local host app.');
    expect(app).not.toContain('UltraVox');
  });

  it('enforces WCAG AA footer contrast, select typography, overflow wrapping, and sr-only utility', () => {
    const css = readFile('../entrypoints/popup/styles.css');
    expect(css).toContain('button, input, select { font: inherit; }');
    expect(css).toContain('.sr-only');
    expect(css).toContain('.section-heading > div { min-width: 0; overflow-wrap: anywhere; }');
    expect(css).toContain('color: #a4acb8;');
    expect(css).toContain('font-size: 11px;');
    expect(css).not.toContain('#69717d');
    expect(css).toContain('prefers-reduced-motion: reduce');
    expect(css).toContain(':focus-visible');
  });
});

describe('mountPopup vanilla DOM integration', () => {
  const originalBrowser = (globalThis as { browser?: unknown }).browser;

  afterEach(() => {
    vi.useRealTimers();
    if (originalBrowser === undefined) {
      delete (globalThis as { browser?: unknown }).browser;
    } else {
      (globalThis as { browser?: unknown }).browser = originalBrowser;
    }
  });

  function installMockRuntime(sendMessage: (msg: unknown) => Promise<unknown>): void {
    (globalThis as { browser?: unknown }).browser = {
      runtime: {
        sendMessage,
        getManifest: () => ({ version: '0.12.0' }),
        getURL: (path: string) => `chrome-extension://test${path}`,
      },
    };
  }

  it('renders cleanly with accessible live status text, zero-telemetry footer, and stops polling when idle', async () => {
    vi.useFakeTimers();
    const sent: unknown[] = [];
    installMockRuntime(async (msg) => {
      sent.push(msg);
      if ((msg as { kind?: string }).kind === 'popup_state') {
        return {
          connected: true,
          native_enabled: true,
          evaluate_enabled: false,
          user_scripts_available: true,
          takeover_requested: false,
          native_error: null,
          permissions: { meetingHosts: true, optionalSiteAccess: false, currentOriginAccess: false, allSiteAccess: false },
          sessions: [],
          active_tab: { id: 7, title: 'Example Tab', url: 'https://example.com/', owned: false, borrowed: false },
          update: null,
        };
      }
      return null;
    });

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    const unmount = mountPopup(root as unknown as HTMLElement);
    await flushMicrotasks();

    const statusDot = root.findAll((el) => el.className.includes('status-dot'))[0];
    expect(statusDot).toBeDefined();
    expect(statusDot?.getAttribute('role')).toBe('status');
    expect(statusDot?.getAttribute('aria-live')).toBe('polite');
    expect(statusDot?.getAttribute('aria-atomic')).toBe('true');
    const srText = statusDot?.findAll((el) => el.className === 'sr-only')[0];
    expect(srText?.textContent).toBe('Connected');

    const footer = root.findAll((el) => el.tagName === 'FOOTER')[0];
    expect(footer?.textContent).toBe('v0.12.0 · local-only, zero telemetry');

    expect(root.textContent).toContain('Recording still requires explicit confirmation in the local host app.');
    expect(root.textContent).not.toContain('UltraVox');
    expect(root.textContent).not.toContain('optional anonymous metrics');

    // Idle state must NOT poll on a 2s interval
    const initialStateCalls = sent.filter((m) => (m as { kind?: string }).kind === 'popup_state').length;
    expect(initialStateCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    const afterIdleStateCalls = sent.filter((m) => (m as { kind?: string }).kind === 'popup_state').length;
    expect(afterIdleStateCalls).toBe(1);

    unmount();
    expect(root.children).toHaveLength(0);
    expect(doc.listeners.get('visibilitychange')).toHaveLength(0);
    expect(doc.defaultView.listeners.get('focus')).toHaveLength(0);
  });

  it('polls only while reconnecting and stops once connected', async () => {
    vi.useFakeTimers();
    let polls = 0;
    installMockRuntime(async (msg) => {
      if ((msg as { kind?: string }).kind === 'popup_state') {
        polls += 1;
        return {
          connected: polls >= 2,
          native_enabled: true,
          evaluate_enabled: false,
          user_scripts_available: true,
          takeover_requested: false,
          native_error: null,
          permissions: { meetingHosts: true, optionalSiteAccess: false, currentOriginAccess: false, allSiteAccess: false },
          sessions: [],
          active_tab: null,
          update: null,
        };
      }
      return null;
    });

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    const unmount = mountPopup(root as unknown as HTMLElement);
    await flushMicrotasks();
    expect(polls).toBe(1);

    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();
    expect(polls).toBe(2);

    // Connected now — no more polling
    await vi.advanceTimersByTimeAsync(10_000);
    expect(polls).toBe(2);
    unmount();
  });

  it('disables both recording buttons while busy, formats human copy, and never re-sends record_deny on error', async () => {
    let resolveApprove: ((value: unknown) => void) | null = null;
    const sent: Array<{ kind: string; token?: string }> = [];

    installMockRuntime(async (msg) => {
      const m = msg as { kind: string; token?: string };
      sent.push(m);
      if (m.kind === 'popup_state') {
        return {
          connected: true,
          native_enabled: true,
          evaluate_enabled: false,
          user_scripts_available: true,
          takeover_requested: false,
          native_error: null,
          permissions: { meetingHosts: true, optionalSiteAccess: false, currentOriginAccess: false, allSiteAccess: false },
          sessions: [],
          active_tab: null,
          update: null,
        };
      }
      if (m.kind === 'record_pending') {
        return { tabId: 42, session: 'sess-1', seconds: 30, fps: 10, token: 'tok-1', phase: 'consent_required' };
      }
      if (m.kind === 'record_approve') {
        return await new Promise((resolve) => {
          resolveApprove = resolve;
        });
      }
      return null;
    });

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    const unmount = mountPopup(root as unknown as HTMLElement);
    await flushMicrotasks();

    const approveBtn = root.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Approve recording')[0];
    const denyBtn = root.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Deny recording')[0];
    expect(approveBtn).toBeDefined();
    expect(denyBtn).toBeDefined();

    // Click approve: both buttons must disable immediately while request is in-flight
    approveBtn?.dispatch('click');
    expect(approveBtn?.disabled).toBe(true);
    expect(denyBtn?.disabled).toBe(true);

    resolveApprove?.({ phase: 'recording' });
    await flushMicrotasks();

    const card = root.findAll((el) => el.className.includes('recording-card'))[0];
    expect(card?.textContent).toContain('Recording started on the approved tab.');
    expect(card?.textContent).not.toContain('{');
    unmount();

    // Error case: must NOT send record_deny inside catch
    const errorSent: Array<{ kind: string }> = [];
    installMockRuntime(async (msg) => {
      const m = msg as { kind: string };
      errorSent.push(m);
      if (m.kind === 'popup_state') return { connected: true, native_enabled: true };
      if (m.kind === 'record_pending') {
        return { tabId: 42, session: 'sess-1', seconds: 30, fps: 10, token: 'tok-2', phase: 'consent_required' };
      }
      if (m.kind === 'record_approve') {
        throw new Error('Capture denied by Chrome');
      }
      return null;
    });

    const root2 = doc.createElement('div');
    const unmount2 = mountPopup(root2 as unknown as HTMLElement);
    await flushMicrotasks();

    const approveBtn2 = root2.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Approve recording')[0];
    approveBtn2?.dispatch('click');
    await flushMicrotasks();

    expect(errorSent.some((m) => m.kind === 'record_deny')).toBe(false);
    expect(root2.textContent).toContain('Unable to start recording: Capture denied by Chrome');
    unmount2();
  });

  it('clears stale refresh error notice on subsequent refresh success and re-checks record_pending on focus/visibilitychange', async () => {
    let failState = true;
    let pendingReply: unknown = null;
    let pendingCalls = 0;

    installMockRuntime(async (msg) => {
      const m = msg as { kind: string };
      if (m.kind === 'popup_state') {
        if (failState) throw new Error('SW restarting');
        return {
          connected: true,
          native_enabled: true,
          evaluate_enabled: false,
          user_scripts_available: true,
          takeover_requested: false,
          native_error: null,
          permissions: { meetingHosts: true, optionalSiteAccess: false, currentOriginAccess: false, allSiteAccess: false },
          sessions: [],
          active_tab: null,
          update: null,
        };
      }
      if (m.kind === 'record_pending') {
        pendingCalls += 1;
        return pendingReply;
      }
      return null;
    });

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    const unmount = mountPopup(root as unknown as HTMLElement);
    await flushMicrotasks();

    // Initial refresh failed: error notice is shown.
    expect(root.textContent).toContain('Unable to refresh local status: SW restarting');
    expect(pendingCalls).toBe(1);

    // Next refresh succeeds and a recording request arrives when focus fires.
    failState = false;
    pendingReply = { tabId: 42, session: 'sess-1', seconds: 30, fps: 10, token: 'tok-focus', phase: 'consent_required' };
    for (const fn of doc.defaultView.listeners.get('focus') ?? []) fn();
    await flushMicrotasks();

    expect(root.textContent).not.toContain('Unable to refresh local status');
    expect(pendingCalls).toBe(2);
    expect(root.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Approve recording')).toHaveLength(1);

    // Recording expires before visibilitychange -> card clears cleanly.
    pendingReply = null;
    doc.visibilityState = 'visible';
    for (const fn of doc.listeners.get('visibilitychange') ?? []) fn();
    await flushMicrotasks();

    expect(pendingCalls).toBe(3);
    const recordingCard = root.findAll((el) => el.className.includes('recording-card'))[0];
    expect(recordingCard?.hidden).toBe(true);
    unmount();
  });
});
