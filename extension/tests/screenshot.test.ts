import { describe, expect, it, vi } from 'vitest';
import { calculateCrop, captureScreenshot, MAX_SCREENSHOT_FRAME_BYTES } from '../src/screenshot';

/** A tab that is visible, painting and not scrolled: the frame every capture verifies. */
const PAINTED_FRAME = { visibility: 'visible', painted: true, scroll: { x: 0, y: 0 }, frame_at_ms: 1 };

/**
 * Answers both executeScript injections a capture makes: the frame freshness
 * probe (injected with a single numeric wait) and the automation viewport probe.
 * `frames` is consumed in probe order; the last entry answers any later probe.
 */
function scriptedInjection(viewport: unknown, frames = [PAINTED_FRAME]) {
  let probes = 0;
  return vi.fn(async (injection: { args?: unknown[] }) => {
    const args = injection.args ?? [];
    if (args.length === 1 && typeof args[0] === 'number') {
      const state = frames[Math.min(probes, frames.length - 1)]!;
      probes += 1;
      return [{ result: state }];
    }
    return [{ result: { ok: true, value: viewport } }];
  });
}

describe('screenshot target selection', () => {
  it('rejects a borrowed tab when another tab is active in its exact window', async () => {
    const query = vi.fn(async () => [{ id: 22, windowId: 7, active: true }]);
    const captureVisibleTab = vi.fn();
    vi.stubGlobal('browser', { tabs: { query } });
    vi.stubGlobal('chrome', { tabs: { captureVisibleTab } });

    await expect(captureScreenshot(21, 7)).rejects.toMatchObject({ code: 'screenshot_target_not_active' });
    expect(query).toHaveBeenCalledWith({ windowId: 7, active: true });
    expect(captureVisibleTab).not.toHaveBeenCalled();
  });
  it.each([
    { format: 'png' as const, mimeType: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
    { format: 'jpeg' as const, mimeType: 'image/jpeg', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) },
  ])('decodes $format capture data URLs without relying on service-worker fetch', async ({ format, mimeType, bytes }) => {
    const encoded = btoa(String.fromCharCode(...bytes));
    const outputBlob = { arrayBuffer: async () => bytes.buffer };
    const query = vi.fn(async () => [{ id: 21, windowId: 7, active: true }]);
    const captureVisibleTab = vi.fn(async () => `data:${mimeType};base64,${encoded}`);
    const executeScript = scriptedInjection({ width: 2, height: 2, devicePixelRatio: 1 });
    const canvas = {
      getContext: vi.fn(() => ({ drawImage: vi.fn() })),
      convertToBlob: vi.fn(async (options: { type: string }) => {
        expect(options.type).toBe(mimeType);
        return outputBlob;
      }),
    };
    vi.stubGlobal('browser', { tabs: { query } });
    vi.stubGlobal('chrome', { tabs: { captureVisibleTab }, scripting: { executeScript } });
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));
    vi.stubGlobal('createImageBitmap', vi.fn(async (blob: Blob) => {
      expect(blob.type).toBe(mimeType);
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
      return { width: 2, height: 2, close: vi.fn() };
    }));
    vi.stubGlobal('OffscreenCanvas', vi.fn(function () { return canvas; }));

    const result = await captureScreenshot(21, 7, undefined, format);

    expect(captureVisibleTab).toHaveBeenCalledWith(7, format === 'jpeg' ? { format, quality: 82 } : { format });
    expect(fetch).not.toHaveBeenCalled();
    expect(result.format).toBe(format);
    expect(atob(result.data).slice(0, bytes.length)).toBe(String.fromCharCode(...bytes));
  });

  it.each([
    'data:image/webp;base64,AAAA',
    'data:image/svg+xml;base64,AAAA',
    'data:image/;base64,AAAA',
    'not-a-data-url',
  ])('rejects unsupported capture data URL %s', async (dataUrl) => {
    const query = vi.fn(async () => [{ id: 21, windowId: 7, active: true }]);
    const captureVisibleTab = vi.fn(async () => dataUrl);
    const createImageBitmap = vi.fn();
    vi.stubGlobal('browser', { tabs: { query } });
    vi.stubGlobal('chrome', { tabs: { captureVisibleTab }, scripting: { executeScript: scriptedInjection({ width: 2, height: 2, devicePixelRatio: 1 }) } });
    vi.stubGlobal('createImageBitmap', createImageBitmap);

    await expect(captureScreenshot(21, 7)).rejects.toMatchObject({ code: 'screenshot_capture_failed' });
    expect(createImageBitmap).not.toHaveBeenCalled();
  });


  it('maps Chrome capture permission rejection to an actionable grant error', async () => {
    const query = vi.fn(async () => [{ id: 21, windowId: 7, active: true }]);
    const captureVisibleTab = vi.fn(async () => {
      throw new Error("Either the '<all_urls>' or 'activeTab' permission is required.");
    });
    vi.stubGlobal('browser', { tabs: { query } });
    vi.stubGlobal('chrome', { tabs: { captureVisibleTab }, scripting: { executeScript: scriptedInjection({ width: 2, height: 2, devicePixelRatio: 1 }) } });

    await expect(captureScreenshot(21, 7)).rejects.toMatchObject({
      code: 'screenshot_permission_required',
      fallback: expect.stringContaining('unlimited'),
    });
  });

  it('rejects element rectangles that do not intersect the viewport', () => {
    expect(() => calculateCrop({ left: 900, top: 0, width: 50, height: 50 }, { width: 800, height: 600 }, 1_600, 1_200))
      .toThrowError(expect.objectContaining({ code: 'screenshot_target_not_visible' }));
    expect(calculateCrop({ left: -20, top: 10, width: 40, height: 20 }, { width: 800, height: 600 }, 1_600, 1_200))
      .toEqual({ left: 0, top: 20, width: 40, height: 40 });
  });
});

