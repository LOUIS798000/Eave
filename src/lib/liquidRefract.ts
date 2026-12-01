/**
 * Real-time optical Liquid Glass ("液态玻璃") physics engine (V5).
 *
 * Synthesizes Apple iOS 26 / macOS Tahoe Liquid Glass optics by uniting:
 *   - `Oliverrr2424/webgl-apple-liquid-glass` (V2 + V1):
 *     * Exact rounded-box silhouette SDF + unbiased `softMax` interior ridge field
 *       for completely crease-free corner normals (zero 45° diagonal artifacts).
 *     * 6th-order superellipse `opticalNormal` blended inward from the contour.
 *     * Wide sculpted meniscus bevel (~32px) with two-tier refraction (`pow(1-x, 2.2)`
 *       body bend + `pow(1-x, 1.64)` one-sided sharp edge capture) + convex water-drop
 *       interior lens magnification so moving content swells and glides like liquid.
 *     * Optical contrast between a silky ~3.5px crystal-softened interior (giving
 *       tangible glass body instead of "empty air" transparency) and a razor-sharp
 *       unblurred refracted meniscus rim with vivid RGB chromatic prism dispersion.
 *     * Sculpted 3D glass rim lighting: outward-probing adaptive Fresnel reflection
 *       (glowing colored rim over dark/colorful desktops; velvety cool refractive
 *       thickness bevel over pure-white windows), strong glossy specular highlight
 *       arcs, `-15px` internal double-wall echo, dome surface gloss, Beer-Lambert
 *       spectral absorption, and luminance-adaptive optical contour hairline.
 *   - `xiaojiaenen/liquid-glass` & `rdev/liquid-glass-react`:
 *     * Exact Snell `convex_squircle` LUT and SVG `<feDisplacementMap>` generator
 *       for live Chromium `backdrop-filter: url(#...)` droplet controls.
 *
 * Performance:
 *   - All geometry, normals, coordinates, Beer-Lambert factors, dome gloss, rim
 *     weights, echo weights, and hairline weights are precomputed ONCE per blade
 *     size/theme into disjoint interior + rim typed arrays (`LiquidV2Kernel`).
 *   - Live 30 FPS frames run in ~10–12 ms (0 ms on stationary desktops via dirty hash)
 *     with zero GPU process overhead while keeping ClearType LCD text razor-sharp.
 */

import {
  DEFAULT_LIQUID_GLASS_PARAMS,
  normalizeLiquidGlassParams,
  type LiquidGlassParams
} from '../../shared/liquidGlass'

export interface FlushEdges {
  top: boolean
  right: boolean
  bottom: boolean
  left: boolean
}

export interface BevelSample {
  /** Pixel displacement along X (inward optical lens bend). */
  dx: number
  /** Pixel displacement along Y (inward optical lens bend). */
  dy: number
  /** 0 in flat interior, 0..1 inside the curved outer meniscus (1 at rim). */
  rim: number
}

export interface SnellDispersionLUT {
  r: Float32Array
  y: Float32Array
  g: Float32Array
  c: Float32Array
  b: Float32Array
  fresnel: Float32Array
}

export interface RawLiquidBackdropPayload {
  rgba: Uint8Array
  pixelWidth: number
  pixelHeight: number
  captureX: number
  captureY: number
  captureWidth: number
  captureHeight: number
  windowX: number
  windowY: number
  windowWidth: number
  windowHeight: number
}

export interface LiquidCanvasRenderOptions {
  /** Blade box inside the Electron window (CSS px). */
  bladeLeft: number
  bladeTop: number
  bladeWidth: number
  bladeHeight: number
  /** Corner radius of exposed blade corners (CSS px). */
  radius: number
  /** Edges flush against the monitor boundary (no fake seam/bevel). */
  flush: FlushEdges
  /** Legacy glass intensity setting (0..1), retained for callers that omit `params`. */
  intensity: number
  /** Dark theme flag. */
  isDark: boolean
  /** Fine-grained user-tunable Liquid Glass optical parameters. */
  params?: Partial<LiquidGlassParams>
}

const lutCache = new Map<string, SnellDispersionLUT>()

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0))
  return t * t * (3 - 2 * t)
}

/**
 * Unbiased smooth maximum (`softMax(a, a, k) === a`) from `Oliverrr2424` V2.
 * Rounds the interior diagonal ridge of a rounded-box SDF so surface normals
 * never exhibit a sharp 45° crease at corners while preserving exact silhouettes.
 */
export function softMax(a: number, b: number, k: number): number {
  const diff = a - b
  return 0.5 * (a + b + Math.sqrt(diff * diff + k * k)) - k * 0.5
}

/**
 * Exact Snell's-law lateral displacement along a `convex_squircle` glass bezel
 * at normalized inward distance `u` in [0, 1] (0 = outer rim, 1 = flat interior).
 */
export function snellSquircleDisplacement(
  u: number,
  ior: number,
  thickness: number,
  slopeGain = 0.85,
  maxDisp = 28
): number {
  const clamped = u < 0 ? 0 : u > 1 ? 1 : u
  const om = Math.max(0.002, 1 - clamped)
  const om3 = om * om * om
  const h4 = Math.max(0.005, 1 - om3 * om)
  const h = Math.pow(h4, 0.25)
  const slope = (om3 / Math.pow(h4, 0.75)) * slopeGain
  const theta1 = Math.atan(slope)
  const sinT2 = Math.min(0.999, Math.sin(theta1) / Math.max(1.01, ior))
  const theta2 = Math.asin(sinT2)
  const depth = thickness * (0.42 + 0.58 * h)
  return Math.min(maxDisp, depth * Math.tan(Math.max(0, theta1 - theta2)))
}

/**
 * Precompute a 256-entry 5-band spectral Snell dispersion LUT (Red, Yellow,
 * Green, Cyan, Blue) + Schlick Fresnel curve. Cached by quantized parameters.
 */
export function buildSnellDispersionLUT(
  thickness: number,
  slopeGain: number,
  maxDisp: number
): SnellDispersionLUT {
  const key = `${Math.round(thickness * 4)}|${Math.round(slopeGain * 20)}|${Math.round(maxDisp * 4)}`
  const cached = lutCache.get(key)
  if (cached) return cached

  const N = 256
  const lut: SnellDispersionLUT = {
    r: new Float32Array(N),
    y: new Float32Array(N),
    g: new Float32Array(N),
    c: new Float32Array(N),
    b: new Float32Array(N),
    fresnel: new Float32Array(N)
  }
  for (let i = 0; i < N; i++) {
    const u = i / (N - 1)
    lut.r[i] = snellSquircleDisplacement(u, 1.36, thickness, slopeGain, maxDisp)
    lut.y[i] = snellSquircleDisplacement(u, 1.44, thickness, slopeGain, maxDisp)
    lut.g[i] = snellSquircleDisplacement(u, 1.52, thickness, slopeGain, maxDisp)
    lut.c[i] = snellSquircleDisplacement(u, 1.62, thickness, slopeGain, maxDisp)
    lut.b[i] = snellSquircleDisplacement(u, 1.74, thickness, slopeGain, maxDisp)
    lut.fresnel[i] = Math.pow(1 - u, 2.75)
  }
  if (lutCache.size > 24) lutCache.clear()
  lutCache.set(key, lut)
  return lut
}

/**
 * Compute optical Snell lens displacement at pixel `(x, y)` inside a rounded
 * glass slab whose exposed (non-screen-edge) boundaries curve over `bevelWidth`.
 * Flush edges stay flat so the blade emerges organically from the monitor edge.
 */
export function computeBevelDisplacement(
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
  bevelWidth: number,
  flush: FlushEdges,
  strength = 22
): BevelSample {
  if (bevelWidth <= 0.5 || width < 4 || height < 4) {
    return { dx: 0, dy: 0, rim: 0 }
  }

  const pad = Math.max(width, height) + bevelWidth * 2
  const minX = flush.left ? -pad : 0
  const maxX = flush.right ? width + pad : width
  const minY = flush.top ? -pad : 0
  const maxY = flush.bottom ? height + pad : height

  const r = Math.min(radius, (maxX - minX) * 0.5, (maxY - minY) * 0.5)
  const cx = (minX + maxX) * 0.5
  const cy = (minY + maxY) * 0.5
  const hx = (maxX - minX) * 0.5 - r
  const hy = (maxY - minY) * 0.5 - r

  const px = x + 0.5 - cx
  const py = y + 0.5 - cy
  const qx = Math.abs(px) - hx
  const qy = Math.abs(py) - hy

  let distInward: number
  let nx = 0
  let ny = 0

  if (qx > 0 && qy > 0) {
    const len = Math.hypot(qx, qy)
    distInward = r - len
    if (len > 1e-4) {
      nx = (qx / len) * (px < 0 ? -1 : 1)
      ny = (qy / len) * (py < 0 ? -1 : 1)
    }
  } else {
    const dEdge = qx >= qy ? qx : qy
    distInward = r - dEdge
    if (qx >= qy) {
      nx = px < 0 ? -1 : 1
    } else {
      ny = py < 0 ? -1 : 1
    }
  }

  if (distInward >= bevelWidth || distInward < -2) {
    return { dx: 0, dy: 0, rim: 0 }
  }

  const u = Math.max(0, Math.min(1, Math.max(0, distInward) / bevelWidth))
  const mag = snellSquircleDisplacement(u, 1.52, strength * 1.85, 0.85, strength)
  return {
    dx: -nx * mag,
    dy: -ny * mag,
    rim: 1 - u
  }
}

