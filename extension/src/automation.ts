import { MAX_UPLOAD_BYTES } from './protocol';
import type { WaitCondition } from './wait';

export type AutomationUploadFile = {
  filename: string;
  mimeType: string;
  contentBase64: string;
};

export type AutomationAction =
  | { kind: 'snapshot' | 'observe'; maxNodes?: number }
  | { kind: 'click' | 'hover'; ref: string }
  | { kind: 'fill'; ref: string; value: string }
  | { kind: 'type'; ref: string; text: string }
  | { kind: 'select'; ref: string; value: string }
  | { kind: 'press'; ref?: string; key: string; code?: string }
  | { kind: 'scroll'; ref?: string; x?: number; y?: number }
  | { kind: 'element_rect'; ref: string }
  | { kind: 'viewport' }
  | { kind: 'upload'; ref: string; files: AutomationUploadFile[] };

export interface SnapshotNode {
  ref: string;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  disabled?: boolean;
  href?: string;
}

export interface RectResult {
  left: number;
  top: number;
  width: number;
  height: number;
}

type ExecutionError = { code: string; message: string; fallback?: string };
type ExecutionEnvelope = { ok: true; value: unknown } | { ok: false; error: ExecutionError };

export interface CapturedDialog {
  type: 'alert' | 'confirm' | 'prompt';
  message: string;
  defaultValue?: string;
  response: boolean | string | null;
}

function isExecutionEnvelope(value: unknown): value is ExecutionEnvelope {
  if (!value || typeof value !== 'object' || !('ok' in value) || typeof value.ok !== 'boolean') return false;
  if (value.ok) return 'value' in value;
  if (!('error' in value) || !value.error || typeof value.error !== 'object') return false;
  const error = value.error as Record<string, unknown>;
  return typeof error.code === 'string' && typeof error.message === 'string' &&
    (error.fallback === undefined || typeof error.fallback === 'string');
}

const ACTIONABLE_TAGS: Record<string, true> = { button: true, input: true, select: true, textarea: true, summary: true };
const ACTIONABLE_ROLES: Record<string, true> = { button: true, checkbox: true, combobox: true, link: true, menuitem: true, option: true, radio: true, searchbox: true, slider: true, spinbutton: true, switch: true, tab: true, textbox: true };
const SEMANTIC_TAGS: Record<string, true> = { address: true, article: true, aside: true, details: true, figcaption: true, figure: true, footer: true, form: true, header: true, h1: true, h2: true, h3: true, h4: true, h5: true, h6: true, main: true, nav: true, section: true, table: true };

export function snapshotPriorityForNode(node: Pick<SnapshotNode, 'tag' | 'role' | 'name' | 'href'>): 0 | 1 | 2 {
  const tag = node.tag.toLowerCase();
  const role = node.role?.toLowerCase();
  if (ACTIONABLE_TAGS[tag] || (tag === 'a' && Boolean(node.href)) || (role !== undefined && ACTIONABLE_ROLES[role])) return 0;
  if (role || node.name || SEMANTIC_TAGS[tag]) return 1;
  return 2;
}

export async function runInIsolatedWorld(tabId: number, action: AutomationAction): Promise<unknown> {
  if (action.kind === 'upload' && !isBoundedUpload(action)) {
    const decodedBytes = decodedUploadBytes(action);
    if (decodedBytes !== null && decodedBytes > MAX_UPLOAD_BYTES) {
      throw new AutomationError('upload_too_large', 'Upload exceeds the 8 MiB extension limit.');
    }
    throw new AutomationError('invalid_upload', 'Upload metadata or content is invalid.');
  }
  const dialogToken = action.kind === 'click' || (action.kind === 'press' && ['Enter', ' ', 'Spacebar'].includes(action.key))
    ? `overseer-dialog-${crypto.randomUUID()}`
    : undefined;
  if (dialogToken !== undefined) {
    const [installed] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: installDialogGuards,
      args: [dialogToken],
    });
    if (installed?.result !== true) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN',
          func: collectDialogGuards,
          args: [dialogToken],
        });
      } catch {
        // The page may have navigated while the partial guard set was being removed.
      }
      throw new AutomationError('dialog_guard_failed', 'Browser dialog protection could not be installed in the target tab.');
    }
  }
  let injection: chrome.scripting.InjectionResult<unknown> | undefined;
  try {
    [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: isolatedAutomation,
      args: [action, dialogToken ?? null],
    });
  } catch (error) {
    // The action itself reports captured dialogs through the shared DOM on
    // success. A failed injection can leave orphaned guards behind, so only
    // then pay for the cross-world collection call.
    if (dialogToken !== undefined) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN',
          func: collectDialogGuards,
          args: [dialogToken],
        });
      } catch {
        // The page may have navigated or closed while the guards were live.
      }
    }
    throw error;
  }
  const envelope = injection?.result;
  if (!isExecutionEnvelope(envelope)) {
    throw new AutomationError('automation_failed', 'Browser automation failed in the target tab.');
  }
  if (!envelope.ok) throw new AutomationError(envelope.error.code, envelope.error.message, envelope.error.fallback);
  return envelope.value;
}

export async function runPageEvaluation(tabId: number, source: string): Promise<unknown> {
  if (source.length === 0 || source.length > 32_000) {
    throw new AutomationError('invalid_evaluate', 'Evaluate source must be between 1 and 32000 characters.');
  }
  const program = `(async () => {
    let resolved;
    try {
      resolved = await (${source});
    } catch {
      return { ok: false, error: { code: 'evaluation_failed', message: 'Page evaluation failed in the target tab.' } };
    }
    if (resolved === undefined) return { ok: true, value: null };
    let serialized;
    try {
      serialized = JSON.stringify(resolved);
    } catch {
      return { ok: false, error: { code: 'evaluation_result_invalid', message: 'Page evaluation must return a JSON-serializable value.' } };
    }
    if (serialized === undefined) {
      return { ok: false, error: { code: 'evaluation_result_invalid', message: 'Page evaluation must return a JSON-serializable value.' } };
    }
    if (serialized.length > 512000) {
      return { ok: false, error: { code: 'evaluation_result_too_large', message: 'Page evaluation result exceeds the 512000-character limit.' } };
    }
    return { ok: true, value: JSON.parse(serialized) };
  })()`;
  let injections: Array<{ result?: unknown }>;
  try {
    injections = await chrome.userScripts.execute({
      target: { tabId },
      world: 'USER_SCRIPT',
      js: [{ code: program }],
    });
  } catch {
    // A managed owned window may have no User Scripts grant. MAIN-world
    // scripting is the bounded fallback for pages that permit script
    // injection; strict-CSP pages still need the popup grant.
    try {
      injections = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: (source: string): unknown => (0, eval)(source),
        args: [program],
      });
    } catch {
      throw new AutomationError(
        'user_scripts_required',
        'Page evaluation is unavailable in this tab.',
        'Enable Allow User Scripts for OverSeer Browser in Chrome extension settings, or use a page that permits script injection.',
      );
    }
  }
  const envelope = injections[0]?.result;
  if (!isExecutionEnvelope(envelope)) {
    throw new AutomationError('evaluation_failed', 'Page evaluation failed in the target tab.');
  }
  if (!envelope.ok) throw new AutomationError(envelope.error.code, envelope.error.message, envelope.error.fallback);
  return envelope.value;
}

/**
 * Run one bounded, event-driven wait in the target tab. The in-page observer
 * always self-cleans at `timeoutMs`, which the caller caps at the remaining
 * request deadline so cancellation never leaves a detached observer.
 */
export async function runWaitFor(tabId: number, condition: WaitCondition, timeoutMs: number): Promise<unknown> {
  let injection: chrome.scripting.InjectionResult<unknown> | undefined;
  try {
    [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: isolatedWaitFor,
      args: [condition, timeoutMs],
    });
  } catch {
    throw new AutomationError('wait_interrupted', 'The wait was interrupted because the target document navigated or closed.', 'Observe the current page and retry the wait.');
  }
  const envelope = injection?.result;
  if (!isExecutionEnvelope(envelope)) {
    throw new AutomationError('wait_failed', 'The wait could not run in the target tab.');
  }
  if (!envelope.ok) throw new AutomationError(envelope.error.code, envelope.error.message, envelope.error.fallback);
  return envelope.value;
}

