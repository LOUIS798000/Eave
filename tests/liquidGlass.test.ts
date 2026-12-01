import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const testState = vi.hoisted(() => ({ root: '' }))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => testState.root,
    getPath: () => testState.root
  }
}))

import {
  DEFAULT_LIQUID_GLASS_PARAMS,
  DEFAULT_SETTINGS,
  LIQUID_GLASS_PRESETS,
  matchLiquidGlassPreset,
  normalizeLiquidGlassParams
} from '../shared/types'
import {
  computeBevelTransform,
  liquidBlurSigma,
  liquidPhotoTint,
  liquidSheetAlpha,
  liveSheetAlpha
} from '../shared/glass'
import {
  buildSnellDispersionLUT,
  computeBevelDisplacement,
  releaseLiquidRenderCache,
  snellSquircleDisplacement,
  softMax
} from '../src/lib/liquidRefract'
import { computeFrameDirtyHash, LiveLiquidCapturer } from '../electron/main/backdrop'
import { loadSettings, resetSettingsCache, saveSettings } from '../electron/store/settings'

const readRepo = (rel: string) => readFileSync(resolve(__dirname, '..', rel), 'utf8')

describe('Liquid Glass ("液态玻璃") optical model & integration', () => {
  beforeEach(() => {
    testState.root = mkdtempSync(join(tmpdir(), 'eave-liquid-'))
    resetSettingsCache()
  })

  afterEach(() => {
    try {
      rmSync(testState.root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })

  it('defaults to tuned live Liquid Glass while preserving independent Frosted mode and parameter validation', () => {
    expect(DEFAULT_SETTINGS.glassStyle).toBe('liquid')
    expect(DEFAULT_SETTINGS.frostLive).toBe(true)
    expect(DEFAULT_LIQUID_GLASS_PARAMS).toEqual({
      blur: 16,
      tint: 14,
      refraction: 70,
      bevel: 45,
      dispersion: 110,
      highlight: 20,
      saturation: 160,
      cardOpacity: 66
    })
    expect(DEFAULT_SETTINGS.liquidGlass).toEqual(DEFAULT_LIQUID_GLASS_PARAMS)

    // Classic Frosted mode persists independently; invalid values fall back to Liquid Glass
    saveSettings({ glassStyle: 'frosted' })
    resetSettingsCache()
    expect(loadSettings().glassStyle).toBe('frosted')

    saveSettings({ glassStyle: 'invalid' as never })
    resetSettingsCache()
    expect(loadSettings().glassStyle).toBe('liquid')

    // Partial updates merge cleanly and clamp out-of-range values
    saveSettings({
      liquidGlass: {
        ...DEFAULT_LIQUID_GLASS_PARAMS,
        blur: 42,
        refraction: 165,
        dispersion: 999,
        bevel: -5,
        cardOpacity: 58
      }
    })
    resetSettingsCache()
    const loaded = loadSettings().liquidGlass!
    expect(loaded.blur).toBe(42)
    expect(loaded.refraction).toBe(165)
    expect(loaded.dispersion).toBe(200)
    expect(loaded.bevel).toBe(20)
    expect(loaded.cardOpacity).toBe(58)
    expect(loaded.highlight).toBe(DEFAULT_LIQUID_GLASS_PARAMS.highlight)

    // Preset matching & normalization
    expect(matchLiquidGlassPreset(DEFAULT_LIQUID_GLASS_PARAMS)).toBe('default')
    expect(matchLiquidGlassPreset(LIQUID_GLASS_PRESETS.clear)).toBe('clear')
    expect(matchLiquidGlassPreset(LIQUID_GLASS_PRESETS.soft)).toBe('soft')
    expect(matchLiquidGlassPreset(LIQUID_GLASS_PRESETS.vivid)).toBe('vivid')
    expect(matchLiquidGlassPreset(loaded)).toBeNull()
    expect(normalizeLiquidGlassParams({ blur: Number.NaN, tint: 150 })).toEqual({
      ...DEFAULT_LIQUID_GLASS_PARAMS,
      tint: 100
    })
  })

  it('gives Liquid Glass clearer haze and tighter optical blur than classic frosted acrylic', () => {
    for (const t of [0, 0.5, 1]) {
      expect(liquidSheetAlpha(t, false)).toBeLessThan(liveSheetAlpha(t))
      expect(liquidSheetAlpha(t, false)).toBeGreaterThan(0)
      expect(liquidSheetAlpha(t, true)).toBeGreaterThan(liquidSheetAlpha(t, false))
      expect(liquidPhotoTint(t, false)).toBeGreaterThan(0)
      expect(liquidPhotoTint(t, false)).toBeLessThan(1)
      expect(liquidBlurSigma(t)).toBeLessThan(14 + 16 * (1 - t))
      expect(liquidBlurSigma(t)).toBeGreaterThan(3)
    }
    expect(liquidSheetAlpha(1, false)).toBeLessThan(liquidSheetAlpha(0, false))
    expect(liquidBlurSigma(1)).toBeLessThan(liquidBlurSigma(0))
  })

  it('computes centered, aspect-compensated bevel affine transforms for every dock shape', () => {
    for (const [w, h, dpi] of [
      [750, 175, 1.25], // wide top dock
      [338, 600, 1.25], // tall side dock
      [1440, 210, 1.0]
    ] as const) {
      const [sx, m12, m21, sy, tx, ty] = computeBevelTransform(w, h, dpi)
      expect(m12).toBe(0)
      expect(m21).toBe(0)
      expect(sx).toBeGreaterThan(1)
      expect(sy).toBeGreaterThan(1)
      expect(sx).toBeLessThanOrEqual(1.085)
      expect(sy).toBeLessThanOrEqual(1.085)
      // Visual center must remain invariant under the transform: sx * cx + tx === cx
      expect(sx * (w * 0.5) + tx).toBeCloseTo(w * 0.5, 4)
      expect(sy * (h * 0.5) + ty).toBeCloseTo(h * 0.5, 4)
    }
  })

  it('computes Snell bevel displacement only on exposed edges and corners, never on flush edges or interior', () => {
    const flushTop = { top: true, right: false, bottom: false, left: false }
    // Flat interior -> zero displacement
    const center = computeBevelDisplacement(300, 70, 600, 140, 24, 15, flushTop)
    expect(center).toEqual({ dx: 0, dy: 0, rim: 0 })

    // Flush top screen edge -> zero displacement
    const topEdge = computeBevelDisplacement(300, 1, 600, 140, 24, 15, flushTop)
    expect(topEdge).toEqual({ dx: 0, dy: 0, rim: 0 })

    // Exposed bottom edge -> bends inward (negative dy) with high rim weight
    const bottomEdge = computeBevelDisplacement(300, 138, 600, 140, 24, 15, flushTop)
    expect(bottomEdge.rim).toBeGreaterThan(0.7)
    expect(bottomEdge.dy).toBeLessThan(-1)
    expect(Math.abs(bottomEdge.dx)).toBeLessThan(0.01)

    // Exposed bottom-right rounded corner -> bends inward diagonally (dx < 0, dy < 0)
    const corner = computeBevelDisplacement(591, 131, 600, 140, 24, 15, flushTop)
    expect(corner.rim).toBeGreaterThan(0.5)
    expect(corner.dx).toBeLessThan(-0.5)
    expect(corner.dy).toBeLessThan(-0.5)

    // 5-band Snell dispersion LUT: higher refractive index bends more (b > c > g > y > r)
    const lut = buildSnellDispersionLUT(44, 0.85, 25)
    expect(lut.b[64]).toBeGreaterThan(lut.c[64])
    expect(lut.c[64]).toBeGreaterThan(lut.g[64])
    expect(lut.g[64]).toBeGreaterThan(lut.y[64])
    expect(lut.y[64]).toBeGreaterThan(lut.r[64])
    expect(snellSquircleDisplacement(1, 1.52, 44)).toBeCloseTo(0, 2)
    expect(snellSquircleDisplacement(0.15, 1.52, 44)).toBeGreaterThan(5)

    // V2 unbiased softMax rounds off corner SDF ridges without shifting the diagonal
    expect(softMax(-12, -12, 4)).toBeCloseTo(-12, 6)
    expect(softMax(0, 0, 6)).toBeCloseTo(0, 6)
    expect(softMax(10, 0, 2)).toBeLessThan(10)
    expect(softMax(10, 0, 2)).toBeGreaterThan(8.5)
  })

  it('hashes raw desktop frames reliably and supports clean LiveLiquidCapturer lifecycle', () => {
    const frameA = new Uint8Array(400 * 100 * 4)
    frameA.fill(240)
    const h1 = computeFrameDirtyHash(frameA)
    const h2 = computeFrameDirtyHash(frameA)
    expect(h1).toBe(h2)
    expect(h1).toBeGreaterThan(0)

    // Mutate a sampled region -> hash must change so live stream emits a new frame
    const frameB = new Uint8Array(frameA)
    frameB[0] = 32
    frameB[1] = 128
    frameB[2] = 255
    expect(computeFrameDirtyHash(frameB)).not.toBe(h1)

    expect(computeFrameDirtyHash(new Uint8Array(0))).toBe(0)

    const capturer = new LiveLiquidCapturer()
    expect(() => capturer.resetDirty()).not.toThrow()
    expect(() => capturer.dispose()).not.toThrow()
    expect(() => releaseLiquidRenderCache()).not.toThrow()
  })

  it('wires raw desktop capture, live 30 FPS WDA stream, Snell+dispersion canvas, SVG filters, and Settings switcher', () => {
    const backdrop = readRepo('electron/main/backdrop.ts')
    expect(backdrop).toContain('captureLiquidDesktopRaw')
    expect(backdrop).toContain('MAX_LIQUID_DIM')
    expect(backdrop).toContain('MAX_LIQUID_LIVE_DIM')
    expect(backdrop).toContain('computeFrameDirtyHash')
    expect(backdrop).toContain('class LiveLiquidCapturer')

    const win = readRepo('electron/main/window.ts')
    expect(win).toContain('captureFreshLiquidBackdrop')
    expect(win).toContain('pushLiquidBackdrop')
    expect(win).toContain("'window:liquid-backdrop'")
    expect(win).toContain('WDA_EXCLUDEFROMCAPTURE')
    expect(win).toContain('SetWindowDisplayAffinity')
    expect(win).toContain('GetWindowDisplayAffinity')
    expect(win).toContain('isExcludedFromCapture')
    expect(win).toContain('WDA_SETTLE_MS')
    expect(win).toContain('computeLiveLiquidBounds')
    expect(win).toContain('startLiveLiquidStream')
    expect(win).toContain('stopLiveLiquidStream')
    expect(win).toContain('new LiveLiquidCapturer()')

    const panel = readRepo('src/components/Panel.tsx')
    expect(panel).toContain('blade-liquid')
    expect(panel).toContain('blade-liquid-canvas')
    expect(panel).toContain('blade-liquid-rim')
    expect(panel).toContain('renderLiquidGlassToCanvas')
    expect(panel).toContain('releaseLiquidRenderCache')
    expect(panel).toContain('liquidBackdropRef')
    expect(panel).toContain('LiquidGlassFilters')
    expect(panel).toContain('--lg-x')
    expect(panel).toContain('--lg-angle')

    const filters = readRepo('src/components/LiquidGlassFilters.tsx')
    expect(filters).toContain('eave-liquid-thumb')
    expect(filters).toContain('feDisplacementMap')
    expect(filters).toContain('feColorMatrix')
    expect(filters).toContain('mode="screen"')

    const settings = readRepo('src/components/Settings.tsx')
    expect(settings).toContain('renderLiquidGlassControls')
    expect(settings).toContain('<LiquidGlassControls')
    expect(settings).toContain('onGlassStyleChange')
    expect(settings).toContain('onFrostIntensityChange')

    const controls = readRepo('src/components/LiquidGlassControls.tsx')
    expect(controls).toContain('LIQUID_GLASS_PRESETS')
    expect(controls).toContain('LIQUID_GLASS_SPECS')
    expect(controls).toContain('glass-material-card')
    expect(controls).toContain('liquid-params-card')
    expect(controls).toContain('tuningOpen')
    expect(controls).toContain("t('appearance.glassStyleLiquid')")
    expect(controls).toContain("t('appearance.glassStyleFrosted')")
    expect(controls).toContain("t('appearance.frostOff')")
    expect(controls).toContain("t('appearance.liquidBlur')")
    expect(controls).toContain("t('appearance.liquidRefraction')")
    expect(controls).toContain("t('appearance.liquidDispersion')")
    expect(controls).toContain("t('appearance.liquidHighlight')")

    const zhCn = readRepo('src/i18n/locales/zh-CN.ts')
    expect(zhCn).toContain('"liquidGlassTitle": "液态玻璃"')
    expect(zhCn).toContain('"liquidBlur": "中心模糊"')
    expect(zhCn).toContain('"liquidRefraction": "边缘折射"')
    expect(zhCn).toContain('"liquidDispersion": "棱镜色散"')
    expect(zhCn).toContain('"liquidHighlight": "高光亮边"')

    const css = readRepo('src/styles/liquidGlass.css')
    expect(css).toContain('.blade.blade-liquid')
    expect(css).toContain('.blade-liquid-canvas')
    expect(css).toContain('url(#eave-liquid-thumb)')
    expect(css).toContain('mask-composite: exclude')
    expect(css).toContain('mix-blend-mode: screen')
    expect(css).toContain('mix-blend-mode: overlay')
    expect(css).toContain('--lg-rim-gain')
    expect(css).toContain('--lg-card-alpha')
  })

  it('keeps outer Liquid Glass blade shadows strictly inside the 30px/44px clip-path envelope with zero hard-clip seam', () => {
    const css = readRepo('src/styles/liquidGlass.css')
    const blocks = [
      { sel: '.blade.blade-liquid', maxSide: 30, maxBottom: 30 },
      { sel: '.blade-container.blade-top .blade.blade-liquid', maxSide: 30, maxBottom: 44 },
      { sel: ':root[data-theme="dark"] .blade.blade-liquid', maxSide: 30, maxBottom: 30 },
      { sel: ':root[data-theme="dark"] .blade-container.blade-top .blade.blade-liquid', maxSide: 30, maxBottom: 44 }
    ]

    for (const { sel, maxSide, maxBottom } of blocks) {
      const idx = css.indexOf(`${sel} {`)
      expect(idx, `selector missing: ${sel}`).toBeGreaterThanOrEqual(0)
      const body = css.slice(idx, css.indexOf('}', idx))
      const shadowMatch = body.match(/box-shadow:\s*([\s\S]*?);/)
      expect(shadowMatch, `box-shadow missing in ${sel}`).not.toBeNull()

      // Parse each non-inset outer shadow layer (`dx dy blur [spread] rgba(...)`)
      const layers = shadowMatch![1]
        .split(/,(?![^(]*\))/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !s.startsWith('inset'))

      expect(layers.length, `${sel} should define layered outer elevation shadows`).toBeGreaterThanOrEqual(3)

      for (const layer of layers) {
        const nums = layer.replace(/rgba?\([^)]*\)/g, '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
        const dx = nums[0] ?? 0
        const dy = nums[1] ?? 0
        const blur = nums[2] ?? 0
        const spread = nums[3] ?? 0
        // Skia Gaussian blur uses sigma = blur / 2; at >= 2.6*sigma (1.3*blur)
        // plus spread offset, residual shadow alpha is < 0.5/255 (invisible).
        const sideReach = Math.abs(dx) + 1.3 * blur + spread
        const bottomReach = dy + 1.3 * blur + spread
        expect(sideReach, `${sel} layer "${layer}" clips horizontally`).toBeLessThanOrEqual(maxSide)
        expect(bottomReach, `${sel} layer "${layer}" clips at bottom`).toBeLessThanOrEqual(maxBottom)
      }
    }
  })
})
