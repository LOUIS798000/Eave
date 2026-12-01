/**
 * Live SVG `<feDisplacementMap>` chromatic optical lens filters for Chromium
 * `backdrop-filter: url(#...)`.
 *
 * Combines `xiaojiaenen/liquid-glass` Snell convex_squircle displacement maps
 * with `rdev/liquid-glass-react`'s 3-channel RGB-split chromatic aberration
 * pipeline (`feDisplacementMap` per channel -> `feColorMatrix` isolation ->
 * `feBlend mode="screen"` recombination). Mounted ONLY when Liquid Glass is
 * active so classic Frosted Glass pays zero DOM/filter cost.
 */
import { useMemo } from 'react'
import { buildSvgDisplacementMapUrl } from '../lib/liquidRefract'

export interface LiquidGlassFiltersProps {
  /** Edge refraction intensity (0..200%, default 100%). */
  refraction?: number
  /** Chromatic RGB prism dispersion (0..200%, default 100%). */
  dispersion?: number
}

export function LiquidGlassFilters({
  refraction = 100,
  dispersion = 100
}: LiquidGlassFiltersProps = {}) {
  const thumbMap = useMemo(() => buildSvgDisplacementMapUrl(28, 28, 14, 0.48), [])
  const pillMap = useMemo(() => buildSvgDisplacementMapUrl(120, 32, 16, 0.34), [])

  if (!thumbMap || !pillMap) return null

  const refGain = Math.max(0, Math.min(2, refraction / 100))
  const dispGain = Math.max(0, Math.min(2, dispersion / 100))
  const thumbG = 11 * refGain
  const thumbSpread = 1.5 * dispGain
  const thumbR = thumbG + thumbSpread
  const thumbB = Math.max(0, thumbG - thumbSpread)

  const pillG = 7.5 * refGain
  const pillSpread = 1.0 * dispGain
  const pillR = pillG + pillSpread
  const pillB = Math.max(0, pillG - pillSpread)

  return (
    <svg
      width="0"
      height="0"
      aria-hidden="true"
      style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none', overflow: 'hidden' }}
    >
      <defs>
        {/* Sliding droplet thumb: convex Snell lens + subtle RGB prism split */}
        <filter
          id="eave-liquid-thumb"
          x="-20%"
          y="-20%"
          width="140%"
          height="140%"
          colorInterpolationFilters="sRGB"
        >
          <feImage
            href={thumbMap}
            result="THUMB_DISP"
            x="0"
            y="0"
            width="28"
            height="28"
            preserveAspectRatio="none"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="THUMB_DISP"
            scale={thumbR.toFixed(2)}
            xChannelSelector="R"
            yChannelSelector="G"
            result="THUMB_R_RAW"
          />
          <feColorMatrix
            in="THUMB_R_RAW"
            type="matrix"
            values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0"
            result="THUMB_R"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="THUMB_DISP"
            scale={thumbG.toFixed(2)}
            xChannelSelector="R"
            yChannelSelector="G"
            result="THUMB_G_RAW"
          />
          <feColorMatrix
            in="THUMB_G_RAW"
            type="matrix"
            values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0"
            result="THUMB_G"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="THUMB_DISP"
            scale={thumbB.toFixed(2)}
            xChannelSelector="R"
            yChannelSelector="G"
            result="THUMB_B_RAW"
          />
          <feColorMatrix
            in="THUMB_B_RAW"
            type="matrix"
            values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0"
            result="THUMB_B"
          />
          <feBlend in="THUMB_G" in2="THUMB_B" mode="screen" result="THUMB_GB" />
          <feBlend in="THUMB_R" in2="THUMB_GB" mode="screen" />
        </filter>

        {/* Floating liquid glass pill / capsule optical lens */}
        <filter
          id="eave-liquid-pill"
          x="-15%"
          y="-15%"
          width="130%"
          height="130%"
          colorInterpolationFilters="sRGB"
        >
          <feImage
            href={pillMap}
            result="PILL_DISP"
            x="0"
            y="0"
            width="120"
            height="32"
            preserveAspectRatio="none"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="PILL_DISP"
            scale={pillR.toFixed(2)}
            xChannelSelector="R"
            yChannelSelector="G"
            result="PILL_R_RAW"
          />
          <feColorMatrix
            in="PILL_R_RAW"
            type="matrix"
            values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0"
            result="PILL_R"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="PILL_DISP"
            scale={pillG.toFixed(2)}
            xChannelSelector="R"
            yChannelSelector="G"
            result="PILL_G_RAW"
          />
          <feColorMatrix
            in="PILL_G_RAW"
            type="matrix"
            values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0"
            result="PILL_G"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="PILL_DISP"
            scale={pillB.toFixed(2)}
            xChannelSelector="R"
            yChannelSelector="G"
            result="PILL_B_RAW"
          />
          <feColorMatrix
            in="PILL_B_RAW"
            type="matrix"
            values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0"
            result="PILL_B"
          />
          <feBlend in="PILL_G" in2="PILL_B" mode="screen" result="PILL_GB" />
          <feBlend in="PILL_R" in2="PILL_GB" mode="screen" />
        </filter>
      </defs>
    </svg>
  )
}
