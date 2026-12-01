/**
 * Panel — the blade that grows out of the screen edge.
 *
 * Motion: when closed, a clip-path leaves only the thin edge bar visible.
 * When `open` flips true the clip springs out to the full blade, growing
 * outward and along the edge together, while a black veil over the content
 * fades away just behind it (see `.blade::after` in panel.css). Closing runs
 * the reverse: the content dims first and the shape draws back into the bar.
 */
import { motion, AnimatePresence } from 'framer-motion'
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useMemo } from 'react'
import { useStore } from '../store/appStore'
import { PANEL_LEAVE_EVENT, PANEL_ENTER_EVENT } from '../hooks/useEdgeHover'
import { Header } from './Header'
import { ShelfSearch } from './ShelfSearch'
import { ItemList } from './ItemList'
import { ToastStack } from './Toast'
import { ClearMenu } from './ClearMenu'
import { CopyIndicatorCurve } from './CopyIndicatorCurve'
import { useFilteredItems } from '../hooks/useFilteredItems'
import { tryPaste } from '../lib/tryPaste'
import { playButtonClickSound } from '../lib/soundEffects'
import { resolvePanelHeight, resolvePanelWidth, resolveTopCardWidth, resolveTopPanelHeight, TOP_WIDTH_MAX } from '../../shared/panelSize'
import { useViewportSize } from '../hooks/useViewportSize'
import { liquidSheetAlpha, livePhotoTint, liveSheetAlpha } from '../../shared/glass'
import { normalizeLiquidGlassParams } from '../../shared/liquidGlass'
import {
  releaseLiquidRenderCache,
  releaseLiquidScratchCache,
  renderLiquidGlassToCanvas,
  type RawLiquidBackdropPayload
} from '../lib/liquidRefract'
import { trimGlyphCache } from '../lib/emoji/glyphCache'
import { LiquidGlassFilters } from './LiquidGlassFilters'

// Code-split heavy secondary views out of the initial renderer chunk so cold
// launch only parses and compiles the core clipboard shelf.
const Settings = lazy(() => import('./Settings').then((m) => ({ default: m.Settings })))
const EmojiPicker = lazy(() => import('./EmojiPicker').then((m) => ({ default: m.EmojiPicker })))
const PreviewFlyout = lazy(() => import('./PreviewFlyout').then((m) => ({ default: m.PreviewFlyout })))
const IndicatorStyleFlyout = lazy(() => import('./IndicatorStyleFlyout').then((m) => ({ default: m.IndicatorStyleFlyout })))
const LanguageFlyout = lazy(() => import('./LanguageFlyout').then((m) => ({ default: m.LanguageFlyout })))

import { useTranslation } from '../i18n'

// Shelf open/close motion: real damped springs written out as CSS linear()
// easings, so the browser runs them with no per-frame JS.
// - Open: response 0.38s, damping 0.86, launched with a little initial
//   velocity so the very first frame already moves. It is cut where the
//   spring first reaches its target; the overshoot after that point would sit
//   outside the blade and be clipped away, so it would only cost frames.
// - Close: critically damped (no bounce), response 0.24s, cut once less than
//   a pixel of travel is left. Dismissal is quicker than presentation.
const SHELF_OPEN_MOTION =
  'clip-path 285ms linear(0, 0.055 3.5%, 0.149 8.5%, 0.414 21.8%, 0.524 27.8%, 0.614 33.3%, 0.693 38.8%, 0.759 44.3%, 0.817 50%, 0.866 56%, 0.907 62.5%, 0.941 69.8%, 0.969 78.3%, 0.989 88.5%, 1)'
const SHELF_CLOSE_MOTION =
  'clip-path 289ms linear(0, 0.021 1.8%, 0.058 3.8%, 0.116 6.3%, 0.23 10.5%, 0.402 16.8%, 0.503 20.8%, 0.586 24.5%, 0.659 28.2%, 0.725 32.3%, 0.782 36.5%, 0.832 41%, 0.874 46%, 0.911 51.7%, 0.941 58.5%, 0.965 66.8%, 0.982 77.5%, 0.994 93.8%, 1)'

/* ── The shape the user actually sees ────────────────────────────────────
 * The blade is not a rectangle on screen: the container cuts it with a
 * clip-path that springs out of the screen edge (SHELF_OPEN_MOTION), so the
 * visible shape is `blade box ∩ clip rect`, rounded only where that
 * intersection has a real rounded corner. Main draws the live glass on this —
 * not on the blade's box — so the glass is behind the rounded shape on every
 * frame of the open animation instead of appearing as a rectangle that the
 * blade has to grow over.
 */
const SHAPE_EPS = 0.75

/**
 * One `inset()` / border-radius length → px.
 *
 * Chrome keeps `calc()` in the *computed* clip-path (it only resolves it at use
 * time) and interpolates it as `calc(<pct>% - <px>px)`, so "just read the px"
 * silently returns NaN for the whole open animation. `base` is the length the
 * percentages are relative to (width for left/right, height for top/bottom).
 */
function evalLength(raw: string | undefined, base: number): number | null {
  if (!raw) return null
  const text = raw.trim()
  if (!text) return null
  const calc = /^calc\((.*)\)$/i.exec(text)
  if (!calc) {
    const n = parseFloat(text)
    if (!Number.isFinite(n)) return null
    return text.endsWith('%') ? (n / 100) * base : n
  }
  // Sum of `<sign><number><unit>` terms; calc() here only ever adds or
  // subtracts lengths, so no precedence needed.
  const terms = calc[1].match(/[+-]?\s*[0-9.]+(?:e[+-]?[0-9]+)?\s*(?:px|%)?/gi)
  if (!terms || !terms.length) return null
  let total = 0
  for (const rawTerm of terms) {
    const term = rawTerm.replace(/\s+/g, '')
    const n = parseFloat(term)
    if (!Number.isFinite(n)) return null
    total += term.includes('%') ? (n / 100) * base : n
  }
  return total
}

/** CSS 1-to-4 value shorthand (inset sides, border-radius corners). */
function expandShorthand(parts: string[]): [string, string, string, string] {
  const [a, b = a, c = a, d = b] = parts
  return parts.length === 3 ? [a, b, c, b] : [a, b, c, d]
}

interface RectShape {
  left: number
  top: number
  right: number
  bottom: number
  /** Clockwise from top-left. */
  radii: [number, number, number, number]
}

/**
 * Split on whitespace, but never inside `calc(...)`: the computed clip-path of
 * a half-run transition is `inset(calc(37% - 81px) calc(74% - 2px) …)`, so a
 * plain `split(/\s+/)` shreds every length into three pieces.
 */
function splitTopLevel(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const ch of text) {
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    if (depth === 0 && /\s/.test(ch)) {
      if (current) parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current) parts.push(current)
  return parts
}

/** Body of the outermost `inset(...)`, tolerating nested `calc()` parens. */
function insetBody(raw: string): string | null {
  const open = raw.toLowerCase().indexOf('inset(')
  if (open < 0) return null
  let depth = 0
  for (let i = open + 6; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '(') depth++
    else if (ch === ')') {
      if (depth === 0) return raw.slice(open + 6, i)
      depth--
    }
  }
  return null
}

/** `inset(top right bottom left round tl tr br bl)` in viewport px. */
function parseClipShape(raw: string, box: DOMRect): RectShape | null {
  const body = insetBody(raw)
  if (!body) return null
  const [sidePart, radiusPart] = body.split(/\bround\b/i)
  const sides = expandShorthand(splitTopLevel(sidePart.trim()))
  const top = evalLength(sides[0], box.height)
  const right = evalLength(sides[1], box.width)
  const bottom = evalLength(sides[2], box.height)
  const left = evalLength(sides[3], box.width)
  if (top === null || right === null || bottom === null || left === null) return null
  const corners = radiusPart
    ? expandShorthand(splitTopLevel(radiusPart.trim()))
    : (['0', '0', '0', '0'] as [string, string, string, string])
  return {
    left: box.left + left,
    top: box.top + top,
    right: box.right - right,
    bottom: box.bottom - bottom,
    radii: [
      evalLength(corners[0], box.width) ?? 0,
      evalLength(corners[1], box.width) ?? 0,
      evalLength(corners[2], box.width) ?? 0,
      evalLength(corners[3], box.width) ?? 0
    ]
  }
}

