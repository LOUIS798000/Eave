/**
 * Desktop backdrop capture for the frosted blade.
 *
 * CSS cannot blur the desktop on Windows: `backdrop-filter` only sees our own
 * page, and the window is transparent, so there is nothing to sample. The
 * cheap, dependable alternative is to grab the few hundred pixels behind the
 * blade once, heavily downscale them (which *is* the blur) and paint the
 * result as the blade's own background. It costs ~100–200 KB of transient
 * memory and one GDI blit per open, versus a second window / DWM acrylic
 * pipeline that would fight the transparent, click-through window.
 *
 * GDI is used instead of `desktopCapturer` because the renderer runs with
 * hardware acceleration disabled; the WGC path behind `desktopCapturer` can
 * return black frames in that configuration, while BitBlt/StretchBlt always
 * works.
 */
import { nativeImage, screen } from 'electron'
import koffi from 'koffi'

type Rect = { x: number; y: number; width: number; height: number }

const SRCCOPY = 0x00cc0020
const HALFTONE = 4
const DIB_RGB_COLORS = 0
/** Downscale factor: 4 device pixels collapse into 1 backdrop pixel. */
const DOWNSCALE = 4
/** Never build a backdrop wider than this — the frost needs no detail. */
const MAX_BACKDROP_WIDTH = 320
/** Crisp cap for one-shot Liquid Glass wide-band capture (~0.75 MB, ~2–4ms GDI blit). */
const MAX_LIQUID_DIM = 960
/** 1:1 crisp cap for 30fps real-time Liquid Glass stream (~0.45 MB for top dock, ~1–2ms GDI blit). */
const MAX_LIQUID_LIVE_DIM = 720

export interface RawLiquidCapture {
  rgba: Uint8Array
  pixelWidth: number
  pixelHeight: number
  captureX: number
  captureY: number
  captureWidth: number
  captureHeight: number
}

type Gdi = {
  getDC: (hwnd: null) => unknown
  releaseDC: (hwnd: null, hdc: unknown) => number
  createCompatibleDC: (hdc: unknown) => unknown
  createCompatibleBitmap: (hdc: unknown, cx: number, cy: number) => unknown
  selectObject: (hdc: unknown, obj: unknown) => unknown
  deleteObject: (obj: unknown) => boolean
  deleteDC: (hdc: unknown) => boolean
  setStretchBltMode: (hdc: unknown, mode: number) => number
  bitBlt: (
    dest: unknown,
    x: number,
    y: number,
    w: number,
    h: number,
    src: unknown,
    sx: number,
    sy: number,
    rop: number
  ) => boolean
  stretchBlt: (
    dest: unknown,
    x: number,
    y: number,
    w: number,
    h: number,
    src: unknown,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    rop: number
  ) => boolean
  getDIBits: (
    hdc: unknown,
    hbm: unknown,
    start: number,
    lines: number,
    bits: Buffer,
    bmi: Buffer,
    usage: number
  ) => number
}

let gdi: Gdi | null = null
let gdiUnavailable = false

function loadGdi(): Gdi | null {
  if (process.platform !== 'win32') return null
  if (gdi) return gdi
  if (gdiUnavailable) return null
  try {
    const user32 = koffi.load('user32.dll')
    const gdi32 = koffi.load('gdi32.dll')
    gdi = {
      getDC: user32.func('void *GetDC(void *hWnd)') as Gdi['getDC'],
      releaseDC: user32.func('int ReleaseDC(void *hWnd, void *hDC)') as Gdi['releaseDC'],
      createCompatibleDC: gdi32.func('void *CreateCompatibleDC(void *hdc)') as Gdi['createCompatibleDC'],
      createCompatibleBitmap: gdi32.func(
        'void *CreateCompatibleBitmap(void *hdc, int cx, int cy)'
      ) as Gdi['createCompatibleBitmap'],
      selectObject: gdi32.func('void *SelectObject(void *hdc, void *obj)') as Gdi['selectObject'],
      deleteObject: gdi32.func('bool DeleteObject(void *obj)') as Gdi['deleteObject'],
      deleteDC: gdi32.func('bool DeleteDC(void *hdc)') as Gdi['deleteDC'],
      setStretchBltMode: gdi32.func('int SetStretchBltMode(void *hdc, int mode)') as Gdi['setStretchBltMode'],
      bitBlt: gdi32.func(
        'bool BitBlt(void *hdcDest, int x, int y, int w, int h, void *hdcSrc, int sx, int sy, uint32 rop)'
      ) as Gdi['bitBlt'],
      stretchBlt: gdi32.func(
        'bool StretchBlt(void *hdcDest, int x, int y, int w, int h, void *hdcSrc, int sx, int sy, int sw, int sh, uint32 rop)'
      ) as Gdi['stretchBlt'],
      getDIBits: gdi32.func(
        'int GetDIBits(void *hdc, void *hbm, uint32 start, uint32 lines, void *bits, void *bmi, uint32 usage)'
      ) as Gdi['getDIBits']
    }
    return gdi
  } catch (err) {
    gdiUnavailable = true
    console.warn('[Backdrop] GDI capture unavailable:', err)
    return null
  }
}

