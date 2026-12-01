/**
 * useEdgeHover — the heart of the "invisible until you approach the edge" feel.
 *
 * Detection strategy:
 *
 *  OPENING: cursor dwells in the leftmost TRIGGER_PX band within the hot zone.
 *
 *  CLOSING — two complementary mechanisms:
 *
 *  1. panel:leave custom event (primary): Panel.tsx dispatches this event on the
 *     blade div's onMouseLeave. React's mouseleave does NOT bubble through child
 *     elements, so it fires exactly when the cursor leaves the visible black area.
 *     This correctly handles all directions (right, top, bottom) without relying
 *     on Electron's broken document-level pointerleave for transparent windows.
 *
 *  2. Y-axis overshooting (backup): while the cursor is inside the window, we
 *     track whether it has gone above or below the panel's visual bounds via
 *     pointermove. This catches cases where the cursor leaves the panel vertically
 *     before React's mouseleave has a chance to fire.
 *
 *  Drag-awareness: while an external OS file drag is active we never close.
 */
import { useEffect, useRef } from 'react'
import { edge } from '../lib/edge'
import { useStore } from '../store/appStore'
import { dlog } from '../lib/diag'
import { normalizeHoverOpenDelay } from '../../shared/types'
import {
  resolvePanelHeight,
  resolvePanelWidth,
  resolvePreviewColumnWidth,
  resolveTopPanelHeight,
  resolveTopPanelWidth,
  TOP_WIDTH_DEFAULT_MAX,
  TOP_WIDTH_MAX,
  TOP_WIDTH_MIN
} from '../../shared/panelSize'

const DWELL_MS = 40      // cursor must linger this long to open (base; user delay adds on top)
const GRACE_MS = 250     // close delay after leaving
/** Hysteresis thresholds for closing the panel, measured inside the blade.
 * KEEP_OPEN_INSET: the cursor may sit this far inside the blade edge and keep it open.
 * START_CLOSE_BUFFER: once this far outside the blade, the close timer starts.
 * The gap prevents rapid cancel/schedule oscillation at the visual boundary.
 */
const KEEP_OPEN_INSET = 15
const START_CLOSE_BUFFER = 20
const BUFFER_PX = 30                 // 30px overshoot buffer across adjacent monitors
const TRIGGER_PX = 3                 // outermost px band that counts as "the edge"

/** Total dwell before a hover opens the shelf: base + the user's Open Delay setting. */
function dwellMsFor(state: { settings: { hoverOpenDelay?: number } }): number {
  return DWELL_MS + normalizeHoverOpenDelay(state.settings.hoverOpenDelay)
}

export const PANEL_LEAVE_EVENT = 'panel:leave'
export const PANEL_ENTER_EVENT = 'panel:enter'

// How long to keep the panel alive after the user explicitly closes the preview
// via the X button. This prevents the jarring simultaneous collapse of both
// the preview and the clipboard.
const PREVIEW_CLOSE_STAY_MS = 2500

// Module-level flag set by the X button click. useEdgeHover reads this to
// extend the close grace period without needing React state or store updates.
let _previewClosedByUser = false
let _previewClosedTimer: number | undefined

/**
 * Call this from the preview flyout's X button to signal that the user
 * deliberately closed the preview — the clipboard should stay open for a
 * while so they can keep browsing.
 */
export function notifyPreviewClosedByUser(): void {
  _previewClosedByUser = true
  if (_previewClosedTimer !== undefined) window.clearTimeout(_previewClosedTimer)
  _previewClosedTimer = window.setTimeout(() => {
    _previewClosedByUser = false
    _previewClosedTimer = undefined
  }, PREVIEW_CLOSE_STAY_MS)
}

