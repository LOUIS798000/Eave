/**
 * Live-glass opacity mapping, shared by main and the renderer.
 *
 * In live mode the blade is a stack of two whites:
 *   1. the DWM acrylic sheet `alpha = liveAccentAlpha()` (the veil the system
 *      blur adds on top of the blurred desktop), and
 *   2. the blade's own sheet `alpha = liveSheetAlpha()` painted over it.
 * `frostIntensity` ("毛玻璃强度": 柔和 / 浓郁) drives **both in the same
 * direction** — otherwise the two washes cancel out and the setting does
 * nothing visible: 0 = least desktop showing, 1 = most.
 *
 * The values are pinned so that the middle step (0.5) reproduces the look that
 * was signed off before the control became real: sheet 0.42 + accent 0.22.
 *
 * Note the two ends are deliberately not symmetric: the strong end is where the
 * user asked for "less white", so it gets the wider travel.
 */

export function clampFrostIntensity(frostIntensity: number): number {
  const t = Number.isFinite(frostIntensity) ? frostIntensity : 1
  return Math.max(0, Math.min(1, t))
}

/**
 * Alpha (0..1) of the blade's own sheet over the live glass.
 *
 * The DWM acrylic this replaced added its own white veil (`liveAccentAlpha`)
 * *inside* the glass; the composition layer only blurs, so that white now has to
 * come from this sheet. The two used to be composited on screen, so folding them
 * together with 1-(1-a)(1-b) keeps the same final whiteness (0.548 at t = 0.5)
 * instead of making the panel visibly clearer than the look that was signed off.
 */
export function liveSheetAlpha(frostIntensity: number): number {
  const t = clampFrostIntensity(frostIntensity)
  const sheet = 0.54 - 0.24 * t
  const accent = 0.26 - 0.08 * t
  return Math.round((1 - (1 - sheet) * (1 - accent)) * 1000) / 1000
}

/** Alpha (0..1) of the white veil the acrylic accent adds over the blur. */
export function liveAccentAlpha(frostIntensity: number): number {
  const t = clampFrostIntensity(frostIntensity)
  return Math.round((0.26 - 0.08 * t) * 1000) / 1000
}

/**
 * White tint for the *frozen* frost (`--frost-tint` on `.blade-frost`) that
 * stands in for the live glass while the panel is growing.
 *
 * The acrylic layer can only be raised once the blade covers its whole
 * rectangle, so for the ~285 ms of the open animation the blade has to paint
 * something itself. A flat white sheet reads as a white flash followed by glass;
 * a snapshot of the same desktop with a matching tint reads as glass from the
 * first frame, and the hand-over is invisible.
 *
 * Calibrated against measurement rather than theory: DWM's acrylic lightens its
 * backdrop more than `liveSheetAlpha + liveAccentAlpha` suggests (measured over
 * a solid red window at 1536x864 / 125%: live 0.5 -> G 194, live 1.0 -> G 180,
 * frozen 0.548 -> G 181, frozen 0.77 -> G 214), hence the higher numbers here.
 */
export function livePhotoTint(frostIntensity: number): number {
  const t = clampFrostIntensity(frostIntensity)
  return Math.round((0.71 - 0.17 * t) * 1000) / 1000
}

/**
 * Liquid Glass ("液态玻璃") sheet alpha over the live Windows.UI.Composition
 * crystal layer. Deliberately much clearer than matte frosted acrylic so the
 * optical refraction, desktop color luminosity, and Fresnel rim read like thick
 * curved crystal rather than milky fog.
 */
export function liquidSheetAlpha(frostIntensity: number, isDark = false): number {
  const t = clampFrostIntensity(frostIntensity)
  const raw = isDark ? 0.5 - 0.24 * t : 0.38 - 0.22 * t
  return Math.round(raw * 1000) / 1000
}

/**
 * Liquid Glass Gaussian blur radius (logical px) for the interior optical lens.
 * Tighter than classic frosted acrylic (14..30 px) so shapes and colors behind
 * the glass remain lush and fluid while cards stay effortlessly legible.
 */
export function liquidBlurSigma(frostIntensity: number): number {
  const t = clampFrostIntensity(frostIntensity)
  return Math.round((5.5 + 7.5 * (1 - t)) * 100) / 100
}

/**
 * Lighter surface veil for Snapshot Liquid Glass so the Snell-refracted canvas
 * backdrop retains optical clarity and chromatic rim highlights.
 */
export function liquidPhotoTint(frostIntensity: number, isDark = false): number {
  const t = clampFrostIntensity(frostIntensity)
  const raw = isDark ? 0.48 - 0.22 * t : 0.44 - 0.24 * t
  return Math.round(raw * 1000) / 1000
}

/**
 * Aspect-compensated 3x2 affine transform matrix for the outer Liquid Glass
 * refractive bevel sprite in Windows.UI.Composition.
 *
 * Scaling uniformly around the visual center with separate X/Y factors gives a
 * consistent optical edge bend (~`targetShiftDip` logical px) on every exposed
 * edge regardless of whether the panel is a wide top dock (600x140) or a tall
 * side blade (270x600).
 */
export function computeBevelTransform(
  width: number,
  height: number,
  dpiScale = 1,
  targetShiftDip = 6.5
): [number, number, number, number, number, number] {
  const w = Math.max(2, Number.isFinite(width) ? width : 2)
  const h = Math.max(2, Number.isFinite(height) ? height : 2)
  const s = Math.max(0.5, Number.isFinite(dpiScale) ? dpiScale : 1)
  const shiftPx = Math.max(0, targetShiftDip) * s
  const scaleX = 1 + Math.min(0.085, (2 * shiftPx) / Math.max(80, w))
  const scaleY = 1 + Math.min(0.085, (2 * shiftPx) / Math.max(80, h))
  const tx = w * 0.5 * (1 - scaleX)
  const ty = h * 0.5 * (1 - scaleY)
  return [scaleX, 0, 0, scaleY, tx, ty]
}

