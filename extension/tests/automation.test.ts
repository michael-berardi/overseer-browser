import { afterEach, describe, expect, it, vi } from 'vitest';
import { installDialogGuards, isBoundedUpload, runInIsolatedWorld, runPageEvaluation, runWaitFor, snapshotPriorityForNode, stableRefForPath, type SnapshotNode } from '../src/automation';

const uploadBase = {
  kind: 'upload' as const,
  ref: 'osr-abc',
};

const file = (overrides: Partial<{ filename: string; mimeType: string; contentBase64: string }> = {}) => ({
  filename: 'notes.txt',
  mimeType: 'text/plain',
  contentBase64: 'SGk=',
  ...overrides,
});

const base64ForByteCount = (byteCount: number): string => {
  const fullTriples = Math.floor(byteCount / 3);
  const remainder = byteCount % 3;
  return `${'A'.repeat(fullTriples * 4)}${remainder === 1 ? 'AA==' : remainder === 2 ? 'AAA=' : ''}`;
};

describe('isolated automation contracts', () => {
  it('generates deterministic opaque stable refs from DOM paths', () => {
    expect(stableRefForPath('html:0/body:1/button:2')).toBe(stableRefForPath('html:0/body:1/button:2'));
    expect(stableRefForPath('html:0/body:1/button:2')).toMatch(/^osr-[a-z0-9]+$/);
    expect(stableRefForPath('html:0/body:1/button:2')).not.toBe(stableRefForPath('html:0/body:1/input:2'));
  });

  it('prioritizes actionable and semantic snapshot nodes without changing their refs', () => {
    expect(snapshotPriorityForNode({ tag: 'button', name: 'Save' })).toBe(0);
    expect(snapshotPriorityForNode({ tag: 'a', href: 'https://example.test/' })).toBe(0);
    expect(snapshotPriorityForNode({ tag: 'h2', name: 'Results' })).toBe(1);
    expect(snapshotPriorityForNode({ tag: 'div', role: 'status' })).toBe(1);
    expect(snapshotPriorityForNode({ tag: 'div' })).toBe(2);
    expect(stableRefForPath('html:0/body:1/button:2')).toBe(stableRefForPath('html:0/body:1/button:2'));
  });

  it('accepts bounded multi-file uploads', () => {
    expect(isBoundedUpload({ ...uploadBase, files: [file(), file({ filename: 'image.png', mimeType: 'image/png' })] })).toBe(true);
    expect(isBoundedUpload({ ...uploadBase, files: Array.from({ length: 16 }, () => file()) })).toBe(true);
    expect(isBoundedUpload({ ...uploadBase, files: [file({ filename: 'résumé (final).txt', contentBase64: '' })] })).toBe(true);
  });

  it('rejects empty, over-count, and aggregate-oversized file sets', () => {
    expect(isBoundedUpload({ ...uploadBase, files: [] })).toBe(false);
    expect(isBoundedUpload({ ...uploadBase, files: Array.from({ length: 17 }, () => file()) })).toBe(false);
    const first = file({ contentBase64: base64ForByteCount(8 * 1024 * 1024 - 1) });
    const exactLimit = file({ contentBase64: base64ForByteCount(1) });
    const oversized = file({ contentBase64: base64ForByteCount(2) });
    expect(isBoundedUpload({ ...uploadBase, files: [first] })).toBe(true);
    expect(isBoundedUpload({ ...uploadBase, files: [first, exactLimit] })).toBe(true);
    expect(isBoundedUpload({ ...uploadBase, files: [first, oversized] })).toBe(false);
  });

  it('rejects unsafe metadata and malformed base64 in any file', () => {
    expect(isBoundedUpload({ ...uploadBase, files: [file({ filename: '../notes.txt' })] })).toBe(false);
    expect(isBoundedUpload({ ...uploadBase, files: [file({ filename: 'bad\\name.txt' })] })).toBe(false);
    expect(isBoundedUpload({ ...uploadBase, files: [file({ filename: 'bad\u0000name.txt' })] })).toBe(false);
    expect(isBoundedUpload({ ...uploadBase, files: [file({ mimeType: 'text/plain; charset=utf-8' })] })).toBe(false);
    expect(isBoundedUpload({ ...uploadBase, files: [file({ contentBase64: 'not base64' })] })).toBe(false);
  });

  it('does not accept the removed single-file upload shape', () => {
    expect(isBoundedUpload({
      ...uploadBase,
      filename: 'notes.txt',
      mimeType: 'text/plain',
      contentBase64: 'SGk=',
    } as never)).toBe(false);
  });


  it('returns stable automation errors from the isolated executor', async () => {
    const executeScript = vi.fn()
      .mockResolvedValueOnce([{ result: true }])
      .mockResolvedValueOnce([{ result: { ok: false, error: { code: 'stale_ref', message: 'The element reference is no longer present in the target document.', fallback: 'Observe the page again and retry with a current ref.' } } }])
      .mockResolvedValueOnce([{ result: [] }]);
    vi.stubGlobal('chrome', { scripting: { executeScript } });

    await expect(runInIsolatedWorld(7, { kind: 'click', ref: 'osr-stale' })).rejects.toMatchObject({
      code: 'stale_ref',
      message: 'The element reference is no longer present in the target document.',
      fallback: 'Observe the page again and retry with a current ref.',
    });
  });

  it('returns bounded dialog results instead of leaving click blocked', async () => {
    // The in-page action merges guard-captured dialogs into its own result
    // through the shared DOM, so the success path needs no third call.
    const dialog = { type: 'confirm', message: 'Continue?', response: false };
    const executeScript = vi.fn()
      .mockResolvedValueOnce([{ result: true }])
      .mockResolvedValueOnce([{ result: { ok: true, value: { changed: true, dialogs: [dialog] } } }]);
    vi.stubGlobal('chrome', { scripting: { executeScript } });

    await expect(runInIsolatedWorld(7, { kind: 'click', ref: 'osr-confirm' })).resolves.toEqual({
      changed: true,
      dialogs: [dialog],
    });
    expect(executeScript).toHaveBeenCalledTimes(2);
  });

  it('collects orphaned dialog guards only when the action injection fails', async () => {
    const executeScript = vi.fn()
      .mockResolvedValueOnce([{ result: true }])
      .mockRejectedValueOnce(new Error('The frame was removed.'))
      .mockResolvedValueOnce([{ result: [] }]);
    vi.stubGlobal('chrome', { scripting: { executeScript } });

    await expect(runInIsolatedWorld(7, { kind: 'click', ref: 'osr-navigated' })).rejects.toThrow('The frame was removed.');
    expect(executeScript).toHaveBeenCalledTimes(3);
    expect(executeScript).toHaveBeenNthCalledWith(3, expect.objectContaining({ world: 'MAIN' }));
  });

  it('rejects missing isolated-world envelopes instead of reporting false success', async () => {
    vi.stubGlobal('chrome', {
      scripting: {
        executeScript: vi.fn()
          .mockResolvedValueOnce([{ result: true }])
          .mockResolvedValueOnce([{ result: null }])
          .mockResolvedValueOnce([{ result: [] }]),
      },
    });

    await expect(runInIsolatedWorld(7, { kind: 'click', ref: 'osr-stale' })).rejects.toMatchObject({
      code: 'automation_failed',
      message: 'Browser automation failed in the target tab.',
    });
  });

  it('uses CSP-exempt user scripts for page evaluation', async () => {
    const execute = vi.fn(async () => [{ result: { ok: true, value: 2 } }]);
    vi.stubGlobal('chrome', { userScripts: { execute } });

    await expect(runPageEvaluation(7, '1 + 1')).resolves.toBe(2);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      target: { tabId: 7 },
      world: 'USER_SCRIPT',
    }));
    const program = execute.mock.calls[0]?.[0].js[0].code;
    expect(program).toContain('await (1 + 1)');
    expect(program).not.toContain('Function(');
  });

  it('falls back to MAIN-world scripting when user scripts are not granted', async () => {
    const executeScript = vi.fn(async () => [{ result: { ok: true, value: 2 } }]);
    vi.stubGlobal('chrome', {
      userScripts: { execute: vi.fn(async () => { throw new Error('user scripts blocked'); }) },
      scripting: { executeScript },
    });

    await expect(runPageEvaluation(7, '1 + 1')).resolves.toBe(2);
    expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({
      target: { tabId: 7 },
      world: 'MAIN',
      args: [expect.stringContaining('await (1 + 1)')],
    }));
  });

  it('reports a stable error when both evaluation routes are unavailable', async () => {
    vi.stubGlobal('chrome', {
      userScripts: { execute: vi.fn(async () => { throw new Error('user scripts blocked'); }) },
      scripting: { executeScript: vi.fn(async () => { throw new Error('injection blocked'); }) },
    });

    await expect(runPageEvaluation(7, '1 + 1')).rejects.toMatchObject({
      code: 'user_scripts_required',
      message: 'Page evaluation is unavailable in this tab.',
    });
  });

  it('returns a structured error for page evaluation failures', async () => {
    vi.stubGlobal('chrome', {
      userScripts: {
        execute: vi.fn(async () => [{
          result: { ok: false, error: { code: 'evaluation_failed', message: 'Page evaluation failed in the target tab.' } },
        }]),
      },
    });

    await expect(runPageEvaluation(7, 'invalid; expression')).rejects.toMatchObject({
      code: 'evaluation_failed',
      message: 'Page evaluation failed in the target tab.',
    });
  });

  it('rejects non-serializable evaluation results with their stable code', async () => {
    vi.stubGlobal('chrome', {
      userScripts: {
        execute: vi.fn(async () => [{
          result: { ok: false, error: { code: 'evaluation_result_invalid', message: 'Page evaluation must return a JSON-serializable value.' } },
        }]),
      },
    });

    await expect(runPageEvaluation(7, '1n')).rejects.toMatchObject({
      code: 'evaluation_result_invalid',
      message: 'Page evaluation must return a JSON-serializable value.',
    });
  });


  it('collects partial frame guards before reporting installation failure', async () => {
    const executeScript = vi.fn()
      .mockResolvedValueOnce([{ result: false }])
      .mockResolvedValueOnce([{ result: [] }]);
    vi.stubGlobal('chrome', { scripting: { executeScript } });

    await expect(runInIsolatedWorld(7, { kind: 'click', ref: 'osr-action' })).rejects.toMatchObject({
      code: 'dialog_guard_failed',
    });
    expect(executeScript).toHaveBeenCalledTimes(2);
    expect(executeScript).toHaveBeenNthCalledWith(2, expect.objectContaining({ world: 'MAIN' }));
  });
  it('rolls back partially installed dialog guards', () => {
    const originalAlert = vi.fn();
    const originalConfirm = vi.fn(() => true);
    const originalPrompt = vi.fn(() => 'value');
    const fakeDocument = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeWindow = {
      alert: originalAlert,
      confirm: originalConfirm,
      prompt: originalPrompt,
      frames: [],
      document: fakeDocument,
    } as unknown as Window;
    Object.defineProperty(fakeWindow, 'confirm', {
      value: originalConfirm,
      configurable: false,
      writable: false,
    });
    vi.stubGlobal('window', fakeWindow);

    expect(installDialogGuards('dialog-test-token')).toBe(false);
    expect(fakeWindow.alert).toBe(originalAlert);
    expect((fakeWindow as unknown as Record<string, unknown>)['dialog-test-token']).toBeUndefined();
    expect(fakeDocument.removeEventListener).toHaveBeenCalledWith('dialog-test-token', expect.any(Function));
  });

  it('restores dialog globals from the in-page cleanup signal without extension reinjection', () => {
    const originalAlert = vi.fn();
    const originalConfirm = vi.fn(() => true);
    const originalPrompt = vi.fn(() => 'value');
    let release!: EventListener;
    const fakeDocument = {
      addEventListener: vi.fn((_type: string, listener: EventListener) => {
        release = listener;
      }),
      removeEventListener: vi.fn(),
    };
    const fakeWindow = {
      alert: originalAlert,
      confirm: originalConfirm,
      prompt: originalPrompt,
      frames: [],
      document: fakeDocument,
    } as unknown as Window;
    vi.stubGlobal('window', fakeWindow);

    expect(installDialogGuards('dialog-release-token')).toBe(true);
    expect(fakeWindow.alert).not.toBe(originalAlert);
    release({} as Event);
    expect(fakeWindow.alert).toBe(originalAlert);
    expect((fakeWindow as unknown as Record<string, unknown>)['dialog-release-token']).toBeUndefined();
  });
});

