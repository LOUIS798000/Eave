/**
 * Type definition for the preload bridge API surface.
 *
 * Both the preload (implements) and renderer (consumes) import this so the
 * contract lives in one place. The actual implementation lives in the preload;
 * the renderer only ever sees `window.edge` typed as this interface.
 */
import type { Settings } from './types'
import type { DragRequest } from './types'

export interface EdgeApi {
  /* Renderer -> Main */
  loadState: () => Promise<{
    items: import('./types').ClipboardItemDto[]
    settings: Settings
    version: string
    isStoreBuild?: boolean
  }>
  setPinned: (id: string, pinned: boolean) => Promise<import('./types').ClipboardItemDto[]>
  deleteItem: (id: string) => Promise<import('./types').ClipboardItemDto[]>
  deleteBatchItems: (ids: string[]) => Promise<import('./types').ClipboardItemDto[]>
  clearItems: () => Promise<import('./types').ClipboardItemDto[]>
  getFullText: (id: string) => Promise<string>
  updateItemText: (id: string, text: string) => Promise<import('./types').ClipboardItemDto[]>
  searchItems: (query: string) => Promise<string[]>
  syncPasteQueue: (ids: string[]) => Promise<string[]>
  pasteQueueNext: () => Promise<boolean>
  removeSubitem: (req: DragRequest) => Promise<boolean>
  copyItem: (id: string) => Promise<boolean>
  copyItemPlain: (id: string) => Promise<boolean>
  copySubitem: (req: DragRequest) => Promise<boolean>
  pasteItem: (id: string) => Promise<boolean>
  pasteItemPlain: (id: string) => Promise<boolean>
  pasteSubitem: (req: DragRequest) => Promise<boolean>
  pasteEmoji: (text: string) => Promise<boolean>
  emojiGlyphs: (files: string[]) => Promise<Record<string, string>>
  quitApp: () => Promise<void>
  /**
   * Begin a native OS drag-out. Fire-and-forget: must be called synchronously
   * from the DOM `dragstart` event, and main calls `event.sender.startDrag`.
   */
  startDrag: (req: DragRequest) => void
  /**
   * Pre-stage a drag request in the background (e.g. on hover or pointerdown)
   * so drag initiation is 0ms.
   */
  prestageDrag: (req: DragRequest) => void
  addFiles: (paths: string[]) => Promise<import('./types').ClipboardItemDto[]>
  addItemData: (data: import('./types').ItemData) => Promise<import('./types').ClipboardItemDto[]>
  mergeItems: (sourceId: string, targetId: string) => Promise<import('./types').MergeResult>
  splitItem: (req: import('./types').DragRequest) => Promise<boolean>
  updateSettings: (patch: Partial<Settings>) => Promise<Settings>
  refreshLaunchAtLogin: () => Promise<Settings>
  setInteractive: (value: boolean) => Promise<void>
  setPreviewMode: (active: boolean) => Promise<void>
  pauseHotkey: (paused: boolean) => Promise<void>
  revealFile: (path: string) => Promise<boolean>
  minimizeWindow: () => Promise<void>
  focusWindow: (focusable?: boolean) => Promise<void>
  getDisplays: () => Promise<import('./types').DisplayInfo[]>
  setInternalDrag: (active: boolean) => void
  broadcastTutorialStep: (step: number) => void
  /**
   * Report the blade's rect inside the window (CSS px, null = unknown). Used to
   * place the live acrylic layer exactly behind the blade.
   */
  reportBladeRect: (rect: import('./types').BladeRect | null) => void
  /** The open animation has settled — the blade fills its rounded rect. */
  reportPanelExpanded: () => void
  reportPanelCollapsed: () => void
  /** Briefly surface the idle-hidden overlay window for transient edge hints. */
  peekWindow?: (durationMs?: number) => void

  /* Main -> Renderer */
  onItems: (cb: (items: import('./types').ClipboardItemDto[], meta?: { reason?: 'usage' | 'capture' }) => void) => () => void
  onSettings: (cb: (settings: Settings) => void) => () => void
  onToggle: (cb: (open?: boolean, options?: { focus?: boolean }) => void) => () => void
  onOpenSettings: (cb: () => void) => () => void
  /** Frost backdrop for the blade (downscaled desktop snapshot, or null). */
  onBackdrop: (cb: (backdrop: { url: string; width: number; height: number } | null) => void) => () => void
  /** High-clarity raw desktop pixels for the Liquid Glass optical refraction engine. */
  onLiquidBackdrop: (
    cb: (
      backdrop: {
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
      } | null
    ) => void
  ) => () => void
  /**
   * The live acrylic layer is on (or off) screen. The blade only paints its
   * translucent sheet while this is true.
   */
  onFrostLive: (cb: (on: boolean) => void) => () => void
  onDragEnd: (cb: () => void) => () => void
  onInternalDrop: (cb: (pos: { x: number; y: number }) => void) => () => void
  onCursorEdge: (cb: (data: {
    x: number
    y: number
    inEdge: boolean
    inZone: boolean
    stickPosition: import('./types').StickPosition
    displayWidth: number
    displayHeight: number
  }) => void) => () => void
  onToast: (cb: (toast: { id: string; message: string; tone: 'info' | 'error'; params?: Record<string, string | number> }) => void) => () => void
  onCopyFlare: (cb: () => void) => () => void
  onQueueUpdated: (cb: (ids: string[]) => void) => () => void
  onTutorialStep: (cb: (step: number) => void) => () => void
}