/** The blade's own border-radius, clockwise from top-left. */
function bladeRadii(el: Element, box: DOMRect): [number, number, number, number] {
  const s = getComputedStyle(el)
  const one = (raw: string, base: number) => evalLength(raw.split(/\s+/)[0], base) ?? 0
  return [
    one(s.borderTopLeftRadius, box.width),
    one(s.borderTopRightRadius, box.width),
    one(s.borderBottomRightRadius, box.width),
    one(s.borderBottomLeftRadius, box.width)
  ]
}

/**
 * The visible shape, in viewport px, or null when nothing of the blade is on
 * screen. A corner keeps a radius only when the intersection really has one:
 * an edge that came from a straight cut is square, which is what stops the
 * glass from rounding corners the blade does not have (and vice versa).
 */
function visibleGlassShape(
  blade: HTMLElement,
  container: HTMLElement
): { left: number; top: number; width: number; height: number; radii: { topLeft: number; topRight: number; bottomRight: number; bottomLeft: number } } | null {
  const b = blade.getBoundingClientRect()
  if (b.width < 2 || b.height < 2) return null
  const bRadii = bladeRadii(blade, b)
  const clip = parseClipShape(getComputedStyle(container).clipPath, container.getBoundingClientRect())
  const outer: RectShape = clip ?? { left: b.left, top: b.top, right: b.right, bottom: b.bottom, radii: bRadii }

  const left = Math.max(b.left, outer.left)
  const top = Math.max(b.top, outer.top)
  const right = Math.min(b.right, outer.right)
  const bottom = Math.min(b.bottom, outer.bottom)
  const width = right - left
  const height = bottom - top
  if (width < 1.5 || height < 1.5) return null

  const near = (x: number, y: number) => Math.abs(x - y) < SHAPE_EPS
  const corner = (x: number, y: number, i: 0 | 1 | 2 | 3): number => {
    const own = [[b.left, b.top], [b.right, b.top], [b.right, b.bottom], [b.left, b.bottom]][i]
    const cut = [[outer.left, outer.top], [outer.right, outer.top], [outer.right, outer.bottom], [outer.left, outer.bottom]][i]
    if (near(x, own[0]) && near(y, own[1])) return bRadii[i]
    if (near(x, cut[0]) && near(y, cut[1])) return outer.radii[i]
    return 0
  }
  // CSS shrinks every radius when one is wider than the shape (the retracted
  // bar is 3px tall); a RectangleClip does not, so do the shrinking here.
  const limit = Math.min(width, height) / 2
  const clamp = (r: number) => Math.max(0, Math.min(r, limit))
  return {
    left,
    top,
    width,
    height,
    radii: {
      topLeft: clamp(corner(left, top, 0)),
      topRight: clamp(corner(right, top, 1)),
      bottomRight: clamp(corner(right, bottom, 2)),
      bottomLeft: clamp(corner(left, bottom, 3))
    }
  }
}

