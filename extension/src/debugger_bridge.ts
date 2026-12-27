/** No persisted grants, arbitrary CDP, response bodies or network mutation. */
export const DEBUGGER_INSTRUCTIONS = 'Open the extension popup on the session-selected HTTP(S) tab. An approved debugger-enabled build is required (Chrome does not support optional debugger permission). Explicitly authorize only that tab. Consent expires after 5 minutes or navigation; Chrome may show a debugging banner. DevTools can disconnect it.';
const GRANT_TTL_MS = 300_000;
const ATTACHED_TABS_SESSION_KEY = 'overseer.debugger.attachedTabs';

type KeyDef = { key: string; code: string; windowsVirtualKeyCode: number; text?: string };
const KEY_DEFS: Record<string, KeyDef> = {
  Enter:      { key: 'Enter',      code: 'Enter',      windowsVirtualKeyCode: 13, text: '\r' },
  Tab:        { key: 'Tab',        code: 'Tab',        windowsVirtualKeyCode: 9 },
  Escape:     { key: 'Escape',     code: 'Escape',     windowsVirtualKeyCode: 27 },
  Backspace:  { key: 'Backspace',  code: 'Backspace',  windowsVirtualKeyCode: 8 },
  Delete:     { key: 'Delete',     code: 'Delete',     windowsVirtualKeyCode: 46 },
  Space:      { key: ' ',          code: 'Space',      windowsVirtualKeyCode: 32, text: ' ' },
  ArrowUp:    { key: 'ArrowUp',    code: 'ArrowUp',    windowsVirtualKeyCode: 38 },
  ArrowDown:  { key: 'ArrowDown',  code: 'ArrowDown',  windowsVirtualKeyCode: 40 },
  ArrowLeft:  { key: 'ArrowLeft',  code: 'ArrowLeft',  windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home:       { key: 'Home',       code: 'Home',       windowsVirtualKeyCode: 36 },
  End:        { key: 'End',        code: 'End',        windowsVirtualKeyCode: 35 },
  PageUp:     { key: 'PageUp',     code: 'PageUp',     windowsVirtualKeyCode: 33 },
  PageDown:   { key: 'PageDown',   code: 'PageDown',   windowsVirtualKeyCode: 34 },
};

type Grant = {
  session: string;
  tabId: number;
  origin: string;
  valid: boolean;
  attached: boolean;
  network: boolean;
  logs: unknown[];
  tail: Promise<unknown>;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
};

export class RecoverableDebuggerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecoverableDebuggerError';
  }
}

export function debuggerOrigin(url?: string): string {
  const u = new URL(url ?? '');
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Debugger requires an HTTP(S) page.');
  return u.origin;
}

export function trustedDebuggerPopup(sender: chrome.runtime.MessageSender): boolean {
  return sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL('popup.html') && !sender.tab;
}

export function redactDebuggerEvent(method: string, raw: unknown): unknown | undefined {
  if (!['Network.requestWillBeSent', 'Network.responseReceived', 'Network.loadingFinished', 'Network.loadingFailed'].includes(method)) return;
  const p = raw as Record<string, any> | undefined;
  if (!p || typeof p.requestId !== 'string') return;
  const item = p.request ?? p.response;
  const headers: Record<string, string> = {};
  // All values and non-allowlisted names are removed, including cookies/auth.
  for (const name of ['content-type', 'content-length', 'cache-control']) {
    if (item?.headers && Object.keys(item.headers).some(k => k.toLowerCase() === name)) headers[name] = '[redacted]';
  }
  let origin: string | undefined;
  try { if (item?.url) origin = debuggerOrigin(item.url); } catch { origin = '[redacted]'; }
  return {
    event: method.slice(8),
    request_id: p.requestId.slice(0, 80),
    origin,
    headers,
    status: Number.isFinite(item?.status) ? item.status : undefined,
    timestamp: Number.isFinite(p.timestamp) ? p.timestamp : undefined,
    bytes: Number.isFinite(p.encodedDataLength) ? p.encodedDataLength : undefined,
  };
}

export class DebuggerBridge {
  private grants = new Map<number, Grant>();
  private pending = new Map<number, object>();
  private listening = false;

  constructor(private owns: (session: string, tabId: number) => Promise<boolean>, private enabled = false) {}

  private get sessionStorage(): chrome.storage.SessionStorageArea | undefined {
    return typeof chrome !== 'undefined' ? chrome.storage?.session : undefined;
  }