function bitmapInfoHeader(width: number, height: number): Buffer {
  const bmi = Buffer.alloc(44)
  bmi.writeUInt32LE(40, 0) // biSize
  bmi.writeInt32LE(width, 4) // biWidth
  bmi.writeInt32LE(-height, 8) // biHeight (negative = top-down rows)
  bmi.writeUInt16LE(1, 12) // biPlanes
  bmi.writeUInt16LE(32, 14) // biBitCount
  bmi.writeUInt32LE(0, 16) // biCompression = BI_RGB
  bmi.writeUInt32LE(width * height * 4, 20) // biSizeImage
  return bmi
}

/**
 * Capture the desktop behind `bounds` (DIP) and return it as a small PNG data
 * URL. `null` means "no backdrop available" — callers fall back to the flat
 * white frost. Must be called while our own window is not painted over the
 * area, otherwise the blade is captured instead of the desktop.
 */
export function captureBackdrop(bounds: Rect, highDetail = false): string | null {
  const api = loadGdi()
  if (!api) return null

  const display = screen.getDisplayMatching(bounds)
  const scale = display?.scaleFactor ?? 1
  const phys =
    typeof screen.dipToScreenRect === 'function'
      ? screen.dipToScreenRect(null, bounds)
      : {
          x: bounds.x * scale,
          y: bounds.y * scale,
          width: bounds.width * scale,
          height: bounds.height * scale
        }
  const sx = Math.round(phys.x)
  const sy = Math.round(phys.y)
  const sw = Math.max(1, Math.round(phys.width))
  const sh = Math.max(1, Math.round(phys.height))

  const baseDownscale = highDetail ? 2 : DOWNSCALE
  const maxWidth = highDetail ? 640 : MAX_BACKDROP_WIDTH
  const factor = Math.max(baseDownscale, Math.ceil((sw / maxWidth) * 1))
  const dw = Math.max(1, Math.round(sw / factor))
  const dh = Math.max(1, Math.round(sh / factor))

  let hdcScreen: unknown = null
  let hdcMem: unknown = null
  let hbm: unknown = null
  let previous: unknown = null
  try {
    hdcScreen = api.getDC(null)
    if (!hdcScreen) return null
    hdcMem = api.createCompatibleDC(hdcScreen)
    if (!hdcMem) return null
    hbm = api.createCompatibleBitmap(hdcScreen, dw, dh)
    if (!hbm) return null
    previous = api.selectObject(hdcMem, hbm)
    // HALFTONE averages the source pixels while shrinking, which pre-blurs the
    // backdrop instead of point-sampling it into noise.
    api.setStretchBltMode(hdcMem, HALFTONE)
    const blit = api.stretchBlt(hdcMem, 0, 0, dw, dh, hdcScreen, sx, sy, sw, sh, SRCCOPY)
    if (!blit) return null

    // GetDIBits refuses to read a bitmap that is still selected into a DC.
    if (previous) {
      api.selectObject(hdcMem, previous)
      previous = null
    }

    const bits = Buffer.alloc(dw * dh * 4)
    const bmi = bitmapInfoHeader(dw, dh)
    const lines = api.getDIBits(hdcScreen, hbm, 0, dh, bits, bmi, DIB_RGB_COLORS)
    if (!lines) return null

    // GDI leaves the alpha byte of a 32bpp BI_RGB DIB at 0, which would make
    // the whole snapshot fully transparent once nativeImage reads it as BGRA.
    for (let i = 3; i < bits.length; i += 4) bits[i] = 0xff

    const image = nativeImage.createFromBitmap(bits, { width: dw, height: dh })
    if (image.isEmpty()) return null
    const url = image.toDataURL()
    return url.length > 32 ? url : null
  } catch (err) {
    console.warn('[Backdrop] Capture failed:', err)
    return null
  } finally {
    try {
      if (hdcMem && previous) api.selectObject(hdcMem, previous)
      if (hbm) api.deleteObject(hbm)
      if (hdcMem) api.deleteDC(hdcMem)
      if (hdcScreen) api.releaseDC(null, hdcScreen)
    } catch {
      /* ignore cleanup failures */
    }
  }
}

