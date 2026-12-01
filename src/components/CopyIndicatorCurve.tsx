/**
 * Copy confirmation at the stick edge — bespoke Eave ("檐下") liquid-drop
 * beacon with four original brand-cohesive icons:
 *   - `logo`    ("檐下" / Eave): the signature hanging-card brand mark under an eave line
 *   - `check`   ("入檐" / Tucked): an eave ridge with an animated confirmation stroke beneath
 *   - `copy`    ("叠笺" / Stack): layered hanging clipboard slips echoing the Eave card silhouette
 *   - `sparkle` ("檐露" / Dew): a crystal liquid glass droplet paired with a subtle glint
 *
 * All motion is CSS transform/opacity transitions (see `.copy-ind` in
 * panel.css), so the compositor runs it with no per-frame JS. The element
 * stays mounted and is hidden at rest, so a copy during the exit simply
 * reverses the motion instead of restarting it.
 */
import { useId, useMemo, type CSSProperties } from 'react'
import { useStore } from '../store/appStore'
import { COPY_TAB_BEHIND_EDGE, COPY_TAB_DEPTH, copyTabPath, edgeBarCenter } from '../lib/copyIndicatorShape'

const ICON_FILTER = 'drop-shadow(0 1px 2.5px rgba(0, 24, 68, 0.28))'

/**
 * 1. "檐下" (Eave) — Official Eave brand silhouette:
 *    a crisp roof-eave bar with a rounded hanging card & twin text cutouts.
 */
export function LogoIndicatorIcon({
  fillColor = '#ffffff',
  size = 36
}: {
  fillColor?: string
  glowColor?: string
  size?: number
}) {
  const maskId = useId()
  return (
    <div
      style={{
        position: 'relative',
        width: size,
        height: size,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        filter: ICON_FILTER
      }}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        style={{ display: 'block', overflow: 'visible' }}
      >
        <defs>
          <mask id={maskId}>
            <rect x="0" y="0" width="24" height="24" fill="#ffffff" />
            <rect x="8.3" y="10.4" width="7.4" height="2.1" rx="1.05" fill="#000000" />
            <rect x="8.3" y="14.2" width="4.6" height="2.1" rx="1.05" fill="#000000" />
          </mask>
        </defs>
        {/* Top eave line */}
        <path
          d="M 3.2 4.3 H 20.8"
          stroke={fillColor}
          strokeWidth="2.1"
          strokeLinecap="round"
          opacity="0.95"
        />
        {/* Hanging rounded slip card */}
        <path
          d="M 5.7 5.2 H 18.3 V 15.6 A 4.8 4.8 0 0 1 13.5 20.4 H 10.5 A 4.8 4.8 0 0 1 5.7 15.6 Z"
          fill={fillColor}
          mask={`url(#${maskId})`}
        />
      </svg>
    </div>
  )
}

/**
 * 2. "入檐" (Tucked) — Graceful curved eave ridge above an animated check stroke,
 *    signifying content tucked safely under the eave.
 */
export function TickIndicatorIcon({
  fillColor = '#ffffff',
  size = 36,
  draw = false
}: {
  color?: string
  fillColor?: string
  glowColor?: string
  size?: number
  /** Let the copy indicator draw the stroke in (CSS, `.copy-ind .tick-draw`). */
  draw?: boolean
}) {
  return (
    <div
      style={{
        position: 'relative',
        width: size,
        height: size,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        filter: ICON_FILTER
      }}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        style={{ display: 'block', overflow: 'visible' }}
      >
        {/* Subtle upturned eave ridge */}
        <path
          d="M 3.4 7.4 Q 12 3.4 20.6 7.4"
          stroke={fillColor}
          strokeWidth="2.1"
          strokeLinecap="round"
          opacity="0.86"
        />
        {/* Flowing confirmation stroke tucked underneath */}
        <path
          d="M 6.0 14.2 L 10.0 18.2 L 18.6 9.8"
          stroke={fillColor}
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          {...(draw ? { className: 'tick-draw', pathLength: 1 } : {})}
        />
      </svg>
    </div>
  )
}

/**
 * 3. "叠笺" (Stack) — Layered Eave hanging slips representing a freshly stacked
 *    clipboard item, sharing the exact rounded-bottom geometry of the Eave mark.
 */