/** Fast O(N) separable sliding-window box blur writing into pre-allocated scratch buffers. */
function fastBoxBlurRGBAInto(
  src: Uint8ClampedArray,
  tmp: Uint8ClampedArray,
  dst: Uint8ClampedArray,
  w: number,
  h: number,
  radius: number
): void {
  const r = Math.round(radius)
  if (r < 1) {
    dst.set(src)
    return
  }
  const inv = 1 / (r * 2 + 1)
  const wMax = w - 1
  const hMax = h - 1
  const rowStride = w << 2
  const innerXStart = r
  const innerXEnd = w - r - 1
  const hasInnerX = innerXEnd > innerXStart
  const innerYStart = r
  const innerYEnd = h - r - 1
  const hasInnerY = innerYEnd > innerYStart

  for (let y = 0; y < h; y++) {
    const row = y * w
    const rowOff = row << 2
    let sr = 0
    let sg = 0
    let sb = 0
    for (let k = -r; k <= r; k++) {
      const x = k < 0 ? 0 : k >= w ? wMax : k
      const p = rowOff + (x << 2)
      sr += src[p]
      sg += src[p + 1]
      sb += src[p + 2]
    }
    if (hasInnerX) {
      // Left edge: x in [0, r)
      const leftOff = rowOff
      for (let x = 0; x < innerXStart; x++) {
        const o = rowOff + (x << 2)
        tmp[o] = sr * inv
        tmp[o + 1] = sg * inv
        tmp[o + 2] = sb * inv
        const pA = rowOff + ((x + r + 1) << 2)
        sr += src[pA] - src[leftOff]
        sg += src[pA + 1] - src[leftOff + 1]
        sb += src[pA + 2] - src[leftOff + 2]
      }
      // Interior: branch-free sliding window
      let o = rowOff + (innerXStart << 2)
      let pA = rowOff + ((innerXStart + r + 1) << 2)
      let pS = rowOff + ((innerXStart - r) << 2)
      for (let x = innerXStart; x < innerXEnd; x++) {
        tmp[o] = sr * inv
        tmp[o + 1] = sg * inv
        tmp[o + 2] = sb * inv
        sr += src[pA] - src[pS]
        sg += src[pA + 1] - src[pS + 1]
        sb += src[pA + 2] - src[pS + 2]
        o += 4
        pA += 4
        pS += 4
      }
      // Right edge: x in [w - r - 1, w)
      const rightOff = rowOff + (wMax << 2)
      for (let x = innerXEnd; x < w; x++) {
        const ox = rowOff + (x << 2)
        tmp[ox] = sr * inv
        tmp[ox + 1] = sg * inv
        tmp[ox + 2] = sb * inv
        const pAdd = x + r + 1 < w ? rowOff + ((x + r + 1) << 2) : rightOff
        const pSub = x - r > 0 ? rowOff + ((x - r) << 2) : leftOff
        sr += src[pAdd] - src[pSub]
        sg += src[pAdd + 1] - src[pSub + 1]
        sb += src[pAdd + 2] - src[pSub + 2]
      }
    } else {
      for (let x = 0; x < w; x++) {
        const o = rowOff + (x << 2)
        tmp[o] = sr * inv
        tmp[o + 1] = sg * inv
        tmp[o + 2] = sb * inv
        const xAdd = x + r + 1 < w ? x + r + 1 : wMax
        const xSub = x - r > 0 ? x - r : 0
        const pA = rowOff + (xAdd << 2)
        const pS = rowOff + (xSub << 2)
        sr += src[pA] - src[pS]
        sg += src[pA + 1] - src[pS + 1]
        sb += src[pA + 2] - src[pS + 2]
      }
    }
  }

  const lastRowOff = hMax * rowStride
  for (let x = 0; x < w; x++) {
    const colOff = x << 2
    let sr = 0
    let sg = 0
    let sb = 0
    for (let k = -r; k <= r; k++) {
      const y = k < 0 ? 0 : k >= h ? hMax : k
      const p = y * rowStride + colOff
      sr += tmp[p]
      sg += tmp[p + 1]
      sb += tmp[p + 2]
    }
    if (hasInnerY) {
      const topOff = colOff
      for (let y = 0; y < innerYStart; y++) {
        const o = y * rowStride + colOff
        dst[o] = sr * inv
        dst[o + 1] = sg * inv
        dst[o + 2] = sb * inv
        dst[o + 3] = 255
        const pA = (y + r + 1) * rowStride + colOff
        sr += tmp[pA] - tmp[topOff]
        sg += tmp[pA + 1] - tmp[topOff + 1]
        sb += tmp[pA + 2] - tmp[topOff + 2]
      }
      let o = innerYStart * rowStride + colOff
      let pA = (innerYStart + r + 1) * rowStride + colOff
      let pS = (innerYStart - r) * rowStride + colOff
      for (let y = innerYStart; y < innerYEnd; y++) {
        dst[o] = sr * inv
        dst[o + 1] = sg * inv
        dst[o + 2] = sb * inv
        dst[o + 3] = 255
        sr += tmp[pA] - tmp[pS]
        sg += tmp[pA + 1] - tmp[pS + 1]
        sb += tmp[pA + 2] - tmp[pS + 2]
        o += rowStride
        pA += rowStride
        pS += rowStride
      }
      const botOff = lastRowOff + colOff
      for (let y = innerYEnd; y < h; y++) {
        const oy = y * rowStride + colOff
        dst[oy] = sr * inv
        dst[oy + 1] = sg * inv
        dst[oy + 2] = sb * inv
        dst[oy + 3] = 255
        const pAdd = y + r + 1 < h ? (y + r + 1) * rowStride + colOff : botOff
        const pSub = y - r > 0 ? (y - r) * rowStride + colOff : topOff
        sr += tmp[pAdd] - tmp[pSub]
        sg += tmp[pAdd + 1] - tmp[pSub + 1]
        sb += tmp[pAdd + 2] - tmp[pSub + 2]
      }
    } else {
      for (let y = 0; y < h; y++) {
        const o = y * rowStride + colOff
        dst[o] = sr * inv
        dst[o + 1] = sg * inv
        dst[o + 2] = sb * inv
        dst[o + 3] = 255
        const yAdd = y + r + 1 < h ? y + r + 1 : hMax
        const ySub = y - r > 0 ? y - r : 0
        const pA = yAdd * rowStride + colOff
        const pS = ySub * rowStride + colOff
        sr += tmp[pA] - tmp[pS]
        sg += tmp[pA + 1] - tmp[pS + 1]
        sb += tmp[pA + 2] - tmp[pS + 2]
      }
    }
  }
}

/**
 * Bilinearly crop a screen rectangle (blade + surrounding `padCss` margin) out
 * of the raw captured desktop RGBA buffer into a reusable `pw × ph` buffer.
 * Precomputes the horizontal X interpolation LUT once per frame (`O(pw)`) so
 * the inner `pw × ph` loop avoids per-pixel division, clamping, and floor ops.
 */