async function isolatedWaitFor(condition: WaitCondition, timeoutMs: number): Promise<ExecutionEnvelope> {
  const SKIP_TEXT_TAGS: Record<string, true> = { script: true, style: true, noscript: true, template: true };
  const waitVisible = (element: Element): boolean => {
    if (!(element instanceof HTMLElement)) return false;
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse' ||
      style.contentVisibility === 'hidden' ||
      Number(style.opacity) === 0 ||
      rect.width <= 0 ||
      rect.height <= 0
    ) return false;
    let ancestor = element.parentElement;
    while (ancestor) {
      const ancestorStyle = window.getComputedStyle(ancestor);
      if (
        ancestorStyle.display === 'none' ||
        ancestorStyle.contentVisibility === 'hidden' ||
        Number(ancestorStyle.opacity) === 0
      ) return false;
      ancestor = ancestor.parentElement;
    }
    return true;
  };
  const bodyHasVisibleText = (needle: string): boolean => {
    const root = document.body ?? document.documentElement;
    if (!root) return false;
    if (!root.childNodes || typeof window.getComputedStyle !== 'function') {
      return (root.textContent ?? '').includes(needle);
    }
    let buffer = '';
    const keepTail = needle.length > 1 ? needle.length - 1 : 0;
    const maxBuffer = Math.max(4096, needle.length * 2);
    const stack: Node[] = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.nodeType === 3) {
        const data = node.nodeValue;
        if (data) {
          buffer += data;
          if (buffer.includes(needle)) return true;
          if (buffer.length > maxBuffer) buffer = keepTail > 0 ? buffer.slice(-keepTail) : '';
        }
        continue;
      }
      if (node.nodeType !== 1) continue;
      const el = node as Element;
      const tag = el.tagName.toLowerCase();
      if (SKIP_TEXT_TAGS[tag]) continue;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.contentVisibility === 'hidden' || Number(style.opacity) === 0) continue;
      const selfHidden = style.visibility === 'hidden' || style.visibility === 'collapse';
      const children: ArrayLike<Node> =
        tag === 'slot' && typeof (el as HTMLSlotElement).assignedNodes === 'function'
          ? (el as HTMLSlotElement).assignedNodes({ flatten: true })
          : el.shadowRoot
            ? (el.shadowRoot.childNodes ?? [])
            : el.childNodes;
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const child = children[i]!;
        if (selfHidden && child.nodeType === 3) continue;
        stack.push(child);
      }
    }
    return false;
  };
  const waitDisabled = (element: Element): boolean => {
    try {
      if (typeof element.matches === 'function' && element.matches(':disabled')) return true;
    } catch {
      // Minimal DOM mocks may not implement :disabled matching.
    }
    if ('disabled' in element && Boolean((element as HTMLButtonElement).disabled)) return true;
    let current: Element | null = element;
    while (current) {
      if (current.hasAttribute('inert') || current.getAttribute('aria-disabled') === 'true') return true;
      current = current.parentElement;
    }
    return false;
  };
  const fail = (code: string, message: string, fallback?: string): ExecutionEnvelope => ({ ok: false, error: { code, message, ...(fallback ? { fallback } : {}) } });
  const matches = (): boolean => {
    if (condition.type === 'text') {
      const present = bodyHasVisibleText(condition.text);
      return condition.absent ? !present : present;
    }
    if (condition.type === 'selector') {
      let element: Element | null;
      try {
        element = document.querySelector(condition.selector);
      } catch {
        throw { overseerWaitInvalidSelector: true };
      }
      if (condition.state === 'hidden') return element === null || !waitVisible(element);
      if (element === null) return false;
      if (condition.state === 'enabled') return waitVisible(element) && !waitDisabled(element);
      return waitVisible(element);
    }
    return false;
  };
  // Executor form: the shipped tsconfig pins ES2022, before Promise.withResolvers.
  let resolveWait!: (envelope: ExecutionEnvelope) => void;
  const promise = new Promise<ExecutionEnvelope>((resolvePromise) => {
    resolveWait = resolvePromise;
  });
  let settled = false;
  let observer: MutationObserver | undefined;
  let quietTimer: number | undefined;
  let throttleTimer: number | undefined;
  let pollTimer: number | undefined;
  let listeningAnimations = false;
  let lastCheck = 0;
  const finish = (envelope: ExecutionEnvelope): void => {
    if (settled) return;
    settled = true;
    observer?.disconnect();
    clearTimeout(quietTimer);
    clearTimeout(throttleTimer);
    clearInterval(pollTimer);
    clearTimeout(deadline);
    if (listeningAnimations && typeof document.removeEventListener === 'function') {
      document.removeEventListener('transitionend', scheduleCheck, true);
      document.removeEventListener('animationend', scheduleCheck, true);
    }
    resolveWait(envelope);
  };
  const checkCondition = (): void => {
    if (settled) return;
    lastCheck = Date.now();
    try {
      if (matches()) finish({ ok: true, value: { matched: true } });
    } catch {
      finish(fail('invalid_selector', 'The wait selector is not a valid CSS selector.'));
    }
  };
  const scheduleCheck = (): void => {
    if (settled) return;
    const elapsed = Date.now() - lastCheck;
    if (elapsed >= 25) {
      clearTimeout(throttleTimer);
      throttleTimer = undefined;
      checkCondition();
    } else if (throttleTimer === undefined) {
      throttleTimer = setTimeout(() => {
        throttleTimer = undefined;
        checkCondition();
      }, 25 - elapsed) as unknown as number;
    }
  };
  const deadline = setTimeout(() => {
    finish(fail('wait_timeout', 'The wait condition was not met before its timeout.', 'Observe the page to inspect its current state, then retry with a longer timeout_ms.'));
  }, timeoutMs);
  try {
    if (condition.type === 'dom_stable') {
      const arm = (): void => {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => finish({ ok: true, value: { matched: true, stable_ms: condition.quietMs } }), condition.quietMs) as unknown as number;
      };
      observer = new MutationObserver(arm);
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      arm();
    } else {
      const observeOptions: MutationObserverInit = condition.type === 'text'
        ? { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['style', 'class', 'hidden', 'aria-hidden'] }
        : { subtree: true, childList: true, attributes: true };
      observer = new MutationObserver(scheduleCheck);
      observer.observe(document, observeOptions);
      if (condition.type === 'selector' && (condition.state === 'visible' || condition.state === 'hidden')) {
        if (typeof document.addEventListener === 'function') {
          document.addEventListener('transitionend', scheduleCheck, true);
          document.addEventListener('animationend', scheduleCheck, true);
          listeningAnimations = true;
        }
        pollTimer = setInterval(scheduleCheck, 200) as unknown as number;
      } else if (condition.type === 'text') {
        pollTimer = setInterval(scheduleCheck, 200) as unknown as number;
      }
      checkCondition();
    }
  } catch {
    finish(fail('invalid_selector', 'The wait selector is not a valid CSS selector.'));
  }
  return promise;
}

export function stableRefForPath(path: string): string {
  let hash = 2166136261;
  for (let index = 0; index < path.length; index += 1) {
    hash ^= path.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `osr-${(hash >>> 0).toString(36)}`;
}

function decodedBase64Bytes(contentBase64: unknown): number | null {
  if (typeof contentBase64 !== 'string' || contentBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64)) return null;
  const padding = contentBase64.endsWith('==') ? 2 : contentBase64.endsWith('=') ? 1 : 0;
  if (padding > 0 && contentBase64.length < 4) return null;
  return contentBase64.length / 4 * 3 - padding;
}

function decodedUploadBytes(action: unknown): number | null {
  if (!action || typeof action !== 'object' || !('files' in action) || !Array.isArray(action.files)) return null;
  let total = 0;
  for (const file of action.files) {
    if (!file || typeof file !== 'object' || !('contentBase64' in file)) return null;
    const bytes = decodedBase64Bytes(file.contentBase64);
    if (bytes === null) return null;
    total += bytes;
  }
  return total;
}

function isSafeUploadFile(file: unknown): file is AutomationUploadFile {
  if (!file || typeof file !== 'object' || !('filename' in file) || !('mimeType' in file) || !('contentBase64' in file)) return false;
  if (typeof file.filename !== 'string' || typeof file.mimeType !== 'string' || typeof file.contentBase64 !== 'string') return false;
  const filenameBytes = new TextEncoder().encode(file.filename).byteLength;
  if (filenameBytes < 1 || filenameBytes > 255) return false;
  if (file.filename === '.' || file.filename === '..') return false;
  if (/[/\\\u0000-\u001f\u007f]/.test(file.filename)) return false;
  if (file.mimeType.length < 1 || file.mimeType.length > 128) return false;
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(file.mimeType)) return false;
  return decodedBase64Bytes(file.contentBase64) !== null;
}
export function isBoundedUpload(action: Extract<AutomationAction, { kind: 'upload' }>): boolean {
  if (!action || !Array.isArray(action.files) || action.files.length < 1 || action.files.length > 16) return false;
  let totalBytes = 0;
  for (const file of action.files) {
    if (!isSafeUploadFile(file)) return false;
    const bytes = decodedBase64Bytes(file.contentBase64);
    if (bytes === null) return false;
    totalBytes += bytes;
    if (totalBytes > MAX_UPLOAD_BYTES) return false;
  }
  return true;
}

export class AutomationError extends Error {
  constructor(readonly code: string, message: string, readonly fallback?: string) {
    super(message);
    this.name = 'AutomationError';
  }
}

/**
 * Serialized into the target tab by chrome.scripting.executeScript; it must stay
 * fully self-contained (no module-scope references). Mutation actions additionally
 * report a bounded count of DOM mutations observed during the action plus one
 * macrotask flush, so callers can tell whether the page reacted without a full
 * re-observation. The count covers only synchronous/microtask page reactions;
 * later async work is observed through observe or wait.for.
 */
