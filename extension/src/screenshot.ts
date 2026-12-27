import { runInIsolatedWorld, type RectResult } from './automation';
import { isBoundedNativeFrame } from './protocol';

export const MAX_SCREENSHOT_FRAME_BYTES = 850 * 1024;
const JPEG_QUALITIES = [0.78, 0.62, 0.48, 0.34, 0.24];
const SCALE_FACTORS = [1, 0.8, 0.64, 0.5, 0.4];
const TARGET_RAW_BYTES = Math.floor((MAX_SCREENSHOT_FRAME_BYTES - 600) * 3 / 4);
const CAPTURE_JPEG_QUALITY = 82;
let captureTail: Promise<unknown> = Promise.resolve();
let nextCaptureAt = 0;
let activeCaptures = 0;

/** Chrome limits captureVisibleTab per extension, not per Agent Window. */
function queueCapture<T>(work: (waited: boolean) => Promise<T>): Promise<T> {
  const hadQueued = activeCaptures > 0;
  activeCaptures += 1;
  const run = async (): Promise<T> => {
    try {
      const delay = Math.max(0, nextCaptureAt - Date.now());
      if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      return await work(hadQueued || delay > 0);
    } finally {
      activeCaptures -= 1;
    }
  };
  const result = captureTail.then(run, run);
  captureTail = result.then(() => undefined, () => undefined);
  return result;
}

export type ScreenshotFormat = 'jpeg' | 'png';

/** How long a capture waits for the tab to prove it painted a new frame. */
export const FRAME_PROBE_WAIT_MS = 500;

export interface ScreenshotViewport {
  width: number;
  height: number;
  devicePixelRatio: number;
}

/**
 * What the tab itself reports about its frame: whether the document is visible,
 * whether two animation frames were served inside the bounded wait, and which
 * scroll offset the next capture would represent.
 */
export interface ScreenshotFrameState {
  visibility: string;
  painted: boolean;
  scroll: { x: number; y: number };
  frame_at_ms: number;
  viewport?: ScreenshotViewport;
}

export interface ScreenshotResult {
  format: ScreenshotFormat;
  data: string;
  bytes: number;
  /** Size of the returned image in pixels (after any crop and downscale). */
  width: number;
  height: number;
  cropped: boolean;
  /** The page viewport in CSS pixels and its device pixel ratio when the frame was captured. */
  viewport?: ScreenshotViewport;
  /** The captured bitmap before cropping or scaling, in device pixels. */
  source?: { width: number; height: number };
  /** The region of the source bitmap that was kept, in source pixels (the whole frame when not cropped). */
  crop?: { left: number; top: number; width: number; height: number };
  /** Returned size divided by crop size (1 = full resolution); smaller when shrunk to fit the frame limit. */
  scale?: number;
  /** JPEG quality used (0..1); absent for PNG. */
  quality?: number;
  /** The verified page state (visibility, paint evidence and scroll offset) this frame was captured at. */
  frame?: ScreenshotFrameState;
}

export async function requireActiveScreenshotTarget(tabId: number, windowId: number): Promise<void> {
  const [activeTab] = await browser.tabs.query({ windowId, active: true });
  if (activeTab?.id !== tabId) {
    throw new ScreenshotError('screenshot_target_not_active', 'The requested tab is not active in its window.', 'Select the requested tab before capturing a screenshot.');
  }
}

/**
 * Serialized into the target tab by chrome.scripting.executeScript; it must stay
 * fully self-contained (no module-scope references). It reports whether the tab
 * actually painted (two animation frames served inside a bounded wait) and which
 * scroll offset that frame belongs to. A `waitMs` of 0 reads the current state
 * without waiting for a new frame: paint evidence is only needed before a capture.
 */
async function isolatedFrameProbe(waitMs: number): Promise<{
  visibility: string;
  painted: boolean;
  scroll: { x: number; y: number };
  frame_at_ms: number;
  viewport: { width: number; height: number; devicePixelRatio: number };
}> {
  const read = (painted: boolean) => ({
    visibility: document.visibilityState,
    painted,
    scroll: { x: window.scrollX, y: window.scrollY },
    frame_at_ms: Date.now(),
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
    },
  });
  // A hidden document serves no animation frames, so it can never have painted.
  if (document.visibilityState !== 'visible') return read(false);
  const wait = Number.isFinite(waitMs) ? Math.min(Math.max(waitMs, 0), 500) : 0;
  if (wait === 0) return read(true);
  return await new Promise<ReturnType<typeof read>>((resolve) => {
    let frames = 0;
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const onVisibilityChange = (): void => {
      if (document.visibilityState !== 'visible') finish(false);
    };
    const finish = (painted: boolean): void => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) clearTimeout(timeout);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      resolve(read(painted && document.visibilityState === 'visible'));
    };
    document.addEventListener('visibilitychange', onVisibilityChange, { once: true });
    timeout = setTimeout(() => finish(false), wait);
    const onFrame = (): void => {
      if (settled) return;
      if (document.visibilityState !== 'visible') {
        finish(false);
        return;
      }
      frames += 1;
      if (frames >= 2) finish(true);
      else requestAnimationFrame(onFrame);
    };
    requestAnimationFrame(onFrame);
  });
}