/**
 * Fast 32-bit word-at-a-time BGRA -> opaque RGBA conversion (3-5x faster than
 * per-byte loops on x64 little-endian CPUs, with byte-loop fallback if unaligned).
 */
export function convertBgraToRgbaInto(src: Uint8Array | Buffer, dst: Uint8Array): void {
  const len = src.length
  if (
    len >= 4 &&
    (src.byteOffset & 3) === 0 &&
    (dst.byteOffset & 3) === 0 &&
    (len & 3) === 0
  ) {
    const pixelCount = len >>> 2
    const s32 = new Uint32Array(src.buffer, src.byteOffset, pixelCount)
    const d32 = new Uint32Array(dst.buffer, dst.byteOffset, pixelCount)
    for (let i = 0; i < pixelCount; i++) {
      const v = s32[i]
      // Little-endian BGRA (A<<24 | R<<16 | G<<8 | B) -> opaque RGBA (0xff<<24 | B<<16 | G<<8 | R)
      d32[i] = (0xff000000 | ((v & 0x000000ff) << 16) | (v & 0x0000ff00) | ((v >>> 16) & 0x000000ff)) >>> 0
    }
    return
  }
  for (let i = 0; i < len; i += 4) {
    const b = src[i]
    dst[i] = src[i + 2]
    dst[i + 1] = src[i + 1]
    dst[i + 2] = b
    dst[i + 3] = 0xff
  }
}

/**
 * Fast crisp raw RGBA desktop capture for the Liquid Glass optical refraction
 * engine. Skips PNG compression completely (~2–4ms GDI BitBlt/StretchBlt + GetDIBits),
 * preserving crisp desktop details so Snell's-law refraction and 5-band prism
 * dispersion bend real icons, window edges, and text clearly.
 */