export function getHorizontalDockMetrics(
  displayWidth: number,
  horizontalOffset = 0.5,
  hotZoneHeight = 0.25,
  triggerAlignment: 'top' | 'center' | 'bottom' | 'left' | 'right' = 'center',
  customDockWidth?: number
) {
  const maxDockWidth = Math.min(TOP_WIDTH_MAX, Math.max(200, displayWidth - 60))
  const defaultDockWidth = Math.min(TOP_WIDTH_DEFAULT_MAX, maxDockWidth)
  const dockWidth = customDockWidth && customDockWidth > 0
    ? Math.min(maxDockWidth, Math.max(Math.min(TOP_WIDTH_MIN, maxDockWidth), customDockWidth))
    : defaultDockWidth
  const pad = displayWidth >= dockWidth + 60 ? 30 : 0
  const minX = pad
  const maxX = displayWidth - dockWidth - pad
  const hOffset = Math.min(1, Math.max(0, horizontalOffset))
  const dockX = minX + Math.round(Math.max(0, maxX - minX) * hOffset)
  const dockCenterX = dockX + dockWidth / 2
  // Trigger bar length scales with hotZoneHeight (+25% increase):
  // Small (0.25) => 275px, Medium (0.40) => 400px, Large (0.60) => 575px
  // Clamped to dockWidth so compact docks (< 575px) never overflow.
  const rawTriggerWidth = Math.round(
    hotZoneHeight >= 0.55 ? 575 : hotZoneHeight >= 0.35 ? 400 : 275
  )
  const triggerWidth = Math.min(rawTriggerWidth, dockWidth)
  let triggerLeft = dockCenterX - triggerWidth / 2
  let triggerRight = dockCenterX + triggerWidth / 2

  if (triggerAlignment === 'top' || triggerAlignment === 'left') {
    triggerLeft = dockX
    triggerRight = dockX + triggerWidth
  } else if (triggerAlignment === 'bottom' || triggerAlignment === 'right') {
    triggerLeft = dockX + dockWidth - triggerWidth
    triggerRight = dockX + dockWidth
  }

  return {
    dockWidth,
    dockX,
    dockCenterX,
    triggerWidth,
    triggerLeft,
    triggerRight
  }
}