/**
 * Serialized into the target tab by chrome.scripting.executeScript; waits for
 * document.visibilityState to become 'visible' up to `timeoutMs` via a
 * `visibilitychange` listener instead of blind polling.
 */
async function isolatedVisibilityWait(timeoutMs: number): Promise<{
  visibility: string;
  painted: boolean;
  scroll: { x: number; y: number };
  frame_at_ms: number;
  viewport: { width: number; height: number; devicePixelRatio: number };
}> {
  const read = () => ({
    visibility: document.visibilityState,
    painted: document.visibilityState === 'visible',
    scroll: { x: window.scrollX, y: window.scrollY },
    frame_at_ms: Date.now(),
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
    },
  });
  if (document.visibilityState === 'visible') return read();
  const wait = Number.isFinite(timeoutMs) ? Math.min(Math.max(timeoutMs, 0), 1200) : 0;
  if (wait === 0) return read();
  return await new Promise<ReturnType<typeof read>>((resolve) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') finish();
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) clearTimeout(timeout);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      resolve(read());
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    timeout = setTimeout(finish, wait);
  });
}

function isFrameState(value: unknown): value is ScreenshotFrameState {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.visibility !== 'string' || candidate.visibility.length === 0) return false;
  if (typeof candidate.painted !== 'boolean') return false;
  if (typeof candidate.frame_at_ms !== 'number' || !Number.isFinite(candidate.frame_at_ms)) return false;
  const scroll = candidate.scroll;
  if (!scroll || typeof scroll !== 'object') return false;
  const { x, y } = scroll as Record<string, unknown>;
  return typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y);
}

function extractViewport(frame: ScreenshotFrameState | undefined): ScreenshotViewport | undefined {
  const vp = frame?.viewport;
  if (!vp || typeof vp !== 'object') return undefined;
  if (typeof vp.width !== 'number' || !Number.isFinite(vp.width) || vp.width <= 0) return undefined;
  if (typeof vp.height !== 'number' || !Number.isFinite(vp.height) || vp.height <= 0) return undefined;
  if (typeof vp.devicePixelRatio !== 'number' || !Number.isFinite(vp.devicePixelRatio) || vp.devicePixelRatio <= 0) return undefined;
  return { width: vp.width, height: vp.height, devicePixelRatio: vp.devicePixelRatio };
}

async function runFrameInjection(tabId: number, func: (waitMs: number) => Promise<ScreenshotFrameState>, waitMs: number): Promise<ScreenshotFrameState> {
  let injection: chrome.scripting.InjectionResult<unknown> | undefined;
  try {
    [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func,
      args: [waitMs],
    });
  } catch {
    throw new ScreenshotError(
      'screenshot_probe_failed',
      'The tab did not answer the screenshot frame probe.',
      'Wait for the tab to finish loading and retry; a discarded or closed tab cannot report its frame state.',
    );
  }
  const state = injection?.result;
  if (!isFrameState(state)) {
    throw new ScreenshotError(
      'screenshot_probe_failed',
      'The tab returned an invalid screenshot frame probe result.',
      'Reload the tab and retry.',
    );
  }
  return state;
}

/** Read the tab's own frame state; `waitMs` of 0 reads the current state without waiting. */
export async function probeScreenshotFrame(tabId: number, waitMs = 0): Promise<ScreenshotFrameState> {
  return runFrameInjection(tabId, isolatedFrameProbe, waitMs);
}

async function waitForVisibleFrame(tabId: number, timeoutMs: number): Promise<ScreenshotFrameState> {
  return runFrameInjection(tabId, isolatedVisibilityWait, timeoutMs);
}

function tabNotPaintingError(visibility: string, attempts = 1): ScreenshotError {
  const why = visibility === 'visible'
    ? `the tab did not paint a frame within ${attempts * FRAME_PROBE_WAIT_MS} ms while document.visibilityState stayed "visible"`
    : `the tab is not visible (document.visibilityState is "${visibility}")`;
  return new ScreenshotError(
    'screenshot_tab_not_painting',
    `Chrome would return the last painted frame instead of the current viewport: ${why}.`,
    'Bring the window that contains the tab to the front, or use the managed isolated browser via OVERSEER_BROWSER_CONNECTION=managed, then retry.',
  );
}