export function CopyIndicatorIcon({
  fillColor = '#ffffff',
  size = 36
}: {
  fillColor?: string
  glowColor?: string
  size?: number
}) {
  const backMaskId = useId()
  const frontMaskId = useId()

  return (
    <div
      style={{
        position: 'relative',
        width: size,
        height: size,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        filter: ICON_FILTER
      }}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        style={{ display: 'block', overflow: 'visible' }}
      >
        <defs>
          <mask id={backMaskId}>
            <rect x="0" y="0" width="24" height="24" fill="#ffffff" />
            <path
              d="M 3.4 5.9 H 16.6 V 16.4 A 4.8 4.8 0 0 1 11.8 21.2 H 8.2 A 4.8 4.8 0 0 1 3.4 16.4 Z"
              fill="#000000"
            />
          </mask>
          <mask id={frontMaskId}>
            <rect x="0" y="0" width="24" height="24" fill="#ffffff" />
            <rect x="6.7" y="11.4" width="6.2" height="1.9" rx="0.95" fill="#000000" />
            <rect x="6.7" y="14.9" width="3.9" height="1.9" rx="0.95" fill="#000000" />
          </mask>
        </defs>
        {/* Rear translucent slip */}
        <path
          d="M 8.6 3.3 H 19.6 V 12.8 A 3.9 3.9 0 0 1 15.7 16.7 H 12.5 A 3.9 3.9 0 0 1 8.6 12.8 Z"
          fill={fillColor}
          opacity="0.56"
          mask={`url(#${backMaskId})`}
        />
        {/* Front primary slip with twin line cutouts */}
        <path
          d="M 4.6 7.2 H 15.2 V 16.1 A 3.9 3.9 0 0 1 11.3 20.0 H 8.5 A 3.9 3.9 0 0 1 4.6 16.1 Z"
          fill={fillColor}
          mask={`url(#${frontMaskId})`}
        />
      </svg>
    </div>
  )
}

/**
 * 4. "檐露" (Dew) — A crystal liquid-glass droplet falling from the eave with
 *    an inner specular crescent and a crisp four-point glint.
 */
export function SparkleIndicatorIcon({
  fillColor = '#ffffff',
  size = 36
}: {
  fillColor?: string
  glowColor?: string
  size?: number
}) {
  const dewMaskId = useId()
  return (
    <div
      style={{
        position: 'relative',
        width: size,
        height: size,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        filter: ICON_FILTER
      }}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        style={{ display: 'block', overflow: 'visible' }}
      >
        <defs>
          <mask id={dewMaskId}>
            <rect x="0" y="0" width="24" height="24" fill="#ffffff" />
            <path
              d="M 7.6 14.3 A 3.1 3.1 0 0 0 10.6 17.5"
              stroke="#000000"
              strokeWidth="1.9"
              strokeLinecap="round"
            />
          </mask>
        </defs>
        {/* Crystal eave dewdrop */}
        <path
          d="M 10.5 3.6 C 10.5 3.6 4.4 10.3 4.4 14.6 A 6.1 6.1 0 0 0 16.6 14.6 C 16.6 10.3 10.5 3.6 10.5 3.6 Z"
          fill={fillColor}
          mask={`url(#${dewMaskId})`}
        />
        {/* Crisp four-point optical glint */}
        <path
          d="M 18.6 4.0 C 18.6 6.1 16.9 7.8 14.8 7.8 C 16.9 7.8 18.6 9.5 18.6 11.6 C 18.6 9.5 20.3 7.8 22.4 7.8 C 20.3 7.8 18.6 6.1 18.6 4.0 Z"
          fill={fillColor}
          opacity="0.92"
        />
      </svg>
    </div>
  )
}