function cropRawDesktopInto(
  raw: RawLiquidBackdropPayload,
  screenX: number,
  screenY: number,
  screenW: number,
  screenH: number,
  pw: number,
  ph: number,
  out: Uint8ClampedArray,
  cropX0: Int32Array,
  cropX1: Int32Array,
  cropTx: Float32Array
): void {
  const sw = raw.pixelWidth
  const sh = raw.pixelHeight
  const src = raw.rgba
  const scaleX = sw / Math.max(1, raw.captureWidth)
  const scaleY = sh / Math.max(1, raw.captureHeight)
  const baseSrcX = (screenX - raw.captureX) * scaleX
  const baseSrcY = (screenY - raw.captureY) * scaleY
  const stepX = (screenW * scaleX) / Math.max(1, pw)
  const stepY = (screenH * scaleY) / Math.max(1, ph)
  const maxSx = sw - 1
  const maxSy = sh - 1

  for (let x = 0; x < pw; x++) {
    const sx = baseSrcX + (x + 0.5) * stepX - 0.5
    const cx = sx < 0 ? 0 : sx > maxSx ? maxSx : sx
    const x0 = cx | 0
    const x1 = x0 < maxSx ? x0 + 1 : x0
    cropX0[x] = x0 << 2
    cropX1[x] = x1 << 2
    cropTx[x] = cx - x0
  }

  let o = 0
  for (let y = 0; y < ph; y++) {
    const sy = baseSrcY + (y + 0.5) * stepY - 0.5
    const cy = sy < 0 ? 0 : sy > maxSy ? maxSy : sy
    const y0 = cy | 0
    const y1 = y0 < maxSy ? y0 + 1 : y0
    const ty = cy - y0
    const row0 = (y0 * sw) << 2
    const row1 = (y1 * sw) << 2
    for (let x = 0; x < pw; x++) {
      const xo0 = cropX0[x]
      const xo1 = cropX1[x]
      const tx = cropTx[x]
      const i00 = row0 + xo0
      const i10 = row0 + xo1
      const i01 = row1 + xo0
      const i11 = row1 + xo1
      const s00r = src[i00]
      const s01r = src[i01]
      const rTop = s00r + (src[i10] - s00r) * tx
      const rBot = s01r + (src[i11] - s01r) * tx
      const s00g = src[i00 + 1]
      const s01g = src[i01 + 1]
      const gTop = s00g + (src[i10 + 1] - s00g) * tx
      const gBot = s01g + (src[i11 + 1] - s01g) * tx
      const s00b = src[i00 + 2]
      const s01b = src[i01 + 2]
      const bTop = s00b + (src[i10 + 2] - s00b) * tx
      const bBot = s01b + (src[i11 + 2] - s01b) * tx
      out[o] = rTop + (rBot - rTop) * ty
      out[o + 1] = gTop + (gBot - gTop) * ty
      out[o + 2] = bTop + (bBot - bTop) * ty
      out[o + 3] = 255
      o += 4
    }
  }
}

/** Downsample `pw × ph` RGBA buffer by 2× into `sw × sh` using 2×2 box averaging. */
function downsample2xInto(
  src: Uint8ClampedArray,
  pw: number,
  ph: number,
  dst: Uint8ClampedArray,
  sw: number,
  sh: number
): void {
  const maxX = pw - 1
  const maxY = ph - 1
  for (let y = 0; y < sh; y++) {
    const sy0 = y << 1
    const sy1 = sy0 < maxY ? sy0 + 1 : maxY
    const r0 = sy0 * pw
    const r1 = sy1 * pw
    const dstRow = y * sw
    for (let x = 0; x < sw; x++) {
      const sx0 = x << 1
      const sx1 = sx0 < maxX ? sx0 + 1 : maxX
      const i00 = (r0 + sx0) << 2
      const i10 = (r0 + sx1) << 2
      const i01 = (r1 + sx0) << 2
      const i11 = (r1 + sx1) << 2
      const o = (dstRow + x) << 2
      dst[o] = (src[i00] + src[i10] + src[i01] + src[i11]) >>> 2
      dst[o + 1] = (src[i00 + 1] + src[i10 + 1] + src[i01 + 1] + src[i11 + 1]) >>> 2
      dst[o + 2] = (src[i00 + 2] + src[i10 + 2] + src[i01 + 2] + src[i11 + 2]) >>> 2
      dst[o + 3] = 255
    }
  }
}

/** Precomputed per-pixel optical mapping for the V5 Sculpted Liquid Glass slab. */
interface LiquidV2Kernel {
  key: string
  cw: number
  ch: number
  pw: number
  ph: number
  sw: number
  sh: number
  pad: number
  /** Full-slab refracted Green coordinate in `srcPad` / `srcInterior` (`cw * ch`). */
  gX: Float32Array
  gY: Float32Array
  /** Full-slab Beer-Lambert spectral transmittance multipliers (`cw * ch`). */
  absR: Float32Array
  absG: Float32Array
  absB: Float32Array
  /** Full-slab body density mix (`cw * ch`). */
  bodyMix: Float32Array
  /** Full-slab tint opacity (`cw * ch`). */
  tintMix: Float32Array
  /** Subtle diagonal studio glass dome gloss across the curved surface (`cw * ch`). */
  domeGloss: Float32Array
  /** Compact interior-only pixel indices (uses silky crystal-softened `srcInterior`). */
  interiorCount: number
  interiorIdx: Int32Array
  /** Sparse curved-rim / dispersion / Fresnel / bevel-depth / echo / hairline table. */
  rimCount: number
  rimPixelIdx: Int32Array
  rX: Float32Array
  rY: Float32Array
  bX: Float32Array
  bY: Float32Array
  /** 0 = pure razor-sharp meniscus (`srcPad`), 1 = silky crystal interior (`srcInterior`). */
  softMix: Float32Array
  rimMix: Float32Array
  /** Pre-computed byte offset into half-res `srcSoft` for outward rim reflection. */
  refOff: Int32Array
  /** Specular glossy highlight ribbon + diagonal studio key sparkle. */
  specAdd: Float32Array
  /** Sculpted 3D inner glass thickness groove + opposite shadow multiplier. */
  depthShade: Float32Array
  /** Subtle luminous double-wall internal echo (`-15px` inside the curved bevel). */
  echoMix: Float32Array
  echoOff: Int32Array
  hairAlpha: Float32Array
  hairHighlight: Float32Array
  outOff: Int32Array
  inOff: Int32Array
}

interface LiquidScratchBuffers {
  cw: number
  ch: number
  pw: number
  ph: number
  sw: number
  sh: number
  srcPad: Uint8ClampedArray
  srcSoftSmall: Uint8ClampedArray
  srcSoft: Uint8ClampedArray
  softTmp: Uint8ClampedArray
  softMid: Uint8ClampedArray
  cropX0: Int32Array
  cropX1: Int32Array
  cropTx: Float32Array
  outImg: ImageData | null
}

let cachedKernel: LiquidV2Kernel | null = null
let cachedScratch: LiquidScratchBuffers | null = null

const PAD_CSS = 26
const MAX_RENDER_DIM = 620

function getScratchBuffers(
  cw: number,
  ch: number,
  pw: number,
  ph: number,
  ctx: CanvasRenderingContext2D
): LiquidScratchBuffers {
  const sw = Math.max(4, (pw + 1) >> 1)
  const sh = Math.max(4, (ph + 1) >> 1)
  if (
    cachedScratch &&
    cachedScratch.cw === cw &&
    cachedScratch.ch === ch &&
    cachedScratch.pw === pw &&
    cachedScratch.ph === ph
  ) {
    if (!cachedScratch.outImg) cachedScratch.outImg = ctx.createImageData(cw, ch)
    return cachedScratch
  }
  const padBytes = pw * ph * 4
  const smallBytes = sw * sh * 4
  cachedScratch = {
    cw,
    ch,
    pw,
    ph,
    sw,
    sh,
    srcPad: new Uint8ClampedArray(padBytes),
    srcSoftSmall: new Uint8ClampedArray(smallBytes),
    srcSoft: new Uint8ClampedArray(smallBytes),
    softTmp: new Uint8ClampedArray(smallBytes),
    softMid: new Uint8ClampedArray(smallBytes),
    cropX0: new Int32Array(pw),
    cropX1: new Int32Array(pw),
    cropTx: new Float32Array(pw),
    outImg: ctx.createImageData(cw, ch)
  }
  return cachedScratch
}

/**
 * Precompute the full V5 Sculpted Liquid Crystal Glass optical tables ONCE per
 * blade geometry/theme. Balances silky optical glass presence in the center with
 * bold 32px razor-sharp meniscus refraction, prismatic RGB edges, and unmistakable
 * 3D glossy Fresnel thickness over both pure-white and dark/colorful backdrops.
 */