/**
 * The frame the capture will represent, or a refusal. A page can be busy enough
 * to miss one bounded wait while still painting, so it gets a second one before
 * the capture is refused; a hidden tab is refused immediately.
 */
async function verifiedFrameBeforeCapture(tabId: number, initialFrame?: ScreenshotFrameState): Promise<ScreenshotFrameState> {
  const first = initialFrame ?? await probeScreenshotFrame(tabId, FRAME_PROBE_WAIT_MS);
  if (first.visibility !== 'visible') throw tabNotPaintingError(first.visibility);
  if (first.painted) return first;
  const second = await probeScreenshotFrame(tabId, FRAME_PROBE_WAIT_MS);
  if (second.visibility !== 'visible') throw tabNotPaintingError(second.visibility);
  if (!second.painted) throw tabNotPaintingError(second.visibility, 2);
  return second;
}

export interface CaptureOptions {
  /** The window is this session's own Agent Window, so it may be repositioned (never focused or resized) to get painted. */
  ownedWindow?: boolean;
}

/** Positions tried, in order, when an owned Agent Window reports a hidden document. */
export const UNCOVER_POSITIONS: ReadonlyArray<{ left: number; top: number }> = [
  { left: 3000, top: 200 },
  { left: 0, top: 800 },
  { left: 1500, top: 600 },
  { left: 200, top: 200 },
];
const UNCOVER_SETTLE_TIMEOUT_MS = 1200;
const UNCOVER_WAIT_SLICE_MS = 150;
const MAX_UNCOVER_CACHE_ENTRIES = 64;
const lastGoodUncoverIndex = new Map<number, number>();
const boundWindowRemovedEvents = new WeakSet<object>();

function ensureWindowRemovedCleanup(): void {
  const onRemoved =
    (typeof chrome !== 'undefined' ? chrome.windows?.onRemoved : undefined) ??
    (typeof browser !== 'undefined' ? browser.windows?.onRemoved : undefined);
  if (!onRemoved || typeof onRemoved.addListener !== 'function' || boundWindowRemovedEvents.has(onRemoved)) return;
  boundWindowRemovedEvents.add(onRemoved);
  onRemoved.addListener((windowId: number) => {
    lastGoodUncoverIndex.delete(windowId);
  });
}

function rememberUncoverIndex(windowId: number, index: number): void {
  ensureWindowRemovedCleanup();
  lastGoodUncoverIndex.delete(windowId);
  lastGoodUncoverIndex.set(windowId, index);
  while (lastGoodUncoverIndex.size > MAX_UNCOVER_CACHE_ENTRIES) {
    const oldest = lastGoodUncoverIndex.keys().next().value;
    if (oldest === undefined) break;
    lastGoodUncoverIndex.delete(oldest);
  }
}

function uncoverOrderForWindow(windowId: number): number[] {
  const cached = lastGoodUncoverIndex.get(windowId);
  const order: number[] = [];
  if (cached !== undefined && cached >= 0 && cached < UNCOVER_POSITIONS.length) {
    order.push(cached);
  }
  for (let i = 0; i < UNCOVER_POSITIONS.length; i += 1) {
    if (i !== cached) order.push(i);
  }
  return order;
}

/**
 * Runs `work` while an owned Agent Window that Chrome reports as hidden (covered by
 * another window) sits at a position where its document is visible and painting.
 * Only left/top change (a maximized window is shown as normal for the capture and maximized again): the window is never focused or raised, the
 * operator's windows are untouched, and the original position is always restored.
 * A window that stays hidden at every position fails closed as before.
 */