export function CopyIndicatorCurve() {
  const copyFlareActive = useStore((s) => s.copyFlareActive)
  const open = useStore((s) => s.open)
  const settings = useStore((s) => s.settings)
  const dock = settings.stickPosition === 'right' ? 'right' : settings.stickPosition === 'top' ? 'top' : 'left'
  const indicatorStyle = settings.copyIndicatorStyle || 'logo'
  const barWidth = settings.hotZoneWidth || 3
  const isLiquid = (settings.glassStyle ?? 'liquid') === 'liquid'

  const shape = useMemo(() => copyTabPath(barWidth), [barWidth])
  const uid = useId()
  const gradId = `${uid}-drop`
  const sheenId = `${uid}-sheen`
  const rimId = `${uid}-rim`
  const clipId = `${uid}-clip`

  if (settings.showCopyIndicator === false) return null

  const on = copyFlareActive && !open
  const viewport = { width: window.innerWidth, height: window.innerHeight }
  const along = edgeBarCenter(settings, viewport)

  // Anchor: a zero-size point on the screen edge at the middle of the bar.
  const anchor: CSSProperties =
    dock === 'top'
      ? { top: 0, left: along }
      : { top: along, [dock]: 0 }

  const svgW = COPY_TAB_BEHIND_EDGE + COPY_TAB_DEPTH + 8
  const svgH = shape.halfLength * 2

  let className = `copy-ind copy-ind--${dock}`
  if (isLiquid) className += ' copy-ind--liquid'
  if (on) className += ' is-on'
  if (settings.reduceMotion) className += ' is-reduced'

  return (
    <div
      className={className}
      aria-hidden="true"
      style={{ ...anchor, '--copy-tab-start': `${barWidth / COPY_TAB_DEPTH}` } as CSSProperties}
    >
      <div className="copy-ind__orient">
        <svg
          className="copy-ind__shape"
          width={svgW}
          height={svgH}
          viewBox={`${-COPY_TAB_BEHIND_EDGE} ${-shape.halfLength} ${svgW} ${svgH}`}
          style={{
            left: -COPY_TAB_BEHIND_EDGE,
            top: -shape.halfLength,
            transformOrigin: `${COPY_TAB_BEHIND_EDGE}px ${shape.halfLength}px`
          }}
        >
          <defs>
            <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
              {isLiquid ? (
                <>
                  <stop offset="0%" stopColor="#4BB8FF" stopOpacity="0.94" />
                  <stop offset="48%" stopColor="#1686FF" stopOpacity="0.92" />
                  <stop offset="100%" stopColor="#0060E0" stopOpacity="0.95" />
                </>
              ) : (
                <>
                  <stop offset="0%" stopColor="#3B9EFF" stopOpacity="0.96" />
                  <stop offset="100%" stopColor="#0A78F0" stopOpacity="0.98" />
                </>
              )}
            </linearGradient>
            <radialGradient id={sheenId} cx="72%" cy="32%" r="64%">
              <stop offset="0%" stopColor="#ffffff" stopOpacity={isLiquid ? '0.42' : '0.24'} />
              <stop offset="55%" stopColor="#dff3ff" stopOpacity={isLiquid ? '0.12' : '0.06'} />
              <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
            </radialGradient>
            <linearGradient id={rimId} x1="100%" y1="0%" x2="30%" y2="100%">
              <stop offset="0%" stopColor="#ffffff" stopOpacity={isLiquid ? '0.88' : '0.52'} />
              <stop offset="50%" stopColor="#cce8ff" stopOpacity={isLiquid ? '0.54' : '0.26'} />
              <stop offset="100%" stopColor="#ffffff" stopOpacity={isLiquid ? '0.28' : '0.12'} />
            </linearGradient>
            <clipPath id={clipId}>
              <path d={shape.d} />
            </clipPath>
          </defs>
          <path d={shape.d} fill={`url(#${gradId})`} />
          <path d={shape.d} fill={`url(#${sheenId})`} />
          <path
            d={shape.d}
            fill="none"
            stroke={`url(#${rimId})`}
            strokeWidth={isLiquid ? '2.2' : '1.4'}
            clipPath={`url(#${clipId})`}
          />
        </svg>
      </div>
      <div className="copy-ind__icon">
        {indicatorStyle === 'check' ? (
          <TickIndicatorIcon fillColor="#ffffff" size={24} draw />
        ) : indicatorStyle === 'copy' ? (
          <CopyIndicatorIcon fillColor="#ffffff" size={24} />
        ) : indicatorStyle === 'sparkle' ? (
          <SparkleIndicatorIcon fillColor="#ffffff" size={24} />
        ) : (
          <LogoIndicatorIcon fillColor="#ffffff" size={25} />
        )}
      </div>
    </div>
  )
}