  private async readSessionAttachedTabs(): Promise<number[]> {
    const storage = this.sessionStorage;
    if (!storage) return [];
    try {
      const data = await storage.get(ATTACHED_TABS_SESSION_KEY);
      const raw = data?.[ATTACHED_TABS_SESSION_KEY];
      if (!Array.isArray(raw)) return [];
      return raw.filter((id): id is number => typeof id === 'number' && Number.isInteger(id));
    } catch {
      return [];
    }
  }

  private async syncSessionAttachedTabs(): Promise<void> {
    const storage = this.sessionStorage;
    if (!storage) return;
    const attachedIds: number[] = [];
    for (const g of this.grants.values()) {
      if (g.valid && g.attached) attachedIds.push(g.tabId);
    }
    try {
      if (attachedIds.length === 0) await storage.remove(ATTACHED_TABS_SESSION_KEY);
      else await storage.set({ [ATTACHED_TABS_SESSION_KEY]: attachedIds });
    } catch {
      // Best effort; never fail active operations when session storage is unavailable.
    }
  }

  private async recoverOrphanedAttachments(): Promise<void> {
    const storage = this.sessionStorage;
    if (!storage || !chrome.debugger) return;
    const recorded = await this.readSessionAttachedTabs();
    if (recorded.length === 0) return;
    const orphans = recorded.filter(id => !this.grants.has(id));
    await this.syncSessionAttachedTabs();
    await Promise.all(
      orphans.map(async tabId => {
        try {
          await chrome.debugger.detach({ tabId });
        } catch {
          // Already detached, tab closed, or permission removed.
        }
      }),
    );
  }

  listen(): void {
    if (this.listening || !this.enabled || !chrome.debugger) return;
    this.listening = true;
    chrome.tabs.onUpdated.addListener((id, info) => { if (info.url !== undefined || info.status === 'loading') void this.revoke(id); });
    chrome.tabs.onRemoved.addListener(id => { void this.revoke(id); });
    chrome.permissions.onRemoved.addListener(p => { if (p.permissions?.includes('debugger')) void this.revokeAll(); });
    chrome.debugger.onDetach.addListener(source => {
      const g = source.tabId === undefined ? undefined : this.grants.get(source.tabId);
      if (g) {
        g.attached = false;
        void this.syncSessionAttachedTabs();
        void this.revoke(g.tabId);
      }
    });
    chrome.debugger.onEvent.addListener((source, method, params) => {
      const g = source.tabId === undefined || source.sessionId ? undefined : this.grants.get(source.tabId);
      if (!g?.valid || !g.attached || !g.network || Date.now() >= g.expiresAt) return;
      const event = redactDebuggerEvent(method, params);
      if (event) { g.logs.push(event); if (g.logs.length > 200) g.logs.shift(); }
    });
    void this.recoverOrphanedAttachments();
  }

  async status(session: string, tabId: number) {
    if (!await this.owns(session, tabId)) throw new Error('Tab is not owned by this session.');
    const tab = await chrome.tabs.get(tabId);
    let origin: string | undefined;
    try { origin = debuggerOrigin(tab.url); } catch { /* unsupported */ }
    const g = this.grants.get(tabId);
    const expired = !!g && Date.now() >= g.expiresAt;
    const permission = this.enabled && await chrome.permissions.contains({ permissions: ['debugger'] });
    const authorized = !!g?.valid && !expired && g.session === session && g.origin === origin && permission;
    if (g && !authorized) await this.revoke(tabId);
    return { available: this.enabled, tab_id: tabId, session_key: session, origin, permission, authorized, attached: authorized && g!.attached, network: authorized && g!.network, instructions: DEBUGGER_INSTRUCTIONS, response_bodies: false };
  }

  async authorize(session: string, tabId: number, origin: string): Promise<void> {
    if (!this.enabled) throw new Error('Debugger installation permission is not enabled; separate operator approval is required.');
    // Caller MUST be the exact trusted popup; no native command reaches this method.
    const cleanup = this.revoke(tabId);
    const token = {};
    this.pending.set(tabId, token);
    try {
      await cleanup;
      if (!await chrome.permissions.contains({ permissions: ['debugger'] }) || !await this.owns(session, tabId)) throw new Error('Permission and session ownership required.');
      const tab = await chrome.tabs.get(tabId);
      if (this.pending.get(tabId) !== token || tab.pendingUrl || debuggerOrigin(tab.url) !== origin) throw new Error('Tab changed; review it again.');
      const g: Grant = {
        session,
        tabId,
        origin,
        valid: true,
        attached: false,
        network: false,
        logs: [],
        tail: Promise.resolve(),
        expiresAt: Date.now() + GRANT_TTL_MS,
      };
      this.grants.set(tabId, g);
      g.timer = setTimeout(() => { void this.revoke(tabId); }, GRANT_TTL_MS);
    } finally { if (this.pending.get(tabId) === token) this.pending.delete(tabId); }
  }