async function withUncoveredOwnedWindow<T>(
  tabId: number,
  windowId: number,
  checkCancelled: () => void,
  elementCapture: boolean,
  initialProbeWaitMs: number,
  work: (initialFrame?: ScreenshotFrameState) => Promise<T>,
): Promise<T> {
  const first = await probeScreenshotFrame(tabId, initialProbeWaitMs);
  if (first.visibility === 'visible') return work(first);
  const original = await browser.windows.get(windowId);
  // A window sized to fill the display is reported as maximized; it can be moved only as a normal window and is re-maximized afterwards.
  const wasMaximized = original.state === 'maximized';
  // An element rectangle was measured at the maximized size; un-maximizing would change the layout under it, so that capture fails closed.
  if (original.state !== undefined && original.state !== 'normal' && (!wasMaximized || elementCapture)) throw tabNotPaintingError(first.visibility);
  const restore = async (): Promise<void> => {
    const back: chrome.windows.UpdateInfo = {};
    if (original.left !== undefined) back.left = original.left;
    if (original.top !== undefined) back.top = original.top;
    // Chrome does not accept a maximized state together with bounds: move back first, then maximize.
    await browser.windows.update(windowId, back);
    if (wasMaximized) await browser.windows.update(windowId, { state: 'maximized' });
  };
  let moved = false;
  try {
    for (const index of uncoverOrderForWindow(windowId)) {
      const position = UNCOVER_POSITIONS[index]!;
      checkCancelled();
      // Chrome refuses positions that put a large window off the display; try the next one.
      try {
        await browser.windows.update(windowId, wasMaximized ? { state: 'normal', left: position.left, top: position.top } : { left: position.left, top: position.top });
      } catch {
        continue;
      }
      moved = true;
      const deadline = Date.now() + UNCOVER_SETTLE_TIMEOUT_MS;
      for (;;) {
        checkCancelled();
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const sliceMs = Math.min(UNCOVER_WAIT_SLICE_MS, remaining);
        const startedAt = Date.now();
        const state = await waitForVisibleFrame(tabId, sliceMs);
        if (state.visibility === 'visible') {
          rememberUncoverIndex(windowId, index);
          return await work(undefined);
        }
        const elapsed = Date.now() - startedAt;
        const sleepMs = Math.min(Math.max(0, sliceMs - elapsed), Math.max(0, deadline - Date.now()));
        if (sleepMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, sleepMs));
          checkCancelled();
        }
      }
    }
    lastGoodUncoverIndex.delete(windowId);
    throw tabNotPaintingError(first.visibility);
  } finally {
    if (moved) await restore().catch((error: unknown) => console.warn('screenshot: could not restore the Agent Window position', error));
  }
}

export interface VisibleWindowOptions {
  /** An element rectangle was measured at the current size; un-maximizing would invalidate it. */
  elementCapture?: boolean;
}

function enqueueOwnedWindow<T>(windowId: number, run: () => Promise<T>): Promise<T> {
  const previous = uncoverTails.get(windowId) ?? Promise.resolve();
  const result = previous.then(run, run);
  const tail = result.then(() => undefined, () => undefined);
  uncoverTails.set(windowId, tail);
  void tail.then(() => { if (uncoverTails.get(windowId) === tail) uncoverTails.delete(windowId); });
  return result;
}

/**
 * Runs work while a session-owned Agent Window is actually visible. Only
 * left/top change, except that screenshot captures temporarily show a maximized
 * window as normal and maximize it again. The window is never focused or
 * raised, operator windows are never touched, and concurrent users of one
 * window are serialized so each restores the position it found.
 */
export async function runWithVisibleOwnedWindow<T>(
  tabId: number,
  windowId: number,
  checkCancelled: () => void,
  options: VisibleWindowOptions,
  work: () => Promise<T>,
): Promise<T> {
  return enqueueOwnedWindow(windowId, () =>
    withUncoveredOwnedWindow(tabId, windowId, checkCancelled, options.elementCapture === true, 0, () => work()),
  );
}

const uncoverTails = new Map<number, Promise<void>>();

/**
 * Page work must keep working when Chrome will not make an owned window visible
 * (minimized/fullscreen window, inactive tab, unresponsive probe). Only the
 * screenshot-style visibility errors are swallowed; an error from `work` is
 * always propagated and the work is never run twice.
 */
export async function runWithVisibleOwnedWindowBestEffort<T>(
  tabId: number,
  windowId: number,
  checkCancelled: () => void,
  work: () => Promise<T>,
): Promise<T> {
  let started = false;
  try {
    return await runWithVisibleOwnedWindow(tabId, windowId, checkCancelled, {}, async () => {
      started = true;
      return work();
    });
  } catch (error) {
    const visibilityRefusal = error instanceof ScreenshotError &&
      ['screenshot_tab_not_painting', 'screenshot_probe_failed'].includes(error.code);
    if (!started && visibilityRefusal) return work();
    throw error;
  }
}

export async function captureScreenshot(
  tabId: number,
  windowId: number,
  rect?: RectResult,
  format: ScreenshotFormat = 'jpeg',
  checkCancelled: () => void = () => undefined,
  options: CaptureOptions = {},
): Promise<ScreenshotResult> {
  if (format !== 'jpeg' && format !== 'png') {
    throw new ScreenshotError('screenshot_format', 'Screenshot format must be jpeg or png.');
  }
  if (!options.ownedWindow) return captureVerifiedScreenshot(tabId, windowId, rect, format, checkCancelled);
  await requireActiveScreenshotTarget(tabId, windowId);
  const queued = uncoverTails.has(windowId);
  return enqueueOwnedWindow(windowId, () =>
    withUncoveredOwnedWindow(tabId, windowId, checkCancelled, rect !== undefined, FRAME_PROBE_WAIT_MS, (initialFrame) =>
      captureVerifiedScreenshot(tabId, windowId, rect, format, checkCancelled, {
        skipInitialActiveCheck: !queued && initialFrame !== undefined,
        initialFrame,
      }),
    ),
  );
}