export function useEdgeHover(): void {
  // Throttle the self-healing setInteractive(true) call.
  // Without this, it fires at 60Hz (every 16ms) via the cursor-edge poll,
  // flooding the IPC queue and starving the messages that open the panel.
  const lastSetInteractiveRef = useRef(0)

  // Track active display dimensions (received from main process cursor poll)
  const displaySize = useRef({
    width: typeof window !== 'undefined' && window.screen ? window.screen.width : 1920,
    height: typeof window !== 'undefined' && window.screen ? window.screen.height : 1080
  })

  // Hot zone and panel bounds, recomputed on resize to avoid reading DOM at 1000Hz
  const zone = useRef<{
    top: number
    bottom: number
    midY: number
    panelHalfH: number
    left?: number
    right?: number
    midX?: number
    panelHalfW?: number
    dockW?: number
  }>({ top: 0, bottom: 0, midY: 0, panelHalfH: 0 })

  // Last known pointer position (updated on every pointermove). Used to vet
  // `panel:leave` events — Framer Motion layout reflows can fire spurious
  // mouseleave events while the cursor never actually left the blade.
  const lastClient = useRef({ x: -1, y: -1 })

  useEffect(() => {
    const recompute = () => {
      const h = window.innerHeight
      const s = useStore.getState().settings
      const isHorizontal = s.stickPosition === 'top'

      const panelH = isHorizontal
        ? resolveTopPanelHeight(s)
        : resolvePanelHeight(s, h)
      const minY = panelH / 2
      const maxY = h - panelH / 2
      const vOffset = s.verticalOffset ?? 0.5
      const midY = minY + vOffset * (maxY - minY)

      const alignment = s.triggerAlignment || 'center'
      const panelTop = midY - panelH / 2
      const panelBottom = midY + panelH / 2
      const triggerH = Math.min(panelH, h * (s.hotZoneHeight || 0.25))

      let top = midY - triggerH / 2
      let bottom = midY + triggerH / 2

      if (alignment === 'top') {
        top = panelTop
        bottom = panelTop + triggerH
      } else if (alignment === 'bottom') {
        top = panelBottom - triggerH
        bottom = panelBottom
      }

      // Horizontal dock bounds (for top/bottom) — calculated in DISPLAY coordinates
      const dispW = displaySize.current.width
      const customTopWidth = resolveTopPanelWidth(s, dispW - 60)
      const dockMetrics = getHorizontalDockMetrics(dispW, s.horizontalOffset ?? 0.5, s.hotZoneHeight ?? 0.25, s.triggerAlignment || 'center', customTopWidth)
      const left = dockMetrics.triggerLeft
      const right = dockMetrics.triggerRight
      const midX = dockMetrics.dockCenterX
      const dockW = dockMetrics.dockWidth
      const panelHalfW = dockW / 2 + 24

      const panelHalfH = panelH / 2 + 24
      zone.current = { 
        top, 
        bottom,
        midY,
        panelHalfH,
        left,
        right,
        midX,
        panelHalfW,
        dockW
      }
    }
    recompute()
    window.addEventListener('resize', recompute)
    const unsubStore = useStore.subscribe((state, prevState) => {
      if (
        state.settings.panelHeight !== prevState.settings.panelHeight ||
        state.settings.panelHeightPx !== prevState.settings.panelHeightPx ||
        state.settings.panelWidth !== prevState.settings.panelWidth ||
        state.settings.topPanelWidth !== prevState.settings.topPanelWidth ||
        state.settings.topPanelHeightPx !== prevState.settings.topPanelHeightPx ||
        state.settings.hotZoneHeight !== prevState.settings.hotZoneHeight ||
        state.settings.verticalOffset !== prevState.settings.verticalOffset ||
        state.settings.horizontalOffset !== prevState.settings.horizontalOffset ||
        state.settings.stickPosition !== prevState.settings.stickPosition ||
        state.settings.triggerAlignment !== prevState.settings.triggerAlignment ||
        state.settingsOpen !== prevState.settingsOpen
      ) {
        recompute()
      }
    })
    return () => {
      window.removeEventListener('resize', recompute)
      unsubStore()
    }
  }, [])

  // Single stable effect — deps never change after mount.
  useEffect(() => {
    let dwellTimer: number | undefined
    let graceTimer: number | undefined
    let interactiveTimer: number | undefined

    const closePanelNow = () => {
      const s = useStore.getState()
      dlog('closePanelNow')
      if (s.styleFlyoutOpen) s.setStyleFlyoutOpen(false)
      if (s.languageFlyoutOpen) s.setLanguageFlyoutOpen(false)
      s.setOpen(false)
      if (interactiveTimer !== undefined) window.clearTimeout(interactiveTimer)
      interactiveTimer = window.setTimeout(() => {
        interactiveTimer = undefined
        if (!useStore.getState().open) edge.setInteractive(false)
      }, 300)
    }

    const closePanel = () => {
      const state = useStore.getState()
      if (!state.open) return
      if (state.sliderActive || state.edgeTransition?.active) {
        dlog(`close blocked slider=${state.sliderActive ? 1 : 0} transition=${state.edgeTransition?.active ? 1 : 0}`)
        return
      }
      if (state.dragActive && !state.internalDragReq) {
        dlog('close blocked drag')
        return
      }

      // If any flyout is open, let it play its exit spring first.
      // The Electron window resize (inside setOpen) would cut the flyout animation
      // in half if we close both simultaneously — so we sequence it properly.
      if (state.styleFlyoutOpen || state.languageFlyoutOpen) {
        if (state.styleFlyoutOpen) state.setStyleFlyoutOpen(false)
        if (state.languageFlyoutOpen) state.setLanguageFlyoutOpen(false)
        if (graceTimer !== undefined) window.clearTimeout(graceTimer)
        graceTimer = window.setTimeout(() => {
          graceTimer = undefined
          if (!useStore.getState().open) return // already closed by another path
          closePanelNow()
        }, 300)
        return
      }

      // If the preview screen is open, close the preview screen first,
      // and after a delay let the main clipboard panel start retracting.
      if (state.previewItemId) {
        state.setPreviewItemId(null)
        if (graceTimer !== undefined) window.clearTimeout(graceTimer)
        graceTimer = window.setTimeout(() => {
          graceTimer = undefined
          if (!useStore.getState().open) return
          closePanelNow()
        }, 300)
        return
      }

      closePanelNow()
    }

    const scheduleClose = (delay = GRACE_MS, reason = 'leave') => {
      const state = useStore.getState()
      if (state.sliderActive || state.edgeTransition?.active) return
      if (state.dragActive && !state.internalDragReq) return
      if (graceTimer !== undefined) return // already closing
      dlog(`scheduleClose ${delay}ms (${reason}) open=${state.open ? 1 : 0}`)

      // If position/display/slider was recently changed (< 1.75s ago), wait out remaining preview stay window
      const timeSincePositionChange = state.sliderReleasedTime > 0 ? Date.now() - state.sliderReleasedTime : Infinity
      let effectiveDelay = delay

      if (timeSincePositionChange < 1750) {
        effectiveDelay = Math.max(delay, 1750 - timeSincePositionChange)
      } else if (_previewClosedByUser) {
        effectiveDelay = PREVIEW_CLOSE_STAY_MS
      }

      graceTimer = window.setTimeout(closePanel, effectiveDelay)
    }

    const cancelClose = () => {
      if (graceTimer !== undefined) {
        window.clearTimeout(graceTimer)
        graceTimer = undefined
      }
      if (interactiveTimer !== undefined) {
        window.clearTimeout(interactiveTimer)
        interactiveTimer = undefined
      }
      // User re-entered the clipboard — clear the preview grace period flags only
      // after the 1750ms position-changed stay window has completed, so the panel
      // does not close prematurely during edge or display transitions.
      const state = useStore.getState()
      const elapsed = state.sliderReleasedTime > 0 ? Date.now() - state.sliderReleasedTime : Infinity
      if (elapsed >= 1750) {
        state.resetPositionChangedTime()
      }
      if (_previewClosedByUser) {
        _previewClosedByUser = false
        if (_previewClosedTimer !== undefined) {
          window.clearTimeout(_previewClosedTimer)
          _previewClosedTimer = undefined
        }
      }
    }

    const openPanel = () => {
      cancelClose()
      if (dwellTimer !== undefined) {
        window.clearTimeout(dwellTimer)
        dwellTimer = undefined
      }
      if (interactiveTimer !== undefined) {
        window.clearTimeout(interactiveTimer)
        interactiveTimer = undefined
      }
      dlog(`openPanel open=${useStore.getState().open ? 1 : 0}`)
      // Sequence the open across two steps so the OS/DWM surface work
      // (click-through off + always-on-top re-assert over IPC) starts before
      // the React clip-path/spring commit. Previously both fired in the same
      // tick, so DWM recomposition contended with layout + first-paint work
      // and the first open after launch visibly hitched. No visual change:
      // the same two calls run in the same order, one frame apart.
      try {
        void (edge.setInteractive(true) as unknown as Promise<void>)?.catch?.(() => {})
      } catch { /* ignore IPC errors; close path still governs state */ }
      if (useStore.getState().open) return
      const commitOpen = () => {
        if (useStore.getState().open) return
        dlog('commitOpen')
        useStore.getState().setOpen(true)
      }
      try {
        if (typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(() => commitOpen())
        } else {
          commitOpen()
        }
      } catch {
        commitOpen()
      }
    }

    // ── panel:leave / panel:enter (from Panel.tsx blade div) ──────────────
    // NOTE: `mouseleave` can fire spuriously when Framer Motion's `layout`
    // reflow repositions an exiting child out from under the cursor (e.g. on
    // expand). So we treat `panel:leave` as a *hint* and only actually close
    // if the last known pointer position is genuinely outside the blade.
    const isInsideBlade = () => {
      const state = useStore.getState()
      if (state.sliderActive || state.edgeTransition?.active) return true
      const timeSincePositionChange = state.sliderReleasedTime > 0 ? Date.now() - state.sliderReleasedTime : Infinity
      if (timeSincePositionChange < 1750) return true

      const { x, y } = lastClient.current
      if (x < -BUFFER_PX || y < 0) return true // unknown — be conservative, don't close
      const s = state.settings
      const panelW = resolvePanelWidth(s)
      const panelH = resolvePanelHeight(s, window.innerHeight)
      const topH = resolveTopPanelHeight(s)
      const hasFlyout = !!(state.previewItemId || state.styleFlyoutOpen || state.languageFlyoutOpen)
      const currentPanelWide = hasFlyout ? resolvePreviewColumnWidth(panelW) : panelW
      const displayW = displaySize.current.width

      if (s.stickPosition === 'top') {
        const { dockWidth, dockX } = getHorizontalDockMetrics(displayW, s.horizontalOffset ?? 0.5, s.hotZoneHeight ?? 0.25, s.triggerAlignment || 'center', resolveTopPanelWidth(s, displayW - 60))
        const bladeHeight = topH + 8
        const inBlade = y >= -BUFFER_PX && y <= bladeHeight && x >= dockX - BUFFER_PX && x <= dockX + dockWidth + BUFFER_PX
        if (inBlade) return true
        // The clear dropdown is portalled out of the blade so it can hang below
        // it; its rect is in window coordinates (window starts at dockX - 30).
        const menu = state.clearMenuRect
        if (menu) {
          const MENU_BUFFER = 6
          const menuOffsetX = dockX - 30
          if (
            x >= menu.left + menuOffsetX - MENU_BUFFER &&
            x <= menu.right + menuOffsetX + MENU_BUFFER &&
            y >= menu.top - MENU_BUFFER &&
            y <= menu.bottom + MENU_BUFFER
          ) {
            return true
          }
        }
        if (hasFlyout && state.previewFlyoutRect && state.previewFlyoutRect.left !== undefined && state.previewFlyoutRect.right !== undefined) {
          const FLYOUT_BUFFER = 24
          const flyoutScreenLeft = dockX + state.previewFlyoutRect.left
          const flyoutScreenRight = dockX + state.previewFlyoutRect.right
          const inFlyout = y >= (state.previewFlyoutRect.top - FLYOUT_BUFFER) &&
            y <= (state.previewFlyoutRect.bottom + FLYOUT_BUFFER) &&
            x >= flyoutScreenLeft - FLYOUT_BUFFER && x <= flyoutScreenRight + FLYOUT_BUFFER
          if (inFlyout) return true
        }
        return false
      }

      let insideX = false
      let inPreviewCol = false
      if (s.stickPosition === 'right') {
        const bladeLeft = displayW - panelW
        insideX = x >= displayW - currentPanelWide - BUFFER_PX && x <= displayW + BUFFER_PX
        inPreviewCol = x < bladeLeft - 12
      } else {
        insideX = x >= -BUFFER_PX && x <= currentPanelWide + BUFFER_PX
        inPreviewCol = x > panelW + 12
      }
      if (!insideX) return false

      if (inPreviewCol && hasFlyout && state.previewFlyoutRect) {
        const FLYOUT_BUFFER = 24
        return y >= state.previewFlyoutRect.top - FLYOUT_BUFFER && y <= state.previewFlyoutRect.bottom + FLYOUT_BUFFER
      }

      const { midY } = zone.current
      return y >= midY - (panelH / 2 + 24) && y <= midY + (panelH / 2 + 24)
    }

    const onPanelLeave = () => {
      const inside = isInsideBlade()
      dlog(`panel:leave inside=${inside ? 1 : 0}`)
      if (inside) {
        cancelClose()
        return
      }
      scheduleClose(GRACE_MS, 'panel:leave')
    }

    const onPanelEnter = () => {
      dlog('panel:enter')
      cancelClose()
    }

    let edgeHintTimer: number | undefined
    let edgeHintFired = false
    /** Rate limiter for the per-tick receipt trace. */
    let lastReceiptLog = 0

    const triggerEdgeHint = () => {
      if (edgeHintFired) return
      edgeHintFired = true
      try { window.edge.peekWindow?.(700) } catch { /* ignore */ }
      const s = useStore.getState()
      s.setEdgeHintActive(true)
      if (edgeHintTimer !== undefined) window.clearTimeout(edgeHintTimer)
      edgeHintTimer = window.setTimeout(() => {
        edgeHintTimer = undefined
        useStore.getState().setEdgeHintActive(false)
      }, 450)
    }

    // ── main-process cursor poll (replaces broken pointermove forwarding) ──
    // The main process polls screen.getCursorScreenPoint() every 16ms and
    // sends window:cursor-edge with raw x/y coords. We check the hot zone
    // here with the renderer's own settings so everything stays in sync.
    const unsubCursorEdge = window.edge.onCursorEdge((data) => {
      lastClient.current = { x: data.x, y: data.y }
      // Receipt trace: proves the renderer is still getting poll events while
      // a hover is being ignored (=> the bug is downstream of IPC).
      const nowRx = Date.now()
      if (nowRx - lastReceiptLog >= 500) {
        lastReceiptLog = nowRx
        const st = useStore.getState()
        dlog(
          `cursor-edge x=${data.x.toFixed(0)} y=${data.y.toFixed(0)} inEdge=${data.inEdge ? 1 : 0} ` +
            `open=${st.open ? 1 : 0} hover=${(st.settings.hoverActivation ?? true) ? 1 : 0} ` +
            `zone=${zone.current.left?.toFixed?.(0) ?? '?'}..${zone.current.right?.toFixed?.(0) ?? '?'}/${zone.current.top?.toFixed?.(0) ?? '?'}..${zone.current.bottom?.toFixed?.(0) ?? '?'}`
        )
      }
      if (data.displayWidth) displaySize.current.width = data.displayWidth
      if (data.displayHeight) displaySize.current.height = data.displayHeight
      const state = useStore.getState()
      const { stickPosition, displayWidth } = data
      const { top, bottom, midY, panelHalfH } = zone.current
      const hasFlyout = !!(state.previewItemId || state.styleFlyoutOpen || state.languageFlyoutOpen)
      const panelW = resolvePanelWidth(state.settings)
      const previewColumnW = resolvePreviewColumnWidth(panelW)
      const currentKeepOpenPx = hasFlyout
        ? previewColumnW - KEEP_OPEN_INSET
        : panelW - KEEP_OPEN_INSET
      const currentStartClosePx = hasFlyout
        ? previewColumnW + START_CLOSE_BUFFER
        : panelW + START_CLOSE_BUFFER

      switch (stickPosition) {
        case 'top': {
          const distFromTop = data.y
          const triggerDepth = Math.max(state.settings.hotZoneWidth ?? 3, 1)
          const inEdgeNear = distFromTop >= -BUFFER_PX && distFromTop <= (triggerDepth + 25)
          const dispW = displayWidth || displaySize.current.width
          const { dockWidth, dockX, triggerLeft, triggerRight } = getHorizontalDockMetrics(dispW, state.settings.horizontalOffset ?? 0.5, state.settings.hotZoneHeight ?? 0.25, state.settings.triggerAlignment || 'center', resolveTopPanelWidth(state.settings, dispW - 60))
          const inZone = data.x >= triggerLeft && data.x <= triggerRight

          if (!inEdgeNear) {
            edgeHintFired = false
          }

          const isHoverEnabled = state.settings.hoverActivation ?? true

          if (inEdgeNear && !inZone && !state.open && isHoverEnabled && (state.settings.showEdgeLocationHint ?? false)) {
            triggerEdgeHint()
          }

          const edgeTriggered = data.inEdge !== undefined
            ? data.inEdge
            : (distFromTop >= -BUFFER_PX && distFromTop <= triggerDepth)

          if (edgeTriggered && inZone && !state.open && isHoverEnabled) {
            if (state.edgeHintActive) state.setEdgeHintActive(false)
            cancelClose()
            if (dwellTimer === undefined) {
              dlog(`dwell start top y=${distFromTop.toFixed(1)} x=${data.x.toFixed(0)} inZone=1`)
              dwellTimer = window.setTimeout(() => {
                dwellTimer = undefined
                openPanel()
              }, dwellMsFor(state))
            }
            return
          }

          if (dwellTimer !== undefined) {
            window.clearTimeout(dwellTimer)
            dwellTimer = undefined
          }

          if (!state.open) return
          if (state.edgeHintActive) state.setEdgeHintActive(false)

          const now = Date.now()
          if (now - lastSetInteractiveRef.current > 2000) {
            lastSetInteractiveRef.current = now
            edge.setInteractive(true)
          }

          const baseBladeH = resolveTopPanelHeight(state.settings) + 8
          const keepOpenDepth = baseBladeH
          const startCloseDepth = baseBladeH + 40
          const insideX = data.x >= dockX - BUFFER_PX && data.x <= dockX + dockWidth + BUFFER_PX
          const outsideX = data.x < dockX - (BUFFER_PX + 40) || data.x > dockX + dockWidth + (BUFFER_PX + 40)

          let inClearMenu = false
          const menu = state.clearMenuRect
          if (menu) {
            const MENU_BUFFER = 6
            const menuOffsetX = dockX - 30
            inClearMenu =
              data.x >= menu.left + menuOffsetX - MENU_BUFFER &&
              data.x <= menu.right + menuOffsetX + MENU_BUFFER &&
              distFromTop >= menu.top - MENU_BUFFER &&
              distFromTop <= menu.bottom + MENU_BUFFER
          }

          let inFlyout = false
          if (hasFlyout && state.previewFlyoutRect && state.previewFlyoutRect.left !== undefined && state.previewFlyoutRect.right !== undefined) {
            const FLYOUT_BUFFER = 24
            const flyoutScreenLeft = dockX + state.previewFlyoutRect.left
            const flyoutScreenRight = dockX + state.previewFlyoutRect.right
            inFlyout = distFromTop >= (state.previewFlyoutRect.top - FLYOUT_BUFFER) &&
              distFromTop <= (state.previewFlyoutRect.bottom + FLYOUT_BUFFER) &&
              data.x >= flyoutScreenLeft - FLYOUT_BUFFER && data.x <= flyoutScreenRight + FLYOUT_BUFFER
          }

          if ((distFromTop >= -BUFFER_PX && distFromTop <= keepOpenDepth && insideX) || inFlyout || inClearMenu) {
            cancelClose()
            return
          }

          if (distFromTop > startCloseDepth || distFromTop < -BUFFER_PX || outsideX) {
            scheduleClose()
          }
          break
        }

        case 'right': {
          const distFromRight = displayWidth - data.x
          const triggerDepth = Math.max(state.settings.hotZoneWidth ?? TRIGGER_PX, 1)
          const inEdgeNear = distFromRight >= -BUFFER_PX && distFromRight <= (triggerDepth + 25)
          const inZone = data.y >= top && data.y <= bottom

          if (!inEdgeNear) {
            edgeHintFired = false
          }

          const isHoverEnabled = state.settings.hoverActivation ?? true

          if (inEdgeNear && !inZone && !state.open && isHoverEnabled && (state.settings.showEdgeLocationHint ?? false)) {
            triggerEdgeHint()
          }

          const edgeTriggered = data.inEdge !== undefined
            ? data.inEdge
            : (distFromRight >= -BUFFER_PX && distFromRight <= triggerDepth)

          if (edgeTriggered && inZone && !state.open && isHoverEnabled) {
            if (state.edgeHintActive) state.setEdgeHintActive(false)
            cancelClose()
            if (dwellTimer === undefined) {
              dlog(`dwell start right dist=${distFromRight.toFixed(1)}`)
              dwellTimer = window.setTimeout(() => {
                dwellTimer = undefined
                openPanel()
              }, dwellMsFor(state))
            }
            return
          }

          if (dwellTimer !== undefined) {
            window.clearTimeout(dwellTimer)
            dwellTimer = undefined
          }

          if (!state.open) return

          if (state.edgeHintActive) state.setEdgeHintActive(false)

          const now = Date.now()
          if (now - lastSetInteractiveRef.current > 2000) {
            lastSetInteractiveRef.current = now
            edge.setInteractive(true)
          }

          const inPreviewColumn = distFromRight > panelW + 12
          let insideY = false
          if (inPreviewColumn && hasFlyout && state.previewFlyoutRect) {
            const FLYOUT_BUFFER = 24
            insideY = data.y >= state.previewFlyoutRect.top - FLYOUT_BUFFER && data.y <= state.previewFlyoutRect.bottom + FLYOUT_BUFFER
          } else {
            insideY = data.y >= midY - panelHalfH && data.y <= midY + panelHalfH
          }

          if (distFromRight >= -BUFFER_PX && distFromRight <= currentKeepOpenPx && insideY) {
            cancelClose()
            return
          }

          if (distFromRight > currentStartClosePx || distFromRight < -BUFFER_PX || !insideY) {
            scheduleClose()
          }
          break
        }

        // left
        default: {
          const triggerDepth = Math.max(state.settings.hotZoneWidth ?? TRIGGER_PX, 1)
          const inEdgeNear = data.x >= -BUFFER_PX && data.x <= (triggerDepth + 25)
          const inZone = data.y >= top && data.y <= bottom

          if (!inEdgeNear) {
            edgeHintFired = false
          }

          const isHoverEnabled = state.settings.hoverActivation ?? true

          if (inEdgeNear && !inZone && !state.open && isHoverEnabled && (state.settings.showEdgeLocationHint ?? false)) {
            triggerEdgeHint()
          }

          const edgeTriggered = data.inEdge !== undefined
            ? data.inEdge
            : (data.x >= -BUFFER_PX && data.x <= triggerDepth)

          if (edgeTriggered && inZone && !state.open && isHoverEnabled) {
            if (state.edgeHintActive) state.setEdgeHintActive(false)
            cancelClose()
            if (dwellTimer === undefined) {
              dlog(`dwell start left x=${data.x.toFixed(1)}`)
              dwellTimer = window.setTimeout(() => {
                dwellTimer = undefined
                openPanel()
              }, dwellMsFor(state))
            }
            return
          }

          if (dwellTimer !== undefined) {
            window.clearTimeout(dwellTimer)
            dwellTimer = undefined
          }

          if (!state.open) return

          if (state.edgeHintActive) state.setEdgeHintActive(false)

          const now = Date.now()
          if (now - lastSetInteractiveRef.current > 2000) {
            lastSetInteractiveRef.current = now
            edge.setInteractive(true)
          }

          const inPreviewColumn = data.x > panelW + 12
          let insideY = false
          if (inPreviewColumn && hasFlyout && state.previewFlyoutRect) {
            const FLYOUT_BUFFER = 24
            insideY = data.y >= state.previewFlyoutRect.top - FLYOUT_BUFFER && data.y <= state.previewFlyoutRect.bottom + FLYOUT_BUFFER
          } else {
            insideY = data.y >= midY - panelHalfH && data.y <= midY + panelHalfH
          }

          if (data.x >= -BUFFER_PX && data.x <= currentKeepOpenPx && insideY) {
            cancelClose()
            return
          }

          if (data.x > currentStartClosePx || data.x < -BUFFER_PX || !insideY) {
            scheduleClose()
          }
        }
      }
    })

    // ── keyboard ───────────────────────────────────────────────────────────
    const onKeyDown = (e: KeyboardEvent) => {
      // Never close the panel while the user is typing in a text field
      // (search owns Escape: clear, then blur).
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return
      if (e.key === 'Escape' && useStore.getState().open) scheduleClose(0, 'escape')
    }

    // ── window blur (Alt+Tab / OS focus stolen) ────────────────────────────
    // When the user presses Alt+Tab or any other mechanism gives focus to
    // another OS window, the Electron renderer fires a native `blur` event on
    // the global `window` object. Because the Eave window is `focusable:
    // false`, the cursor-poll path never learns that the app lost OS focus —
    // the cursor position it last saw was still "inside the blade", so
    // isInsideBlade() keeps returning true and the panel is stuck open.
    //
    // Listening for `window.blur` here catches the exact moment the OS
    // switches focus away and immediately force-closes the panel with a tiny
    // grace period so the animation is not jarring (e.g. user Alt+Tabs to
    // quickly read something and comes back — 400 ms gives them a moment).
    const onWindowBlur = () => {
      const state = useStore.getState()
      dlog(`window:blur open=${state.open ? 1 : 0} drag=${state.dragActive ? 1 : 0}`)
      if (!state.open) return
      // Don't close during an external OS file drag — the drag surface may
      // temporarily shift focus to the OS drag-ghost or file manager.
      if (state.dragActive && !state.internalDragReq) return
      // Don't close while the user is editing text inline inside PreviewFlyout.
      if (state.editingPreview) return
      scheduleClose(400, 'window:blur')
    }

    // ── OS file drag awareness ─────────────────────────────────────────────
    const onDocDragEnter = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault()
        dlog('doc dragenter (files)')
        useStore.getState().setDragActive(true)
        openPanel()
      }
    }
    const onDocDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault()
        cancelClose()
      }
    }
    const onDocDragLeave = (e: DragEvent) => {
      if (!e.relatedTarget) {
        dlog('doc dragleave')
        useStore.getState().setDragActive(false)
        if (useStore.getState().internalDragReq) scheduleClose(0, 'internal-drag-leave')
      }
    }
    const onDocDrop = (e: DragEvent) => {
      e.preventDefault()
      dlog('doc drop')
      useStore.getState().setDragActive(false)
    }
    const onDocDragEnd = (e: DragEvent) => {
      e.preventDefault()
      dlog('doc dragend')
      useStore.getState().setDragActive(false)
    }

    // Cancel any armed hover dwell timer immediately when main force-closes the
    // panel (e.g. a fullscreen game just became active mid-dwell). Without this,
    // a dwell started milliseconds before entering fullscreen would still fire
    // openPanel() and pop the shelf over the game.
    const unsubForceClose = window.edge.onToggle((forceOpen) => {
      if (forceOpen === false) {
        if (dwellTimer !== undefined) {
          window.clearTimeout(dwellTimer)
          dwellTimer = undefined
        }
        if (graceTimer !== undefined) {
          window.clearTimeout(graceTimer)
          graceTimer = undefined
        }
        if (interactiveTimer !== undefined) {
          window.clearTimeout(interactiveTimer)
          interactiveTimer = undefined
        }
      }
    })

    // ── register ───────────────────────────────────────────────────────────
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', onWindowBlur)
    window.addEventListener(PANEL_LEAVE_EVENT, onPanelLeave)
    window.addEventListener(PANEL_ENTER_EVENT, onPanelEnter)
    document.addEventListener('dragenter', onDocDragEnter)
    document.addEventListener('dragover', onDocDragOver)
    document.addEventListener('dragleave', onDocDragLeave)
    document.addEventListener('drop', onDocDrop)
    document.addEventListener('dragend', onDocDragEnd)

    return () => {
      unsubCursorEdge()
      unsubForceClose()
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', onWindowBlur)
      window.removeEventListener(PANEL_LEAVE_EVENT, onPanelLeave)
      window.removeEventListener(PANEL_ENTER_EVENT, onPanelEnter)
      document.removeEventListener('dragenter', onDocDragEnter)
      document.removeEventListener('dragover', onDocDragOver)
      document.removeEventListener('dragleave', onDocDragLeave)
      document.removeEventListener('drop', onDocDrop)
      document.removeEventListener('dragend', onDocDragEnd)
      window.clearTimeout(dwellTimer)
      window.clearTimeout(graceTimer)
      window.clearTimeout(interactiveTimer)
    }
  }, [])
}