  async revoke(tabId: number): Promise<void> {
    this.pending.delete(tabId);
    const g = this.grants.get(tabId);
    if (!g) return;
    g.valid = false; g.network = false; g.logs = []; clearTimeout(g.timer);
    await g.tail.catch(() => {});
    if (g.attached) {
      // Only detach attachments successfully made by this instance, never DevTools.
      g.attached = false;
      try { await chrome.debugger.detach({ tabId }); } catch { /* already detached or permission removed */ }
      g.attached = false;
    }
    if (this.grants.get(tabId) === g) this.grants.delete(tabId);
    await this.syncSessionAttachedTabs();
  }

  async revokeAll(): Promise<void> {
    this.pending.clear();
    await Promise.all([...this.grants.keys()].map(id => this.revoke(id)));
  }

  private async check(g: Grant): Promise<void> {
    if (!g.valid || Date.now() >= g.expiresAt) {
      void this.revoke(g.tabId);
      throw new Error(DEBUGGER_INSTRUCTIONS);
    }
    if (this.grants.get(g.tabId) !== g) throw new Error(DEBUGGER_INSTRUCTIONS);
    const [owned, permitted] = await Promise.all([
      this.owns(g.session, g.tabId),
      chrome.permissions.contains({ permissions: ['debugger'] }),
    ]);
    if (!g.valid || Date.now() >= g.expiresAt || this.grants.get(g.tabId) !== g || !owned || !permitted) {
      if (Date.now() >= g.expiresAt) void this.revoke(g.tabId);
      throw new Error(DEBUGGER_INSTRUCTIONS);
    }
    const tab = await chrome.tabs.get(g.tabId);
    if (!g.valid || Date.now() >= g.expiresAt || tab.pendingUrl || debuggerOrigin(tab.url) !== g.origin) {
      if (Date.now() >= g.expiresAt) void this.revoke(g.tabId);
      throw new Error('Target changed; authorize again in popup.');
    }
  }