interface VerifiedCaptureContext {
  skipInitialActiveCheck?: boolean;
  initialFrame?: ScreenshotFrameState;
}

async function captureVerifiedScreenshot(
  tabId: number,
  windowId: number,
  rect: RectResult | undefined,
  format: ScreenshotFormat,
  checkCancelled: () => void,
  context: VerifiedCaptureContext = {},
): Promise<ScreenshotResult> {
  if (format !== 'jpeg' && format !== 'png') {
    throw new ScreenshotError('screenshot_format', 'Screenshot format must be jpeg or png.');
  }
  if (!context.skipInitialActiveCheck) {
    await requireActiveScreenshotTarget(tabId, windowId);
  }
  // captureVisibleTab has no way to report that it re-sent a stale frame: an
  // unoccluded-but-unpainted or hidden tab silently answers with its last
  // painted pixels (usually the top of the page). Prove the tab is painting and
  // pin the scroll offset before spending a capture call on it.
  const frame = await verifiedFrameBeforeCapture(tabId, context.initialFrame);
  if (frame.visibility !== 'visible' || !frame.painted) throw tabNotPaintingError(frame.visibility);
  const captureOptions = format === 'jpeg' ? { format: 'jpeg' as const, quality: CAPTURE_JPEG_QUALITY } : { format: 'png' as const };
  let dataUrl: string;
  let settled: ScreenshotFrameState;
  try {
    dataUrl = await captureWithReadbackRetry(tabId, windowId, captureOptions, checkCancelled);
    await requireActiveScreenshotTarget(tabId, windowId);
    checkCancelled();
    // The frame that was just read is only trustworthy if the viewport did not
    // move underneath it; a scroll between the probe and the capture would
    // return pixels that no longer match the page the caller is looking at.
    settled = await probeScreenshotFrame(tabId, 0);
    if (settled.visibility !== 'visible') throw tabNotPaintingError(settled.visibility);
    if (settled.scroll.x !== frame.scroll.x || settled.scroll.y !== frame.scroll.y) {
      throw new ScreenshotError(
        'screenshot_viewport_changed',
        'The page scrolled while this frame was captured, so the pixels do not match the current viewport.',
        'Wait for the page to settle after the scroll and retry.',
      );
    }
  } catch (error) {
    // Chrome accepts only '<all_urls>' (or an activeTab gesture) for
    // captureVisibleTab; scoped per-origin and legacy wildcard grants do not
    // cover it. Unlimited grants issued before 0.2.0 predate '<all_urls>'.
    if (error instanceof Error && error.message.includes("'<all_urls>'")) {
      throw new ScreenshotError(
        'screenshot_permission_required',
        'Chrome blocks tab capture without an <all_urls> grant.',
        'Enable unlimited access in the popup; if it is already on, toggle it off and on once to upgrade the grant.',
      );
    }
    if (isReadbackFailure(error)) {
      throw new ScreenshotError(
        'screenshot_window_occluded',
        'Chrome could not read back a frame from the Agent Window: it is covered or minimized, so Chrome stopped painting it.',
        'Use the isolated agent browser (OVERSEER_BROWSER_CONNECTION=managed), or uncover the Agent Window and retry. Agent Windows are never focused automatically.',
      );
    }
    throw error;
  }

  // Validate capture data URL metadata before touching the page or bitmaps.
  const parsedUrl = parseCaptureDataUrl(dataUrl);
  let viewport = extractViewport(settled) ?? extractViewport(frame);

  // Zero-canvas, zero-full-decode fast path for uncropped captures: compute
  // byteLength directly from base64 length and decode only the small header
  // prefix for PNG IHDR or JPEG SOF, returning raw base64 verbatim when it fits.
  if (!rect && parsedUrl.format === format && parsedUrl.rawBase64.length < MAX_SCREENSHOT_FRAME_BYTES) {
    const byteLength = cleanBase64ByteLength(parsedUrl.rawBase64);
    if (byteLength !== null) {
      const parsed = parseBase64ImageDimensions(parsedUrl.rawBase64, byteLength, format);
      if (parsed !== null) {
        if (!viewport) {
          viewport = await runInIsolatedWorld(tabId, { kind: 'viewport' }) as ScreenshotViewport;
        }
        const directResult: ScreenshotResult = {
          format,
          data: parsedUrl.rawBase64,
          bytes: byteLength,
          width: parsed.width,
          height: parsed.height,
          cropped: false,
          viewport: { width: viewport.width, height: viewport.height, devicePixelRatio: viewport.devicePixelRatio },
          source: { width: parsed.width, height: parsed.height },
          crop: { left: 0, top: 0, width: parsed.width, height: parsed.height },
          frame,
          scale: 1,
          ...(format === 'jpeg' ? { quality: CAPTURE_JPEG_QUALITY / 100 } : {}),
        };
        if (serializedSize(directResult) <= MAX_SCREENSHOT_FRAME_BYTES && isBoundedNativeFrame(directResult)) {
          return directResult;
        }
      }
    }
  }

  const decodedBytes = decodeBase64Bytes(parsedUrl.rawBase64);
  const captured = new Blob([decodedBytes], { type: parsedUrl.mimeType });
  const [source, resolvedViewport] = viewport
    ? [await createImageBitmap(captured), viewport]
    : await Promise.all([
        createImageBitmap(captured),
        runInIsolatedWorld(tabId, { kind: 'viewport' }) as Promise<ScreenshotViewport>,
      ]);
  try {
    const crop = rect
      ? calculateCrop(rect, resolvedViewport, source.width, source.height)
      : { left: 0, top: 0, width: source.width, height: source.height };
    let lastScale = 0;
    let lastSmallestBytes = 0;
    for (let scaleIndex = 0; scaleIndex < SCALE_FACTORS.length; scaleIndex += 1) {
      const scale = SCALE_FACTORS[scaleIndex]!;
      const isLastScale = scaleIndex === SCALE_FACTORS.length - 1;
      // When an earlier scale missed by a wide margin, skip intermediate scales
      // whose area-projected byte size still clearly exceeds the frame budget.
      if (!isLastScale && lastScale > 0 && lastSmallestBytes > 0) {
        const projected = lastSmallestBytes * ((scale / lastScale) ** 2) * 0.65;
        if (projected > TARGET_RAW_BYTES) continue;
      }
      const targetWidth = Math.max(1, Math.round(crop.width * scale));
      const targetHeight = Math.max(1, Math.round(crop.height * scale));
      const canvas = new OffscreenCanvas(targetWidth, targetHeight);
      const context = canvas.getContext('2d');
      if (!context) continue;
      context.drawImage(source, crop.left, crop.top, crop.width, crop.height, 0, 0, targetWidth, targetHeight);
      let smallestAtScale = Number.POSITIVE_INFINITY;
      const tryEncode = async (quality: number | undefined): Promise<{ result?: ScreenshotResult; frameBytes?: number }> => {
        const blob = await canvas.convertToBlob(
          format === 'jpeg' ? { type: 'image/jpeg', quality } : { type: 'image/png' },
        );
        if (typeof blob.size === 'number') {
          if (blob.size < smallestAtScale) smallestAtScale = blob.size;
          const estimatedFrameBytes = Math.ceil(blob.size / 3) * 4 + 600;
          if (estimatedFrameBytes > MAX_SCREENSHOT_FRAME_BYTES) {
            return { frameBytes: estimatedFrameBytes };
          }
        }
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (bytes.byteLength < smallestAtScale) smallestAtScale = bytes.byteLength;
        const encoded = bytesToBase64(bytes);
        const result: ScreenshotResult = {
          format,
          data: encoded,
          bytes: bytes.byteLength,
          width: targetWidth,
          height: targetHeight,
          cropped: Boolean(rect),
          viewport: { width: resolvedViewport.width, height: resolvedViewport.height, devicePixelRatio: resolvedViewport.devicePixelRatio },
          source: { width: source.width, height: source.height },
          crop: { left: crop.left, top: crop.top, width: crop.width, height: crop.height },
          frame,
          scale,
          ...(quality === undefined ? {} : { quality }),
        };
        const frameBytes = serializedSize(result);
        if (frameBytes <= MAX_SCREENSHOT_FRAME_BYTES && isBoundedNativeFrame(result)) {
          return { result, frameBytes };
        }
        return { frameBytes };
      };

      if (format === 'jpeg') {
        const high = await tryEncode(JPEG_QUALITIES[0]);
        if (high.result) return high.result;
        if ((high.frameBytes ?? 0) > MAX_SCREENSHOT_FRAME_BYTES * 2) {
          // High quality missed by >2x: probe lowest quality first so impossible
          // scales bail immediately using 0.24's blob.size for area projection.
          const low = await tryEncode(JPEG_QUALITIES[JPEG_QUALITIES.length - 1]);
          if (low.result) {
            let best = low.result;
            let lo = 1;
            let hi = JPEG_QUALITIES.length - 2;
            while (lo <= hi) {
              const mid = (lo + hi) >> 1;
              const attempt = await tryEncode(JPEG_QUALITIES[mid]);
              if (attempt.result) {
                best = attempt.result;
                hi = mid - 1;
              } else {
                lo = mid + 1;
              }
            }
            return best;
          }
        } else {
          for (let i = 1; i < JPEG_QUALITIES.length; i += 1) {
            const attempt = await tryEncode(JPEG_QUALITIES[i]);
            if (attempt.result) return attempt.result;
          }
        }
      } else {
        const attempt = await tryEncode(undefined);
        if (attempt.result) return attempt.result;
      }
      if (Number.isFinite(smallestAtScale)) {
        lastScale = scale;
        lastSmallestBytes = smallestAtScale;
      }
    }
  } finally {
    source.close();
  }
  throw new ScreenshotError('screenshot_too_large', 'Screenshot could not be compressed below the native frame limit.', 'Resize the Agent Window or request a smaller element screenshot.');
}

