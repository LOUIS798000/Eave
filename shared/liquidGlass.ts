/**
 * Shared parameter schema, presets, and normalization for real-time optical
 * Liquid Glass ("液态玻璃").
 *
 * Defaults match the calibrated V5 optical baseline so existing users keep the
 * exact crystal look out of the box while being able to dial every physical
 * axis live inside Settings -> Appearance.
 */

export interface LiquidGlassParams {
  /** Interior optical softness / blur (0 = 0px crystal clear, 25 = silky V5 ~3.5px, 100 = creamy ~25px). */
  blur: number
  /** Glass surface mist / veil opacity (0 = pure transparent, 20 = V5 crystal veil, 100 = dense frost). */
  tint: number
  /** Snell edge refraction & convex interior lens strength (0..200%, default 100%). */
  refraction: number
  /** Sculpted curved meniscus rim width / thickness (20..180%, default 100%). */
  bevel: number
  /** RGB chromatic prism dispersion along curved edges (0..200%, default 100%). */
  dispersion: number
  /** Fresnel rim glow, specular catch-lights, dome sheen, double-wall echo & hairline (0..200%, default 100%). */
  highlight: number
  /** Background color vibrancy boost through the glass (80..200%, default 140%). */
  saturation: number
  /** Translucent crystal opacity of inner cards & controls (20..100%, default 72%). */
  cardOpacity: number
}

export type LiquidGlassParamKey = keyof LiquidGlassParams
export type LiquidGlassPresetId = 'clear' | 'default' | 'soft' | 'vivid'

export interface LiquidGlassParamSpec {
  key: LiquidGlassParamKey
  min: number
  max: number
  step: number
  defaultValue: number
}

export const LIQUID_GLASS_SPECS: Record<LiquidGlassParamKey, LiquidGlassParamSpec> = {
  blur: { key: 'blur', min: 0, max: 100, step: 1, defaultValue: 16 },
  tint: { key: 'tint', min: 0, max: 100, step: 1, defaultValue: 14 },
  refraction: { key: 'refraction', min: 0, max: 200, step: 5, defaultValue: 70 },
  bevel: { key: 'bevel', min: 20, max: 180, step: 5, defaultValue: 45 },
  dispersion: { key: 'dispersion', min: 0, max: 200, step: 5, defaultValue: 110 },
  highlight: { key: 'highlight', min: 0, max: 200, step: 5, defaultValue: 20 },
  saturation: { key: 'saturation', min: 80, max: 200, step: 5, defaultValue: 160 },
  cardOpacity: { key: 'cardOpacity', min: 20, max: 100, step: 2, defaultValue: 66 }
}

export const DEFAULT_LIQUID_GLASS_PARAMS: LiquidGlassParams = {
  blur: LIQUID_GLASS_SPECS.blur.defaultValue,
  tint: LIQUID_GLASS_SPECS.tint.defaultValue,
  refraction: LIQUID_GLASS_SPECS.refraction.defaultValue,
  bevel: LIQUID_GLASS_SPECS.bevel.defaultValue,
  dispersion: LIQUID_GLASS_SPECS.dispersion.defaultValue,
  highlight: LIQUID_GLASS_SPECS.highlight.defaultValue,
  saturation: LIQUID_GLASS_SPECS.saturation.defaultValue,
  cardOpacity: LIQUID_GLASS_SPECS.cardOpacity.defaultValue
}

export const LIQUID_GLASS_PRESETS: Record<LiquidGlassPresetId, LiquidGlassParams> = {
  clear: {
    blur: 0,
    tint: 6,
    refraction: 115,
    bevel: 100,
    dispersion: 110,
    highlight: 120,
    saturation: 135,
    cardOpacity: 62
  },
  default: { ...DEFAULT_LIQUID_GLASS_PARAMS },
  soft: {
    blur: 68,
    tint: 46,
    refraction: 75,
    bevel: 85,
    dispersion: 60,
    highlight: 88,
    saturation: 120,
    cardOpacity: 82
  },
  vivid: {
    blur: 16,
    tint: 14,
    refraction: 175,
    bevel: 145,
    dispersion: 170,
    highlight: 155,
    saturation: 160,
    cardOpacity: 66
  }
}

function clampSpec(value: unknown, spec: LiquidGlassParamSpec): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : spec.defaultValue
  const clamped = Math.min(spec.max, Math.max(spec.min, n))
  return Math.round(clamped)
}

/** Clamp and fill every Liquid Glass parameter so corrupt/partial configs never break rendering. */
export function normalizeLiquidGlassParams(
  raw?: Partial<LiquidGlassParams> | null
): LiquidGlassParams {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    blur: clampSpec(src.blur, LIQUID_GLASS_SPECS.blur),
    tint: clampSpec(src.tint, LIQUID_GLASS_SPECS.tint),
    refraction: clampSpec(src.refraction, LIQUID_GLASS_SPECS.refraction),
    bevel: clampSpec(src.bevel, LIQUID_GLASS_SPECS.bevel),
    dispersion: clampSpec(src.dispersion, LIQUID_GLASS_SPECS.dispersion),
    highlight: clampSpec(src.highlight, LIQUID_GLASS_SPECS.highlight),
    saturation: clampSpec(src.saturation, LIQUID_GLASS_SPECS.saturation),
    cardOpacity: clampSpec(src.cardOpacity, LIQUID_GLASS_SPECS.cardOpacity)
  }
}

/** Return the matching preset ID if `params` equals a built-in preset, else `null`. */
export function matchLiquidGlassPreset(params: LiquidGlassParams): LiquidGlassPresetId | null {
  const keys = Object.keys(LIQUID_GLASS_SPECS) as LiquidGlassParamKey[]
  for (const presetId of ['clear', 'default', 'soft', 'vivid'] as const) {
    const preset = LIQUID_GLASS_PRESETS[presetId]
    if (keys.every((k) => params[k] === preset[k])) {
      return presetId
    }
  }
  return null
}