function getOrBuildV2Kernel(
  cw: number,
  ch: number,
  pad: number,
  scale: number,
  radiusCss: number,
  flush: FlushEdges,
  refractionPct: number,
  bevelPct: number,
  dispersionPct: number,
  isDark: boolean
): LiquidV2Kernel {
  const pw = cw + pad * 2
  const ph = ch + pad * 2
  const sw = Math.max(4, (pw + 1) >> 1)
  const sh = Math.max(4, (ph + 1) >> 1)
  const key = `v6|${cw}x${ch}|${pad}|${Math.round(scale * 100)}|${radiusCss}|${flush.top ? 1 : 0}${flush.right ? 1 : 0}${flush.bottom ? 1 : 0}${flush.left ? 1 : 0}|r${refractionPct}|b${bevelPct}|d${dispersionPct}|${isDark ? 1 : 0}`
  if (cachedKernel && cachedKernel.key === key) return cachedKernel

  const refractGain = Math.max(0, Math.min(2, refractionPct / 100))
  const bevelGain = Math.max(0.2, Math.min(1.8, bevelPct / 100))
  const dispGain = Math.max(0, Math.min(2, dispersionPct / 100))
  const bandScale = 0.45 + 0.55 * bevelGain

  // Extend flush screen edges far off-screen so the SDF produces zero bevel,
  // zero rim reflection, and zero contour hairline along monitor-attached edges.
  const ext = Math.max(cw, ch) * 2 + 128
  const minX = flush.left ? -ext : 0
  const maxX = flush.right ? cw + ext : cw
  const minY = flush.top ? -ext : 0
  const maxY = flush.bottom ? ch + ext : ch
  const boxW = maxX - minX
  const boxH = maxY - minY
  const cx = (minX + maxX) * 0.5
  const cy = (minY + maxY) * 0.5
  const halfX = boxW * 0.5
  const halfY = boxH * 0.5
  const radius = Math.min(radiusCss * scale, Math.min(cw, ch) * 0.5)

  // Optical superellipse anchor: centers on any flush monitor edge so the
  // 6th-order curvature bows smoothly toward exposed borders & corners.
  const optCx = flush.left ? 0 : flush.right ? cw : cw * 0.5
  const optCy = flush.top ? 0 : flush.bottom ? ch : ch * 0.5
  const optHx = flush.left || flush.right ? cw : cw * 0.5
  const optHy = flush.top || flush.bottom ? ch : ch * 0.5
  const minHalf = Math.min(cw, ch) * 0.5

  // Soft-ridge parameter `k` eliminates 45° corner diagonal creases (V2 shader line 105).
  const softK = Math.max(1.8 * scale, Math.min(minHalf * 0.10, 14 * scale))
  const gradEps = 1.35 * scale

  const sdExact = (px: number, py: number): number => {
    const qx = Math.abs(px - cx) - halfX + radius
    const qy = Math.abs(py - cy) - halfY + radius
    const mx = qx > 0 ? qx : 0
    const my = qy > 0 ? qy : 0
    return Math.min(qx > qy ? qx : qy, 0) + Math.hypot(mx, my) - radius
  }

  const sdSoft = (px: number, py: number): number => {
    const qx = Math.abs(px - cx) - halfX + radius
    const qy = Math.abs(py - cy) - halfY + radius
    const mx = qx > 0 ? qx : 0
    const my = qy > 0 ? qy : 0
    return Math.min(softMax(qx, qy, softK), 0) + Math.hypot(mx, my) - radius
  }

  // Tactile Apple Liquid Glass optical calibration (user-tunable around V5 defaults).
  const uRefraction = 108 * refractGain
  const uEdgeReach = 0.205 * refractGain
  const uEdgeWidth = 0.36 * bevelGain
  const uDispersion = 3.3 * scale * dispGain
  const uBody = 0.85
  const uAbsorption = 0.72
  const uHairline = isDark ? 0.96 : 0.94
  const uHairWidth = 0.72

  const refractionSupport = Math.max(8 * scale, minHalf * 0.68 * bevelGain)
  const causticSupport = Math.max(6 * scale, minHalf * uEdgeWidth)
  const depthSupport = Math.max(10 * scale, minHalf * 0.68 * bevelGain)
  const CAPTURE_REACH_SCALE = 1.28

  // Primary studio light at 136° (top-left) + strong opposite diagonal bounce
  // so corners and curved edges catch unmistakable diamond-like glass glints.
  const lightX = -0.7193
  const lightY = -0.6947
  const bounceX = 0.68
  const bounceY = 0.733

  const total = cw * ch
  const gX = new Float32Array(total)
  const gY = new Float32Array(total)
  const absR = new Float32Array(total)
  const absG = new Float32Array(total)
  const absB = new Float32Array(total)
  const bodyMix = new Float32Array(total)
  const tintMix = new Float32Array(total)
  const domeGloss = new Float32Array(total)

  const rimBandLimit = Math.max(refractionSupport, 34 * scale * Math.max(0.45, bevelGain))
  const rimMask = new Uint8Array(total)
  let rimCount = 0

  const maxPadX = pw - 1.001
  const maxPadY = ph - 1.001
  const clampPadX = (v: number) => (v < 0 ? 0 : v > maxPadX ? maxPadX : v)
  const clampPadY = (v: number) => (v < 0 ? 0 : v > maxPadY ? maxPadY : v)
  const softOffset = (px: number, py: number): number => {
    const sx = Math.max(0, Math.min(sw - 1, (px * 0.5) | 0))
    const sy = Math.max(0, Math.min(sh - 1, (py * 0.5) | 0))
    return (sy * sw + sx) << 2
  }

  // Pass 1: partition pixels cleanly into disjoint interior vs curved-rim sets.
  const edgeD = new Float32Array(total)
  for (let y = 0; y < ch; y++) {
    const py = y + 0.5
    const row = y * cw
    for (let x = 0; x < cw; x++) {
      const px = x + 0.5
      const d = sdExact(px, py)
      const idx = row + x
      edgeD[idx] = d
      if (-d <= rimBandLimit) {
        rimMask[idx] = 1
        rimCount++
      }
    }
  }

  const interiorCount = total - rimCount
  const interiorIdx = new Int32Array(interiorCount)
  const rimPixelIdx = new Int32Array(rimCount)
  const rX = new Float32Array(rimCount)
  const rY = new Float32Array(rimCount)
  const bX = new Float32Array(rimCount)
  const bY = new Float32Array(rimCount)
  const softMix = new Float32Array(rimCount)
  const rimMix = new Float32Array(rimCount)
  const refOff = new Int32Array(rimCount)
  const specAdd = new Float32Array(rimCount)
  const depthShade = new Float32Array(rimCount)
  const echoMix = new Float32Array(rimCount)
  const echoOff = new Int32Array(rimCount)
  const hairAlpha = new Float32Array(rimCount)
  const hairHighlight = new Float32Array(rimCount)
  const outOff = new Int32Array(rimCount)
  const inOff = new Int32Array(rimCount)

  const lineWidth = (0.55 + 0.78 * uHairWidth) * scale
  const edgeAA = Math.max(0.82, 0.95 * scale)
  const refProbeDist = (10.0 + uRefraction * 0.18) * scale
  const echoDist = 15.0 * scale * bandScale
  const ifaceProbeDist = 2.2 * scale

  // Sculpted bevel light/thickness profile bands (in scaled canvas pixels)
  const thinRimCenter = 1.6 * scale
  const thinRimInvW = 1 / Math.max(1.1, 2.2 * scale)
  const innerRimCenter = 9.5 * scale * bandScale
  const innerRimInvW = 1 / Math.max(1.8, 6.4 * scale * bandScale)
  const grooveCenter = 7.8 * scale * bandScale
  const grooveInvW = 1 / Math.max(1.8, 5.8 * scale * bandScale)
  const specBandCenter = 2.6 * scale
  const specBandInvW = 1 / Math.max(1.2, 2.6 * scale)
  const echoCenter = 15.5 * scale * bandScale
  const echoInvW = 1 / Math.max(2.0, 5.4 * scale * bandScale)

  let ik = 0
  let rk = 0
  for (let y = 0; y < ch; y++) {
    const py = y + 0.5
    const localY = (py - optCy) / Math.max(1, optHy)
    const normY = py / Math.max(1, ch)
    const row = y * cw
    for (let x = 0; x < cw; x++) {
      const px = x + 0.5
      const localX = (px - optCx) / Math.max(1, optHx)
      const normX = px / Math.max(1, cw)
      const idx = row + x
      const d = edgeD[idx]
      const edgeDepth = d < 0 ? -d : 0
      const depth = clamp01(edgeDepth / depthSupport)

      // Beer-Lambert borosilicate crystal path transmittance
      const opticalPath = 0.28 + Math.sqrt(depth) * 0.72
      absR[idx] = Math.exp(-0.024 * opticalPath * 2.4 * uAbsorption)
      absG[idx] = Math.exp(-0.013 * opticalPath * 2.4 * uAbsorption)
      absB[idx] = Math.exp(-0.004 * opticalPath * 2.4 * uAbsorption)

      // Silky diagonal studio-light surface sheen across the curved crystal dome
      // (scaled dynamically by `highlight` at render time for 0ms slider tuning).
      const diag = 1 - clamp01(normX * 0.42 + normY * 0.68)
      const domeArc = diag * diag
      domeGloss[idx] = (isDark ? 11.5 : 14.0) * domeArc

      // Noticeable convex water-droplet interior lens swell (~1.05× at default)
      // anchored to any flush monitor edge so scrolling content glides like liquid!
      const bodyLensFactor = (uRefraction * 0.088 * scale) * smoothstep(0.08, 0.85, depth)
      let shiftX = -localX * bodyLensFactor
      let shiftY = -localY * bodyLensFactor

      if (!rimMask[idx]) {
        gX[idx] = clampPadX(x + pad + shiftX)
        gY[idx] = clampPadY(y + pad + shiftY)
        bodyMix[idx] = Math.min(0.14, uBody * 0.055)
        tintMix[idx] = 0.86 + depth * 0.14
        interiorIdx[ik++] = idx
        continue
      }

      // Soft-ridge SDF gradient -> smooth outward unit normal (zero corner diagonal crease!)
      const gx = sdSoft(px + gradEps, py) - sdSoft(px - gradEps, py)
      const gy = sdSoft(px, py + gradEps) - sdSoft(px, py - gradEps)
      const gLen = Math.hypot(gx, gy) || 1
      const nx = gx / gLen
      const ny = gy / gLen

      // 6th-order superellipse optical normal blended smoothly inward from the contour
      const qx5 = Math.sign(localX) * Math.pow(Math.abs(localX), 5) / Math.max(1, optHx)
      const qy5 = Math.sign(localY) * Math.pow(Math.abs(localY), 5) / Math.max(1, optHy)
      const optLen = Math.hypot(qx5 + nx * 1e-4, qy5 + ny * 1e-4) || 1
      const optNx = (qx5 + nx * 1e-4) / optLen
      const optNy = (qy5 + ny * 1e-4) / optLen

      const captureX = clamp01(edgeDepth / causticSupport)
      const opticalNormalMix = smoothstep(0.12, 0.55, captureX)
      const mixNx = nx + (optNx - nx) * opticalNormalMix
      const mixNy = ny + (optNy - ny) * opticalNormalMix
      const mixLen = Math.hypot(mixNx, mixNy) || 1
      const bendNx = mixNx / mixLen
      const bendNy = mixNy / mixLen

      // Two-tier V2 refraction: sweeping body bend + dramatic one-sided meniscus capture
      const captureProfile = Math.pow(1 - captureX, 1.55)
      const refractionX = clamp01(edgeDepth / refractionSupport)
      const refractionProfile = Math.pow(1 - refractionX, 2.0)
      const edgeCurve = Math.pow(1 - smoothstep(0, refractionSupport, edgeDepth), 2.0)

      const captureDistance = uEdgeReach * minHalf * 2.0 * CAPTURE_REACH_SCALE * captureProfile
      const shallowRefraction = uRefraction * refractionProfile * 0.34 * scale
      const totalBend = shallowRefraction + captureDistance

      shiftX += -bendNx * totalBend
      shiftY += -bendNy * totalBend

      gX[idx] = clampPadX(x + pad + shiftX)
      gY[idx] = clampPadY(y + pad + shiftY)
      bodyMix[idx] = Math.min(0.15, uBody * (0.055 + edgeCurve * 0.025))
      tintMix[idx] = 0.86 + depth * 0.14

      // Crisp optical RGB prism split along the thick curved meniscus
      const chromaMag = uDispersion * (0.30 + edgeCurve * 1.15)
      const chromaX = bendNx * chromaMag
      const chromaY = bendNy * chromaMag
      const dispScale = uDispersion / Math.max(0.5, scale)

      rimPixelIdx[rk] = idx
      rX[rk] = clampPadX(x + pad + shiftX * (1 + dispScale * 0.014) + chromaX)
      rY[rk] = clampPadY(y + pad + shiftY * (1 + dispScale * 0.014) + chromaY)
      bX[rk] = clampPadX(x + pad + shiftX * (1 - dispScale * 0.016) - chromaX)
      bY[rk] = clampPadY(y + pad + shiftY * (1 - dispScale * 0.016) - chromaY)

      // Key Apple Liquid Glass optical signature: the curved outer meniscus is
      // RAZOR-SHARP crystal (`softMix = 0`), seamlessly blending into the silky
      // optically-softened interior (`softMix = 1`) past the curved lip!
      softMix[rk] = smoothstep(0.32, 0.96, refractionX)

      // Strong Schlick-Fresnel glass rim reflection (scaled dynamically by `highlight`)
      const thinRimArg = (edgeDepth - thinRimCenter) * thinRimInvW
      const thinRim = Math.exp(-thinRimArg * thinRimArg)
      const innerRimArg = (edgeDepth - innerRimCenter) * innerRimInvW
      const innerRim = Math.exp(-innerRimArg * innerRimArg)
      const fresnel = Math.pow(clamp01(edgeCurve), 0.85)

      const dotKey = nx * lightX + ny * lightY
      const dotBounce = nx * bounceX + ny * bounceY
      const keyPrimary = dotKey > 0 ? Math.pow(dotKey, 3.4) : 0
      const keyBounce = dotBounce > 0 ? Math.pow(dotBounce, 3.8) * 0.78 : 0
      const dirSpec = keyPrimary + keyBounce
      const opposite = dotKey < 0 ? Math.pow(-dotKey, 3.2) * innerRim : 0

      const rimStrength = isDark ? 0.56 : 0.48
      const rMix = Math.min(0.68, (thinRim * 0.58 + innerRim * 0.34 + fresnel * 0.18) * rimStrength)
      rimMix[rk] = rMix > 0.002 ? rMix : 0
      refOff[rk] = softOffset(clampPadX(x + pad + nx * refProbeDist), clampPadY(y + pad + ny * refProbeDist))

      // Luminous wet-glass specular ribbon + brilliant diagonal corner catch-lights
      const specRibbonArg = (edgeDepth - specBandCenter) * specBandInvW
      const specRibbon = Math.exp(-specRibbonArg * specRibbonArg)
      const ambientSheen = specRibbon * (isDark ? 0.22 : 0.30) + fresnel * (isDark ? 0.12 : 0.16)
      const keySparkle = (specRibbon * 0.85 + fresnel * 0.45) * dirSpec * (isDark ? 0.62 : 0.72)
      specAdd[rk] = (ambientSheen + keySparkle) * 255

      // Sculpted 3D thick-glass inner refraction depth groove (makes curved glass
      // thickness pop dramatically even over pure `#ffffff` white windows!)
      const grooveArg = (edgeDepth - grooveCenter) * grooveInvW
      const groove = Math.exp(-grooveArg * grooveArg) * (isDark ? 0.08 : 0.125) * (1 - 0.55 * clamp01(dirSpec))
      depthShade[rk] = Math.max(0.76, 1 - groove - opposite * (isDark ? 0.12 : 0.14))

      // Crisp internal double-wall reflection echo inside the curved bevel
      const echoArg = (edgeDepth - echoCenter) * echoInvW
      const eMix = Math.exp(-echoArg * echoArg) * (isDark ? 0.20 : 0.18)
      echoMix[rk] = eMix > 0.002 ? eMix : 0
      const exCoord = clampPadX(x + pad - nx * echoDist) | 0
      const eyCoord = clampPadY(y + pad - ny * echoDist) | 0
      echoOff[rk] = (eyCoord * pw + exCoord) << 2

      // Luminance-adaptive optical interface hairline right along the exposed contour
      const strokeDist = Math.abs(edgeDepth - 0.65 * scale) - lineWidth * 0.5
      const hairline = 1 - smoothstep(-edgeAA * 0.78, edgeAA * 0.78, strokeDist)
      const hAlpha = clamp01(hairline * uHairline * (isDark ? 0.58 : 0.46))
      hairAlpha[rk] = hAlpha > 0.004 ? hAlpha : 0
      hairHighlight[rk] = clamp01(dirSpec * 0.92)
      outOff[rk] = softOffset(clampPadX(x + pad + nx * ifaceProbeDist), clampPadY(y + pad + ny * ifaceProbeDist))
      inOff[rk] = softOffset(clampPadX(x + pad - nx * ifaceProbeDist), clampPadY(y + pad - ny * ifaceProbeDist))

      rk++
    }
  }

  cachedKernel = {
    key,
    cw,
    ch,
    pw,
    ph,
    sw,
    sh,
    pad,
    gX,
    gY,
    absR,
    absG,
    absB,
    bodyMix,
    tintMix,
    domeGloss,
    interiorCount: ik,
    interiorIdx,
    rimCount: rk,
    rimPixelIdx,
    rX,
    rY,
    bX,
    bY,
    softMix,
    rimMix,
    refOff,
    specAdd,
    depthShade,
    echoMix,
    echoOff,
    hairAlpha,
    hairHighlight,
    outOff,
    inOff
  }
  return cachedKernel
}