const READBACK_RETRY_DELAYS_MS = [250, 600];
const QUOTA_RETRY_DELAY_MS = 1100;
const MAX_QUOTA_RETRIES = 3;

export function isReadbackFailure(error: unknown): boolean {
  return error instanceof Error && /image readback failed/i.test(error.message);
}

function isCaptureQuotaFailure(error: unknown): boolean {
  return error instanceof Error && /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test(error.message);
}

type ApiCaptureOptions = { format?: 'jpeg' | 'png'; quality?: number };

/** Each API attempt, including retries, shares the extension service worker's queue. */
async function captureWithReadbackRetry(tabId: number, windowId: number, options: ApiCaptureOptions, checkCancelled: () => void): Promise<string> {
  let readbackRetries = 0;
  let quotaRetries = 0;
  let attempts = 0;
  let readbackError: unknown;
  for (;;) {
    const attempt = attempts++;
    try {
      return await queueCapture(async (waited) => {
        checkCancelled();
        if (waited || attempt > 0) {
          await requireActiveScreenshotTarget(tabId, windowId);
          checkCancelled();
        }
        try {
          return await (chrome.tabs.captureVisibleTab as (windowId: number, options: ApiCaptureOptions) => Promise<string>)(windowId, options);
        } finally {
          // Chrome's budget is shared across windows. Start spacing only after
          // the prior API call has settled, including rejected attempts.
          nextCaptureAt = Date.now() + 550;
        }
      });
    } catch (error) {
      if (isReadbackFailure(error)) {
        readbackError = error;
        const delay = READBACK_RETRY_DELAYS_MS[readbackRetries++];
        if (delay === undefined) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        checkCancelled();
      } else if (isCaptureQuotaFailure(error)) {
        if (quotaRetries++ >= MAX_QUOTA_RETRIES) {
          if (readbackError) throw readbackError;
          throw new ScreenshotError(
            'screenshot_rate_limited',
            'Chrome rate-limited screenshot capture after repeated attempts.',
            'Wait a few seconds and retry; reduce concurrent screenshot or recording requests.',
          );
        }
        await new Promise<void>((resolve) => setTimeout(resolve, QUOTA_RETRY_DELAY_MS));
        checkCancelled();
      } else {
        throw error;
      }
    }
  }
}