export function Panel() {
  const open = useStore((s) => s.open)
  const { pinned, recent } = useFilteredItems()
  const filteredItems = useMemo(() => [...pinned, ...recent], [pinned, recent])
  const filteredCount = filteredItems.length
  const clear = useStore((s) => s.clear)
  const typeFilter = useStore((s) => s.typeFilter)
  const query = useStore((s) => s.query)

  const settings = useStore((s) => s.settings)
  const settingsOpen = useStore((s) => s.settingsOpen)
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)
  const setQuery = useStore((s) => s.setQuery)
  const emojiOpen = useStore((s) => s.emojiOpen)
  const setEmojiOpen = useStore((s) => s.setEmojiOpen)
  // Mount the picker on first open, then keep it. Tearing it (and ItemList)
  // down on every smile click is what made the switch hitch.
  const emojiMountedRef = useRef(false)
  if (emojiOpen) emojiMountedRef.current = true
  const emojiMounted = emojiMountedRef.current
  const edgeHintActive = useStore((s) => s.edgeHintActive)
  const edgeTransition = useStore((s) => s.edgeTransition)
  const [startupBeacon, setStartupBeacon] = useState(true)
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
    // Graceful startup fade-in intro for the trigger bar on launch
    const timer = window.setTimeout(() => {
      setStartupBeacon(false)
    }, 2200)
    return () => window.clearTimeout(timer)
  }, [])

  useEffect(() => {
    if (!open) {
      // Delay resetting view state until after the retraction spring finishes (~350ms),
      // so the blade smoothly retracts with the current view without flashing the main clipboard.
      const timer = window.setTimeout(() => {
        if (!useStore.getState().open) {
          setSettingsOpen(false)
          setQuery('')
          setEmojiOpen(false)
        }
      }, 400)
      return () => window.clearTimeout(timer)
    }
  }, [open, setSettingsOpen, setQuery, setEmojiOpen])

  // Keyboard-first shelf navigation: arrows select cards, Enter pastes
  // (Shift+Enter pastes plain text), Alt+1..9 quick-pastes, Ctrl+F focuses search,
  // Delete removes, P pins/unpins.
  useEffect(() => {
    if (!open || settingsOpen || emojiOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const inInput = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)

      // Ctrl+F (or '/' outside input) -> focus search bar
      if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') || (!inInput && e.key === '/')) {
        e.preventDefault()
        window.dispatchEvent(new CustomEvent('eave:focus-search'))
        return
      }

      // Alt+1..9 -> direct paste of top 9 visible items
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key >= '1' && e.key <= '9') {
        const idx = Number(e.key) - 1
        const item = filteredItems[idx]
        if (item) {
          e.preventDefault()
          if (e.shiftKey && item.data.kind === 'text') {
            tryPaste(() => useStore.getState().pastePlain(item.id))
          } else {
            tryPaste(() => useStore.getState().paste(item.id))
          }
        }
        return
      }

      if (filteredItems.length === 0) return

      const horizontal = useStore.getState().settings.stickPosition === 'top'
      const nextKey = horizontal ? 'ArrowRight' : 'ArrowDown'
      const prevKey = horizontal ? 'ArrowLeft' : 'ArrowUp'

      // Allow ArrowDown/ArrowUp even while typing in search (and left/right when not in input)
      const isNext = e.key === nextKey || (inInput && horizontal && e.key === 'ArrowDown')
      const isPrev = e.key === prevKey || (inInput && horizontal && e.key === 'ArrowUp')
      if ((isNext || isPrev) && (!inInput || e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault()
        const curId = useStore.getState().selectedItemId
        const curIdx = curId ? filteredItems.findIndex((it) => it.id === curId) : -1
        let nextIdx: number
        if (isNext) {
          nextIdx = curIdx < 0 ? 0 : Math.min(filteredItems.length - 1, curIdx + 1)
        } else {
          nextIdx = curIdx <= 0 ? 0 : curIdx - 1
        }
        useStore.getState().setSelectedItemId(filteredItems[nextIdx].id)
        return
      }

      if (e.key === 'Enter' && (!inInput || target?.closest('.search'))) {
        const curId = useStore.getState().selectedItemId
        const active = (curId && filteredItems.find((it) => it.id === curId)) || filteredItems[0]
        if (!active) return
        e.preventDefault()
        if (e.shiftKey && active.data.kind === 'text') {
          tryPaste(() => useStore.getState().pastePlain(active.id))
        } else {
          tryPaste(() => useStore.getState().paste(active.id))
        }
        return
      }

      if (inInput) return

      const curId = useStore.getState().selectedItemId
      const active = curId ? filteredItems.find((it) => it.id === curId) : null
      if (!active) return

      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault()
        playButtonClickSound()
        const idx = filteredItems.findIndex((it) => it.id === active.id)
        const fallback = filteredItems[idx + 1]?.id ?? filteredItems[idx - 1]?.id ?? null
        void useStore.getState().remove(active.id)
        useStore.getState().setSelectedItemId(fallback)
      } else if (e.key.toLowerCase() === 'p' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault()
        playButtonClickSound()
        void useStore.getState().togglePin(active.id, !active.pinned)
      } else if (e.key.toLowerCase() === 'q' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault()
        playButtonClickSound()
        useStore.getState().toggleQueueItem(active.id)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, settingsOpen, emojiOpen, filteredItems])

  const isRight = settings.stickPosition === 'right'
  const isTop = settings.stickPosition === 'top'
  const isHorizontal = isTop

  const viewport = useViewportSize(800, 800)
  const screenW = viewport.width
  const screenH = viewport.height
  const panelWidth = resolvePanelWidth(settings)
  // The native window is exactly blade + 60px of flare gutters, so this is
  // the width the horizontal dock should occupy.
  const topPanelWidth = Math.min(Math.max(0, screenW - 60), TOP_WIDTH_MAX)
  const topH = isHorizontal ? resolveTopPanelHeight(settings) : 0
  // Settings stays inside the dock height the user chose. The native window
  // still reserves a little room below for flyouts, but the visible blade no
  // longer grows when Settings opens.
  const panelH = isHorizontal ? topH : resolvePanelHeight(settings, screenH)
  // Horizontal cards breathe with the dock height: 146px at the classic
  // 210px dock, 120px at the 180px compact floor. Keep roughly the 1.75:1
  // card proportion the compact dock was designed around (210x120), capped
  // at the classic 210px width.
  const horizontalCardH = isHorizontal ? Math.max(72, Math.min(146, panelH - 60)) : 146
  const horizontalCardW = isHorizontal ? resolveTopCardWidth(horizontalCardH) : 210
  const minY = panelH / 2
  const maxY = screenH - panelH / 2
  const vOffset = settings.verticalOffset ?? 0.5
  const midY = Math.round(minY + vOffset * (maxY - minY))

  // The actual pixel height of the trigger zone on the left edge
  const triggerHeightPx = Math.round(screenH * settings.hotZoneHeight)
  const halfTrigger = Math.round(triggerHeightPx / 2)

  // While Settings is open, pin the blade's top edge so changing its height
  // doesn't slide the controls under the cursor between clicks.
  const [settingsAnchorTop, setSettingsAnchorTop] = useState<number | null>(null)
  useEffect(() => {
    if (!settingsOpen || isHorizontal) {
      setSettingsAnchorTop(null)
      return
    }
    setSettingsAnchorTop((prev) => prev ?? Math.max(0, Math.round(midY - panelH / 2)))
  }, [settingsOpen, isHorizontal, midY, panelH])

  // Expose the blade depth to flyouts and any CSS that positions itself
  // relative to the blade (`right: var(--panel-width)`).
  useEffect(() => {
    document.documentElement.style.setProperty('--panel-width', `${panelWidth}px`)
  }, [panelWidth])

  const setDragActive = useStore((s) => s.setDragActive)
  const setInternalDragReq = useStore((s) => s.setInternalDragReq)

  const bladeRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)

  /* ── Frost backdrop ───────────────────────────────────────────────────
   * Main hands us a downscaled snapshot of the desktop behind the window. It
   * is stretched back over the window and cropped to the blade's own rect, so
   * the blade shows the (pre-blurred) desktop as its material instead of flat
   * white. Only present when `frostIntensity > 0` and a snapshot exists; the
   * blade's CSS background stays opaque underneath so glyphs keep ClearType.
   */
  const [backdrop, setBackdrop] = useState<{ url: string; width: number; height: number } | null>(null)
  const [frostStyle, setFrostStyle] = useState<React.CSSProperties | null>(null)
  const liquidBackdropRef = useRef<RawLiquidBackdropPayload | null>(null)
  const liquidPaintRef = useRef<() => void>(() => {})
  const liquidRafRef = useRef<number>(0)
  const lastLiquidPaintRef = useRef<{ raw: RawLiquidBackdropPayload | null; key: string }>({ raw: null, key: '' })
  const liquidCanvasRef = useRef<HTMLCanvasElement>(null)
  const frostIntensity = settings.frostIntensity ?? 1
  const glassStyle = settings.glassStyle === 'frosted' ? 'frosted' : 'liquid'
  const isLiquidGlass = glassStyle === 'liquid'
  const liquidParams = useMemo(
    () => normalizeLiquidGlassParams(settings.liquidGlass),
    [settings.liquidGlass]
  )
  // Liquid Glass and Frosted Glass are fully independent materials:
  // turning Frosted strength to Off (0) never disables Liquid Glass live mode.
  const frostLive = isLiquidGlass
    ? (settings.frostLive ?? true)
    : (settings.frostLive ?? true) && frostIntensity > 0
  // Liquid Glass renders true Snell refraction + RGB prism dispersion + SDF
  // specular lighting directly on canvas (no flat DWM blur overlay needed).
  const useLiveAcrylic = frostLive && !isLiquidGlass
  /* True only once main confirms the glass sheet is actually painting behind
   * us. It now arrives on the first frame of the open animation, because main
   * draws the glass on the exact shape the renderer just reported (see
   * `visibleGlassShape`). The sheet still waits for it — one frame of an
   * opaque blade is invisible, while a translucent blade over nothing is a
   * flash of sharp desktop — and it drops the moment `open` goes false, so the
   * retraction never runs with a translucent sheet and no glass under it. */
  const [liveGlassOn, setLiveGlassOn] = useState(false)

  useEffect(() => {
    return window.edge.onFrostLive((on) => setLiveGlassOn(on))
  }, [])

  useEffect(() => {
    // Leaving live mode (or setting the strength to zero) drops the sheet the
    // moment the layer goes away rather than waiting for an event.
    if (!frostLive) setLiveGlassOn(false)
  }, [frostLive])

  useEffect(() => {
    if (!useLiveAcrylic) setLiveGlassOn(false)
  }, [useLiveAcrylic])

  const bladeStyle: React.CSSProperties = isHorizontal
    ? ({
        width: topPanelWidth,
        height: panelH,
        '--hcard-h': `${horizontalCardH}px`,
        '--hcard-w': `${horizontalCardW}px`
      } as React.CSSProperties)
    : { width: panelWidth, height: panelH }
  if (useLiveAcrylic) {
    ;(bladeStyle as Record<string, unknown>)['--live-sheet'] = String(liveSheetAlpha(frostIntensity))
  } else if (isLiquidGlass) {
    const cardAlpha = liquidParams.cardOpacity / 100
    const rimGain = Math.min(1.8, Math.max(0, liquidParams.highlight / 100))
    const styleVars = bladeStyle as Record<string, unknown>
    styleVars['--liquid-sheet'] = String(liquidSheetAlpha(1, false))
    styleVars['--liquid-sheet-dark'] = String(liquidSheetAlpha(1, true))
    styleVars['--lg-rim-gain'] = rimGain.toFixed(3)
    styleVars['--lg-card-alpha'] = cardAlpha.toFixed(3)
    styleVars['--lg-card-alpha-hi'] = Math.min(0.98, cardAlpha + 0.1).toFixed(3)
    styleVars['--lg-card-alpha-lo'] = Math.max(0.14, cardAlpha - 0.1).toFixed(3)
    styleVars['--lg-card-alpha-dark'] = Math.max(0.18, Math.min(0.92, cardAlpha - 0.04)).toFixed(3)
    styleVars['--lg-card-alpha-dark-hi'] = Math.min(0.96, cardAlpha + 0.06).toFixed(3)
    styleVars['--lg-card-alpha-dark-lo'] = Math.max(0.14, cardAlpha - 0.14).toFixed(3)
  }
  /* Settings is a flat, opaque surface: the clipboard list (and any snapshot
   * of it) must never show through behind the cards, and the live acrylic
   * would otherwise sample whatever was on screen when the panel opened. */
  const bladeClass = useLiveAcrylic
    ? `blade blade-live${open && liveGlassOn ? ' blade-live-shown' : ''}${settingsOpen ? ' blade-settings' : ''}`
    : `blade${isLiquidGlass ? ' blade-liquid' : ''}${settingsOpen ? ' blade-settings' : ''}`

  /* The frame on which the open clip-path settles is the only one where the
   * blade exactly covers the acrylic sheet (same rect, same radius). Report it
   * so main can raise the glass in step with the shape instead of guessing a
   * timeout — that guess is what flashed a grey rectangle before the blade. */
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const onTransitionEnd = (e: TransitionEvent) => {
      if (e.target !== el || e.propertyName !== 'clip-path') return
      if (!useStore.getState().open) return
      window.edge.reportPanelExpanded()
    }
    el.addEventListener('transitionend', onTransitionEnd)
    return () => el.removeEventListener('transitionend', onTransitionEnd)
  }, [])

  /* Close starts here. Main has to drop the glass in the *same* frame the blade
   * starts retracting: waiting for setInteractive(false) (300 ms later) leaves
   * the sheet at full size while the rounded blade shrinks away from it. */
  useEffect(() => {
    if (!open) window.edge.reportPanelCollapsed()
  }, [open])

  useEffect(() => {
    return window.edge.onBackdrop((next) => setBackdrop(next))
  }, [])

  useEffect(() => {
    const unsub = window.edge.onLiquidBackdrop?.((next) => {
      liquidBackdropRef.current = next
      // Paint live 30 FPS frames directly to the canvas via rAF with zero React re-renders.
      if (!liquidRafRef.current) {
        liquidRafRef.current = requestAnimationFrame(() => {
          liquidRafRef.current = 0
          liquidPaintRef.current()
        })
      }
    })
    return () => {
      unsub?.()
      if (liquidRafRef.current) {
        cancelAnimationFrame(liquidRafRef.current)
        liquidRafRef.current = 0
      }
    }
  }, [])

  /* Tell main the shape the blade is painting, every frame it changes. This is
   * what lets the glass ride the open animation: main clips the glass to the
   * same rounded rect, so the blade never grows over a rectangle (and the
   * glass never rounds a corner the blade has not reached yet). Reported even
   * when the panel is closed — the setting can be flipped while it is open. */
  const lastShapeRef = useRef<string>('')
  useLayoutEffect(() => {
    if (!useLiveAcrylic) {
      lastShapeRef.current = ''
      return
    }
    // Once the shelf starts closing, main has already dropped the glass layer
    // (`onPanelCollapsed`), so stop measuring immediately instead of running a
    // 60fps getComputedStyle + IPC loop during the entire close animation.
    if (!open && !edgeTransition?.active) {
      lastShapeRef.current = ''
      return
    }
    let raf = 0
    let idle = 0
    let running = true
    const measure = () => {
      raf = 0
      const bladeEl = bladeRef.current
      const containerEl = containerRef.current
      if (bladeEl && containerEl) {
        const shape = visibleGlassShape(bladeEl, containerEl)
        const key = shape
          ? [
              Math.round(shape.left * 10),
              Math.round(shape.top * 10),
              Math.round(shape.width * 10),
              Math.round(shape.height * 10),
              shape.radii.topLeft,
              shape.radii.topRight,
              shape.radii.bottomRight,
              shape.radii.bottomLeft
            ].join('|')
          : 'none'
        if (key !== lastShapeRef.current) {
          lastShapeRef.current = key
          idle = 0
          window.edge.reportBladeRect(shape)
        } else if (++idle > 12) {
          // Settled (or nothing moving): stop burning a frame callback until
          // the next open / resize / settings change.
          running = false
        }
      }
      if (running) raf = requestAnimationFrame(measure)
    }
    const kick = () => {
      running = true
      idle = 0
      if (!raf) raf = requestAnimationFrame(measure)
    }
    // Reported synchronously, in the same commit that flips the clip-path, so
    // main has this frame's shape before the first frame of the animation is
    // composited: the glass appears on the blade's very first frame instead of
    // one frame behind it.
    measure()
    window.addEventListener('resize', kick)
    return () => {
      running = false
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', kick)
    }
  }, [
    useLiveAcrylic,
    isHorizontal,
    panelH,
    panelWidth,
    topPanelWidth,
    settingsOpen,
    screenW,
    screenH,
    midY,
    open,
    edgeTransition?.stage
  ])

  // Render true optical Liquid Glass (Snell convex_squircle refraction + 5-band
  // chromatic dispersion + SDF directional specular arcs + vibrancy) directly
  // into `.blade-liquid-canvas` on Frame 0 and on every live 30 FPS frame.
  useLayoutEffect(() => {
    if (!isLiquidGlass) {
      liquidPaintRef.current = () => {}
      liquidBackdropRef.current = null
      lastLiquidPaintRef.current = { raw: null, key: '' }
      releaseLiquidRenderCache()
      return
    }

    let resizeRaf = 0
    const paint = () => {
      resizeRaf = 0
      const canvas = liquidCanvasRef.current
      const bladeEl = bladeRef.current
      if (!canvas || !bladeEl) return
      const raw = liquidBackdropRef.current
      if (!raw) {
        lastLiquidPaintRef.current = { raw: null, key: '' }
        const ctx = canvas.getContext('2d')
        if (ctx && canvas.width > 0 && canvas.height > 0) {
          ctx.clearRect(0, 0, canvas.width, canvas.height)
        }
        return
      }
      const r = bladeEl.getBoundingClientRect()
      if (r.width < 16 || r.height < 16) return
      const isDark = document.documentElement.dataset.theme === 'dark'
      const paintKey = `${Math.round(r.left)}|${Math.round(r.top)}|${Math.round(r.width)}|${Math.round(r.height)}|${isTop ? 1 : 0}${isRight ? 1 : 0}|${isDark ? 1 : 0}|${liquidParams.blur}|${liquidParams.tint}|${liquidParams.refraction}|${liquidParams.bevel}|${liquidParams.dispersion}|${liquidParams.highlight}|${liquidParams.saturation}`
      if (
        canvas.width > 0 &&
        canvas.height > 0 &&
        lastLiquidPaintRef.current.raw === raw &&
        lastLiquidPaintRef.current.key === paintKey
      ) {
        return
      }
      if (
        renderLiquidGlassToCanvas(canvas, raw, {
          bladeLeft: r.left,
          bladeTop: r.top,
          bladeWidth: r.width,
          bladeHeight: r.height,
          radius: 24,
          flush: {
            top: isTop,
            right: isRight,
            bottom: false,
            left: !isTop && !isRight
          },
          intensity: 1,
          isDark,
          params: liquidParams
        })
      ) {
        lastLiquidPaintRef.current = { raw, key: paintKey }
      }
    }
    liquidPaintRef.current = paint
    // Avoid wasting a full software optical rasterize pass when the panel just closed.
    if (open || edgeTransition?.active) {
      paint()
    }
    const onResize = () => {
      if (!useStore.getState().open) return
      cancelAnimationFrame(resizeRaf)
      resizeRaf = requestAnimationFrame(paint)
    }
    window.addEventListener('resize', onResize, { passive: true })
    return () => {
      cancelAnimationFrame(resizeRaf)
      window.removeEventListener('resize', onResize)
    }
  }, [
    isLiquidGlass,
    frostIntensity,
    liquidParams,
    isTop,
    isRight,
    panelH,
    panelWidth,
    topPanelWidth,
    screenW,
    screenH,
    midY,
    settingsOpen,
    settings.theme,
    open,
    edgeTransition?.active
  ])

  // Reclaim transient renderer pixel caches & hidden canvas backing stores once
  // the panel has been closed and idle (zero reopen flicker: Frame 0 paints fresh).
  useEffect(() => {
    if (open) return
    const liquidTimer = window.setTimeout(() => {
      if (useStore.getState().open) return
      liquidBackdropRef.current = null
      lastLiquidPaintRef.current = { raw: null, key: '' }
      releaseLiquidScratchCache()
      const canvas = liquidCanvasRef.current
      if (canvas && (canvas.width !== 0 || canvas.height !== 0)) {
        canvas.width = 0
        canvas.height = 0
      }
    }, 30_000)
    const glyphTimer = window.setTimeout(() => {
      const s = useStore.getState()
      if (!s.open && !s.emojiOpen) {
        trimGlyphCache(200)
      }
    }, 60_000)
    return () => {
      window.clearTimeout(liquidTimer)
      window.clearTimeout(glyphTimer)
    }
  }, [open])

  useEffect(() => {
    if (!backdrop || frostIntensity <= 0 || frostLive || settingsOpen) {
      setFrostStyle(null)
      return
    }
    if (isLiquidGlass) {
      setFrostStyle(null)
      return
    }
    let raf = 0
    let settleTimer: ReturnType<typeof setTimeout> | null = null

    const measure = () => {
      const el = bladeRef.current
      if (!el) return
      const r = el.getBoundingClientRect()
      if (r.width < 8 || r.height < 8) return
      // Live mode uses a denser tint so the frozen frost it paints while the
      // blade grows matches the glass it hands over to (see shared/glass.ts —
      // those numbers are measured, not derived).
      const tint = frostLive ? livePhotoTint(frostIntensity) : 0.6 + 0.34 * (1 - frostIntensity)
      setFrostStyle({
        '--frost-image': `url("${backdrop.url}")`,
        // Stretch the snapshot back over the whole window, then shift it so the
        // blade's own rect lands on the blade.
        '--frost-size': `${(backdrop.width / r.width) * 100}% ${(backdrop.height / r.height) * 100}%`,
        '--frost-pos': `${(-r.left / r.width) * 100}% ${(-r.top / r.height) * 100}%`,
        '--frost-tint': tint.toFixed(3)
      } as React.CSSProperties)
    }

    const schedule = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(measure)
    }

    schedule()
    // Re-measure once the open spring has settled: during the animation the
    // blade is still translated, so the crop would be off by that offset.
    if (settleTimer !== null) clearTimeout(settleTimer)
    settleTimer = setTimeout(schedule, 420)

    window.addEventListener('resize', schedule)
    return () => {
      cancelAnimationFrame(raf)
      if (settleTimer !== null) clearTimeout(settleTimer)
      window.removeEventListener('resize', schedule)
    }
  }, [backdrop, frostIntensity, frostLive, isLiquidGlass, isHorizontal, panelH, panelWidth, topPanelWidth, settingsOpen, open])

  // Living specular light tracking for Liquid Glass: updates only CSS custom
  // properties directly on the blade element via rAF (zero React re-renders,
  // cached blade rect so pointermove never forces synchronous layout reflow,
  // completely idle when closed or when reduced-motion is enabled).
  useEffect(() => {
    const blade = bladeRef.current
    if (!blade || !isLiquidGlass || !open || settings.reduceMotion) return
    let raf = 0
    let pendingX = 0
    let pendingY = 0
    let cachedRect: DOMRect | null = null
    const refreshRect = () => {
      cachedRect = blade.getBoundingClientRect()
    }
    const flush = () => {
      raf = 0
      const rect = cachedRect ?? blade.getBoundingClientRect()
      cachedRect = rect
      if (rect.width < 2 || rect.height < 2) return
      const x = Math.round(pendingX - rect.left)
      const y = Math.round(pendingY - rect.top)
      const mx = ((x - rect.width * 0.5) / rect.width) * 100
      const my = ((y - rect.height * 0.5) / rect.height) * 100
      const angle = 135 + mx * 1.15
      const stop1 = Math.max(12, Math.min(48, 33 + my * 0.3))
      const stop2 = Math.max(52, Math.min(88, 66 + my * 0.4))
      const a1 = Math.min(0.62, 0.24 + Math.abs(mx) * 0.0065)
      const a2 = Math.min(0.92, 0.54 + Math.abs(mx) * 0.009)
      blade.style.setProperty('--lg-x', `${x}px`)
      blade.style.setProperty('--lg-y', `${y}px`)
      blade.style.setProperty('--lg-angle', `${angle.toFixed(1)}deg`)
      blade.style.setProperty('--lg-stop1', `${stop1.toFixed(1)}%`)
      blade.style.setProperty('--lg-stop2', `${stop2.toFixed(1)}%`)
      blade.style.setProperty('--lg-rim-a1', a1.toFixed(3))
      blade.style.setProperty('--lg-rim-a2', a2.toFixed(3))
    }
    const onEnter = () => {
      refreshRect()
      blade.style.setProperty('--lg-hover', '1')
    }
    const onMove = (e: PointerEvent) => {
      pendingX = e.clientX
      pendingY = e.clientY
      if (!raf) raf = requestAnimationFrame(flush)
    }
    const onLeave = () => {
      cachedRect = null
      blade.style.setProperty('--lg-hover', '0')
    }
    const onResize = () => {
      cachedRect = null
    }
    blade.addEventListener('pointerenter', onEnter, { passive: true })
    blade.addEventListener('pointermove', onMove, { passive: true })
    blade.addEventListener('pointerleave', onLeave)
    window.addEventListener('resize', onResize, { passive: true })
    return () => {
      if (raf) cancelAnimationFrame(raf)
      blade.removeEventListener('pointerenter', onEnter)
      blade.removeEventListener('pointermove', onMove)
      blade.removeEventListener('pointerleave', onLeave)
      window.removeEventListener('resize', onResize)
    }
  }, [isLiquidGlass, open, settings.reduceMotion, panelH, panelWidth, topPanelWidth])

  useEffect(() => {
    const blade = bladeRef.current
    if (!blade) return

    const handleLeave = () => window.dispatchEvent(new Event(PANEL_LEAVE_EVENT))
    const handleEnter = () => window.dispatchEvent(new Event(PANEL_ENTER_EVENT))

    blade.addEventListener('mouseleave', handleLeave)
    blade.addEventListener('mouseenter', handleEnter)
    return () => {
      blade.removeEventListener('mouseleave', handleLeave)
      blade.removeEventListener('mouseenter', handleEnter)
    }
  }, [])

  useEffect(() => {
    const unsubDragEnd = window.edge.onDragEnd(() => {
      // Delay clearing to allow React's drop event to process first if they coincide
      setTimeout(() => {
        setInternalDragReq(null)
        setDragActive(false)
      }, 150)
    })

    const unsubInternalDrop = window.edge.onInternalDrop((pos) => {
      // The OS drag ended inside our window, but Electron/Windows swallowed the drop event.
      const activeDrag = useStore.getState().internalDragReq
      if (!activeDrag) return
      
      const req = { ...activeDrag }
      setInternalDragReq(null)
      setDragActive(false)
      
      const el = document.elementFromPoint(pos.x, pos.y)
      if (!el) return

      // Check if dropped inside the Preview Flyout
      const flyoutEl = el.closest('[data-preview-flyout]') || el.closest('.preview-flyout')
      if (flyoutEl) {
        const currentPreviewId = useStore.getState().previewItemId
        if (req.id === currentPreviewId) {
          // Dropped back onto its own preview flyout — DO NOTHING (keep in collection)
          console.log('[Panel] Dropped back onto own preview flyout, keeping in collection')
          return
        } else if (currentPreviewId) {
          // Dropped onto a different item's preview flyout — MERGE
          console.log('[Panel] Dropped onto another preview flyout, merging')
          window.edge.mergeItems(req.id, currentPreviewId)
          return
        }
      }

      const curStick = useStore.getState().settings.stickPosition
      const isTopPos = (curStick === 'top')
      const isRightPos = (curStick === 'right')
      
      const isInsideSplitZone = 
        !!el.closest('.split-dropzone') ||
        (isTopPos && pos.y <= 80) ||
        (!isTopPos && isRightPos && pos.x >= window.innerWidth - 100) ||
        (!isTopPos && !isRightPos && pos.x <= 100)

      if (isInsideSplitZone) {
        console.log('[Panel] Dropped in split dropzone, splitting')
        if (req.imageId || (req.paths && req.paths.length > 0)) {
          window.edge.splitItem(req)
        }
        return
      }

      const itemEl = el.closest('.item-main')
      if (itemEl) {
        const targetId = itemEl.getAttribute('data-id')
        if (targetId && targetId !== req.id) {
          // Dropped on a DIFFERENT item: merge
          window.edge.mergeItems(req.id, targetId)
        } else if (targetId === req.id) {
          // Dropped on the SAME item: do nothing, keep it in the collection
        }
      }
      // Dropping anywhere else (e.g. empty shelf / list space) is a clean return to shelf (no-op).
    })

    return () => {
      unsubDragEnd()
      unsubInternalDrop()
    }
  }, [setInternalDragReq, setDragActive])

  const hasDragContent = (e: React.DragEvent) => {
    const types = Array.from(e.dataTransfer?.types || [])
    return (
      types.includes('Files') ||
      types.includes('text/uri-list') ||
      types.includes('text/plain') ||
      types.includes('text/html') ||
      types.includes('URL')
    )
  }

  const onDragEnter = (e: React.DragEvent) => {
    if (hasDragContent(e)) {
      e.preventDefault()
      setDragActive(true)
    }
  }

  const onDragOver = (e: React.DragEvent) => {
    if (hasDragContent(e)) {
      e.preventDefault()
    }
  }

  const onDragLeave = (e: React.DragEvent) => {
    const related = e.relatedTarget as Node | null
    if (related && e.currentTarget.contains(related)) return
    setDragActive(false)
  }

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (useStore.getState().internalDragReq) {
      setInternalDragReq(null)
      window.edge?.setInternalDrag?.(false)
    }
    setDragActive(false)
  }

  const isTransitioning = !!edgeTransition?.active
  const isVisuallyOpen = isTransitioning
    ? edgeTransition.stage === 'expanding'
    : open

  let containerClass = 'blade-container'
  if (isRight) containerClass += ' blade-right'
  else if (isTop) containerClass += ' blade-top'
  else containerClass += ' blade-left'
  if (isHorizontal) containerClass += ' horizontal-dock'
  if (isHorizontal && topPanelWidth < 740) containerClass += ' blade-top-narrow'
  if (isHorizontal && panelH < 210) containerClass += ' blade-top-compact'
  if (isHorizontal && panelH < 180) containerClass += ' blade-top-ultra'
  if (isHorizontal && panelH < 136) containerClass += ' blade-top-tiny'
  if (!isHorizontal && panelWidth < 300) containerClass += ' blade-compact'
  if (!isHorizontal && panelWidth < 260) containerClass += ' blade-narrow'
  if (!isHorizontal && panelH < 380) containerClass += ' blade-short'
  if (!isHorizontal && panelH < 300) containerClass += ' blade-very-short'
  if (isVisuallyOpen) containerClass += ' is-open'
  if (isTransitioning) containerClass += ' is-transitioning'

  const reduceMotion = !!settings.reduceMotion
  if (reduceMotion) containerClass += ' reduce-motion'
  // The transition is read from the new style, so picking it by the target
  // state gives the open spring on open and the close spring on close.
  const clipTransition = reduceMotion
    ? 'clip-path 0.01s linear'
    : isVisuallyOpen ? SHELF_OPEN_MOTION : SHELF_CLOSE_MOTION

  let currentTransition = clipTransition
  let currentOpacity = 1

  if (isTransitioning && !reduceMotion) {
    if (edgeTransition.stage === 'retracting') {
      currentTransition = SHELF_CLOSE_MOTION
      currentOpacity = 1
    } else if (edgeTransition.stage === 'bar_fade_out') {
      currentTransition = 'opacity 0.10s ease-out'
      currentOpacity = 0
    } else if (edgeTransition.stage === 'bar_fade_in') {
      currentTransition = 'opacity 0.12s ease-out'
      currentOpacity = 1
    } else if (edgeTransition.stage === 'expanding') {
      currentTransition = SHELF_OPEN_MOTION
      currentOpacity = 1
    }
  }

  const containerStyle: Record<string, unknown> = {
    position: 'absolute',
    zIndex: 10,
    pointerEvents: isTransitioning ? 'none' : open ? 'auto' : 'none',
    transition: mounted ? currentTransition : 'none',
    opacity: currentOpacity
  }
  if (isTransitioning) {
    containerStyle.willChange = 'clip-path, opacity'
  }

  // Settings pins the top edge so height changes grow downward instead of
  // moving the size controls out from under the cursor.
  const anchoredTop = !isHorizontal && settingsOpen && settingsAnchorTop != null
    ? Math.min(Math.max(0, settingsAnchorTop), Math.max(0, screenH - panelH))
    : null
  const centeredTop = Math.min(Math.max(0, Math.round(midY - panelH / 2)), Math.max(0, screenH - panelH))
  // Static centering via layout coordinates (never CSS `transform`): combining
  // `transform: translate(...)` with `.blade-container`'s `clip-path` forces
  // Chromium to allocate a 1.0x intermediate RenderSurface whenever a child
  // scroller promotes to its own composited layer, blurring text on 125%+ DPI.
  if (isRight) {
    if (anchoredTop != null) {
      containerStyle.top = `${anchoredTop}px`
    } else {
      containerStyle.top = `${centeredTop}px`
    }
    containerStyle.transform = 'none'
    containerStyle.right = 0
  } else if (isTop) {
    containerStyle.top = 0
    containerStyle.left = 0
    containerStyle.right = 0
    containerStyle.width = `${topPanelWidth}px`
    containerStyle.marginLeft = 'auto'
    containerStyle.marginRight = 'auto'
    containerStyle.transform = 'none'
  } else {
    if (anchoredTop != null) {
      containerStyle.top = `${anchoredTop}px`
    } else {
      containerStyle.top = `${centeredTop}px`
    }
    containerStyle.transform = 'none'
    containerStyle.left = 0
  }

  const alignment = settings.triggerAlignment || 'center'
  let insetTop = `calc(50% - ${halfTrigger}px)`
  let insetBottom = `calc(50% - ${halfTrigger}px)`

  if (alignment === 'top') {
    insetTop = '0px'
    insetBottom = `calc(100% - ${triggerHeightPx}px)`
  } else if (alignment === 'bottom') {
    insetTop = `calc(100% - ${triggerHeightPx}px)`
    insetBottom = '0px'
  }

  const rawTriggerWidthPx = Math.round(
    settings.hotZoneHeight >= 0.55 ? 575 : settings.hotZoneHeight >= 0.35 ? 400 : 275
  )
  const triggerWidthPx = isTop ? Math.min(rawTriggerWidthPx, Math.max(120, topPanelWidth)) : rawTriggerWidthPx
  const halfTriggerW = triggerWidthPx / 2
  let insetLeft = `calc(50% - ${halfTriggerW}px)`
  let insetRight = `calc(50% - ${halfTriggerW}px)`

  if (alignment === 'top' || alignment === 'left') {
    insetLeft = '0px'
    insetRight = `calc(100% - ${triggerWidthPx}px)`
  } else if (alignment === 'bottom' || alignment === 'right') {
    insetLeft = `calc(100% - ${triggerWidthPx}px)`
    insetRight = '0px'
  }

  // Set clipPath via style (not animate) to avoid Framer Motion's broken
  // calc() interpolation — CSS transitions handle it correctly.
  // The open clip is the blade's own box plus the 30px reverse-curve flares,
  // nothing more (flyouts are portaled to <body>, and the blade clips its
  // own overflow). With no spare margin the shape grows outward and along
  // the edge together, instead of the outward edge snapping across in the
  // first frames. Every dock keeps the same 24px corners while it grows.
  let clipPath: string
  const hotWidth = settings.hotZoneWidth || 3
  if (isRight) {
    clipPath = isVisuallyOpen
      ? 'inset(-30px -44px -30px 0px round 24px 0px 0px 24px)'
      : `inset(${insetTop} 0px ${insetBottom} calc(100% - ${hotWidth}px) round 24px 0px 0px 24px)`
  } else if (isTop) {
    clipPath = isVisuallyOpen
      ? 'inset(0px -30px -44px -30px round 0px 0px 24px 24px)'
      : `inset(0px ${insetRight} calc(100% - ${hotWidth}px) ${insetLeft} round 0px 0px 24px 24px)`
  } else {
    clipPath = isVisuallyOpen
      ? 'inset(-30px 0px -30px -44px round 0px 24px 24px 0px)'
      : `inset(${insetTop} calc(100% - ${hotWidth}px) ${insetBottom} 0px round 0px 24px 24px 0px)`
  }
  containerStyle.clipPath = clipPath

  return (
    <div className="root">
      {isLiquidGlass && (
        <LiquidGlassFilters
          refraction={liquidParams.refraction}
          dispersion={liquidParams.dispersion}
        />
      )}
      <CopyIndicatorCurve />
      <div
        className={containerClass}
        ref={containerRef}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        style={containerStyle}
      >

        {/* Edge Trigger Bar & Location Hint Beacon (Startup fade-in intro + pulse on wrong-position touch) */}
        <AnimatePresence>
          {!open && (startupBeacon || (edgeHintActive && (settings.showEdgeLocationHint ?? false))) && (
            <motion.div
              key="edge-location-beacon"
              initial={{ opacity: 0 }}
              animate={{ opacity: startupBeacon ? 0.8 : 0.5 }}
              exit={{ opacity: 0 }}
              transition={{
                duration: reduceMotion ? 0.01 : startupBeacon ? 0.5 : 0.18,
                ease: [0.16, 1, 0.3, 1]
              }}
              style={
                isHorizontal
                  ? {
                      position: 'absolute',
                      left: insetLeft,
                      right: insetRight,
                      top: 0,
                      height: 2,
                      boxSizing: 'border-box',
                      background: 'linear-gradient(to right, transparent, rgba(10, 132, 255, 0.55) 20%, rgba(10, 132, 255, 0.9) 50%, rgba(10, 132, 255, 0.55) 80%, transparent)',
                      boxShadow: '0 0 10px rgba(10, 132, 255, 0.35)',
                      borderRadius: '999px',
                      pointerEvents: 'none',
                      zIndex: 99
                    }
                  : {
                      position: 'absolute',
                      top: insetTop,
                      bottom: insetBottom,
                      [isRight ? 'right' : 'left']: 0,
                      width: 2,
                      boxSizing: 'border-box',
                      background: 'linear-gradient(to bottom, transparent, rgba(10, 132, 255, 0.55) 20%, rgba(10, 132, 255, 0.9) 50%, rgba(10, 132, 255, 0.55) 80%, transparent)',
                      boxShadow: '0 0 10px rgba(10, 132, 255, 0.35)',
                      borderRadius: isRight ? '999px 0 0 999px' : '0 999px 999px 0',
                      pointerEvents: 'none',
                      zIndex: 99
                    }
              }
            />
          )}
        </AnimatePresence>
        {isTop && (
          <>
            <div className="flare-horizontal flare-top-left" style={{ opacity: isVisuallyOpen ? 1 : 0 }}>
              <svg width="32" height="30" viewBox="0 0 32 30" fill="none" xmlns="http://www.w3.org/2000/svg" shapeRendering="geometricPrecision">
                <path d="M 0 0 C 13.43 0 30 16.57 30 30 L 32 30 L 32 0 Z" fill="var(--flare-fill)" />
              </svg>
            </div>
            <div className="flare-horizontal flare-top-right" style={{ opacity: isVisuallyOpen ? 1 : 0 }}>
              <svg width="32" height="30" viewBox="0 0 32 30" fill="none" xmlns="http://www.w3.org/2000/svg" shapeRendering="geometricPrecision">
                <path d="M 2 30 C 2 16.57 18.57 0 32 0 L 0 0 L 0 30 Z" fill="var(--flare-fill)" />
              </svg>
            </div>
          </>
        )}
        {!isHorizontal && (isRight ? (
          <>
            <div className="flare-top flare-right" style={{ opacity: isVisuallyOpen ? 1 : 0 }}>
              <svg width="30" height="30" viewBox="0 0 30 30" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M 30 0 L 30 30 L 0 30 A 30 30 0 0 0 30 0 Z" fill="var(--flare-fill)" />
              </svg>
            </div>
            <div className="flare-bottom flare-right" style={{ opacity: isVisuallyOpen ? 1 : 0 }}>
              <svg width="30" height="30" viewBox="0 0 30 30" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M 30 30 L 30 0 L 0 0 A 30 30 0 0 1 30 30 Z" fill="var(--flare-fill)" />
              </svg>
            </div>
          </>
        ) : (
          <>
            <div className="flare-top" style={{ opacity: isVisuallyOpen ? 1 : 0 }}>
              <svg width="30" height="30" viewBox="0 0 30 30" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M 0 0 L 0 30 L 30 30 A 30 30 0 0 1 0 0 Z" fill="var(--flare-fill)" />
              </svg>
            </div>
            <div className="flare-bottom" style={{ opacity: isVisuallyOpen ? 1 : 0 }}>
              <svg width="30" height="30" viewBox="0 0 30 30" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M 0 30 L 0 0 L 30 0 A 30 30 0 0 0 0 30 Z" fill="var(--flare-fill)" />
              </svg>
            </div>
          </>
        ))}
        <div
          ref={bladeRef}
          className={bladeClass}
          style={bladeStyle}
        >
          {frostStyle && <div className="blade-frost" style={frostStyle} aria-hidden="true" />}
          {isLiquidGlass && <canvas ref={liquidCanvasRef} className="blade-liquid-canvas" aria-hidden="true" />}
          {isLiquidGlass && <div className="blade-liquid-rim" aria-hidden="true" />}
          <Header
            isHorizontal={isHorizontal}
            itemCount={filteredCount}
            clearProps={{
              items: filteredItems,
              disabled: recent.length === 0,
              panelOpen: open,
              onClear: (ids) => clear(ids),
              onClearAll: () => {
                if (typeFilter === 'all' && !query.trim()) {
                  clear()
                } else {
                  clear(recent.map((it) => it.id))
                }
              }
            }}
          />

          <ToastStack />
          {!isHorizontal && !emojiOpen && !settingsOpen && <ShelfSearch />}
          <div style={{ flex: 1, display: 'grid', gridTemplate: '1fr / 1fr', overflow: 'hidden', position: 'relative' }}>
            {/* Main clipboard / emoji view (persistent so ItemList is never torn down and doesn't jump on Y-axis) */}
            <div
              style={{
                gridArea: '1 / 1 / 2 / 2',
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
                position: 'relative',
                opacity: settingsOpen ? 0 : 1,
                visibility: settingsOpen ? 'hidden' : 'visible',
                pointerEvents: settingsOpen ? 'none' : 'auto',
                transition: `opacity ${settings.reduceMotion ? '0.01s' : '0.16s'} ease, visibility ${settings.reduceMotion ? '0.01s' : '0.16s'} ease`
              }}
              aria-hidden={settingsOpen}
            >
              <div style={{ flex: 1, minHeight: 0, display: 'grid', gridTemplate: '1fr / 1fr', overflow: 'hidden' }}>
                <div
                  style={{
                    gridArea: '1 / 1 / 2 / 2',
                    display: emojiOpen ? 'none' : 'flex',
                    flexDirection: 'column',
                    minHeight: 0,
                    height: '100%',
                    overflow: 'hidden'
                  }}
                  aria-hidden={emojiOpen}
                >
                  <ItemList />
                </div>
                <div
                  style={{
                    gridArea: '1 / 1 / 2 / 2',
                    display: emojiOpen ? 'flex' : 'none',
                    flexDirection: 'column',
                    minHeight: 0,
                    height: '100%',
                    overflow: 'hidden'
                  }}
                  aria-hidden={!emojiOpen}
                >
                  {emojiMounted ? (
                    <Suspense fallback={null}>
                      <EmojiPicker active={emojiOpen} isHorizontal={isHorizontal} />
                    </Suspense>
                  ) : null}
                </div>
              </div>
              {!isHorizontal && !emojiOpen && (
                <div className="footer" style={{ position: 'relative', zIndex: 100 }}>
                  <div className="footer-capsule">
                    <span className="footer-capsule-count" title={`${filteredCount}`}>
                      {filteredCount}
                    </span>
                  </div>
                  <div className="spacer" />
                  <ClearMenu
                    items={filteredItems}
                    disabled={recent.length === 0}
                    panelOpen={open}
                    onClear={(ids) => clear(ids)}
                    onClearAll={() => {
                      if (typeFilter === 'all' && !query.trim()) {
                        clear()
                      } else {
                        clear(recent.map((it) => it.id))
                      }
                    }}
                  />
                </div>
              )}
            </div>

            {/* Settings view */}
            <AnimatePresence>
              {settingsOpen && (
                <motion.div
                  key="settings"
                  initial={{ opacity: 0, x: isHorizontal ? 0 : (isRight ? -8 : 8), y: isHorizontal ? (isTop ? -8 : 8) : 0 }}
                  animate={{ opacity: 1, x: 0, y: 0 }}
                  exit={{ opacity: 0, x: isHorizontal ? 0 : (isRight ? 8 : -8), y: isHorizontal ? (isTop ? -8 : 8) : 0 }}
                  transition={settings.reduceMotion ? { duration: 0.01 } : { type: 'spring', stiffness: 500, damping: 32, mass: 0.5 }}
                  style={{ gridArea: '1 / 1 / 2 / 2', display: 'flex', flexDirection: 'column', overflow: 'hidden', position: 'relative' }}
                >
                  <Suspense fallback={null}>
                    <Settings isHorizontal={isHorizontal} />
                  </Suspense>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
          <DropOverlay />
          <SplitDropZone stickPosition={settings.stickPosition || (isRight ? 'right' : 'left')} />
        </div>
        <PreviewFlyoutGate isRight={isRight} />
        <IndicatorStyleFlyoutGate isRight={isRight} />
        <LanguageFlyoutGate isRight={isRight} />
      </div>
    </div>
  )
}

function PreviewFlyoutGate({ isRight }: { isRight: boolean }) {
  const active = useStore((s) => s.previewItemId !== null)
  const mountedRef = useRef(false)
  if (active) mountedRef.current = true
  if (!mountedRef.current) return null
  return (
    <Suspense fallback={null}>
      <PreviewFlyout isRight={isRight} />
    </Suspense>
  )
}

function IndicatorStyleFlyoutGate({ isRight }: { isRight: boolean }) {
  const active = useStore((s) => s.styleFlyoutOpen)
  const mountedRef = useRef(false)
  if (active) mountedRef.current = true
  if (!mountedRef.current) return null
  return (
    <Suspense fallback={null}>
      <IndicatorStyleFlyout isRight={isRight} />
    </Suspense>
  )
}

function LanguageFlyoutGate({ isRight }: { isRight: boolean }) {
  const active = useStore((s) => s.languageFlyoutOpen)
  const mountedRef = useRef(false)
  if (active) mountedRef.current = true
  if (!mountedRef.current) return null
  return (
    <Suspense fallback={null}>
      <LanguageFlyout isRight={isRight} />
    </Suspense>
  )
}

/*
function getTutorialText(step: number): string {
  switch (step) {
    case 1:
      return 'Click the trash icon on the pinned card below to delete it.'
    case 2:
      return 'Copy any text or image (Ctrl + C) from another application to capture it.'
    case 3:
      return 'Drag the image card below and drop it onto your desktop.'
    case 4:
      return 'Click the files card below to expand the stack and view its contents.'
    case 5:
      return 'Click the Clear button at the bottom of the panel to finish.'
    default:
      return ''
  }
}
*/

function DropOverlay() {
  const { t } = useTranslation()
  const dragActive = useStore((s) => s.dragActive)
  const internalDragReq = useStore((s) => s.internalDragReq)

  return (
    <AnimatePresence>
      {dragActive && !internalDragReq && (
        <motion.div
          className="drop-overlay"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 100,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '14px',
            pointerEvents: 'none',
            textAlign: 'center',
            padding: '24px'
          }}
        >
          <div
            style={{
              width: '52px',
              height: '52px',
              borderRadius: '16px',
              background: 'var(--bg-card-hover)',
              border: '1px solid var(--blade-border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--text-primary)'
            }}
          >
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 3v13"></path>
              <path d="m8 12 4 4 4-4"></path>
              <path d="M4 20h16"></path>
            </svg>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--text-primary)', letterSpacing: '0.01em' }}>
              {t('item.dropToSave')}
            </div>
            <div style={{ fontSize: '12px', fontWeight: 400, color: 'var(--text-secondary)', lineHeight: 1.4 }}>
              {t('item.dropToSaveDesc')}
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

function SplitDropZone({ stickPosition = 'left' }: { stickPosition?: 'left' | 'right' | 'top' }) {
  const internalDragReq = useStore((s) => s.internalDragReq)
  const isSubitemDragging = !!(
    internalDragReq &&
    (internalDragReq.imageId || (internalDragReq.paths && internalDragReq.paths.length > 0))
  )

  const [isOver, setIsOver] = useState(false)

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault()
    setIsOver(true)
  }

  const handleDragLeave = () => {
    setIsOver(false)
  }

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsOver(false)
    const req = useStore.getState().internalDragReq
    if (req && (req.imageId || (req.paths && req.paths.length > 0))) {
      window.edge.splitItem(req)
      useStore.getState().setInternalDragReq(null)
    }
  }

  const isTop = stickPosition === 'top'
  const isRight = stickPosition === 'right'

  // Orientation alignment:
  // When dock is on LEFT, drop zone is on the LEFT (-15px x-offset)
  // When dock is on RIGHT, drop zone is on the RIGHT (+15px x-offset)
  // When dock is on TOP, drop zone is at the TOP (-15px y-offset)
  const initialMotion = isTop
    ? { opacity: 0, y: -15 }
    : isRight
      ? { opacity: 0, x: 15 }
      : { opacity: 0, x: -15 }

  const exitMotion = initialMotion

  const styleByPos: React.CSSProperties = isTop
    ? {
        top: 0,
        left: 0,
        right: 0,
        height: isOver ? 72 : 56,
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'flex-start'
      }
    : isRight
      ? {
          top: 0,
          bottom: 0,
          right: 0,
          width: isOver ? 100 : 80,
          justifyContent: 'flex-end',
          alignItems: 'center'
        }
      : {
          top: 0,
          bottom: 0,
          left: 0,
          width: isOver ? 100 : 80,
          justifyContent: 'flex-start',
          alignItems: 'center'
        }

  return (
    <AnimatePresence>
      {isSubitemDragging && (
        <motion.div
          className={`split-dropzone pos-${stickPosition}${isOver ? ' active' : ''}`}
          onDragOver={(e) => {
            e.preventDefault()
            if (!isOver) setIsOver(true)
          }}
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          initial={initialMotion}
          animate={{ opacity: 1, x: 0, y: 0 }}
          exit={exitMotion}
          transition={{ type: 'spring', stiffness: 350, damping: 25 }}
          style={styleByPos}
        >
          <div className="glow-line" />
        </motion.div>
      )}
    </AnimatePresence>
  )
}