  async command(session: string, tabId: number, command: string, p: Record<string, unknown>, guard: () => void = () => {}): Promise<unknown> {
    const allowed = command === 'debugger.input'
      ? ['tab_id', 'op', ...(p.op === 'click' ? ['x', 'y'] : p.op === 'key' ? ['key'] : p.op === 'text' ? ['text'] : [])]
      : command === 'debugger.network' ? ['tab_id', 'action'] : ['tab_id'];
    if (Object.keys(p).some(k => !allowed.includes(k))) throw new RecoverableDebuggerError('Unsupported debugger parameter.');
    if (command === 'debugger.status') return this.status(session, tabId);
    if (command === 'debugger.input' && !(
      p.op === 'click' && typeof p.x === 'number' && Number.isFinite(p.x) && p.x >= 0 && p.x < 100_000 && typeof p.y === 'number' && Number.isFinite(p.y) && p.y >= 0 && p.y < 100_000
      || p.op === 'key' && typeof p.key === 'string' && Object.prototype.hasOwnProperty.call(KEY_DEFS, p.key)
      || p.op === 'text' && typeof p.text === 'string' && p.text.length <= 4096
    )) throw new RecoverableDebuggerError('Invalid bounded debugger input.');
    if (command === 'debugger.network' && !['start', 'stop', 'logs', 'status'].includes(String(p.action))) throw new RecoverableDebuggerError('Invalid debugger network action.');
    if (!['debugger.input', 'debugger.network'].includes(command)) throw new RecoverableDebuggerError('Unsupported debugger command.');
    const g = this.grants.get(tabId);
    if (!g || g.session !== session || !g.valid || Date.now() >= g.expiresAt) {
      if (g && Date.now() >= g.expiresAt) await this.revoke(tabId);
      throw new Error(DEBUGGER_INSTRUCTIONS);
    }
    const work = g.tail.then(async () => {
      let guardThrew = false;
      const runGuard = () => {
        guardThrew = false;
        try {
          guard();
        } catch (err) {
          guardThrew = true;
          throw err;
        }
      };
      const checkSync = () => {
        runGuard();
        if (!g.valid || Date.now() >= g.expiresAt || this.grants.get(g.tabId) !== g) {
          throw new Error(DEBUGGER_INSTRUCTIONS);
        }
      };
      const sendFast = async (method: string, params?: Record<string, unknown>) => {
        checkSync();
        return chrome.debugger.sendCommand({ tabId }, method, params);
      };
      try {
        runGuard();
        await this.check(g);
        if (command === 'debugger.network' && ['logs', 'status'].includes(String(p.action))) {
          return { active: g.network, entries: p.action === 'logs' ? [...g.logs] : undefined, response_bodies: false, warning: 'Bounded metadata only; all header values and URL paths/query removed.' };
        }
        if (command === 'debugger.network' && p.action === 'stop') {
          if (g.network) await sendFast('Network.disable');
          g.network = false;
          g.logs = [];
          return { active: false };
        }

        if (!g.attached) {
          const targets = await chrome.debugger.getTargets();
          const target = targets.find(t => t.tabId === tabId);
          if (!target || target.type !== 'page' || target.attached) {
            throw new Error('Target unavailable or already debugged; close DevTools yourself and reauthorize.');
          }
          await this.check(g);
          runGuard();
          await chrome.debugger.attach({ tabId }, '1.3');
          g.attached = true;
          await this.syncSessionAttachedTabs();
          await this.check(g);
        }

        if (command === 'debugger.network') {
          await sendFast('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 });
          g.network = true;
          return { active: true, response_bodies: false, warning: 'Metadata only, at most 200 events. Sensitive header values and URL paths/query removed.' };
        }

        // Run isolated top-frame probe AFTER attach() so any debugging-infobar
        // layout shift or visualViewport shrink is reflected before dispatching input.
        checkSync();
        const [probe] = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'ISOLATED',
          func: (x: number, y: number, origin: string, click: boolean) => {
            if (location.origin !== origin) return 'origin_mismatch';
            if (click) {
              const vp = window.visualViewport;
              const width = vp?.width ?? window.innerWidth;
              const height = vp?.height ?? window.innerHeight;
              if (!Number.isFinite(width) || !Number.isFinite(height) || x >= width || y >= height) {
                return 'out_of_viewport';
              }
            }
            let el = click ? document.elementFromPoint(x, y) : document.activeElement;
            while (el?.shadowRoot) {
              const child = click ? el.shadowRoot.elementFromPoint(x, y) : el.shadowRoot.activeElement;
              if (!child || child === el) break;
              el = child;
            }
            if (!el) return 'no_target';
            if (['IFRAME', 'FRAME', 'OBJECT', 'EMBED'].includes(el.tagName)) return 'nested_frame';
            return true;
          },
          args: [p.op === 'click' ? p.x as number : 0, p.op === 'click' ? p.y as number : 0, g.origin, p.op === 'click'],
        });
        if (probe?.result === 'origin_mismatch') {
          throw new Error('Target changed; authorize again in popup.');
        }
        if (probe?.result !== true) {
          throw new RecoverableDebuggerError(
            p.op === 'click'
              ? 'Click is outside the viewport or targets an unsupported nested frame.'
              : 'Focused target is unavailable or inside an unsupported nested frame.',
          );
        }

        if (p.op === 'click') {
          await sendFast('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
          await this.check(g);
          await sendFast('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
          await sendFast('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
        } else if (p.op === 'key') {
          const def = KEY_DEFS[p.key as string]!;
          await sendFast('Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: def.key,
            code: def.code,
            windowsVirtualKeyCode: def.windowsVirtualKeyCode,
            ...(def.text === undefined ? {} : { text: def.text }),
          });
          await sendFast('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: def.key,
            code: def.code,
            windowsVirtualKeyCode: def.windowsVirtualKeyCode,
          });
        } else {
          await sendFast('Input.insertText', { text: p.text });
        }
        return { dispatched: true, warning: 'Trusted browser input dispatched; page outcome is not guaranteed.' };
      } catch (e) {
        const recoverable = guardThrew || e instanceof RecoverableDebuggerError;
        if (!recoverable) {
          g.valid = false; g.network = false; g.logs = []; clearTimeout(g.timer);
          if (g.attached) {
            g.attached = false;
            try { await chrome.debugger.detach({ tabId }); } catch { /* already detached */ }
          }
          if (this.grants.get(tabId) === g) this.grants.delete(tabId);
          await this.syncSessionAttachedTabs();
        }
        throw e;
      }
    });
    g.tail = work.catch(() => {});
    return work;
  }
}