export function calculateCrop(rect: RectResult, viewport: { width: number; height: number }, imageWidth: number, imageHeight: number): RectResult {
  if (!Number.isFinite(rect.left) || !Number.isFinite(rect.top) || !Number.isFinite(rect.width) || !Number.isFinite(rect.height) ||
      rect.width <= 0 || rect.height <= 0 || viewport.width <= 0 || viewport.height <= 0 || imageWidth <= 0 || imageHeight <= 0) {
    throw new ScreenshotError('screenshot_target_not_visible', 'The requested element does not have a visible rectangle.', 'Scroll the requested element into view and retry.');
  }
  const right = Math.min(rect.left + rect.width, viewport.width);
  const bottom = Math.min(rect.top + rect.height, viewport.height);
  const left = Math.max(rect.left, 0);
  const top = Math.max(rect.top, 0);
  if (right <= left || bottom <= top) {
    throw new ScreenshotError('screenshot_target_not_visible', 'The requested element does not intersect the viewport.', 'Scroll the requested element into view and retry.');
  }
  const scaleX = imageWidth / viewport.width;
  const scaleY = imageHeight / viewport.height;
  const cropLeft = Math.max(0, Math.min(imageWidth - 1, Math.round(left * scaleX)));
  const cropTop = Math.max(0, Math.min(imageHeight - 1, Math.round(top * scaleY)));
  const cropRight = Math.max(cropLeft + 1, Math.min(imageWidth, Math.round(right * scaleX)));
  const cropBottom = Math.max(cropTop + 1, Math.min(imageHeight, Math.round(bottom * scaleY)));
  return { left: cropLeft, top: cropTop, width: cropRight - cropLeft, height: cropBottom - cropTop };
}