export function captureLiquidDesktopRaw(bounds: Rect): RawLiquidCapture | null {
  const api = loadGdi()
  if (!api) return null
  if (bounds.width < 8 || bounds.height < 8) return null

  const display = screen.getDisplayMatching(bounds)
  const scale = display?.scaleFactor ?? 1
  const phys =
    typeof screen.dipToScreenRect === 'function'
      ? screen.dipToScreenRect(null, bounds)
      : {
          x: bounds.x * scale,
          y: bounds.y * scale,
          width: bounds.width * scale,
          height: bounds.height * scale
        }
  const sx = Math.round(phys.x)
  const sy = Math.round(phys.y)
  const sw = Math.max(1, Math.round(phys.width))
  const sh = Math.max(1, Math.round(phys.height))

  // Target crisp DIP-equivalent pixels capped at MAX_LIQUID_DIM on the longest axis.
  const longestDip = Math.max(bounds.width, bounds.height)
  const dimScale = Math.min(1, MAX_LIQUID_DIM / Math.max(1, longestDip))
  const dw = Math.max(8, Math.round(bounds.width * dimScale))
  const dh = Math.max(8, Math.round(bounds.height * dimScale))

  let hdcScreen: unknown = null
  let hdcMem: unknown = null
  let hbm: unknown = null
  let previous: unknown = null
  try {
    hdcScreen = api.getDC(null)
    if (!hdcScreen) return null
    hdcMem = api.createCompatibleDC(hdcScreen)
    if (!hdcMem) return null
    hbm = api.createCompatibleBitmap(hdcScreen, dw, dh)
    if (!hbm) return null
    previous = api.selectObject(hdcMem, hbm)
    let blit: boolean
    if (dw === sw && dh === sh) {
      blit = api.bitBlt(hdcMem, 0, 0, dw, dh, hdcScreen, sx, sy, SRCCOPY)
    } else {
      api.setStretchBltMode(hdcMem, HALFTONE)
      blit = api.stretchBlt(hdcMem, 0, 0, dw, dh, hdcScreen, sx, sy, sw, sh, SRCCOPY)
    }
    if (!blit) return null

    if (previous) {
      api.selectObject(hdcMem, previous)
      previous = null
    }

    const bits = Buffer.allocUnsafe(dw * dh * 4)
    const bmi = bitmapInfoHeader(dw, dh)
    const lines = api.getDIBits(hdcScreen, hbm, 0, dh, bits, bmi, DIB_RGB_COLORS)
    if (!lines) return null

    // Convert BGRA -> RGBA in-place with opaque alpha (zero extra allocation).
    const rgba = new Uint8Array(bits.buffer, bits.byteOffset, bits.byteLength)
    convertBgraToRgbaInto(bits, rgba)

    return {
      rgba,
      pixelWidth: dw,
      pixelHeight: dh,
      captureX: bounds.x,
      captureY: bounds.y,
      captureWidth: bounds.width,
      captureHeight: bounds.height
    }
  } catch (err) {
    console.warn('[Backdrop] Raw Liquid capture failed:', err)
    return null
  } finally {
    try {
      if (hdcMem && previous) api.selectObject(hdcMem, previous)
      if (hbm) api.deleteObject(hbm)
      if (hdcMem) api.deleteDC(hdcMem)
      if (hdcScreen) api.releaseDC(null, hdcScreen)
    } catch {
      /* ignore cleanup failures */
    }
  }
}

/** Fast 192-sample FNV-1a dirty hash over raw BGRA bytes (~0.01ms) to skip unchanged frames. */
export function computeFrameDirtyHash(buf: Uint8Array | Buffer): number {
  const len = buf.length
  if (len < 4) return 0
  const pixelCount = len >>> 2
  const stride = Math.max(1, (pixelCount / 192) | 0)
  let h = 2166136261 >>> 0
  for (let p = 0; p < pixelCount; p += stride) {
    const o = p << 2
    h ^= buf[o]
    h = Math.imul(h, 16777619) >>> 0
    h ^= buf[o + 1]
    h = Math.imul(h, 16777619) >>> 0
    h ^= buf[o + 2]
    h = Math.imul(h, 16777619) >>> 0
  }
  return h
}

/**
 * Reusable zero-allocation GDI screen capturer for 30 FPS real-time Liquid Glass.
 * Keeps its compatible DC, bitmap, and DIB buffer alive across frames while the
 * panel is open, and releases all GDI handles cleanly in `dispose()` on close.
 */
export class LiveLiquidCapturer {
  private hdcMem: unknown = null
  private hbm: unknown = null
  private dw = 0
  private dh = 0
  private bits: Buffer | null = null
  private outRgba: Uint8Array | null = null
  private bmi: Buffer | null = null
  private lastHash = -1
  private lastBoundsKey = ''