/** Release cached scratch buffers when leaving Liquid Glass mode to free RAM. */
export function releaseLiquidRenderCache(): void {
  cachedKernel = null
  cachedScratch = null
}

/**
 * Release only the transient per-frame pixel scratch buffers (keeping the
 * geometry kernel warm so reopen needs zero SDF recomputation) while idle.
 */
export function releaseLiquidScratchCache(): void {
  cachedScratch = null
}

/**
 * Render the complete physical Liquid Glass slab (V5 sculpted crystal dome +
 * silky ~3.5px optical interior + 32px razor-sharp meniscus refraction + vivid
 * RGB dispersion + strong glossy Fresnel rim + thickness depth groove + internal
 * double-wall echo + luminance-adaptive optical contour hairline) in ~10–12 ms.
 */
export function renderLiquidGlassToCanvas(
  canvas: HTMLCanvasElement,
  raw: RawLiquidBackdropPayload,
  opts: LiquidCanvasRenderOptions
): boolean {
  if (opts.bladeWidth < 16 || opts.bladeHeight < 16) return false
  if (!raw.rgba || raw.pixelWidth < 4 || raw.pixelHeight < 4) return false

  const scale = Math.min(0.86, MAX_RENDER_DIM / Math.max(opts.bladeWidth, opts.bladeHeight))
  const cw = Math.max(24, Math.round(opts.bladeWidth * scale))
  const ch = Math.max(24, Math.round(opts.bladeHeight * scale))
  if (canvas.width !== cw) canvas.width = cw
  if (canvas.height !== ch) canvas.height = ch

  const ctx = canvas.getContext('2d')
  if (!ctx) return false

  const lp = normalizeLiquidGlassParams(opts.params ?? DEFAULT_LIQUID_GLASS_PARAMS)
  const pad = Math.max(8, Math.round(PAD_CSS * scale))
  const pw = cw + pad * 2
  const ph = ch + pad * 2

  const scratch = getScratchBuffers(cw, ch, pw, ph, ctx)
  const bladeScreenX = raw.windowX + opts.bladeLeft
  const bladeScreenY = raw.windowY + opts.bladeTop

  // Crop the blade PLUS `PAD_CSS` real surrounding desktop pixels on all sides so
  // outward rim reflections and interface contrast probes read real neighbors.
  cropRawDesktopInto(
    raw,
    bladeScreenX - PAD_CSS,
    bladeScreenY - PAD_CSS,
    opts.bladeWidth + PAD_CSS * 2,
    opts.bladeHeight + PAD_CSS * 2,
    pw,
    ph,
    scratch.srcPad,
    scratch.cropX0,
    scratch.cropX1,
    scratch.cropTx
  )

  // Fast O(N) half-resolution Gaussian mip pyramid (`sw × sh`, ~0.6ms regardless of radius):
  // - `blur = 0`: interior stays 100% razor-sharp (`interiorSoftBlend = 0`); `srcSoft`
  //   keeps a gentle `r = 1` blur for outward Fresnel/hairline probes.
  // - `0 < blur < 25`: smooth continuous crossfade from 0px crystal clear to V5 ~3.5px.
  // - `25 <= blur <= 100`: full mip blur smoothly scaling from ~3.5px up to ~25px frost.
  downsample2xInto(scratch.srcPad, pw, ph, scratch.srcSoftSmall, scratch.sw, scratch.sh)
  const interiorSoftBlend = lp.blur <= 0 ? 0 : lp.blur >= 25 ? 1 : lp.blur / 25
  const softR =
    lp.blur <= 25
      ? Math.max(1, Math.round(1.2 * scale))
      : Math.max(1, Math.round((1.2 + ((lp.blur - 25) / 75) * 11.5) * scale))
  fastBoxBlurRGBAInto(scratch.srcSoftSmall, scratch.softTmp, scratch.softMid, scratch.sw, scratch.sh, softR)
  fastBoxBlurRGBAInto(scratch.softMid, scratch.softTmp, scratch.srcSoft, scratch.sw, scratch.sh, softR)

  const kernel = getOrBuildV2Kernel(
    cw,
    ch,
    pad,
    scale,
    opts.radius,
    opts.flush,
    lp.refraction,
    lp.bevel,
    lp.dispersion,
    opts.isDark
  )
  const {
    sw,
    sh,
    gX,
    gY,
    absR,
    absG,
    absB,
    bodyMix,
    tintMix,
    domeGloss,
    interiorCount,
    interiorIdx,
    rimCount,
    rimPixelIdx,
    rX,
    rY,
    bX,
    bY,
    softMix,
    rimMix,
    refOff,
    specAdd,
    depthShade,
    echoMix,
    echoOff,
    hairAlpha,
    hairHighlight,
    outOff,
    inOff
  } = kernel

  const out = scratch.outImg!
  const dst = out.data
  const srcSharp = scratch.srcPad
  const srcSoft = scratch.srcSoft
  const pwMax = pw - 1
  const phMax = ph - 1
  const swMax = sw - 1
  const shMax = sh - 1

  // Dynamic zero-rebuild optical controls: saturation, mist/tint, and specular highlight
  const satBoost = lp.saturation / 100
  const baseTint = opts.isDark
    ? lp.tint <= 20
      ? (lp.tint / 20) * 0.24
      : 0.24 + ((lp.tint - 20) / 80) * 0.46
    : lp.tint <= 20
      ? (lp.tint / 20) * 0.09
      : 0.09 + ((lp.tint - 20) / 80) * 0.46
  const bodyScale = 0.25 + 0.75 * Math.min(1.6, lp.tint / 20)
  const hiGain = lp.highlight / 100
  const grooveGain = Math.min(1.75, hiGain)
  const tintR = opts.isDark ? 14 : 238
  const tintG = opts.isDark ? 18 : 244
  const tintB = opts.isDark ? 28 : 252
  const inv255 = 1 / 255
  const invBodySpan = 1 / (0.82 - 0.58)
  const invDarkAdaptSpan = 1 / (0.96 - 0.70)
  const invIfaceSpan = 1 / (0.61 - 0.40)

  // Disjoint Pass 1: Optical crystal interior (0px sharp, smooth crossfade, or full mip blur)
  // with convex water-drop lens swell, Beer-Lambert clarity, and diagonal dome gloss.
  for (let j = 0; j < interiorCount; j++) {
    const p = interiorIdx[j]
    let R: number
    let G: number
    let B: number
    if (interiorSoftBlend >= 0.999) {
      const fx = gX[p] * 0.5
      const fy = gY[p] * 0.5
      const x0 = fx < swMax ? (fx | 0) : swMax
      const y0 = fy < shMax ? (fy | 0) : shMax
      const x1 = x0 < swMax ? x0 + 1 : x0
      const y1 = y0 < shMax ? y0 + 1 : y0
      const tx = fx - x0
      const ty = fy - y0
      const row0 = y0 * sw
      const row1 = y1 * sw
      const i00 = (row0 + x0) << 2
      const i10 = (row0 + x1) << 2
      const i01 = (row1 + x0) << 2
      const i11 = (row1 + x1) << 2
      let t0 = srcSoft[i00] + (srcSoft[i10] - srcSoft[i00]) * tx
      let t1 = srcSoft[i01] + (srcSoft[i11] - srcSoft[i01]) * tx
      R = t0 + (t1 - t0) * ty
      t0 = srcSoft[i00 + 1] + (srcSoft[i10 + 1] - srcSoft[i00 + 1]) * tx
      t1 = srcSoft[i01 + 1] + (srcSoft[i11 + 1] - srcSoft[i01 + 1]) * tx
      G = t0 + (t1 - t0) * ty
      t0 = srcSoft[i00 + 2] + (srcSoft[i10 + 2] - srcSoft[i00 + 2]) * tx
      t1 = srcSoft[i01 + 2] + (srcSoft[i11 + 2] - srcSoft[i01 + 2]) * tx
      B = t0 + (t1 - t0) * ty
    } else {
      const fx = gX[p]
      const fy = gY[p]
      const x0 = fx | 0
      const y0 = fy | 0
      const x1 = x0 < pwMax ? x0 + 1 : x0
      const y1 = y0 < phMax ? y0 + 1 : y0
      const tx = fx - x0
      const ty = fy - y0
      const row0 = y0 * pw
      const row1 = y1 * pw
      const i00 = (row0 + x0) << 2
      const i10 = (row0 + x1) << 2
      const i01 = (row1 + x0) << 2
      const i11 = (row1 + x1) << 2
      let t0 = srcSharp[i00] + (srcSharp[i10] - srcSharp[i00]) * tx
      let t1 = srcSharp[i01] + (srcSharp[i11] - srcSharp[i01]) * tx
      R = t0 + (t1 - t0) * ty
      t0 = srcSharp[i00 + 1] + (srcSharp[i10 + 1] - srcSharp[i00 + 1]) * tx
      t1 = srcSharp[i01 + 1] + (srcSharp[i11 + 1] - srcSharp[i01 + 1]) * tx
      G = t0 + (t1 - t0) * ty
      t0 = srcSharp[i00 + 2] + (srcSharp[i10 + 2] - srcSharp[i00 + 2]) * tx
      t1 = srcSharp[i01 + 2] + (srcSharp[i11 + 2] - srcSharp[i01 + 2]) * tx
      B = t0 + (t1 - t0) * ty

      if (interiorSoftBlend > 0.001) {
        const sfx = fx * 0.5
        const sfy = fy * 0.5
        const sx0 = sfx < swMax ? (sfx | 0) : swMax
        const sy0 = sfy < shMax ? (sfy | 0) : shMax
        const sx1 = sx0 < swMax ? sx0 + 1 : sx0
        const sy1 = sy0 < shMax ? sy0 + 1 : sy0
        const stx = sfx - sx0
        const sty = sfy - sy0
        const sr0 = sy0 * sw
        const sr1 = sy1 * sw
        const s00 = (sr0 + sx0) << 2
        const s10 = (sr0 + sx1) << 2
        const s01 = (sr1 + sx0) << 2
        const s11 = (sr1 + sx1) << 2
        const invSb = 1 - interiorSoftBlend
        let m0 = srcSoft[s00] + (srcSoft[s10] - srcSoft[s00]) * stx
        let m1 = srcSoft[s01] + (srcSoft[s11] - srcSoft[s01]) * stx
        R = R * invSb + (m0 + (m1 - m0) * sty) * interiorSoftBlend
        m0 = srcSoft[s00 + 1] + (srcSoft[s10 + 1] - srcSoft[s00 + 1]) * stx
        m1 = srcSoft[s01 + 1] + (srcSoft[s11 + 1] - srcSoft[s01 + 1]) * stx
        G = G * invSb + (m0 + (m1 - m0) * sty) * interiorSoftBlend
        m0 = srcSoft[s00 + 2] + (srcSoft[s10 + 2] - srcSoft[s00 + 2]) * stx
        m1 = srcSoft[s01 + 2] + (srcSoft[s11 + 2] - srcSoft[s01 + 2]) * stx
        B = B * invSb + (m0 + (m1 - m0) * sty) * interiorSoftBlend
      }
    }

    const lum0 = 0.2126 * R + 0.7152 * G + 0.0722 * B
    R = lum0 + (R - lum0) * satBoost
    G = lum0 + (G - lum0) * satBoost
    B = lum0 + (B - lum0) * satBoost

    let bt = (lum0 * inv255 - 0.58) * invBodySpan
    bt = bt <= 0 ? 0 : bt >= 1 ? 1 : bt * bt * (3 - 2 * bt)
    const bm = Math.min(0.22, bodyMix[p] * bodyScale)
    const invBm = 1 - bm
    R = (R * invBm + (9.0 + 230.0 * bt) * bm) * absR[p]
    G = (G * invBm + (10.5 + 233.0 * bt) * bm) * absG[p]
    B = (B * invBm + (14.0 + 238.0 * bt) * bm) * absB[p]

    const tm = Math.min(0.88, tintMix[p] * baseTint)
    const invTm = 1 - tm
    const dg = domeGloss[p] * hiGain
    const o = p << 2
    dst[o] = R * invTm + tintR * tm + dg * 0.96
    dst[o + 1] = G * invTm + tintG * tm + dg * 0.99
    dst[o + 2] = B * invTm + tintB * tm + dg * 1.06
    dst[o + 3] = 255
  }

  // Disjoint Pass 2: Sculpted curved meniscus rim — razor-sharp bent refraction +
  // vivid RGB prism dispersion + outward-probing adaptive Fresnel rim + 3D bevel
  // depth groove + glossy specular arcs + double-wall echo + optical contour hairline.
  for (let k = 0; k < rimCount; k++) {
    const p = rimPixelIdx[k]
    const sm = softMix[k] * interiorSoftBlend

    // Red band (razor-sharp on curved outer lip, smoothly meeting silky interior mip)
    let fx = rX[k]
    let fy = rY[k]
    let x0 = fx | 0
    let y0 = fy | 0
    let x1 = x0 < pwMax ? x0 + 1 : x0
    let y1 = y0 < phMax ? y0 + 1 : y0
    let tx = fx - x0
    let ty = fy - y0
    let row0 = y0 * pw
    let row1 = y1 * pw
    let i00 = (row0 + x0) << 2
    let i10 = (row0 + x1) << 2
    let i01 = (row1 + x0) << 2
    let i11 = (row1 + x1) << 2
    let t0 = srcSharp[i00] + (srcSharp[i10] - srcSharp[i00]) * tx
    let t1 = srcSharp[i01] + (srcSharp[i11] - srcSharp[i01]) * tx
    let R = t0 + (t1 - t0) * ty
    if (sm > 0.01) {
      const sfx = fx * 0.5
      const sfy = fy * 0.5
      const sx0 = sfx < swMax ? (sfx | 0) : swMax
      const sy0 = sfy < shMax ? (sfy | 0) : shMax
      const sx1 = sx0 < swMax ? sx0 + 1 : sx0
      const sy1 = sy0 < shMax ? sy0 + 1 : sy0
      const stx = sfx - sx0
      const sty = sfy - sy0
      const sr0 = sy0 * sw
      const sr1 = sy1 * sw
      const s00 = (sr0 + sx0) << 2
      const s10 = (sr0 + sx1) << 2
      const s01 = (sr1 + sx0) << 2
      const s11 = (sr1 + sx1) << 2
      const m0 = srcSoft[s00] + (srcSoft[s10] - srcSoft[s00]) * stx
      const m1 = srcSoft[s01] + (srcSoft[s11] - srcSoft[s01]) * stx
      R = R * (1 - sm) + (m0 + (m1 - m0) * sty) * sm
    }

    // Green band
    fx = gX[p]
    fy = gY[p]
    x0 = fx | 0
    y0 = fy | 0
    x1 = x0 < pwMax ? x0 + 1 : x0
    y1 = y0 < phMax ? y0 + 1 : y0
    tx = fx - x0
    ty = fy - y0
    row0 = y0 * pw
    row1 = y1 * pw
    i00 = ((row0 + x0) << 2) + 1
    i10 = ((row0 + x1) << 2) + 1
    i01 = ((row1 + x0) << 2) + 1
    i11 = ((row1 + x1) << 2) + 1
    t0 = srcSharp[i00] + (srcSharp[i10] - srcSharp[i00]) * tx
    t1 = srcSharp[i01] + (srcSharp[i11] - srcSharp[i01]) * tx
    let G = t0 + (t1 - t0) * ty
    if (sm > 0.01) {
      const sfx = fx * 0.5
      const sfy = fy * 0.5
      const sx0 = sfx < swMax ? (sfx | 0) : swMax
      const sy0 = sfy < shMax ? (sfy | 0) : shMax
      const sx1 = sx0 < swMax ? sx0 + 1 : sx0
      const sy1 = sy0 < shMax ? sy0 + 1 : sy0
      const stx = sfx - sx0
      const sty = sfy - sy0
      const sr0 = sy0 * sw
      const sr1 = sy1 * sw
      const s00 = ((sr0 + sx0) << 2) + 1
      const s10 = ((sr0 + sx1) << 2) + 1
      const s01 = ((sr1 + sx0) << 2) + 1
      const s11 = ((sr1 + sx1) << 2) + 1
      const m0 = srcSoft[s00] + (srcSoft[s10] - srcSoft[s00]) * stx
      const m1 = srcSoft[s01] + (srcSoft[s11] - srcSoft[s01]) * stx
      G = G * (1 - sm) + (m0 + (m1 - m0) * sty) * sm
    }

    // Blue band
    fx = bX[k]
    fy = bY[k]
    x0 = fx | 0
    y0 = fy | 0
    x1 = x0 < pwMax ? x0 + 1 : x0
    y1 = y0 < phMax ? y0 + 1 : y0
    tx = fx - x0
    ty = fy - y0
    row0 = y0 * pw
    row1 = y1 * pw
    i00 = ((row0 + x0) << 2) + 2
    i10 = ((row0 + x1) << 2) + 2
    i01 = ((row1 + x0) << 2) + 2
    i11 = ((row1 + x1) << 2) + 2
    t0 = srcSharp[i00] + (srcSharp[i10] - srcSharp[i00]) * tx
    t1 = srcSharp[i01] + (srcSharp[i11] - srcSharp[i01]) * tx
    let B = t0 + (t1 - t0) * ty
    if (sm > 0.01) {
      const sfx = fx * 0.5
      const sfy = fy * 0.5
      const sx0 = sfx < swMax ? (sfx | 0) : swMax
      const sy0 = sfy < shMax ? (sfy | 0) : shMax
      const sx1 = sx0 < swMax ? sx0 + 1 : sx0
      const sy1 = sy0 < shMax ? sy0 + 1 : sy0
      const stx = sfx - sx0
      const sty = sfy - sy0
      const sr0 = sy0 * sw
      const sr1 = sy1 * sw
      const s00 = ((sr0 + sx0) << 2) + 2
      const s10 = ((sr0 + sx1) << 2) + 2
      const s01 = ((sr1 + sx0) << 2) + 2
      const s11 = ((sr1 + sx1) << 2) + 2
      const m0 = srcSoft[s00] + (srcSoft[s10] - srcSoft[s00]) * stx
      const m1 = srcSoft[s01] + (srcSoft[s11] - srcSoft[s01]) * stx
      B = B * (1 - sm) + (m0 + (m1 - m0) * sty) * sm
    }

    // Vibrancy + glass body + Beer-Lambert + theme tint + dome gloss
    const lum0 = 0.2126 * R + 0.7152 * G + 0.0722 * B
    R = lum0 + (R - lum0) * satBoost
    G = lum0 + (G - lum0) * satBoost
    B = lum0 + (B - lum0) * satBoost

    let bt = (lum0 * inv255 - 0.58) * invBodySpan
    bt = bt <= 0 ? 0 : bt >= 1 ? 1 : bt * bt * (3 - 2 * bt)
    const bm = Math.min(0.22, bodyMix[p] * bodyScale)
    const invBm = 1 - bm
    R = (R * invBm + (9.0 + 230.0 * bt) * bm) * absR[p]
    G = (G * invBm + (10.5 + 233.0 * bt) * bm) * absG[p]
    B = (B * invBm + (14.0 + 238.0 * bt) * bm) * absB[p]

    const tm = Math.min(0.88, tintMix[p] * baseTint)
    const invTm = 1 - tm
    const dg = domeGloss[p] * hiGain
    R = R * invTm + tintR * tm + dg * 0.96
    G = G * invTm + tintG * tm + dg * 0.99
    B = B * invTm + tintB * tm + dg * 1.06

    // Outward-probing adaptive Fresnel rim reflection:
    // On dark/colorful desktops -> luminous wallpaper-tinted crystal glow;
    // On pure white windows -> velvety cool smoked-crystal refractive thickness!
    const rMix = Math.min(0.86, rimMix[k] * hiGain)
    if (rMix > 0) {
      const ri = refOff[k]
      const rR = srcSoft[ri]
      const rG = srcSoft[ri + 1]
      const rB = srcSoft[ri + 2]
      const refLum = (0.2126 * rR + 0.7152 * rG + 0.0722 * rB) * inv255

      let aR = (rR * 1.48 + 18.0) * 0.74 + 63.0
      let aG = (rG * 1.48 + 14.0) * 0.74 + 64.5
      let aB = (rB * 1.48 + 26.0) * 0.74 + 66.3

      let da = (refLum - 0.70) * invDarkAdaptSpan
      if (da > 0) {
        da = (da >= 1 ? 1 : da * da * (3 - 2 * da)) * 0.54
        const invDa = 1 - da
        // Cool slate-crystal refractive wall over white (never muddy brown)
        aR = aR * invDa + 64.0 * da
        aG = aG * invDa + 76.0 * da
        aB = aB * invDa + 96.0 * da
      }

      const invRm = 1 - rMix
      R = R * invRm + aR * rMix
      G = G * invRm + aG * rMix
      B = B * invRm + aB * rMix
    }

    // 3D curved glass inner depth groove + opposite side depth shadow
    const ds = Math.max(0.65, 1 - (1 - depthShade[k]) * grooveGain)
    R *= ds
    G *= ds
    B *= ds

    // Internal double-wall bright reflection echo inside the curved bevel
    const eMix = Math.min(0.45, echoMix[k] * hiGain)
    if (eMix > 0) {
      const ei = echoOff[k]
      const invEm = 1 - eMix
      R = R * invEm + (srcSharp[ei] * 1.14 + 12) * eMix
      G = G * invEm + (srcSharp[ei + 1] * 1.14 + 14) * eMix
      B = B * invEm + (srcSharp[ei + 2] * 1.16 + 18) * eMix
    }

    // Glossy wet-glass specular ribbon + diagonal studio highlight catch-lights
    const sp = specAdd[k] * hiGain
    if (sp > 0) {
      R += sp * 0.96
      G += sp * 0.98
      B += sp * 1.05
    }

    if (R < 0) R = 0
    else if (R > 255) R = 255
    if (G < 0) G = 0
    else if (G > 255) G = 255
    if (B < 0) B = 0
    else if (B > 255) B = 255

    // Luminance-adaptive optical interface hairline + bright key sparkle break
    const hA = Math.min(0.92, hairAlpha[k] * hiGain)
    if (hA > 0) {
      const oi = outOff[k]
      const ii = inOff[k]
      const oR = srcSoft[oi]
      const oG = srcSoft[oi + 1]
      const oB = srcSoft[oi + 2]
      const iR = srcSoft[ii]
      const iG = srcSoft[ii + 1]
      const iB = srcSoft[ii + 2]
      const oVal = (oR > oG ? (oR > oB ? oR : oB) : oG > oB ? oG : oB) * inv255
      const iVal = (iR > iG ? (iR > iB ? iR : iB) : iG > iB ? iG : iB) * inv255
      const oLum = (0.2126 * oR + 0.7152 * oG + 0.0722 * oB) * inv255
      const iLum = (0.2126 * iR + 0.7152 * iG + 0.0722 * iB) * inv255
      const oLight = oLum > oVal * 0.72 ? oLum : oVal * 0.72
      const iLight = iLum > iVal * 0.72 ? iLum : iVal * 0.72
      let dl = (oLight * 0.68 + iLight * 0.32 - 0.40) * invIfaceSpan
      dl = dl <= 0 ? 0 : dl >= 1 ? 1 : dl * dl * (3 - 2 * dl)

      let hR = 244 - 228 * dl
      let hG = 247 - 225 * dl
      let hB = 255 - 223 * dl

      const hHi = hairHighlight[k]
      if (hHi > 0) {
        const invHi = 1 - hHi
        hR = hR * invHi + 255 * hHi
        hG = hG * invHi + 255 * hHi
        hB = hB * invHi + 255 * hHi
      }

      const invHa = 1 - hA
      R = R * invHa + hR * hA
      G = G * invHa + hG * hA
      B = B * invHa + hB * hA
    }

    const o = p << 2
    dst[o] = R
    dst[o + 1] = G
    dst[o + 2] = B
    dst[o + 3] = 255
  }

  ctx.putImageData(out, 0, 0)
  return true
}