interface ParsedCaptureUrl {
  rawBase64: string;
  mimeType: 'image/png' | 'image/jpeg';
  format: ScreenshotFormat;
}

const CLEAN_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const JPEG_HEADER_INITIAL_BYTES = 4096;
const JPEG_HEADER_EXPAND_BYTES = 65536;

function parseCaptureDataUrl(dataUrl: string): ParsedCaptureUrl {
  const separator = dataUrl.indexOf(',');
  const metadata = separator >= 0 ? dataUrl.slice(0, separator) : '';
  if (metadata !== 'data:image/png;base64' && metadata !== 'data:image/jpeg;base64') {
    throw new ScreenshotError('screenshot_capture_failed', 'Chrome returned an invalid screenshot data URL.');
  }
  const isPng = metadata === 'data:image/png;base64';
  return {
    rawBase64: dataUrl.slice(separator + 1),
    mimeType: isPng ? 'image/png' : 'image/jpeg',
    format: isPng ? 'png' : 'jpeg',
  };
}

function cleanBase64ByteLength(rawBase64: string): number | null {
  const len = rawBase64.length;
  if (len === 0 || (len & 3) !== 0 || !CLEAN_BASE64_RE.test(rawBase64)) return null;
  let padding = 0;
  if (rawBase64.charCodeAt(len - 1) === 0x3d) {
    padding = rawBase64.charCodeAt(len - 2) === 0x3d ? 2 : 1;
  }
  return (len / 4) * 3 - padding;
}

function decodeBase64Bytes(rawBase64: string): Uint8Array<ArrayBuffer> {
  try {
    const binary = atob(rawBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    throw new ScreenshotError('screenshot_capture_failed', 'Chrome returned an invalid base64 screenshot payload.');
  }
}

function decodeBase64Prefix(cleanBase64: string, maxBytes: number): Uint8Array {
  const charCount = Math.min(cleanBase64.length, Math.ceil(maxBytes / 3) * 4);
  const binary = atob(charCount === cleanBase64.length ? cleanBase64 : cleanBase64.slice(0, charCount));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  if (
    bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d || bytes[5] !== 0x0a || bytes[6] !== 0x1a || bytes[7] !== 0x0a
  ) return null;
  // IHDR chunk type at bytes 12..15.
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : null;
}

type JpegPrefixParseResult =
  | { status: 'ok'; width: number; height: number }
  | { status: 'more'; minBytes: number }
  | { status: 'invalid' };

function parseJpegDimensionsFromPrefix(bytes: Uint8Array): JpegPrefixParseResult {
  if (bytes.length < 2) return { status: 'more', minBytes: 4 };
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return { status: 'invalid' };
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return { status: 'invalid' };
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return { status: 'more', minBytes: offset + 16 };
    const marker = bytes[offset++]!;
    if (marker === 0xd9 || marker === 0xda) return { status: 'invalid' };
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 1 >= bytes.length) return { status: 'more', minBytes: offset + 16 };
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (length < 2) return { status: 'invalid' };
    if (offset + length > bytes.length) return { status: 'more', minBytes: offset + length + 64 };
    // SOF0 (0xC0), SOF1 (0xC1), SOF2 (0xC2).
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (length < 7) return { status: 'invalid' };
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      return width > 0 && height > 0 ? { status: 'ok', width, height } : { status: 'invalid' };
    }
    offset += length;
  }
  return { status: 'more', minBytes: bytes.length + JPEG_HEADER_INITIAL_BYTES };
}

function parseBase64ImageDimensions(
  cleanBase64: string,
  byteLength: number,
  format: ScreenshotFormat,
): { width: number; height: number } | null {
  if (format === 'png') {
    if (byteLength < 24) return null;
    // PNG signature (8B) + IHDR length/type (8B) + width/height (8B) = 24 bytes = 32 base64 chars.
    return parsePngDimensions(decodeBase64Prefix(cleanBase64, 24));
  }
  if (byteLength < 4) return null;
  let limit = Math.min(byteLength, JPEG_HEADER_INITIAL_BYTES);
  for (;;) {
    const parsed = parseJpegDimensionsFromPrefix(decodeBase64Prefix(cleanBase64, limit));
    if (parsed.status === 'ok') return { width: parsed.width, height: parsed.height };
    if (parsed.status === 'invalid' || limit >= byteLength) return null;
    const nextStep = limit < JPEG_HEADER_EXPAND_BYTES ? JPEG_HEADER_EXPAND_BYTES : limit * 2;
    limit = Math.min(byteLength, Math.max(nextStep, parsed.minBytes));
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, Math.min(index + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

function serializedSize(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export class ScreenshotError extends Error {
  constructor(readonly code: string, message: string, readonly fallback?: string) {
    super(message);
    this.name = 'ScreenshotError';
  }
}