async function isolatedAutomation(action: AutomationAction, dialogToken: string | null): Promise<ExecutionEnvelope> {
  const MUTATION_EVIDENCE_KINDS: Record<string, true> = {
    click: true, hover: true, fill: true, type: true, select: true, press: true, scroll: true, upload: true,
  };
  const MUTATION_EVIDENCE_CAP = 10_000;
  type LocalFailure = { overseerAutomationFailure: true; code: string; message: string; fallback?: string };
  const succeed = (value: unknown): ExecutionEnvelope => ({ ok: true, value });
  const fail = (code: string, message: string, fallback?: string): never => {
    throw { overseerAutomationFailure: true, code, message, fallback } satisfies LocalFailure;
  };
  const stableRef = (path: string): string => {
    let hash = 2166136261;
    for (let index = 0; index < path.length; index += 1) {
      hash ^= path.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return `osr-${(hash >>> 0).toString(36)}`;
  };
  type RealmWindow = Window & typeof globalThis;
  const tagOf = (element: Element): string => element.tagName.toLowerCase();
  const elementWindow = (element: Element): RealmWindow => (element.ownerDocument.defaultView ?? window) as RealmWindow;
  const isHtmlElement = (element: Element): element is HTMLElement => {
    const view = elementWindow(element);
    return element instanceof view.HTMLElement;
  };
  const isShadowRoot = (root: Node): root is ShadowRoot => root.nodeType === Node.DOCUMENT_FRAGMENT_NODE && 'host' in root;
  const collapseWs = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();
  // Per-document isolated-world ref cache stored on globalThis under a
  // non-enumerable symbol for O(1) Shadow DOM & iframe ref resolution.
  const getRefCache = (): Map<string, WeakRef<HTMLElement>> | null => {
    if (typeof WeakRef !== 'function' || typeof WeakMap !== 'function') return null;
    const key = Symbol.for('overseer.refCache.v1');
    const host = globalThis as unknown as Record<symbol, WeakMap<Document, Map<string, WeakRef<HTMLElement>>> | undefined>;
    let byDoc = host[key];
    if (!byDoc) {
      byDoc = new WeakMap<Document, Map<string, WeakRef<HTMLElement>>>();
      try {
        Object.defineProperty(host, key, { value: byDoc, enumerable: false, configurable: true });
      } catch {
        return null;
      }
    }
    let cache = byDoc.get(document);
    if (!cache) {
      cache = new Map<string, WeakRef<HTMLElement>>();
      byDoc.set(document, cache);
    }
    return cache;
  };
  const isConnectedToTopDocument = (element: HTMLElement): boolean => {
    if (element.isConnected === false) return false;
    let currentDoc: Document | null | undefined = element.ownerDocument;
    if (currentDoc === document) return true;
    if (!currentDoc) return false;
    let depth = 0;
    while (currentDoc && currentDoc !== document) {
      if (++depth > 32) return false;
      let frameEl: Element | null = null;
      try {
        frameEl = currentDoc.defaultView?.frameElement ?? null;
      } catch {
        return false;
      }
      if (!frameEl || !frameEl.isConnected) return false;
      currentDoc = frameEl.ownerDocument;
    }
    return currentDoc === document;
  };
  const refCache = getRefCache();
  const cacheRef = (ref: string, element: HTMLElement): void => {
    if (!refCache) return;
    if (refCache.size > 4_000) {
      for (const [key, weak] of refCache) {
        const target = weak.deref();
        if (!target || !isConnectedToTopDocument(target)) refCache.delete(key);
      }
      if (refCache.size > 4_000) refCache.clear();
    }
    refCache.set(ref, new WeakRef(element));
  };
  function composedAncestor(element: Element): Element | null {
    if (element.parentElement) return element.parentElement;
    const root = element.getRootNode();
    if (isShadowRoot(root)) return root.host;
    try {
      return element.ownerDocument.defaultView?.frameElement ?? null;
    } catch {
      return null;
    }
  }
  // Ancestor-level visibility verdicts are memoized per synchronous pass.
  // Only ancestor-blocking states (display:none, content-visibility:hidden,
  // opacity:0, non-HTML, zero-size iframe) are cached here — never
  // visibility:hidden/collapse, because a descendant can override with
  // visibility:visible.
  const ancestorVisibleCache = new WeakMap<Element, boolean>();
  const visible = (element: Element): element is HTMLElement => {
    if (ancestorVisibleCache.get(element) === false) return false;
    if (!isHtmlElement(element)) {
      ancestorVisibleCache.set(element, false);
      return false;
    }
    const style = elementWindow(element).getComputedStyle(element);
    if (style.display === 'none' || style.contentVisibility === 'hidden' || Number(style.opacity) === 0) {
      ancestorVisibleCache.set(element, false);
      return false;
    }
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      if (tagOf(element) === 'iframe') ancestorVisibleCache.set(element, false);
      return false;
    }
    if (ancestorVisibleCache.get(element) === true) return true;
    let verdict = true;
    const path: Element[] = [];
    let ancestor = composedAncestor(element);
    while (ancestor) {
      const cachedAncestor = ancestorVisibleCache.get(ancestor);
      if (cachedAncestor !== undefined) {
        verdict = cachedAncestor;
        break;
      }
      path.push(ancestor);
      if (!isHtmlElement(ancestor)) {
        verdict = false;
        break;
      }
      const ancestorStyle = elementWindow(ancestor).getComputedStyle(ancestor);
      if (ancestorStyle.display === 'none' || ancestorStyle.contentVisibility === 'hidden' || Number(ancestorStyle.opacity) === 0) {
        verdict = false;
        break;
      }
      if (tagOf(ancestor) === 'iframe') {
        const ancestorRect = ancestor.getBoundingClientRect();
        if (ancestorRect.width <= 0 || ancestorRect.height <= 0) {
          verdict = false;
          break;
        }
      }
      ancestor = composedAncestor(ancestor);
    }
    for (const item of path) ancestorVisibleCache.set(item, verdict);
    ancestorVisibleCache.set(element, verdict);
    return verdict;
  };
  const allElements = (): HTMLElement[] => {
    const nodes: HTMLElement[] = [];
    const visit = (root: Document | ShadowRoot): void => {
      const descendants = root.querySelectorAll('*');
      for (let index = 0; index < descendants.length; index += 1) {
        const element = descendants[index]!;
        if (!isHtmlElement(element)) continue;
        nodes.push(element);
        if (element.shadowRoot) visit(element.shadowRoot);
        if (tagOf(element) === 'iframe' && visible(element)) {
          try {
            const frameDocument = (element as HTMLIFrameElement).contentDocument;
            if (frameDocument) visit(frameDocument);
          } catch {
            // Cross-origin frames are intentionally opaque.
          }
        }
      }
    };
    visit(document);
    return nodes;
  };
  const pathFor = (element: Element): string => {
    const parts: string[] = [];
    let current: Element | null = element;
    while (current) {
      if (current.parentElement) {
        let index = 0;
        let sibling = current.previousElementSibling;
        while (sibling) {
          index += 1;
          sibling = sibling.previousElementSibling;
        }
        parts.push(`${tagOf(current)}:${index}`);
        current = current.parentElement;
        continue;
      }
      const root = current.getRootNode();
      if (isShadowRoot(root)) {
        let index = 0;
        let sibling = current.previousElementSibling;
        while (sibling) {
          index += 1;
          sibling = sibling.previousElementSibling;
        }
        parts.push(`${tagOf(current)}:${index}`, '#shadow');
        current = root.host;
        continue;
      }
      try {
        const frameElement: Element | null = current.ownerDocument.defaultView?.frameElement ?? null;
        if (frameElement) {
          parts.push('#frame');
          current = frameElement;
          continue;
        }
      } catch {
        // Only same-origin frames are traversed, but keep the boundary defensive.
      }
      break;
    }
    return parts.reverse().join('/');
  };
  // Fast path: snapshot-stamped refs resolve through one native query per
  // document instead of walking every element. Stamped values are
  // contract-bound to `osr-[a-z0-9]+`, so the attribute selector is safe
  // without escaping. Shadow-DOM hits use the WeakRef cache above or fall
  // through to the streaming DFS scan below.
  const queryStampedRef = (ref: string): HTMLElement | null => {
    const visit = (root: Document): HTMLElement | null => {
      if (typeof root.querySelector === 'function') {
        const hit = root.querySelector(`[data-overseer-ref="${ref}"]`);
        if (hit && isHtmlElement(hit)) return hit;
      }
      if (typeof root.querySelectorAll === 'function') {
        const frames = root.querySelectorAll('iframe');
        for (let index = 0; index < frames.length; index += 1) {
          try {
            const frameDocument = (frames[index] as HTMLIFrameElement).contentDocument;
            if (!frameDocument) continue;
            const nested = visit(frameDocument);
            if (nested) return nested;
          } catch {
            // Cross-origin frames are intentionally opaque.
          }
        }
      }
      return null;
    };
    return visit(document);
  };
  const findByRef = (ref: string): HTMLElement => {
    const cached = refCache?.get(ref)?.deref();
    if (cached && isConnectedToTopDocument(cached) && cached.getAttribute('data-overseer-ref') === ref) {
      return cached;
    }
    if (refCache?.has(ref)) refCache.delete(ref);
    if (/^osr-[a-z0-9]+$/.test(ref)) {
      const stamped = queryStampedRef(ref);
      if (stamped) {
        cacheRef(ref, stamped);
        return stamped;
      }
    }
    // Streaming DFS fallback (short-circuits on stamped hit without materializing allElements).
    let pathFallback: HTMLElement | null = null;
    if (document.children && document.childElementCount > 0) {
      type FindFrame = { items: HTMLCollection; index: number; prefix: string; isDocChildren?: boolean };
      const stack: FindFrame[] = [{ items: document.children, index: 0, prefix: '', isDocChildren: true }];
      while (stack.length > 0) {
        const frame = stack[stack.length - 1]!;
        if (frame.index >= frame.items.length) {
          stack.pop();
          continue;
        }
        const idx = frame.index;
        const element = frame.items[idx]!;
        frame.index += 1;
        if (!isHtmlElement(element)) continue;
        const tag = tagOf(element);
        const elementPath = frame.isDocChildren
          ? frame.prefix
          : (frame.prefix ? `${frame.prefix}/${tag}:${idx}` : `${tag}:${idx}`);
        if (element.getAttribute('data-overseer-ref') === ref) {
          cacheRef(ref, element);
          return element;
        }
        if (pathFallback === null && stableRef(elementPath) === ref) {
          pathFallback = element;
        }
        if (element.childElementCount > 0) {
          stack.push({ items: element.children, index: 0, prefix: elementPath });
        }
        if (tag === 'iframe' && visible(element)) {
          try {
            const frameDocument = (element as HTMLIFrameElement).contentDocument;
            if (frameDocument && frameDocument.childElementCount > 0) {
              stack.push({
                items: frameDocument.children,
                index: 0,
                prefix: elementPath ? `${elementPath}/#frame` : '#frame',
                isDocChildren: true,
              });
            }
          } catch {
            // Cross-origin frames are intentionally opaque.
          }
        }
        if (element.shadowRoot && element.shadowRoot.childElementCount > 0) {
          stack.push({
            items: element.shadowRoot.children,
            index: 0,
            prefix: elementPath ? `${elementPath}/#shadow` : '#shadow',
          });
        }
      }
    } else if (typeof document.querySelectorAll === 'function') {
      const elements = allElements();
      for (const element of elements) {
        if (element.getAttribute('data-overseer-ref') === ref) {
          cacheRef(ref, element);
          return element;
        }
        if (pathFallback === null && stableRef(pathFor(element)) === ref) {
          pathFallback = element;
        }
      }
    }
    if (pathFallback) {
      pathFallback.setAttribute('data-overseer-ref', ref);
      cacheRef(ref, pathFallback);
      return pathFallback;
    }
    return fail('stale_ref', 'The element reference is no longer present in the target document.', 'Observe the page again and retry with a current ref.');
  };
  const isElementDisabled = (element: HTMLElement): boolean => {
    try {
      if (typeof element.matches === 'function' && element.matches(':disabled')) return true;
    } catch {
      // Minimal DOM mocks may not implement :disabled matching.
    }
    if ('disabled' in element && Boolean((element as HTMLButtonElement).disabled)) return true;
    return element.getAttribute('aria-disabled') === 'true';
  };
  const disabledOrInert = (element: HTMLElement): boolean => {
    if (isElementDisabled(element)) return true;
    let current: Element | null = composedAncestor(element);
    while (current) {
      if (current.hasAttribute('inert') || current.getAttribute('aria-disabled') === 'true') return true;
      current = composedAncestor(current);
    }
    if (element.hasAttribute('inert')) return true;
    return false;
  };
  const requireInteractable = (element: HTMLElement): void => {
    if (!visible(element)) fail('element_not_interactable', 'The target element is hidden or has no rendered bounds.', 'Observe the page after it becomes visible.');
    if (disabledOrInert(element)) fail('element_disabled', 'The target element is disabled or inert.');
  };
  const scrollIntoTopViewport = (element: HTMLElement): void => {
    if (typeof element.scrollIntoView === 'function') {
      element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' });
    }
    let currentDocument = element.ownerDocument;
    while (currentDocument.defaultView?.frameElement) {
      const frame = currentDocument.defaultView.frameElement as HTMLElement;
      if (typeof frame.scrollIntoView === 'function') {
        frame.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' });
      }
      currentDocument = frame.ownerDocument;
    }
  };
  const topViewportRect = (element: HTMLElement): RectResult => {
    const rect = element.getBoundingClientRect();
    let left = rect.left ?? 0;
    let top = rect.top ?? 0;
    let width = rect.width;
    let height = rect.height;
    let currentDocument = element.ownerDocument;
    while (currentDocument.defaultView?.frameElement) {
      const frame = currentDocument.defaultView.frameElement as HTMLElement;
      const frameRect = frame.getBoundingClientRect();
      const scaleX = frame.offsetWidth > 0 ? frameRect.width / frame.offsetWidth : 1;
      const scaleY = frame.offsetHeight > 0 ? frameRect.height / frame.offsetHeight : 1;
      left = (frameRect.left ?? 0) + (frame.clientLeft ?? 0) * scaleX + left * scaleX;
      top = (frameRect.top ?? 0) + (frame.clientTop ?? 0) * scaleY + top * scaleY;
      width *= scaleX;
      height *= scaleY;
      currentDocument = frame.ownerDocument;
    }
    return { left, top, width, height };
  };
  const accessibleName = (element: HTMLElement, tag: string): string | undefined => {
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) {
      const root = element.getRootNode() as Document | ShadowRoot;
      if (root && typeof root.getElementById === 'function') {
        const parts: string[] = [];
        for (const id of labelledBy.trim().split(/\s+/)) {
          if (!id) continue;
          const target = root.getElementById(id);
          const piece = collapseWs(target?.textContent);
          if (piece) parts.push(piece);
        }
        if (parts.length > 0) return parts.join(' ');
      }
    }
    const ariaLabel = collapseWs(element.getAttribute('aria-label'));
    if (ariaLabel) return ariaLabel;
    const labels = (element as HTMLInputElement).labels;
    if (labels && labels.length > 0) {
      const parts: string[] = [];
      for (let i = 0; i < labels.length; i += 1) {
        const piece = collapseWs(labels[i]?.textContent);
        if (piece) parts.push(piece);
      }
      if (parts.length > 0) return parts.join(' ');
    }
    const placeholder = collapseWs(element.getAttribute('placeholder'));
    if (placeholder) return placeholder;
    const alt = collapseWs(element.getAttribute('alt'));
    if (alt) return alt;
    const title = collapseWs(element.getAttribute('title'));
    if (title) return title;
    if (tag === 'input') {
      const input = element as HTMLInputElement;
      if (input.type === 'submit' || input.type === 'button' || input.type === 'reset') {
        const val = collapseWs(input.value);
        if (val) return val;
      }
    }
    const nameAttr = collapseWs(element.getAttribute('name'));
    if (nameAttr) return nameAttr;
    return undefined;
  };
  const directTextOf = (element: HTMLElement): string => {
    const childNodes = element.childNodes;
    if (!childNodes || childNodes.length === 0) return '';
    let out = '';
    let sawElementSinceText = false;
    for (let i = 0; i < childNodes.length; i += 1) {
      const child = childNodes[i]!;
      if (child.nodeType === 3 && child.nodeValue) {
        if (sawElementSinceText && out) out += ' ';
        out += child.nodeValue;
        sawElementSinceText = false;
      } else if (child.nodeType === 1) {
        sawElementSinceText = true;
      }
    }
    return out.replace(/\s+/g, ' ').trim();
  };
  const deepActiveElement = (): HTMLElement => {
    let active: Element | null = document.activeElement;
    while (active) {
      if (isHtmlElement(active) && active.shadowRoot?.activeElement) {
        active = active.shadowRoot.activeElement;
        continue;
      }
      if (tagOf(active) === 'iframe') {
        try {
          const frameActive = (active as HTMLIFrameElement).contentDocument?.activeElement;
          if (frameActive) {
            active = frameActive;
            continue;
          }
        } catch {
          // Cross-origin active frames remain represented by their frame element.
        }
      }
      break;
    }
    return active && isHtmlElement(active) ? active : document.body;
  };
  const focusNext = (current: HTMLElement, reverse = false): void => {
    const focusableTags = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary']);
    const candidates = allElements().filter((candidate) => (
      focusableTags.has(tagOf(candidate)) || candidate.hasAttribute('tabindex')
    )).filter((candidate) => visible(candidate) && candidate.tabIndex >= 0 && !disabledOrInert(candidate));
    if (candidates.length === 0) return;
    const currentIndex = candidates.indexOf(current);
    const nextIndex = reverse ? (currentIndex <= 0 ? candidates.length - 1 : currentIndex - 1) : (currentIndex + 1) % candidates.length;
    candidates[nextIndex]?.focus();
  };
  const setTextValue = (element: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
    const view = elementWindow(element);
    const prototype = tagOf(element) === 'input' ? view.HTMLInputElement.prototype : view.HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
    if (!setter) {
      throw { overseerAutomationFailure: true, code: 'element_not_editable', message: 'The target text value setter is unavailable.' } satisfies LocalFailure;
    }
    setter.call(element, value);
  };
  const insertContentEditableText = (element: HTMLElement, data: string, replaceAll: boolean): boolean => {
    const ownerDocument = element.ownerDocument;
    const selection = ownerDocument.getSelection();
    if (!selection) return false;
    const range = ownerDocument.createRange();
    const currentRange = selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    if (replaceAll) {
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);
    } else if (!currentRange || !element.contains(currentRange.commonAncestorContainer)) {
      range.selectNodeContents(element);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    // Rich-text editors (Draft.js on X, Lexical, ProseMirror, Slate) keep their
    // own model of the text. Programmatic execCommand('insertText') reaches them
    // twice (their beforeinput handler plus the native DOM edit), which doubled
    // every value on X. They all accept a paste: announce the new selection the
    // way a real pointer does, then offer the text as a paste. An editor that
    // consumes it calls preventDefault; anything else falls back to insertText.
    const view = (ownerDocument.defaultView ?? window) as Window & typeof globalThis;
    try {
      element.dispatchEvent(new view.MouseEvent('mouseup', { bubbles: true }));
      element.dispatchEvent(new view.KeyboardEvent('keyup', { bubbles: true, key: 'Shift' }));
      ownerDocument.dispatchEvent(new view.Event('selectionchange'));
      if (typeof view.DataTransfer === 'function' && typeof view.ClipboardEvent === 'function') {
        const transfer = new view.DataTransfer();
        transfer.setData('text/plain', data);
        const paste = new view.ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
        if (!element.dispatchEvent(paste)) return true;
      }
    } catch {
      // Fall through to the native insertion path below.
    }
    if (typeof ownerDocument.execCommand !== 'function') return false;
    try {
      return ownerDocument.execCommand('insertText', false, data);
    } catch {
      return false;
    }
  };
  const signalDialogCleanup = (): void => {
    if (dialogToken === null) return;
    const visit = (targetDocument: Document): void => {
      const view = (targetDocument.defaultView ?? window) as RealmWindow;
      targetDocument.dispatchEvent(new view.Event(dialogToken));
      for (const frame of Array.from(targetDocument.querySelectorAll('iframe'))) {
        try {
          if (frame.contentDocument) visit(frame.contentDocument);
        } catch {
          // Cross-origin child documents remain opaque.
        }
      }
    };
    visit(document);
  };
  // Dialogs captured by the MAIN-world guard arrive through the shared DOM
  // attribute written by the guard's release handler; reading it here after
  // the cleanup signal avoids a separate cross-world collection call.
  const collectFlushedDialogs = (): CapturedDialog[] => {
    if (dialogToken === null) return [];
    try {
      const holder = document.documentElement;
      if (!holder) return [];
      const raw = holder.getAttribute('data-overseer-dialogs');
      if (raw === null) return [];
      holder.removeAttribute('data-overseer-dialogs');
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.slice(0, 16) as CapturedDialog[];
    } catch {
      return [];
    }
  };
  const withFlushedDialogs = (result: ExecutionEnvelope): ExecutionEnvelope => {
    const flushed = collectFlushedDialogs();
    if (flushed.length > 0 && result.ok && result.value && typeof result.value === 'object' && !Array.isArray(result.value)) {
      return { ok: true, value: { ...(result.value as Record<string, unknown>), dialogs: flushed } };
    }
    return result;
  };
  const execute = (): ExecutionEnvelope => {
    try {
      if (action.kind === 'snapshot' || action.kind === 'observe') {
        const maxNodes = Math.min(Math.max(action.maxNodes ?? 200, 1), 500);
        const actionableTags = new Set(['button', 'input', 'select', 'textarea', 'summary']);
        const actionableRoles = new Set(['button', 'checkbox', 'combobox', 'link', 'menuitem', 'option', 'radio', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'textbox']);
        const semanticTags = new Set(['address', 'article', 'aside', 'details', 'figcaption', 'figure', 'footer', 'form', 'header', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'main', 'nav', 'section', 'table']);
        const fullTextTags = new Set(['a', 'button', 'summary', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'label', 'option']);
        const implicitRoles: Record<string, string> = {
          button: 'button',
          textarea: 'textbox',
          nav: 'navigation',
          main: 'main',
          header: 'banner',
          footer: 'contentinfo',
          aside: 'complementary',
          form: 'form',
          ul: 'list',
          ol: 'list',
          li: 'listitem',
          img: 'img',
        };
        type SnapshotCandidate = { element: HTMLElement; path: string; priority: 0 | 1 | 2; tag: string; role?: string; name?: string; href?: string };
        // Priority has only three values; buckets preserve DOM order without sorting every visible node.
        const buckets: [SnapshotCandidate[], SnapshotCandidate[], SnapshotCandidate[]] = [[], [], []];
        // Depth-first walk in document order carrying `path` in O(1) on each
        // stack frame. Subtrees under display:none, content-visibility:hidden,
        // or opacity:0 are pruned immediately; visibility:hidden/collapse skips
        // emitting the element itself while still descending so CSS
        // visibility:visible overrides on descendants remain discoverable.
        type WalkFrame = { items: HTMLCollection; index: number; prefix: string; isDocChildren?: boolean };
        const stack: WalkFrame[] = [];
        if (document.childElementCount > 0) stack.push({ items: document.children, index: 0, prefix: '', isDocChildren: true });
        while (stack.length > 0) {
          if (buckets[0].length >= maxNodes) break;
          const frame = stack[stack.length - 1]!;
          if (frame.index >= frame.items.length) {
            stack.pop();
            continue;
          }
          const idx = frame.index;
          const element = frame.items[idx]!;
          frame.index += 1;
          if (!isHtmlElement(element)) continue;
          const style = elementWindow(element).getComputedStyle(element);
          if (style.display === 'none' || style.contentVisibility === 'hidden' || Number(style.opacity) === 0) continue;
          const tag = tagOf(element);
          const elementPath = frame.isDocChildren
            ? frame.prefix
            : (frame.prefix ? `${frame.prefix}/${tag}:${idx}` : `${tag}:${idx}`);
          const rect = element.getBoundingClientRect();
          const rendered = rect.width > 0 && rect.height > 0;
          const selfVisible = rendered && style.visibility !== 'hidden' && style.visibility !== 'collapse';
          if (selfVisible && tag !== 'html' && tag !== 'body') {
            const role = element.getAttribute('role') ?? undefined;
            const href = tag === 'a' ? (element as HTMLAnchorElement).href : undefined;
            const isActionable = actionableTags.has(tag) || (tag === 'a' && Boolean(href)) ||
              (role !== undefined && actionableRoles.has(role.toLowerCase()));
            const p01Full = buckets[0].length + buckets[1].length >= maxNodes;
            if (isActionable) {
              const name = accessibleName(element, tag);
              buckets[0].push({ element, path: elementPath, priority: 0, tag, ...(role ? { role } : {}), ...(name ? { name } : {}), ...(href ? { href } : {}) });
              if (buckets[0].length >= maxNodes) break;
            } else if (!p01Full) {
              const name = accessibleName(element, tag);
              const priority: 1 | 2 = (role || name || semanticTags.has(tag)) ? 1 : 2;
              if (priority === 1 || buckets[0].length + buckets[1].length + buckets[2].length < maxNodes) {
                buckets[priority].push({ element, path: elementPath, priority, tag, ...(role ? { role } : {}), ...(name ? { name } : {}), ...(href ? { href } : {}) });
              }
            }
          }
          // Light children are pushed first so shadow and frame contents
          // (stack is LIFO) are visited at the host's document position.
          if (element.childElementCount > 0) {
            stack.push({ items: element.children, index: 0, prefix: elementPath });
          }
          if (tag === 'iframe' && rendered) {
            try {
              const frameDocument = (element as HTMLIFrameElement).contentDocument;
              if (frameDocument && frameDocument.childElementCount > 0) {
                stack.push({
                  items: frameDocument.children,
                  index: 0,
                  prefix: elementPath ? `${elementPath}/#frame` : '#frame',
                  isDocChildren: true,
                });
              }
            } catch {
              // Cross-origin frames are intentionally opaque.
            }
          }
          if (element.shadowRoot && element.shadowRoot.childElementCount > 0) {
            stack.push({
              items: element.shadowRoot.children,
              index: 0,
              prefix: elementPath ? `${elementPath}/#shadow` : '#shadow',
            });
          }
        }
        const ordered: SnapshotCandidate[] = [];
        for (const bucket of buckets) {
          for (const candidate of bucket) {
            if (ordered.length >= maxNodes) break;
            ordered.push(candidate);
          }
          if (ordered.length >= maxNodes) break;
        }
        // Pass 1 (pure reads — zero DOM writes so innerText never triggers interleaved reflows):
        // Reserve unique existing stamped refs first so DOM prepends keep stable refs intact.
        const reservedOwner = new Map<string, HTMLElement>();
        for (const candidate of ordered) {
          const existing = candidate.element.getAttribute('data-overseer-ref');
          if (existing && /^osr-[a-z0-9]+$/.test(existing) && !reservedOwner.has(existing)) {
            reservedOwner.set(existing, candidate.element);
          }
        }
        const usedRefs = new Set<string>(reservedOwner.keys());
        const toStamp: Array<[HTMLElement, string]> = [];
        const resolvedRefs: Array<[HTMLElement, string]> = [];
        const nodes: SnapshotNode[] = ordered.map((candidate) => {
          const existing = candidate.element.getAttribute('data-overseer-ref');
          let ref: string;
          if (existing && reservedOwner.get(existing) === candidate.element) {
            ref = existing;
          } else {
            ref = stableRef(candidate.path);
            let suffix = 1;
            while (usedRefs.has(ref)) {
              ref = stableRef(`${candidate.path}#${suffix}`);
              suffix += 1;
            }
            usedRefs.add(ref);
            toStamp.push([candidate.element, ref]);
          }
          resolvedRefs.push([candidate.element, ref]);
          const useDirectText = candidate.priority !== 0 && candidate.element.childElementCount > 0 && !fullTextTags.has(candidate.tag);
          const isLeaf = candidate.element.childElementCount === 0 && !candidate.element.shadowRoot;
          const rawText = useDirectText
            ? directTextOf(candidate.element)
            : isLeaf
              ? collapseWs(candidate.element.textContent)
              : collapseWs(candidate.element.innerText);
          const name = candidate.name ? candidate.name.slice(0, 300) : undefined;
          const text = rawText ? rawText.slice(0, 500) : undefined;
          const emitText = text && text !== name ? text : undefined;
          const implicitRole = candidate.tag === 'a'
            ? (candidate.href || candidate.element.hasAttribute('href') ? 'link' : undefined)
            : implicitRoles[candidate.tag];
          const emitRole = candidate.role && candidate.role.trim().toLowerCase() !== implicitRole ? candidate.role : undefined;
          const disabled = isElementDisabled(candidate.element);
          return {
            ref,
            tag: candidate.tag,
            ...(emitRole ? { role: emitRole } : {}),
            ...(name ? { name } : {}),
            ...(emitText ? { text: emitText } : {}),
            ...(disabled ? { disabled: true } : {}),
            ...(candidate.href ? { href: candidate.href.slice(0, 1_000) } : {}),
          } satisfies SnapshotNode;
        });
        // Pass 2 (pure writes): stamp new/disambiguated refs & populate O(1) cache.
        for (let i = 0; i < toStamp.length; i += 1) {
          const [element, ref] = toStamp[i]!;
          element.setAttribute('data-overseer-ref', ref);
        }
        for (let i = 0; i < resolvedRefs.length; i += 1) {
          const [element, ref] = resolvedRefs[i]!;
          cacheRef(ref, element);
        }
        return succeed(nodes);
      }
      if (action.kind === 'element_rect') {
        const element = findByRef(action.ref);
        requireInteractable(element);
        scrollIntoTopViewport(element);
        const rect = topViewportRect(element);
        const intersectsViewport = rect.left + rect.width > 0 && rect.top + rect.height > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight;
        if (!intersectsViewport || rect.width <= 0 || rect.height <= 0) {
          return fail('element_outside_viewport', 'The target element remains outside the top-level viewport.');
        }
        return succeed(rect);
      }
      if (action.kind === 'viewport') {
        return succeed({ width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio || 1 });
      }
      if (action.kind === 'click') {
        const element = findByRef(action.ref);
        requireInteractable(element);
        if (typeof window.innerWidth === 'number' && typeof window.innerHeight === 'number') {
          const initialRect = topViewportRect(element);
          const inViewport = initialRect.left + initialRect.width > 0 && initialRect.top + initialRect.height > 0 &&
            initialRect.left < window.innerWidth && initialRect.top < window.innerHeight;
          if (!inViewport) scrollIntoTopViewport(element);
        }
        const rect = element.getBoundingClientRect();
        const view = elementWindow(element);
        const clientX = (rect.left ?? 0) + rect.width / 2;
        const clientY = (rect.top ?? 0) + rect.height / 2;
        const downInit = { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX, clientY };
        const upInit = { bubbles: true, cancelable: true, button: 0, buttons: 0, clientX, clientY };
        const pointerProps = { pointerId: 1, pointerType: 'mouse', isPrimary: true };
        if (typeof view.PointerEvent === 'function') {
          element.dispatchEvent(new view.PointerEvent('pointerdown', { ...downInit, ...pointerProps }));
        }
        let mousedownAllowed = true;
        if (typeof view.MouseEvent === 'function') {
          mousedownAllowed = element.dispatchEvent(new view.MouseEvent('mousedown', downInit));
        }
        if (mousedownAllowed) {
          element.focus();
        }
        if (typeof view.PointerEvent === 'function') {
          element.dispatchEvent(new view.PointerEvent('pointerup', { ...upInit, ...pointerProps }));
        }
        if (typeof view.MouseEvent === 'function') {
          element.dispatchEvent(new view.MouseEvent('mouseup', upInit));
        }
        element.click();
        return succeed({ changed: true });
      }
      if (action.kind === 'hover') {
        const element = findByRef(action.ref);
        requireInteractable(element);
        const rect = element.getBoundingClientRect();
        const view = elementWindow(element);
        const clientX = (rect.left ?? 0) + rect.width / 2;
        const clientY = (rect.top ?? 0) + rect.height / 2;
        const bubblingInit = { bubbles: true, cancelable: true, clientX, clientY };
        const nonBubblingInit = { bubbles: false, cancelable: false, clientX, clientY };
        const pointerProps = { pointerId: 1, pointerType: 'mouse', isPrimary: true };
        if (typeof view.PointerEvent === 'function') {
          element.dispatchEvent(new view.PointerEvent('pointerover', { ...bubblingInit, ...pointerProps }));
          element.dispatchEvent(new view.PointerEvent('pointerenter', { ...nonBubblingInit, ...pointerProps }));
        }
        if (typeof view.MouseEvent === 'function') {
          element.dispatchEvent(new view.MouseEvent('mouseover', bubblingInit));
          element.dispatchEvent(new view.MouseEvent('mouseenter', nonBubblingInit));
        }
        if (typeof view.PointerEvent === 'function') {
          element.dispatchEvent(new view.PointerEvent('pointermove', { ...bubblingInit, ...pointerProps }));
        }
        if (typeof view.MouseEvent === 'function') {
          element.dispatchEvent(new view.MouseEvent('mousemove', bubblingInit));
        }
        return succeed({ changed: true });
      }
      if (action.kind === 'fill' || action.kind === 'type') {
        const element = findByRef(action.ref);
        requireInteractable(element);
        const tag = tagOf(element);
        const input = tag === 'input' ? element as HTMLInputElement : undefined;
        const textarea = tag === 'textarea' ? element as HTMLTextAreaElement : undefined;
        if (!input && !textarea && !element.isContentEditable) {
          return fail('element_not_editable', 'The target element does not accept text.');
        }
        if ((input || textarea)?.readOnly) return fail('element_readonly', 'The target text control is read-only.');
        if (input && ['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(input.type)) {
          return fail('element_not_editable', 'The target input type does not accept text.');
        }
        element.focus();
        const data = action.kind === 'fill' ? action.value : action.text;
        let usedNativeInsertion = false;
        if (input || textarea) {
          const textControl = (input ?? textarea) as HTMLInputElement | HTMLTextAreaElement;
          const nextValue = action.kind === 'fill' ? action.value : `${textControl.value}${action.text}`;
          setTextValue(textControl, nextValue);
        } else {
          usedNativeInsertion = insertContentEditableText(element, data, action.kind === 'fill');
          if (!usedNativeInsertion) element.textContent = action.kind === 'fill' ? action.value : `${element.textContent ?? ''}${action.text}`;
        }
        const view = elementWindow(element);
        if (!usedNativeInsertion) element.dispatchEvent(new view.InputEvent('input', { bubbles: true, inputType: 'insertText', data }));
        element.dispatchEvent(new view.Event('change', { bubbles: true }));
        return succeed({ changed: true });
      }
      if (action.kind === 'select') {
        const element = findByRef(action.ref);
        requireInteractable(element);
        if (tagOf(element) !== 'select') return fail('invalid_target', 'The target element is not a select control.');
        const select = element as HTMLSelectElement;
        const optionDisabled = (candidate: HTMLOptionElement): boolean => {
          if (candidate.disabled) return true;
          try {
            if (typeof candidate.matches === 'function' && candidate.matches(':disabled')) return true;
          } catch {
            // Minimal DOM mocks may not implement :disabled matching.
          }
          return false;
        };
        const option = Array.from(select.options).find((candidate) => candidate.value === action.value && !optionDisabled(candidate));
        if (!option) return fail('invalid_select_option', 'The requested select option is unavailable or disabled.');
        const view = elementWindow(element);
        const selectSetter = view.HTMLSelectElement?.prototype
          ? Object.getOwnPropertyDescriptor(view.HTMLSelectElement.prototype, 'value')?.set
          : undefined;
        if (selectSetter) selectSetter.call(select, option.value);
        else select.value = option.value;
        select.dispatchEvent(new view.Event('input', { bubbles: true }));
        select.dispatchEvent(new view.Event('change', { bubbles: true }));
        return succeed({ changed: true });
      }
      if (action.kind === 'press') {
        const element = action.ref ? findByRef(action.ref) : deepActiveElement();
        if (action.ref || (element !== element.ownerDocument.body && element !== element.ownerDocument.documentElement)) requireInteractable(element);
        element.focus();
        const view = elementWindow(element);
        // Older controls (including Closure-based search inputs) still use keyCode.
        // Preserve synthetic input and cancellation; do not spoof isTrusted.
        // "Shift+Tab", "Control+a": modifier names before the final key. A trailing "+" is the plus key itself.
        const parts = action.key.length > 1 && action.key.endsWith('+') ? [...action.key.slice(0, -1).split('+').filter(Boolean), '+'] : action.key.split('+');
        const chordKey = parts[parts.length - 1] || action.key;
        const modifiers = parts.slice(0, -1).map((name) => name.toLowerCase());
        if (modifiers.some((name) => !['shift', 'control', 'ctrl', 'alt', 'meta', 'cmd'].includes(name))) {
          fail('invalid_key', `Unknown modifier in "${action.key}". Use Shift, Control, Alt or Meta before the key.`);
        }
        const shift = modifiers.includes('shift');
        const init = {
          key: chordKey,
          code: action.code ?? chordKey,
          ...(chordKey === 'Enter' ? { keyCode: 13 } : {}),
          shiftKey: shift,
          ctrlKey: modifiers.includes('control') || modifiers.includes('ctrl'),
          altKey: modifiers.includes('alt'),
          metaKey: modifiers.includes('meta') || modifiers.includes('cmd'),
          bubbles: true,
          cancelable: true,
        };
        const allowed = element.dispatchEvent(new view.KeyboardEvent('keydown', init));
        if (allowed) {
          const tag = tagOf(element);
          if (chordKey === 'Enter') {
            if (tag === 'a' && element.hasAttribute('href')) {
              element.click();
            } else if (tag !== 'textarea') {
              const form = element.closest('form') as HTMLFormElement | null;
              if (form) form.requestSubmit();
              else if (tag === 'button' || element.getAttribute('role') === 'button') element.click();
            }
          } else if (chordKey === ' ' || chordKey === 'Spacebar') {
            if (tag === 'button' || element.getAttribute('role') === 'button') element.click();
          } else if (chordKey === 'Tab') {
            focusNext(element, shift);
          } else if ((chordKey === 'Backspace' || chordKey === 'Delete') && (tag === 'input' || tag === 'textarea')) {
            const textControl = element as HTMLInputElement | HTMLTextAreaElement;
            const start = textControl.selectionStart ?? textControl.value.length;
            const end = textControl.selectionEnd ?? start;
            const from = chordKey === 'Backspace' && start === end ? Math.max(0, start - 1) : start;
            const to = chordKey === 'Delete' && start === end ? Math.min(textControl.value.length, end + 1) : end;
            setTextValue(textControl, `${textControl.value.slice(0, from)}${textControl.value.slice(to)}`);
            try {
              textControl.setSelectionRange(from, from);
            } catch {
              // Input types such as email and number do not support setSelectionRange.
            }
            textControl.dispatchEvent(new view.InputEvent('input', {
              bubbles: true,
              inputType: chordKey === 'Delete' ? 'deleteContentForward' : 'deleteContentBackward',
            }));
          }
        }
        element.dispatchEvent(new view.KeyboardEvent('keyup', init));
        return succeed({ changed: true });
      }
      if (action.kind === 'scroll') {
        const target = action.ref ? findByRef(action.ref) : document.scrollingElement ?? document.documentElement;
        if (action.ref) requireInteractable(target as HTMLElement);
        if (action.ref && action.x === undefined && action.y === undefined) target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' });
        else if (action.ref) target.scrollBy({ left: action.x ?? 0, top: action.y ?? 0, behavior: 'auto' });
        else window.scrollBy({ left: action.x ?? 0, top: action.y ?? 0, behavior: 'auto' });
        return succeed({ changed: true });
      }
      if (action.kind === 'upload') {
        const input = findByRef(action.ref);
        if (disabledOrInert(input)) fail('element_disabled', 'The target element is disabled or inert.');
        if (tagOf(input) !== 'input' || (input as HTMLInputElement).type !== 'file') {
          return fail('invalid_upload_target', 'The target element is not a file input.');
        }
        const view = elementWindow(input);
        const files = action.files.map((file) => {
          const binary = view.atob(file.contentBase64);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
          return new view.File([bytes], file.filename, { type: file.mimeType });
        });
        const transfer = new view.DataTransfer();
        for (const file of files) transfer.items.add(file);
        (input as HTMLInputElement).files = transfer.files;
        input.dispatchEvent(new view.Event('input', { bubbles: true }));
        input.dispatchEvent(new view.Event('change', { bubbles: true }));
        return succeed({ uploaded: true, count: files.length });
      }
      return fail('unsupported_action', 'The requested browser automation action is unsupported.');
    } catch (error) {
      if (error && typeof error === 'object' && 'overseerAutomationFailure' in error && error.overseerAutomationFailure === true) {
        const failure = error as LocalFailure;
        return { ok: false, error: { code: failure.code, message: failure.message, ...(failure.fallback ? { fallback: failure.fallback } : {}) } };
      }
      return { ok: false, error: { code: 'automation_failed', message: 'Browser automation failed in the target tab.' } };
    } finally {
      signalDialogCleanup();
    }
  };
  if (!MUTATION_EVIDENCE_KINDS[action.kind]) return withFlushedDialogs(execute());
  let mutations = 0;
  const observer = new MutationObserver((records) => {
    mutations += records.length;
    if (mutations > MUTATION_EVIDENCE_CAP) observer.disconnect();
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  try {
    const result = execute();
    // Flush one unthrottled macrotask so microtask-batched framework reactions
    // are counted without hitting Chrome's 1000ms background timer clamp.
    await new Promise<void>((resolve) => {
      if (typeof MessageChannel === 'function') {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          channel.port1.close();
          channel.port2.close();
          resolve();
        };
        channel.port2.postMessage(null);
      } else {
        setTimeout(resolve, 0);
      }
    });
    if (result.ok && result.value && typeof result.value === 'object' && !Array.isArray(result.value)) {
      return withFlushedDialogs({ ok: true, value: { ...(result.value as Record<string, unknown>), dom_mutations: Math.min(mutations, MUTATION_EVIDENCE_CAP) } });
    }
    return withFlushedDialogs(result);
  } finally {
    observer.disconnect();
  }
}

export function installDialogGuards(token: string): boolean {
  type DialogName = 'alert' | 'confirm' | 'prompt';
  type DialogState = {
    dialogs: CapturedDialog[];
    cleanup: () => void;
  };
  let attempted = 0;
  let installed = 0;
  const visit = (target: Window): void => {
    try {
      const host = target as Window & Record<string, unknown>;
      if (host[token] === undefined) {
        attempted += 1;
        const dialogs: CapturedDialog[] = [];
        const append = (dialog: CapturedDialog): void => {
          if (dialogs.length < 16) dialogs.push(dialog);
        };
        const alertGuard = (message?: unknown): void => append({
          type: 'alert',
          message: String(message ?? '').slice(0, 1_000),
          response: true,
        });
        const confirmGuard = (message?: string): boolean => {
          append({ type: 'confirm', message: String(message ?? '').slice(0, 1_000), response: false });
          return false;
        };
        const promptGuard = (message?: string, defaultValue?: string): string | null => {
          append({
            type: 'prompt',
            message: String(message ?? '').slice(0, 1_000),
            defaultValue: String(defaultValue ?? '').slice(0, 1_000),
            response: null,
          });
          return null;
        };
        const guards: Record<DialogName, Function> = { alert: alertGuard, confirm: confirmGuard, prompt: promptGuard };
        const descriptors: Record<DialogName, PropertyDescriptor | undefined> = {
          alert: Object.getOwnPropertyDescriptor(target, 'alert'),
          confirm: Object.getOwnPropertyDescriptor(target, 'confirm'),
          prompt: Object.getOwnPropertyDescriptor(target, 'prompt'),
        };
        const state = {} as DialogState;
        let listening = false;
        // On the in-page release signal, hand captured dialogs to the
        // isolated-world action through the shared DOM so collection needs
        // no extra cross-world script call. Only same-origin frames are
        // guarded, and same-origin frames can always reach the top document.
        // The attribute name is a literal because this function is serialized
        // into the page and cannot close over module scope.
        const flushDialogs = (): void => {
          if (dialogs.length === 0) return;
          try {
            const holder = (target.top ?? target).document.documentElement;
            if (!holder) return;
            const existing = holder.getAttribute('data-overseer-dialogs');
            const prior: unknown = existing === null ? [] : JSON.parse(existing);
            const merged = (Array.isArray(prior) ? prior : []).concat(dialogs).slice(0, 16);
            holder.setAttribute('data-overseer-dialogs', JSON.stringify(merged));
            dialogs.length = 0;
          } catch {
            // A page that locks its root element loses only the dialog report.
          }
        };
        const restoreGlobals = (): void => {
          for (const name of ['alert', 'confirm', 'prompt'] as const) {
            try {
              const current = Object.getOwnPropertyDescriptor(target, name);
              if (current?.value !== guards[name]) continue;
              const original = descriptors[name];
              if (original) Object.defineProperty(target, name, original);
              else delete (target as unknown as Record<string, unknown>)[name];
            } catch {
              // Continue restoring the remaining globals.
            }
          }
        };
        const removeToken = (): void => {
          try {
            if (host[token] === state) delete host[token];
          } catch {
            // A hostile page may prevent token cleanup.
          }
        };
        const release = (): void => {
          flushDialogs();
          restoreGlobals();
          removeToken();
        };
        const cleanup = (): void => {
          restoreGlobals();
          if (listening) target.document.removeEventListener(token, release);
          removeToken();
        };
        Object.assign(state, { dialogs, cleanup });
        try {
          Object.defineProperty(host, token, { value: state, configurable: true });
          target.document.addEventListener(token, release, { once: true });
          listening = true;
          for (const name of ['alert', 'confirm', 'prompt'] as const) {
            Object.defineProperty(target, name, {
              value: guards[name],
              configurable: true,
              enumerable: descriptors[name]?.enumerable ?? true,
              writable: true,
            });
          }
          installed += 1;
        } catch {
          cleanup();
        }
      }
      for (let index = 0; index < target.frames.length; index += 1) visit(target.frames[index] as Window);
    } catch {
      // Cross-origin child windows cannot be guarded without debugger privileges.
    }
  };
  visit(window);
  return attempted > 0 && installed === attempted;
}

async function collectDialogGuards(token: string): Promise<CapturedDialog[]> {
  type DialogState = { dialogs: CapturedDialog[]; cleanup: () => void };
  const dialogs: CapturedDialog[] = [];
  const visit = (target: Window): void => {
    try {
      const host = target as Window & Record<string, unknown>;
      const state = host[token] as DialogState | undefined;
      if (state) {
        for (const dialog of state.dialogs) {
          if (dialogs.length < 16) dialogs.push(dialog);
        }
        state.cleanup();
      }
      for (let index = 0; index < target.frames.length; index += 1) visit(target.frames[index] as Window);
    } catch {
      // Cross-origin child windows are intentionally opaque.
    }
  };
  visit(window);
  return dialogs;
}

/**
 * Installed in the page's MAIN world before a trigger is clicked. The next
 * attempt to open a file picker (HTMLInputElement#click / #showPicker on a
 * file input, or window.showOpenFilePicker) in the top window or any same-origin
 * child frame is intercepted instead of opening the native dialog: the input is
 * kept under `token` so the delivery step can set its files. One-shot;
 * `deliverFileChooser` restores everything. Serialized into the page, so it
 * must not close over module scope.
 */
export function installFileChooserGuard(token: string): boolean {
  const host = window as unknown as Record<string, unknown>;
  if (host[token] !== undefined) return false;
  type ChooserState = {
    input: HTMLInputElement | null;
    picker: { resolve: (handles: unknown[]) => void; reject: (error: unknown) => void } | null;
    waiters: Array<(captured: boolean) => void>;
    restore: () => void;
  };
  const restorers: Array<() => void> = [];
  const state: ChooserState = {
    input: null,
    picker: null,
    waiters: [],
    restore: () => {
      for (let i = restorers.length - 1; i >= 0; i -= 1) {
        try {
          restorers[i]!();
        } catch {
          // Continue restoring remaining frames.
        }
      }
      restorers.length = 0;
      while (state.waiters.length > 0) {
        try {
          state.waiters.pop()!(false);
        } catch {
          // Ignore settled waiters.
        }
      }
    },
  };
  const notifyCaptured = (): void => {
    while (state.waiters.length > 0) {
      try {
        state.waiters.pop()!(true);
      } catch {
        // Ignore settled waiters.
      }
    }
  };
  const capture = (input: HTMLInputElement): void => {
    if (state.input === null && state.picker === null) {
      state.input = input;
      notifyCaptured();
    }
  };
  const visited = new Set<Window>();
  const patchWindow = (target: Window): void => {
    if (visited.has(target)) return;
    visited.add(target);
    try {
      const targetWin = target as unknown as {
        HTMLInputElement?: typeof HTMLInputElement;
        showOpenFilePicker?: (options?: unknown) => Promise<unknown>;
        frames?: Window['frames'];
      };
      const proto = targetWin.HTMLInputElement?.prototype;
      if (proto) {
        const originalClick = proto.click;
        const originalShowPicker = (proto as unknown as { showPicker?: () => void }).showPicker;
        const guardedClick = function (this: HTMLInputElement): void {
          if (this.type === 'file' && state.input === null && state.picker === null) { capture(this); return; }
          return originalClick.call(this);
        };
        proto.click = guardedClick;
        let guardedShowPicker: ((this: HTMLInputElement) => void) | undefined;
        if (originalShowPicker) {
          guardedShowPicker = function (this: HTMLInputElement): void {
            if (this.type === 'file' && state.input === null && state.picker === null) { capture(this); return; }
            return originalShowPicker.call(this);
          };
          (proto as unknown as { showPicker: () => void }).showPicker = guardedShowPicker;
        }
        restorers.push(() => {
          if (proto.click === guardedClick) proto.click = originalClick;
          if (originalShowPicker && (proto as unknown as { showPicker?: unknown }).showPicker === guardedShowPicker) {
            (proto as unknown as { showPicker: () => void }).showPicker = originalShowPicker;
          }
        });
      }
      const originalOpenPicker = targetWin.showOpenFilePicker;
      if (originalOpenPicker) {
        const guardedOpenPicker = function (options?: unknown): Promise<unknown> {
          if (state.input !== null || state.picker !== null) return originalOpenPicker.call(target, options);
          return new Promise((resolve, reject) => {
            state.picker = { resolve: resolve as (h: unknown[]) => void, reject };
            notifyCaptured();
          });
        };
        targetWin.showOpenFilePicker = guardedOpenPicker;
        restorers.push(() => {
          if (targetWin.showOpenFilePicker === guardedOpenPicker) {
            targetWin.showOpenFilePicker = originalOpenPicker;
          }
        });
      }
      const frameCount = targetWin.frames?.length ?? 0;
      for (let index = 0; index < frameCount; index += 1) {
        patchWindow(targetWin.frames![index] as Window);
      }
    } catch {
      // Cross-origin child windows remain opaque.
    }
  };
  patchWindow(window);
  if (restorers.length === 0) return false;
  Object.defineProperty(host, token, { value: state, configurable: true, writable: true });
  return true;
}

/** MAIN world: report whether the guard has captured a picker yet. */
export function fileChooserCaptured(token: string): boolean {
  const state = (window as unknown as Record<string, { input: unknown; picker: unknown } | undefined>)[token];
  return !!state && (state.input !== null || state.picker !== null);
}

/** MAIN world: wait in-page for a chooser capture without IPC polling. */
export function waitForFileChooser(token: string, timeoutMs: number): Promise<boolean> {
  const state = (window as unknown as Record<string, {
    input: unknown;
    picker: unknown;
    waiters?: Array<(captured: boolean) => void>;
  } | undefined>)[token];
  if (!state) return Promise.resolve(false);
  if (state.input !== null || state.picker !== null) return Promise.resolve(true);
  if (!Array.isArray(state.waiters)) return Promise.resolve(false);
  const waiters = state.waiters;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (captured: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const idx = waiters.indexOf(finish);
      if (idx !== -1) waiters.splice(idx, 1);
      resolve(captured);
    };
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    waiters.push(finish);
  });
}

