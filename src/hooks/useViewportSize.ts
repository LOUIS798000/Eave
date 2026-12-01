import { useSyncExternalStore } from 'react'

export interface ViewportSize {
  width: number
  height: number
  availWidth: number
  availHeight: number
}

function readWindowViewport(fallbackW: number, fallbackH: number): ViewportSize {
  if (typeof window === 'undefined') {
    return {
      width: fallbackW,
      height: fallbackH,
      availWidth: 1920,
      availHeight: 1080
    }
  }
  return {
    width: window.innerWidth || fallbackW,
    height: window.innerHeight || fallbackH,
    availWidth: window.screen?.availWidth || window.screen?.width || 1920,
    availHeight: window.screen?.availHeight || window.screen?.height || 1080
  }
}

let sharedSnapshot: ViewportSize = readWindowViewport(800, 800)
const listeners = new Set<() => void>()
let resizeBound = false
let resizeRaf = 0

function syncSharedViewport(): void {
  const next = readWindowViewport(800, 800)
  if (
    sharedSnapshot.width === next.width &&
    sharedSnapshot.height === next.height &&
    sharedSnapshot.availWidth === next.availWidth &&
    sharedSnapshot.availHeight === next.availHeight
  ) {
    return
  }
  sharedSnapshot = next
  for (const listener of listeners) listener()
}

function onWindowResize(): void {
  if (resizeRaf) return
  if (typeof requestAnimationFrame === 'function') {
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0
      syncSharedViewport()
    })
  } else {
    syncSharedViewport()
  }
}

function subscribeViewport(listener: () => void): () => void {
  listeners.add(listener)
  if (typeof window !== 'undefined' && !resizeBound) {
    resizeBound = true
    syncSharedViewport()
    window.addEventListener('resize', onWindowResize, { passive: true })
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && resizeBound && typeof window !== 'undefined') {
      resizeBound = false
      window.removeEventListener('resize', onWindowResize)
      if (resizeRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(resizeRaf)
        resizeRaf = 0
      }
    }
  }
}

function getSharedSnapshot(): ViewportSize {
  return sharedSnapshot
}

/**
 * Reactive window viewport & screen work-area dimensions.
 *
 * Uses a single shared rAF-throttled `window.resize` listener across all
 * subscribers so Panel, Settings, and Flyouts never attach duplicate listeners.
 */
export function useViewportSize(fallbackW = 800, fallbackH = 800): ViewportSize {
  const snap = useSyncExternalStore(
    subscribeViewport,
    getSharedSnapshot,
    () => readWindowViewport(fallbackW, fallbackH)
  )
  if (typeof window === 'undefined') {
    return {
      width: fallbackW,
      height: fallbackH,
      availWidth: 1920,
      availHeight: 1080
    }
  }
  if (window.innerWidth === 0 && window.innerHeight === 0) {
    return {
      width: fallbackW,
      height: fallbackH,
      availWidth: snap.availWidth,
      availHeight: snap.availHeight
    }
  }
  return snap
}