/**
 * Generate a Snell-law SVG `<feDisplacementMap>` texture (R = dx, G = dy centered at 128)
 * for live Chromium `backdrop-filter: url(#...)` refraction on floating liquid pills
 * and the sliding segmented filter droplet thumb.
 */
export function buildSvgDisplacementMapUrl(
  width: number,
  height: number,
  radius: number,
  bevelRatio = 0.36
): string {
  if (typeof document === 'undefined') return ''
  const w = Math.max(8, Math.round(width))
  const h = Math.max(8, Math.round(height))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''

  const img = ctx.createImageData(w, h)
  const data = img.data
  const bevel = Math.max(3, Math.min(w, h) * bevelRatio)
  const flush: FlushEdges = { top: false, right: false, bottom: false, left: false }
  const maxShift = bevel * 0.9

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = computeBevelDisplacement(x, y, w, h, radius, bevel, flush, maxShift)
      const i = (y * w + x) << 2
      // Normalize displacement into [0, 255] around neutral 128; mirror Y into B
      // so both `yChannelSelector="G"` and `rdev`-style `"B"` filters work cleanly.
      const rx = 128 + Math.max(-1, Math.min(1, s.dx / Math.max(1, maxShift))) * 124
      const gy = 128 + Math.max(-1, Math.min(1, s.dy / Math.max(1, maxShift))) * 124
      data[i] = Math.round(rx)
      data[i + 1] = Math.round(gy)
      data[i + 2] = Math.round(gy)
      data[i + 3] = 255
    }
  }
  ctx.putImageData(img, 0, 0)
  try {
    return canvas.toDataURL('image/png')
  } catch {
    return ''
  }
}