/**
 * MAIN world: deliver files to the captured picker, then release the guard.
 * Always restores the prototypes. Returns a result envelope; never throws.
 */
export function deliverFileChooser(token: string, files: AutomationUploadFile[] | null): { ok: boolean; code?: string; count?: number } {
  const host = window as unknown as Record<string, unknown>;
  const state = host[token] as {
    input: HTMLInputElement | null;
    picker: { resolve: (handles: unknown[]) => void; reject: (error: unknown) => void } | null;
    restore: () => void;
  } | undefined;
  if (!state) return { ok: false, code: 'chooser_guard_missing' };
  try {
    state.restore();
    if (files === null) {
      if (state.picker) state.picker.reject(new DOMException('The user aborted a request.', 'AbortError'));
      return { ok: true, count: 0 };
    }
    const targetView = (state.input?.ownerDocument?.defaultView ?? window) as Window & typeof globalThis;
    const FileCtor = targetView.File ?? File;
    const DataTransferCtor = targetView.DataTransfer ?? DataTransfer;
    const EventCtor = targetView.Event ?? Event;
    const made = files.map((file) => {
      const binary = atob(file.contentBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return new FileCtor([bytes], file.filename, { type: file.mimeType });
    });
    if (state.input) {
      const transfer = new DataTransferCtor();
      for (const file of made) transfer.items.add(file);
      state.input.files = transfer.files;
      state.input.dispatchEvent(new EventCtor('input', { bubbles: true }));
      state.input.dispatchEvent(new EventCtor('change', { bubbles: true }));
      return { ok: true, count: made.length };
    }
    if (state.picker) {
      state.picker.resolve(made.map((file) => ({
        kind: 'file',
        name: file.name,
        getFile: async () => file,
        queryPermission: async () => 'granted',
        requestPermission: async () => 'granted',
        isSameEntry: async () => false,
      })));
      return { ok: true, count: made.length };
    }
    return { ok: false, code: 'chooser_not_opened' };
  } catch {
    return { ok: false, code: 'invalid_upload' };
  } finally {
    delete host[token];
  }
}

/**
 * Click `triggerRef`, intercept the file picker it opens, and deliver `files`
 * to it. No native dialog is shown. The guard is always released.
 */
export async function runChooserUpload(
  tabId: number,
  triggerRef: string,
  files: AutomationUploadFile[],
  timeoutMs = 5_000,
): Promise<unknown> {
  const action: AutomationAction = { kind: 'upload', ref: triggerRef, files };
  if (!isBoundedUpload(action as Extract<AutomationAction, { kind: 'upload' }>)) {
    const decodedBytes = decodedUploadBytes(action as Extract<AutomationAction, { kind: 'upload' }>);
    if (decodedBytes !== null && decodedBytes > MAX_UPLOAD_BYTES) {
      throw new AutomationError('upload_too_large', 'Upload exceeds the 8 MiB extension limit.');
    }
    throw new AutomationError('invalid_upload', 'Upload metadata or content is invalid.');
  }
  const token = `overseer-chooser-${crypto.randomUUID()}`;
  const [installed] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: installFileChooserGuard, args: [token] });
  if (installed?.result !== true) throw new AutomationError('chooser_guard_failed', 'The file chooser guard could not be installed in the target tab.');
  let delivered = false;
  try {
    await runInIsolatedWorld(tabId, { kind: 'click', ref: triggerRef });
    const deadline = Date.now() + timeoutMs;
    let captured = false;
    const [waited] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: waitForFileChooser,
      args: [token, Math.max(1, timeoutMs)],
    });
    if (typeof waited?.result === 'boolean') {
      captured = waited.result;
    } else {
      while (Date.now() < deadline) {
        const [probe] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: fileChooserCaptured, args: [token] });
        if (probe?.result === true) { captured = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (!captured) throw new AutomationError('chooser_not_opened', 'Clicking the element did not open a file chooser in time.');
    const [result] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: deliverFileChooser, args: [token, files] });
    delivered = true;
    const envelope = result?.result as { ok: boolean; code?: string; count?: number } | undefined;
    if (!envelope?.ok) throw new AutomationError(envelope?.code ?? 'invalid_upload', 'The file chooser did not accept the files.');
    return { uploaded: true, count: envelope.count ?? files.length, via: 'chooser' };
  } finally {
    if (!delivered) {
      try {
        await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: deliverFileChooser, args: [token, null] });
      } catch {
        // The page may have navigated away; its prototypes went with it.
      }
    }
  }
}