describe('DOM engine optimizations (snapshot, refs, visibility, actions, wait)', () => {
  afterEach(() => vi.unstubAllGlobals());

  class FakePointerEvent extends Event {
    clientX: number;
    clientY: number;
    pointerType: string;
    constructor(type: string, init: Record<string, unknown> = {}) {
      super(type, init as EventInit);
      this.clientX = Number(init.clientX ?? 0);
      this.clientY = Number(init.clientY ?? 0);
      this.pointerType = String(init.pointerType ?? '');
    }
  }
  class FakeMouseEvent extends Event {
    clientX: number;
    clientY: number;
    constructor(type: string, init: Record<string, unknown> = {}) {
      super(type, init as EventInit);
      this.clientX = Number(init.clientX ?? 0);
      this.clientY = Number(init.clientY ?? 0);
    }
  }
  class FakeDataTransfer {
    list: unknown[] = [];
    items = { add: (item: unknown) => { this.list.push(item); } };
    get files() { return this.list; }
  }
  class FakeFile {
    bytes: Uint8Array;
    constructor(parts: Uint8Array[], public name: string, public opts: { type: string }) {
      this.bytes = parts[0]!;
    }
  }

  function makeDomHarness() {
    const opsLog: string[] = [];
    let querySelectorCalls = 0;
    let querySelectorAllCalls = 0;
    const byId = new Map<string, FakeEl>();

    class FakeText {
      nodeType = 3;
      constructor(public nodeValue: string) {}
    }

    class FakeEl extends EventTarget {
      nodeType = 1;
      tagName: string;
      attrs: Record<string, string>;
      children: FakeEl[] = [];
      childNodes: Array<FakeEl | FakeText> = [];
      parentElement: FakeEl | null = null;
      previousElementSibling: FakeEl | null = null;
      shadowRoot: { nodeType: number; host: FakeEl; children: FakeEl[]; childElementCount: number; childNodes: Array<FakeEl | FakeText>; getElementById: (id: string) => FakeEl | null } | null = null;
      contentDocument: unknown = null;
      ownerDocument: unknown;
      isConnected = true;
      type = '';
      value = '';
      href = '';
      disabled = false;
      files: unknown = null;
      labels: FakeEl[] = [];
      options: Array<{ value: string; disabled: boolean; matches: (s: string) => boolean }> = [];
      style: { display: string; visibility: string; opacity: string; contentVisibility?: string } = { display: 'block', visibility: 'visible', opacity: '1' };
      rect = { left: 10, top: 20, width: 100, height: 40 };
      scrolled = 0;
      clicked = 0;
      focused = 0;
      private _innerText: string;
      textContent: string;
      matchesDisabled = false;
      _root: unknown = null;

      constructor(tag: string, attrs: Record<string, string> = {}, opts: { innerText?: string; textContent?: string; type?: string; value?: string; href?: string; disabled?: boolean; matchesDisabled?: boolean; style?: Partial<{ display: string; visibility: string; opacity: string; contentVisibility: string }>; rect?: { left: number; top: number; width: number; height: number } } = {}) {
        super();
        this.tagName = tag.toUpperCase();
        this.attrs = { ...attrs };
        this._innerText = opts.innerText ?? opts.textContent ?? '';
        this.textContent = opts.textContent ?? opts.innerText ?? '';
        if (opts.type) this.type = opts.type;
        if (opts.value !== undefined) this.value = opts.value;
        if (opts.href) this.href = opts.href;
        if (opts.disabled) this.disabled = opts.disabled;
        if (opts.matchesDisabled) this.matchesDisabled = opts.matchesDisabled;
        if (opts.style) Object.assign(this.style, opts.style);
        if (opts.rect) this.rect = opts.rect;
        this.ownerDocument = doc;
        if (attrs.id) byId.set(attrs.id, this);
      }

      get innerText() {
        opsLog.push(`read:${this.tagName.toLowerCase()}:${this.attrs.id ?? ''}`);
        return this._innerText;
      }
      get childElementCount() { return this.children.length; }
      append(...nodes: Array<FakeEl | string>) {
        for (const n of nodes) {
          if (typeof n === 'string') {
            this.childNodes.push(new FakeText(n));
          } else {
            n.parentElement = this;
            n.previousElementSibling = this.children[this.children.length - 1] ?? null;
            this.children.push(n);
            this.childNodes.push(n);
          }
        }
        return this;
      }
      attachShadow(children: FakeEl[]) {
        const sr = {
          nodeType: 11,
          host: this,
          children: [] as FakeEl[],
          childNodes: [] as Array<FakeEl | FakeText>,
          get childElementCount() { return this.children.length; },
          getElementById: (id: string) => byId.get(id) ?? null,
        };
        for (let i = 0; i < children.length; i += 1) {
          const c = children[i]!;
          c.parentElement = null;
          c.previousElementSibling = i > 0 ? children[i - 1]! : null;
          c._root = sr;
          sr.children.push(c);
          sr.childNodes.push(c);
        }
        this.shadowRoot = sr;
        return sr;
      }
      getAttribute(k: string) { return k in this.attrs ? this.attrs[k]! : null; }
      setAttribute(k: string, v: string) {
        if (k === 'data-overseer-ref') opsLog.push(`write:${this.tagName.toLowerCase()}:${this.attrs.id ?? ''}`);
        this.attrs[k] = v;
      }
      hasAttribute(k: string) { return k in this.attrs; }
      removeAttribute(k: string) { delete this.attrs[k]; }
      getRootNode() { return this._root ?? doc; }
      getBoundingClientRect() { return this.rect; }
      matches(sel: string) {
        if (sel === ':disabled') return this.disabled || this.matchesDisabled;
        if (sel.startsWith('#')) return this.attrs.id === sel.slice(1);
        return sel.toLowerCase() === this.tagName.toLowerCase();
      }
      scrollIntoView() { this.scrolled += 1; }
      focus() { this.focused += 1; opsLog.push(`event:focus`); }
      click() { this.clicked += 1; opsLog.push(`event:click`); }
      closest() { return null; }
    }

    const selectSetterSpy = vi.fn();
    class FakeSelectElement extends FakeEl {
      get value() { return this._selectVal; }
      set value(v: string) { selectSetterSpy(v); this._selectVal = v; }
      private _selectVal = '';
    }

    let doc: Record<string, unknown> = {};
    const html = new FakeEl('html', { id: 'html' });
    const body = new FakeEl('body', { id: 'body' });
    html.append(body);

    const docListeners = new Map<string, Set<EventListener>>();
    doc = {
      nodeType: 9,
      documentElement: html,
      body,
      children: [html],
      get childElementCount() { return this.children.length; },
      activeElement: body,
      defaultView: null as unknown,
      getElementById: (id: string) => byId.get(id) ?? null,
      addEventListener: (type: string, fn: EventListener) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        docListeners.get(type)?.delete(fn);
      },
      dispatchEvent: (ev: Event) => {
        docListeners.get(ev.type)?.forEach((fn) => fn(ev));
        return true;
      },
      querySelector: (sel: string): FakeEl | null => {
        querySelectorCalls += 1;
        const m = /^\[data-overseer-ref="([^"]+)"\]$/.exec(sel);
        const search = (el: FakeEl): FakeEl | null => {
          if (m && el.attrs['data-overseer-ref'] === m[1]) return el;
          if (!m && el.matches(sel)) return el;
          for (const c of el.children) {
            const hit = search(c);
            if (hit) return hit;
          }
          return null;
        };
        return search(html);
      },
      querySelectorAll: (sel: string): FakeEl[] => {
        querySelectorAllCalls += 1;
        if (sel === 'iframe') return [];
        const out: FakeEl[] = [];
        const walk = (el: FakeEl) => {
          if (sel === '*' || el.matches(sel)) out.push(el);
          for (const c of el.children) walk(c);
        };
        walk(html);
        return out;
      },
    };
    html.ownerDocument = doc;
    body.ownerDocument = doc;

    const view = {
      HTMLElement: FakeEl,
      HTMLSelectElement: FakeSelectElement,
      PointerEvent: FakePointerEvent,
      MouseEvent: FakeMouseEvent,
      Event,
      DataTransfer: FakeDataTransfer,
      File: FakeFile,
      atob,
      innerWidth: 800,
      innerHeight: 600,
      frameElement: null,
      getComputedStyle: (el: FakeEl) => el.style,
    };
    doc.defaultView = view;

    const observerOptions: MutationObserverInit[] = [];
    const observerCallbacks: Array<() => void> = [];
    class FakeMutationObserver {
      private cb: () => void;
      disconnected = false;
      constructor(cb: () => void) { this.cb = cb; }
      observe(_target: unknown, opts: MutationObserverInit) {
        observerOptions.push(opts);
        observerCallbacks.push(() => { if (!this.disconnected) this.cb(); });
      }
      disconnect() { this.disconnected = true; }
    }

    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', view);
    vi.stubGlobal('HTMLElement', FakeEl);
    vi.stubGlobal('Node', { DOCUMENT_FRAGMENT_NODE: 11, TEXT_NODE: 3, ELEMENT_NODE: 1 });
    vi.stubGlobal('MutationObserver', FakeMutationObserver);
    vi.stubGlobal('chrome', {
      scripting: {
        executeScript: vi.fn(async (injection: { func: (...args: unknown[]) => unknown; args?: unknown[] }) => {
          if (injection.func.name === 'installDialogGuards') return [{ result: true }];
          if (injection.func.name === 'collectDialogGuards') return [{ result: [] }];
          if (injection.func.name === 'isolatedWaitFor') {
            return [{ result: await injection.func(injection.args?.[0], injection.args?.[1]) }];
          }
          return [{ result: await injection.func(injection.args?.[0], null) }];
        }),
      },
    });

    return {
      FakeEl,
      FakeSelectElement,
      html,
      body,
      doc,
      view,
      opsLog,
      selectSetterSpy,
      docListeners,
      observerOptions,
      observerCallbacks,
      counts: () => ({ querySelectorCalls, querySelectorAllCalls }),
      resetCounts: () => { querySelectorCalls = 0; querySelectorAllCalls = 0; },
    };
  }

  it('snapshots with zero interleaved reflows, token efficiency, accessible names, visibility override, and unique refs', async () => {
    const { FakeEl, body, opsLog } = makeDomHarness();
    const lblText = new FakeEl('span', { id: 'lbl1' }, { textContent: 'Email Address' });
    const emailInput = new FakeEl('input', { id: 'email', 'aria-labelledby': 'lbl1', placeholder: 'fallback' }, { type: 'email' });
    const saveBtn = new FakeEl('button', { id: 'save', 'aria-label': 'Save' }, { innerText: 'Save' });
    const disabledBtn = new FakeEl('button', { id: 'dis' }, { innerText: 'Locked', matchesDisabled: true });
    const ariaDisBtn = new FakeEl('div', { id: 'adis', role: 'button', 'aria-disabled': 'true' }, { innerText: 'Busy' });
    const submitInput = new FakeEl('input', { id: 'sub' }, { type: 'submit', value: 'Send Now' });
    const placeholderInput = new FakeEl('input', { id: 'ph', placeholder: 'Search docs' });
    const labelledInput = new FakeEl('input', { id: 'lb' });
    labelledInput.labels = [new FakeEl('label', {}, { textContent: 'Username' })];
    const visOverrideChild = new FakeEl('button', { id: 'vis-child' }, { innerText: 'Override Visible', style: { visibility: 'visible' } });
    const hidParent = new FakeEl('div', { id: 'hid-parent' }, { style: { visibility: 'hidden' } });
    hidParent.append(visOverrideChild);
    const displayNoneParent = new FakeEl('div', { id: 'dn-parent' }, { style: { display: 'none' } });
    displayNoneParent.append(new FakeEl('button', { id: 'dn-child' }, { innerText: 'Never', style: { visibility: 'visible' } }));
    const wrapper = new FakeEl('section', { id: 'wrap' }, { innerText: 'HUGE DUPLICATED SUBTREE TEXT' });
    wrapper.append('Direct heading note', new FakeEl('p', { id: 'leaf' }, { innerText: 'Leaf paragraph' }));

    body.append(lblText, emailInput, saveBtn, disabledBtn, ariaDisBtn, submitInput, placeholderInput, labelledInput, hidParent, displayNoneParent, wrapper);

    const nodes = (await runInIsolatedWorld(7, { kind: 'snapshot', maxNodes: 50 })) as SnapshotNode[];

    // Zero interleaved reflows: all innerText reads must occur strictly before all ref setAttribute writes.
    const lastReadIdx = opsLog.map((e, i) => (e.startsWith('read:') ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    const firstWriteIdx = opsLog.findIndex((e) => e.startsWith('write:'));
    expect(firstWriteIdx).toBeGreaterThan(-1);
    expect(lastReadIdx).toBeLessThan(firstWriteIdx);

    // Never emits html or body.
    expect(nodes.some((n) => n.tag === 'html' || n.tag === 'body')).toBe(false);

    // Accessible name resolution & omitting redundant text === name & omitting disabled: false.
    const saveNode = nodes.find((n) => n.name === 'Save');
    expect(saveNode).toBeDefined();
    expect(saveNode?.text).toBeUndefined();
    expect('disabled' in saveNode!).toBe(false);

    expect(nodes.find((n) => n.name === 'Email Address')?.tag).toBe('input');
    expect(nodes.find((n) => n.name === 'Send Now')?.tag).toBe('input');
    expect(nodes.find((n) => n.name === 'Search docs')?.tag).toBe('input');
    expect(nodes.find((n) => n.name === 'Username')?.tag).toBe('input');

    // Disabled fidelity (:disabled and aria-disabled="true").
    expect(nodes.find((n) => n.text === 'Locked')?.disabled).toBe(true);
    expect(nodes.find((n) => n.text === 'Busy')?.disabled).toBe(true);

    // CSS visibility:visible inside visibility:hidden ancestor IS included; display:none is pruned.
    expect(nodes.find((n) => n.text === 'Override Visible')).toBeDefined();
    expect(nodes.find((n) => n.text === 'Never')).toBeUndefined();

    // Non-actionable container emits only direct text, never duplicated subtree innerText.
    const wrapNode = nodes.find((n) => n.tag === 'section');
    expect(wrapNode?.text).toBe('Direct heading note');
    expect(nodes.find((n) => n.tag === 'p')?.text).toBe('Leaf paragraph');

    // Duplicate ref collision prevention on DOM prepend & cloned ref attribute.
    const firstRef = saveBtn.getAttribute('data-overseer-ref')!;
    const prepended = new FakeEl('button', { id: 'prep', 'data-overseer-ref': firstRef }, { innerText: 'Cloned Ref' });
    body.children.unshift(prepended);
    body.childNodes.unshift(prepended);
    const nodes2 = (await runInIsolatedWorld(7, { kind: 'snapshot', maxNodes: 50 })) as SnapshotNode[];
    const refs2 = nodes2.map((n) => n.ref);
    expect(new Set(refs2).size).toBe(refs2.length);
  });

  it('early-exits DFS once priority-0 bucket reaches maxNodes and resolves Shadow DOM refs in O(1) via cache', async () => {
    const { FakeEl, body, counts, resetCounts } = makeDomHarness();
    const host = new FakeEl('div', { id: 'host' });
    const shadowBtn = new FakeEl('button', { id: 'sbtn' }, { innerText: 'Shadow Action' });
    host.attachShadow([shadowBtn]);
    const b2 = new FakeEl('button', { id: 'b2' }, { innerText: 'Second' });
    const b3 = new FakeEl('button', { id: 'b3' }, { innerText: 'Third' });
    body.append(host, b2, b3);

    const nodes = (await runInIsolatedWorld(7, { kind: 'snapshot', maxNodes: 2 })) as SnapshotNode[];
    expect(nodes).toHaveLength(2);
    // Third button was never stamped because DFS stopped once buckets[0].length === 2.
    expect(b3.getAttribute('data-overseer-ref')).toBeNull();

    const shadowRef = shadowBtn.getAttribute('data-overseer-ref')!;
    expect(shadowRef).toMatch(/^osr-/);

    // Click shadow button: should hit isolated-world WeakRef cache in O(1) with 0 querySelector/querySelectorAll calls.
    resetCounts();
    await runInIsolatedWorld(7, { kind: 'click', ref: shadowRef });
    expect(shadowBtn.clicked).toBe(1);
    expect(counts().querySelectorCalls).toBe(0);
    expect(counts().querySelectorAllCalls).toBe(0);
  });

  it('dispatches pointer/mouse click & hover sequences, uses native select setter, and allows hidden file upload', async () => {
    const { FakeEl, FakeSelectElement, body, opsLog, selectSetterSpy } = makeDomHarness();

    // Click: inside viewport skips scrollIntoView; outside viewport scrolls.
    const inBtn = new FakeEl('button', { id: 'in-btn' }, { innerText: 'In', rect: { left: 10, top: 20, width: 100, height: 40 } });
    const outBtn = new FakeEl('button', { id: 'out-btn' }, { innerText: 'Out', rect: { left: 10, top: 900, width: 100, height: 40 } });
    for (const ev of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      inBtn.addEventListener(ev, (e) => {
        const me = e as FakeMouseEvent;
        opsLog.push(`event:${ev}@${me.clientX},${me.clientY}`);
      });
    }
    const hoverEvents: Array<[string, boolean]> = [];
    for (const ev of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) {
      inBtn.addEventListener(ev, (e) => hoverEvents.push([ev, e.bubbles]));
    }
    const select = new FakeSelectElement('select', { id: 'sel' });
    select.options = [
      { value: 'disabled-group', disabled: false, matches: (s) => s === ':disabled' },
      { value: 'ok', disabled: false, matches: () => false },
    ];
    const hiddenFile = new FakeEl('input', { id: 'fup' }, { type: 'file', style: { display: 'none' }, rect: { left: 0, top: 0, width: 0, height: 0 } });
    hiddenFile.setAttribute('data-overseer-ref', 'osr-file1');
    body.append(inBtn, outBtn, select, hiddenFile);

    await runInIsolatedWorld(7, { kind: 'snapshot', maxNodes: 50 });
    opsLog.length = 0;

    await runInIsolatedWorld(7, { kind: 'click', ref: inBtn.getAttribute('data-overseer-ref')! });
    expect(inBtn.scrolled).toBe(0);
    expect(opsLog).toEqual([
      'event:pointerdown@60,40',
      'event:mousedown@60,40',
      'event:focus',
      'event:pointerup@60,40',
      'event:mouseup@60,40',
      'event:click',
    ]);

    await runInIsolatedWorld(7, { kind: 'click', ref: outBtn.getAttribute('data-overseer-ref')! });
    expect(outBtn.scrolled).toBe(1);

    await runInIsolatedWorld(7, { kind: 'hover', ref: inBtn.getAttribute('data-overseer-ref')! });
    expect(hoverEvents).toEqual([
      ['pointerover', true],
      ['pointerenter', false],
      ['mouseover', true],
      ['mouseenter', false],
      ['pointermove', true],
      ['mousemove', true],
    ]);

    // Select rejects optgroup-disabled option via :disabled and uses native prototype setter for valid option.
    const selRef = select.getAttribute('data-overseer-ref')!;
    await expect(runInIsolatedWorld(7, { kind: 'select', ref: selRef, value: 'disabled-group' }))
      .rejects.toMatchObject({ code: 'invalid_select_option' });
    await runInIsolatedWorld(7, { kind: 'select', ref: selRef, value: 'ok' });
    expect(selectSetterSpy).toHaveBeenCalledWith('ok');

    // Direct upload succeeds on hidden display:none file input.
    const uploadRes = await runInIsolatedWorld(7, { kind: 'upload', ref: 'osr-file1', files: [file()] });
    expect(uploadRes).toMatchObject({ uploaded: true, count: 1 });
    expect((hiddenFile.files as unknown[]).length).toBe(1);
  });

  it('scopes wait MutationObserver, ignores script/hidden text, and resolves selector wait on transitionend', async () => {
    const { FakeEl, body, doc, docListeners, observerOptions } = makeDomHarness();
    const script = new FakeEl('script', {});
    script.append('Secret Token');
    const hiddenDiv = new FakeEl('div', {}, { style: { display: 'none' } });
    hiddenDiv.append('Secret Token');
    const visibleDiv = new FakeEl('div', { id: 'vdiv' });
    visibleDiv.append('Ready Now');
    body.append(script, hiddenDiv, visibleDiv);

    // Waiting for absent text ignores <script> and display:none subtrees.
    const res1 = await runWaitFor(7, { type: 'text', text: 'Secret Token', absent: true }, 500);
    expect(res1).toEqual({ matched: true });
    expect(observerOptions[0]).toEqual({ subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['style', 'class', 'hidden', 'aria-hidden'] });

    // Selector visible wait drops characterData and responds to transitionend + cleans up listeners.
    const box = new FakeEl('div', { id: 'fade' }, { style: { opacity: '0' } });
    body.append(box);
    const waitPromise = runWaitFor(7, { type: 'selector', selector: '#fade', state: 'visible' }, 1_000);
    expect(observerOptions[1]).toEqual({ subtree: true, childList: true, attributes: true });
    expect(docListeners.get('transitionend')?.size).toBe(1);
    expect(docListeners.get('animationend')?.size).toBe(1);

    box.style.opacity = '1';
    doc.dispatchEvent(new Event('transitionend'));
    await expect(waitPromise).resolves.toEqual({ matched: true });
    expect(docListeners.get('transitionend')?.size).toBe(0);
    expect(docListeners.get('animationend')?.size).toBe(0);
  });

  it('rejects detached same-origin iframe refs from refCache (including nested frames)', async () => {
    const { FakeEl, body, view, counts, resetCounts } = makeDomHarness();

    const makeSubDoc = (frameElement: InstanceType<typeof FakeEl>) => {
      const subHtml = new FakeEl('html', {});
      const subBody = new FakeEl('body', {});
      subHtml.append(subBody);
      const subView = { ...view, frameElement };
      const subDoc: Record<string, unknown> = {
        nodeType: 9,
        documentElement: subHtml,
        body: subBody,
        children: [subHtml],
        get childElementCount() { return (this.children as unknown[]).length; },
        defaultView: subView,
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      subHtml.ownerDocument = subDoc;
      subBody.ownerDocument = subDoc;
      return { subDoc, subBody };
    };

    const outerFrame = new FakeEl('iframe', { id: 'outer-frame' });
    const outer = makeSubDoc(outerFrame);
    outerFrame.contentDocument = outer.subDoc;

    const innerFrame = new FakeEl('iframe', { id: 'inner-frame' });
    innerFrame.ownerDocument = outer.subDoc;
    const inner = makeSubDoc(innerFrame);
    innerFrame.contentDocument = inner.subDoc;

    const iframeBtn = new FakeEl('button', { id: 'iframe-btn' }, { textContent: 'Inside Nested Frame' });
    iframeBtn.ownerDocument = inner.subDoc;
    inner.subBody.append(iframeBtn);
    outer.subBody.append(innerFrame);
    body.append(outerFrame);

    const nodes = (await runInIsolatedWorld(7, { kind: 'snapshot', maxNodes: 50 })) as SnapshotNode[];
    const btnNode = nodes.find((n) => n.text === 'Inside Nested Frame');
    expect(btnNode).toBeDefined();
    const ref = btnNode!.ref;

    // Connected iframe hits O(1) refCache.
    resetCounts();
    await runInIsolatedWorld(7, { kind: 'click', ref });
    expect(iframeBtn.clicked).toBe(1);
    expect(counts().querySelectorCalls).toBe(0);

    // Detach outer iframe while keeping inner iframe & button isConnected === true inside their sub-documents.
    outerFrame.isConnected = false;
    body.children = body.children.filter((c) => c !== outerFrame);
    body.childNodes = body.childNodes.filter((c) => c !== outerFrame);
    expect(iframeBtn.isConnected).toBe(true);
    expect(innerFrame.isConnected).toBe(true);

    await expect(runInIsolatedWorld(7, { kind: 'click', ref })).rejects.toMatchObject({ code: 'stale_ref' });
    expect(iframeBtn.clicked).toBe(1);
  });

  it('waits on text attribute changes and ignores unslotted light-DOM text on shadow hosts', async () => {
    const { FakeEl, body, observerCallbacks } = makeDomHarness();

    const shadowHost = new FakeEl('div', { id: 'shost' });
    shadowHost.append('Unslotted Light Fallback');
    const slottedLight = new FakeEl('span', { id: 'slotted' });
    slottedLight.append('Slotted Light Text');
    shadowHost.append(slottedLight);
    const shadowSpan = new FakeEl('span', { id: 'sspan' });
    shadowSpan.append('Shadow Rendered Text');
    const slotEl = new FakeEl('slot', {}) as any;
    slotEl.assignedNodes = ({ flatten }: { flatten?: boolean } = {}) => (flatten ? [slottedLight] : []);
    shadowHost.attachShadow([shadowSpan, slotEl]);

    const toggled = new FakeEl('div', { id: 'toggled' }, { style: { display: 'none' } });
    toggled.append('Revealed Via Style');
    body.append(shadowHost, toggled);

    // Unslotted light-DOM child must not match when shadowRoot exists.
    await expect(runWaitFor(7, { type: 'text', text: 'Unslotted Light Fallback', absent: true }, 500))
      .resolves.toEqual({ matched: true });
    // Shadow root content and slotted light-DOM content DO match.
    await expect(runWaitFor(7, { type: 'text', text: 'Shadow Rendered Text' }, 500))
      .resolves.toEqual({ matched: true });
    await expect(runWaitFor(7, { type: 'text', text: 'Slotted Light Text' }, 500))
      .resolves.toEqual({ matched: true });

    // Attribute mutation callback resolves text wait immediately without waiting for poll interval.
    const waitPromise = runWaitFor(7, { type: 'text', text: 'Revealed Via Style' }, 1_000);
    toggled.style.display = 'block';
    observerCallbacks.at(-1)?.();
    await expect(waitPromise).resolves.toEqual({ matched: true });
  });

  it('skips element.focus() in click when mousedown calls preventDefault()', async () => {
    const { FakeEl, body, opsLog } = makeDomHarness();
    const toolbarBtn = new FakeEl('button', { id: 'tb-btn' }, { textContent: 'Bold' });
    toolbarBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      opsLog.push('event:mousedown:prevented');
    });
    body.append(toolbarBtn);

    await runInIsolatedWorld(7, { kind: 'snapshot', maxNodes: 50 });
    opsLog.length = 0;

    await runInIsolatedWorld(7, { kind: 'click', ref: toolbarBtn.getAttribute('data-overseer-ref')! });
    expect(toolbarBtn.focused).toBe(0);
    expect(toolbarBtn.clicked).toBe(1);
    expect(opsLog).toEqual(['event:mousedown:prevented', 'event:click']);
  });

  it('reads textContent on leaf snapshot nodes (avoiding innerText) and omits redundant implicit roles', async () => {
    const { FakeEl, body, opsLog } = makeDomHarness();

    const leafBtn = new FakeEl('button', { id: 'leaf-btn', role: 'button' }, { textContent: '  Save   Draft  ' });
    const upperRoleBtn = new FakeEl('button', { id: 'upper-btn', role: 'BUTTON' }, { textContent: 'Upper' });
    const tabBtn = new FakeEl('button', { id: 'tab-btn', role: 'tab' }, { textContent: 'Overview' });
    const nonLeafBtn = new FakeEl('button', { id: 'nested-btn' }, { innerText: 'Icon Save' });
    nonLeafBtn.append(new FakeEl('span', { id: 'ico' }, { textContent: 'Icon' }));

    const linkWithHref = new FakeEl('a', { id: 'a-href', role: 'link' }, { href: 'https://example.com/docs', textContent: 'Docs' });
    const linkNoHref = new FakeEl('a', { id: 'a-nohref', role: 'link' }, { textContent: 'Pseudo Link' });
    const linkCustomRole = new FakeEl('a', { id: 'a-btn', role: 'button' }, { href: 'https://example.com/go', textContent: 'Go' });

    const redundantNodes = [
      new FakeEl('textarea', { id: 'ta', role: 'textbox', 'aria-label': 'Notes' }),
      new FakeEl('nav', { id: 'nav', role: 'navigation', 'aria-label': 'Primary' }),
      new FakeEl('main', { id: 'main', role: 'main', 'aria-label': 'Body' }),
      new FakeEl('header', { id: 'hdr', role: 'banner', 'aria-label': 'Top' }),
      new FakeEl('footer', { id: 'ftr', role: 'contentinfo', 'aria-label': 'Bottom' }),
      new FakeEl('aside', { id: 'asd', role: 'complementary', 'aria-label': 'Sidebar' }),
      new FakeEl('form', { id: 'frm', role: 'form', 'aria-label': 'Signup' }),
      new FakeEl('ul', { id: 'ul', role: 'list', 'aria-label': 'Items' }),
      new FakeEl('ol', { id: 'ol', role: 'list', 'aria-label': 'Steps' }),
      new FakeEl('li', { id: 'li', role: 'listitem', 'aria-label': 'Item 1' }),
      new FakeEl('img', { id: 'img1', role: 'img', 'aria-label': 'Logo' }),
    ];
    const imgPresentation = new FakeEl('img', { id: 'img2', role: 'presentation', 'aria-label': 'Decor' });
    const divBtn = new FakeEl('div', { id: 'div-btn', role: 'button' }, { textContent: 'Custom Div' });

    body.append(leafBtn, upperRoleBtn, tabBtn, nonLeafBtn, linkWithHref, linkNoHref, linkCustomRole, ...redundantNodes, imgPresentation, divBtn);

    const nodes = (await runInIsolatedWorld(7, { kind: 'snapshot', maxNodes: 50 })) as SnapshotNode[];

    // Leaf nodes never read innerText; non-leaf button still reads innerText strictly before ref writes.
    expect(opsLog.includes('read:button:leaf-btn')).toBe(false);
    expect(opsLog.includes('read:a:a-href')).toBe(false);
    expect(opsLog.includes('read:button:nested-btn')).toBe(true);
    const nestedReadIdx = opsLog.indexOf('read:button:nested-btn');
    const firstWriteIdx = opsLog.findIndex((e) => e.startsWith('write:'));
    expect(nestedReadIdx).toBeGreaterThan(-1);
    expect(nestedReadIdx).toBeLessThan(firstWriteIdx);

    // Leaf text is whitespace-collapsed from textContent.
    const leafNode = nodes.find((n) => n.text === 'Save Draft');
    expect(leafNode).toBeDefined();
    expect('role' in leafNode!).toBe(false);
    expect('role' in nodes.find((n) => n.text === 'Upper')!).toBe(false);

    // Redundant implicit roles omitted across all mapped tags.
    expect('role' in nodes.find((n) => n.text === 'Docs')!).toBe(false);
    for (const label of ['Notes', 'Primary', 'Body', 'Top', 'Bottom', 'Sidebar', 'Signup', 'Items', 'Steps', 'Item 1', 'Logo']) {
      const node = nodes.find((n) => n.name === label);
      expect(node).toBeDefined();
      expect('role' in node!).toBe(false);
    }

    // Non-redundant explicit roles preserved.
    expect(nodes.find((n) => n.text === 'Overview')?.role).toBe('tab');
    expect(nodes.find((n) => n.text === 'Pseudo Link')?.role).toBe('link');
    expect(nodes.find((n) => n.text === 'Go')?.role).toBe('button');
    expect(nodes.find((n) => n.name === 'Decor')?.role).toBe('presentation');
    expect(nodes.find((n) => n.text === 'Custom Div')?.role).toBe('button');
  });
});