describe('screenshot geometry (P-0126)', () => {
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  /** A tab whose capture is a `sourceWidth`x`sourceHeight` bitmap; encoded size grows with canvas area. */
  function stubCapture(viewport: { width: number; height: number; devicePixelRatio: number }, sourceWidth: number, sourceHeight: number, bytesPerPixel: number) {
    vi.stubGlobal('browser', { tabs: { query: vi.fn(async () => [{ id: 21, windowId: 7, active: true }]) } });
    vi.stubGlobal('chrome', {
      tabs: { captureVisibleTab: vi.fn(async () => `data:image/jpeg;base64,${btoa(String.fromCharCode(...JPEG))}`) },
      scripting: { executeScript: scriptedInjection(viewport) },
    });
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: sourceWidth, height: sourceHeight, close: vi.fn() })));
    vi.stubGlobal('OffscreenCanvas', vi.fn(function (this: unknown, width: number, height: number) {
      const size = Math.max(JPEG.length, Math.floor(width * height * bytesPerPixel));
      const bytes = new Uint8Array(size);
      bytes.set(JPEG);
      return { getContext: vi.fn(() => ({ drawImage: vi.fn() })), convertToBlob: vi.fn(async () => ({ arrayBuffer: async () => bytes.buffer })) };
    }));
  }

  it('reports the original 1920 viewport, the 2x bitmap and the scale it was shrunk by to fit the frame limit', async () => {
    stubCapture({ width: 1920, height: 1080, devicePixelRatio: 2 }, 3840, 2160, 0.1);
    const result = await captureScreenshot(21, 7, undefined, 'jpeg');
    expect(result).toMatchObject({
      width: 3072, height: 1728, cropped: false, scale: 0.8, quality: 0.78,
      viewport: { width: 1920, height: 1080, devicePixelRatio: 2 },
      source: { width: 3840, height: 2160 },
      crop: { left: 0, top: 0, width: 3840, height: 2160 },
    });
    // The byte cap is unchanged: the returned frame fits it, and the image maps back to the page exactly.
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(MAX_SCREENSHOT_FRAME_BYTES);
    expect(result.width / result.scale!).toBe(result.crop!.width);
    expect(result.crop!.width / result.viewport!.width).toBe(result.viewport!.devicePixelRatio);
  });

  it('crops a mobile element in device pixels at full scale, clipped to the viewport', async () => {
    stubCapture({ width: 375, height: 812, devicePixelRatio: 3 }, 1125, 2436, 0.01);
    const card = await captureScreenshot(21, 7, { left: 20, top: 100, width: 335, height: 200 }, 'jpeg');
    expect(card).toMatchObject({ cropped: true, scale: 1, width: 1005, height: 600, crop: { left: 60, top: 300, width: 1005, height: 600 },
      viewport: { width: 375, height: 812, devicePixelRatio: 3 }, source: { width: 1125, height: 2436 } });
    const belowFold = await captureScreenshot(21, 7, { left: 0, top: 700, width: 375, height: 300 }, 'jpeg');
    expect(belowFold.crop).toEqual({ left: 0, top: 2100, width: 1125, height: 336 });
  });

  it('keeps the original result fields for existing callers', async () => {
    stubCapture({ width: 800, height: 600, devicePixelRatio: 1 }, 800, 600, 0.01);
    const result = await captureScreenshot(21, 7, undefined, 'png');
    for (const key of ['format', 'data', 'bytes', 'width', 'height', 'cropped']) expect(result).toHaveProperty(key);
    expect(result).not.toHaveProperty('quality'); // PNG has no quality
  });
});