  /**
   * Capture the live desktop behind `bounds` (caller must have applied
   * `WDA_EXCLUDEFROMCAPTURE` to Eave's window).
   * Returns:
   *   - `'unchanged'` when the desktop behind the window did not change since last frame,
   *   - `RawLiquidCapture` when a fresh frame is ready,
   *   - `null` if GDI capture is unavailable or failed.
   */
  capture(bounds: Rect, force = false): RawLiquidCapture | 'unchanged' | null {
    const api = loadGdi()
    if (!api) return null
    if (bounds.width < 8 || bounds.height < 8) return null

    const display = screen.getDisplayMatching(bounds)
    const scale = display?.scaleFactor ?? 1
    const phys =
      typeof screen.dipToScreenRect === 'function'
        ? screen.dipToScreenRect(null, bounds)
        : {
            x: bounds.x * scale,
            y: bounds.y * scale,
            width: bounds.width * scale,
            height: bounds.height * scale
          }
    const sx = Math.round(phys.x)
    const sy = Math.round(phys.y)
    const sw = Math.max(1, Math.round(phys.width))
    const sh = Math.max(1, Math.round(phys.height))

    const longestDip = Math.max(bounds.width, bounds.height)
    const dimScale = Math.min(1, MAX_LIQUID_LIVE_DIM / Math.max(1, longestDip))
    const dw = Math.max(8, Math.round(bounds.width * dimScale))
    const dh = Math.max(8, Math.round(bounds.height * dimScale))

    let hdcScreen: unknown = null
    let previous: unknown = null
    try {
      hdcScreen = api.getDC(null)
      if (!hdcScreen) return null

      if (!this.hdcMem || !this.hbm || this.dw !== dw || this.dh !== dh) {
        this.releaseGdiResources()
        this.hdcMem = api.createCompatibleDC(hdcScreen)
        if (!this.hdcMem) return null
        // StretchBlt mode persists on the DC; configure once per allocation.
        api.setStretchBltMode(this.hdcMem, HALFTONE)
        this.hbm = api.createCompatibleBitmap(hdcScreen, dw, dh)
        if (!this.hbm) {
          this.releaseGdiResources()
          return null
        }
        this.dw = dw
        this.dh = dh
        const byteLen = dw * dh * 4
        this.bits = Buffer.allocUnsafe(byteLen)
        this.outRgba = new Uint8Array(byteLen)
        this.bmi = bitmapInfoHeader(dw, dh)
        this.lastHash = -1
      }

      previous = api.selectObject(this.hdcMem, this.hbm)
      const blit =
        dw === sw && dh === sh
          ? api.bitBlt(this.hdcMem, 0, 0, dw, dh, hdcScreen, sx, sy, SRCCOPY)
          : api.stretchBlt(this.hdcMem, 0, 0, dw, dh, hdcScreen, sx, sy, sw, sh, SRCCOPY)
      if (previous) {
        api.selectObject(this.hdcMem, previous)
        previous = null
      }
      if (!blit || !this.bits || !this.outRgba || !this.bmi) return null

      const lines = api.getDIBits(hdcScreen, this.hbm, 0, dh, this.bits, this.bmi, DIB_RGB_COLORS)
      if (!lines) return null

      const boundsKey = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`
      const hash = computeFrameDirtyHash(this.bits)
      if (!force && hash === this.lastHash && boundsKey === this.lastBoundsKey) {
        return 'unchanged'
      }
      this.lastHash = hash
      this.lastBoundsKey = boundsKey

      // Convert BGRA -> RGBA into the reused Uint8Array (zero per-frame heap allocation;
      // Electron's webContents.send() serializes synchronously on the calling tick).
      convertBgraToRgbaInto(this.bits, this.outRgba)

      return {
        rgba: this.outRgba,
        pixelWidth: dw,
        pixelHeight: dh,
        captureX: bounds.x,
        captureY: bounds.y,
        captureWidth: bounds.width,
        captureHeight: bounds.height
      }
    } catch {
      return null
    } finally {
      try {
        if (this.hdcMem && previous) api.selectObject(this.hdcMem, previous)
        if (hdcScreen) api.releaseDC(null, hdcScreen)
      } catch {
        /* ignore */
      }
    }
  }

  resetDirty(): void {
    this.lastHash = -1
    this.lastBoundsKey = ''
  }

  private releaseGdiResources(): void {
    const api = loadGdi()
    try {
      if (api && this.hbm) api.deleteObject(this.hbm)
      if (api && this.hdcMem) api.deleteDC(this.hdcMem)
    } catch {
      /* ignore */
    }
    this.hbm = null
    this.hdcMem = null
    this.dw = 0
    this.dh = 0
    this.bits = null
    this.outRgba = null
    this.bmi = null
  }

  dispose(): void {
    this.releaseGdiResources()
    this.resetDirty()
  }
}