/** Minimal valid PNG with IHDR dimensions (24 bytes). */
function minimalPng(width: number, height: number, extraBytes = 0): Uint8Array {
  const bytes = new Uint8Array(24 + extraBytes);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

/** Minimal valid JPEG with APP0 + SOF0/SOF2 dimensions. */
function minimalJpeg(width: number, height: number, sofMarker = 0xc0): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46,
    0xff, sofMarker, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.length)));
  }
  return btoa(binary);
}

describe('screenshot zero-canvas fast path & compression optimizations', () => {
  it('returns uncropped PNG directly from IHDR without createImageBitmap, OffscreenCanvas, or extra viewport IPC', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 1000);
    try {
    const png = minimalPng(1280, 720);
    const viewport = { width: 640, height: 360, devicePixelRatio: 2 };
    const frameWithViewport = { visibility: 'visible', painted: true, scroll: { x: 0, y: 0 }, frame_at_ms: 10, viewport };
    const query = vi.fn(async () => [{ id: 21, windowId: 7, active: true }]);
    const captureVisibleTab = vi.fn(async () => `data:image/png;base64,${toBase64(png)}`);
    const executeScript = scriptedInjection(viewport, [frameWithViewport, frameWithViewport]);
    const createImageBitmap = vi.fn();
    const OffscreenCanvasMock = vi.fn();

    vi.stubGlobal('browser', { tabs: { query } });
    vi.stubGlobal('chrome', { tabs: { captureVisibleTab }, scripting: { executeScript } });
    vi.stubGlobal('createImageBitmap', createImageBitmap);
    vi.stubGlobal('OffscreenCanvas', OffscreenCanvasMock);

    const result = await captureScreenshot(21, 7, undefined, 'png');

    expect(createImageBitmap).not.toHaveBeenCalled();
    expect(OffscreenCanvasMock).not.toHaveBeenCalled();
    // Only 2 executeScript calls (pre-capture + post-capture probe); no separate viewport injection.
    expect(executeScript).toHaveBeenCalledTimes(2);
    // Only 2 tabs.query calls (pre-capture + post-capture); no duplicate inside unqueued capture.
    expect(query).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      format: 'png',
      width: 1280,
      height: 720,
      bytes: png.byteLength,
      cropped: false,
      scale: 1,
      viewport,
      source: { width: 1280, height: 720 },
      crop: { left: 0, top: 0, width: 1280, height: 720 },
    });
    expect(result).not.toHaveProperty('quality');
    } finally { vi.useRealTimers(); }
  });

  it.each([0xc0, 0xc2])('returns uncropped JPEG (SOF 0x%s) directly without canvas re-encoding', async (sof) => {
    const jpeg = minimalJpeg(1920, 1080, sof);
    const viewport = { width: 1920, height: 1080, devicePixelRatio: 1 };
    const frameWithViewport = { visibility: 'visible', painted: true, scroll: { x: 0, y: 0 }, frame_at_ms: 11, viewport };
    const query = vi.fn(async () => [{ id: 21, windowId: 7, active: true }]);
    const captureVisibleTab = vi.fn(async () => `data:image/jpeg;base64,${toBase64(jpeg)}`);
    const executeScript = scriptedInjection(viewport, [frameWithViewport, frameWithViewport]);
    const createImageBitmap = vi.fn();
    const OffscreenCanvasMock = vi.fn();

    vi.stubGlobal('browser', { tabs: { query } });
    vi.stubGlobal('chrome', { tabs: { captureVisibleTab }, scripting: { executeScript } });
    vi.stubGlobal('createImageBitmap', createImageBitmap);
    vi.stubGlobal('OffscreenCanvas', OffscreenCanvasMock);

    const result = await captureScreenshot(21, 7, undefined, 'jpeg');

    expect(createImageBitmap).not.toHaveBeenCalled();
    expect(OffscreenCanvasMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      format: 'jpeg',
      width: 1920,
      height: 1080,
      cropped: false,
      scale: 1,
      quality: 0.82,
    });
  });

  it('skips blob.arrayBuffer() on oversized blob.size and jumps past impossible intermediate scales', async () => {
    const oversizedPng = minimalPng(4000, 3000, 700_000); // > MAX_SCREENSHOT_FRAME_BYTES once base64 encoded
    const viewport = { width: 2000, height: 1500, devicePixelRatio: 2 };
    const frameWithViewport = { visibility: 'visible', painted: true, scroll: { x: 0, y: 0 }, frame_at_ms: 12, viewport };
    const query = vi.fn(async () => [{ id: 21, windowId: 7, active: true }]);
    const captureVisibleTab = vi.fn(async () => `data:image/png;base64,${toBase64(oversizedPng)}`);
    const executeScript = scriptedInjection(viewport, [frameWithViewport, frameWithViewport]);
    const allocatedWidths: number[] = [];
    const oversizedArrayBuffer = vi.fn(async () => new ArrayBuffer(0));
    const smallBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    vi.stubGlobal('browser', { tabs: { query } });
    vi.stubGlobal('chrome', { tabs: { captureVisibleTab }, scripting: { executeScript } });
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 4000, height: 3000, close: vi.fn() })));
    vi.stubGlobal('OffscreenCanvas', vi.fn(function (this: unknown, width: number, height: number) {
      allocatedWidths.push(width);
      // 2.6MB at full scale (4000x3000), scaling with pixel area; scale 0.8 and 0.64 still clearly exceed budget.
      const simulatedSize = Math.round(2_600_000 * (width / 4000) * (height / 3000));
      return {
        getContext: vi.fn(() => ({ drawImage: vi.fn() })),
        convertToBlob: vi.fn(async () =>
          simulatedSize > 650_000
            ? { size: simulatedSize, arrayBuffer: oversizedArrayBuffer }
            : { size: smallBytes.byteLength, arrayBuffer: async () => smallBytes.buffer },
        ),
      };
    }));

    const result = await captureScreenshot(21, 7, undefined, 'png');

    // Never called arrayBuffer on blobs that already failed the blob.size pre-check.
    expect(oversizedArrayBuffer).not.toHaveBeenCalled();
    // Skipped intermediate scales 0.8 (3200px) and 0.64 (2560px), jumping from 1.0 (4000px) directly to 0.5 (2000px).
    expect(allocatedWidths).toEqual([4000, 2000]);
    expect(result.scale).toBe(0.5);
  });

  it('decodes only the 24-byte IHDR prefix (32 base64 chars) on uncropped PNG fast path', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 2000);
    try {
      // 100_001 bytes => ends with "==" padding, verifying exact base64 byteLength math.
      const png = minimalPng(1440, 900, 100_001 - 24);
      const b64 = toBase64(png);
      const viewport = { width: 720, height: 450, devicePixelRatio: 2 };
      const frameWithViewport = { visibility: 'visible', painted: true, scroll: { x: 0, y: 0 }, frame_at_ms: 20, viewport };
      const realAtob = globalThis.atob;
      const atobSpy = vi.fn((input: string) => realAtob(input));
      const createImageBitmap = vi.fn();
      const OffscreenCanvasMock = vi.fn();

      vi.stubGlobal('atob', atobSpy);
      vi.stubGlobal('browser', { tabs: { query: vi.fn(async () => [{ id: 21, windowId: 7, active: true }]) } });
      vi.stubGlobal('chrome', {
        tabs: { captureVisibleTab: vi.fn(async () => `data:image/png;base64,${b64}`) },
        scripting: { executeScript: scriptedInjection(viewport, [frameWithViewport, frameWithViewport]) },
      });
      vi.stubGlobal('createImageBitmap', createImageBitmap);
      vi.stubGlobal('OffscreenCanvas', OffscreenCanvasMock);

      const result = await captureScreenshot(21, 7, undefined, 'png');

      expect(createImageBitmap).not.toHaveBeenCalled();
      expect(OffscreenCanvasMock).not.toHaveBeenCalled();
      expect(atobSpy).toHaveBeenCalledTimes(1);
      expect(atobSpy.mock.calls[0]![0].length).toBe(32);
      expect(result.bytes).toBe(png.byteLength);
      expect(result.data).toBe(b64);
      expect(result.width).toBe(1440);
      expect(result.height).toBe(900);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('decodes only a header prefix for JPEG SOF and expands progressively when SOF lies past 64KB', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 3000);
    try {
      // Build a 140KB JPEG with two 36KB APP2 segments (72KB total) before SOF2 so the parser must expand past 4KB and 64KB.
      const segPayload = 36_000;
      const segLen = segPayload + 2;
      const sof = new Uint8Array([
        0xff, 0xc2, 0x00, 0x0b, 0x08,
        (1080 >> 8) & 0xff, 1080 & 0xff,
        (1920 >> 8) & 0xff, 1920 & 0xff,
        0x01, 0x01, 0x11, 0x00,
      ]);
      const totalBytes = 2 + (2 + segLen) * 2 + sof.length + 60_000 + 2;
      const jpeg = new Uint8Array(totalBytes);
      let pos = 0;
      jpeg[pos++] = 0xff; jpeg[pos++] = 0xd8;
      for (let s = 0; s < 2; s += 1) {
        jpeg[pos++] = 0xff; jpeg[pos++] = 0xe2;
        jpeg[pos++] = (segLen >> 8) & 0xff; jpeg[pos++] = segLen & 0xff;
        pos += segPayload;
      }
      jpeg.set(sof, pos);
      pos += sof.length + 60_000;
      jpeg[pos++] = 0xff; jpeg[pos++] = 0xd9;

      const b64 = toBase64(jpeg);
      const viewport = { width: 1920, height: 1080, devicePixelRatio: 1 };
      const frameWithViewport = { visibility: 'visible', painted: true, scroll: { x: 0, y: 0 }, frame_at_ms: 21, viewport };
      const realAtob = globalThis.atob;
      const atobSpy = vi.fn((input: string) => realAtob(input));
      const createImageBitmap = vi.fn();
      const OffscreenCanvasMock = vi.fn();

      vi.stubGlobal('atob', atobSpy);
      vi.stubGlobal('browser', { tabs: { query: vi.fn(async () => [{ id: 21, windowId: 7, active: true }]) } });
      vi.stubGlobal('chrome', {
        tabs: { captureVisibleTab: vi.fn(async () => `data:image/jpeg;base64,${b64}`) },
        scripting: { executeScript: scriptedInjection(viewport, [frameWithViewport, frameWithViewport]) },
      });
      vi.stubGlobal('createImageBitmap', createImageBitmap);
      vi.stubGlobal('OffscreenCanvas', OffscreenCanvasMock);

      const result = await captureScreenshot(21, 7, undefined, 'jpeg');

      expect(createImageBitmap).not.toHaveBeenCalled();
      expect(OffscreenCanvasMock).not.toHaveBeenCalled();
      // Never decoded the full 140KB payload (stopped once SOF2 was reached past 72KB).
      const maxDecodedChars = Math.max(...atobSpy.mock.calls.map((c: [string]) => c[0].length));
      expect(maxDecodedChars).toBeLessThan(b64.length);
      expect(result.bytes).toBe(jpeg.byteLength);
      expect(result.width).toBe(1920);
      expect(result.height).toBe(1080);
      expect(result.data).toBe(b64);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('probes lowest JPEG quality (0.24) immediately when 0.78 misses by >2x and skips impossible scales using 0.24 blob.size', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 4000);
    try {
      const oversizedJpeg = new Uint8Array(700_000);
      oversizedJpeg.set([0xff, 0xd8, 0xff, 0xe0]);
      const viewport = { width: 2000, height: 1500, devicePixelRatio: 2 };
      const frameWithViewport = { visibility: 'visible', painted: true, scroll: { x: 0, y: 0 }, frame_at_ms: 22, viewport };
      const attempts: Array<{ width: number; quality?: number }> = [];
      const smallBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

      vi.stubGlobal('browser', { tabs: { query: vi.fn(async () => [{ id: 21, windowId: 7, active: true }]) } });
      vi.stubGlobal('chrome', {
        tabs: { captureVisibleTab: vi.fn(async () => `data:image/jpeg;base64,${toBase64(oversizedJpeg)}`) },
        scripting: { executeScript: scriptedInjection(viewport, [frameWithViewport, frameWithViewport]) },
      });
      vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 4000, height: 3000, close: vi.fn() })));
      vi.stubGlobal('OffscreenCanvas', vi.fn(function (this: unknown, width: number, height: number) {
        const areaScale = (width / 4000) * (height / 3000);
        return {
          getContext: vi.fn(() => ({ drawImage: vi.fn() })),
          convertToBlob: vi.fn(async (opts: { quality?: number }) => {
            attempts.push({ width, quality: opts.quality });
            // At scale 1.0: q=0.78 => 3.5MB (>2x budget), q=0.24 => 2.5MB (still > budget, skips 0.8 & 0.64).
            // At scale 0.5 (areaScale 0.25): q=0.78 => 875KB (~1.3x), q=0.62 => fits.
            const baseAtFull = opts.quality === 0.24 ? 2_500_000 : opts.quality === 0.78 ? 3_500_000 : 2_800_000;
            const simulatedSize = Math.round(baseAtFull * areaScale);
            if (simulatedSize > 650_000) {
              return { size: simulatedSize, arrayBuffer: vi.fn(async () => new ArrayBuffer(0)) };
            }
            return { size: smallBytes.byteLength, arrayBuffer: async () => smallBytes.buffer };
          }),
        };
      }));

      const result = await captureScreenshot(21, 7, undefined, 'jpeg');

      // At scale 1.0 (4000px), only 0.78 and 0.24 were probed (skipped 0.62/0.48/0.34),
      // then area projection using 0.24's 2.5MB skipped scales 0.8 (3200px) and 0.64 (2560px) directly to 0.5 (2000px).
      expect(attempts.filter((a) => a.width === 4000).map((a) => a.quality)).toEqual([0.78, 0.24]);
      expect(attempts.some((a) => a.width === 3200 || a.width === 2560)).toBe(false);
      expect(result.scale).toBe(0.5);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('binary-searches intermediate JPEG qualities when 0.78 misses by >2x yet 0.24 fits', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 5000);
    try {
      const oversizedJpeg = new Uint8Array(700_000);
      oversizedJpeg.set([0xff, 0xd8, 0xff, 0xe0]);
      const viewport = { width: 1000, height: 1000, devicePixelRatio: 1 };
      const frameWithViewport = { visibility: 'visible', painted: true, scroll: { x: 0, y: 0 }, frame_at_ms: 23, viewport };
      const triedQualities: Array<number | undefined> = [];
      const smallBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

      vi.stubGlobal('browser', { tabs: { query: vi.fn(async () => [{ id: 21, windowId: 7, active: true }]) } });
      vi.stubGlobal('chrome', {
        tabs: { captureVisibleTab: vi.fn(async () => `data:image/jpeg;base64,${toBase64(oversizedJpeg)}`) },
        scripting: { executeScript: scriptedInjection(viewport, [frameWithViewport, frameWithViewport]) },
      });
      vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 1000, height: 1000, close: vi.fn() })));
      vi.stubGlobal('OffscreenCanvas', vi.fn(function () {
        return {
          getContext: vi.fn(() => ({ drawImage: vi.fn() })),
          convertToBlob: vi.fn(async (opts: { quality?: number }) => {
            triedQualities.push(opts.quality);
            // 0.78 => 1.8MB (>2x budget); 0.62 => 800KB (exceeds); 0.48 & 0.24 => fit.
            if (opts.quality === 0.78) return { size: 1_800_000, arrayBuffer: vi.fn(async () => new ArrayBuffer(0)) };
            if (opts.quality === 0.62) return { size: 800_000, arrayBuffer: vi.fn(async () => new ArrayBuffer(0)) };
            return { size: smallBytes.byteLength, arrayBuffer: async () => smallBytes.buffer };
          }),
        };
      }));

      const result = await captureScreenshot(21, 7, undefined, 'jpeg');

      expect(triedQualities).toEqual([0.78, 0.24, 0.48, 0.62]);
      expect(result.scale).toBe(1);
      expect(result.quality).toBe(0.48);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
