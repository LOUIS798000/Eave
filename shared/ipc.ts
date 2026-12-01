/**
 * Single source of truth for IPC channel names and their payload contracts.
 *
 * The preload bridge is generated from these contracts so the renderer never
 * touches a raw string channel name and the main handler signatures stay in
 * sync with the renderer calls.
 *
 * Convention:
 *   - `Renderer -> Main` calls (invoke/handle) are listed in `InvokeMap`.
 *   - `Main -> Renderer` events (send/on) are listed in `EventMap`.
 */
import type { ClipboardItemDto, DragRequest, MergeResult, Settings } from './types'

/* ------------------------------------------------------------------ */
/* Renderer -> Main  (ipcMain.handle / ipcRenderer.invoke)            */
/* ------------------------------------------------------------------ */

export interface InvokeMap {
  /** Returns the full current item list + settings on startup. */
  'state:load': { args: []; result: { items: ClipboardItemDto[]; settings: Settings; version: string; isStoreBuild?: boolean } }

  /** Set an item's pinned state. */
  'item:set-pinned': { args: [id: string, pinned: boolean]; result: ClipboardItemDto[] }

  /** Delete a single item (and its image file if present). */
  'item:delete': { args: [id: string]; result: ClipboardItemDto[] }

  /** Delete a batch of items in a single atomic operation. */
  'item:delete-batch': { args: [ids: string[]]; result: ClipboardItemDto[] }

  /** Delete every unpinned item. */
  'item:clear': { args: []; result: ClipboardItemDto[] }

  /** Fetch the full text payload from disk for a large text item on-demand. */
  'item:get-full-text': { args: [id: string]; result: string }

  /** Update a text item's content in-place (strips HTML formatting). */
  'item:update-text': { args: [id: string, text: string]; result: ClipboardItemDto[] }

  /** Full-text search across stored payloads, file names, and image names. */
  'item:search': { args: [query: string]; result: string[] }

  /** Sync the ordered sequential paste queue IDs to main (registers Alt+V only while non-empty). */
  'queue:sync': { args: [ids: string[]]; result: string[] }

  /** Paste the next item in the sequential queue immediately. */
  'queue:paste-next': { args: []; result: boolean }

  /** Remove a specific sub-item from a bundle. */
  'item:remove-subitem': { args: [req: DragRequest]; result: boolean }

  /** Copy an item back onto the system clipboard. */
  'item:copy': { args: [id: string]; result: boolean }

  /** Copy a text item back onto the system clipboard as plain text (stripping HTML). */
  'item:copy-plain': { args: [id: string]; result: boolean }

  /** Copy a single sub-item (one file of a bundle, or one image of a
   *  collection) onto the system clipboard. */
  'item:copy-subitem': { args: [req: DragRequest]; result: boolean }

  /** Copy an item and paste it directly into the active application. */
  'item:paste': { args: [id: string]; result: boolean }

  /** Copy a text item as plain text (stripping HTML) and paste into the active application. */
  'item:paste-plain': { args: [id: string]; result: boolean }

  /** Copy a sub-item and paste it directly into the active application. */
  'item:paste-subitem': { args: [req: DragRequest]; result: boolean }

  /** Write a Unicode emoji to the clipboard and Ctrl+V into the still-focused app. Does not close the shelf. */
  'emoji:paste': { args: [text: string]; result: boolean }

  /**
   * Picker glyph PNGs, many per call: file name -> base64 PNG. One call per
   * screen of the grid instead of one image request per glyph (each costs
   * main-thread time that delays this window's frames). Unknown names are
   * left out.
   */
  'emoji:glyphs': { args: [files: string[]]; result: Record<string, string> }

  /** Add local file paths dragged into the shelf. */
  'item:add-files': { args: [paths: string[]]; result: ClipboardItemDto[] }

  /** Add arbitrary dropped item data (text, URL, web image, files) into the shelf. */
  'item:add-data': { args: [data: import('./types').ItemData]; result: ClipboardItemDto[] }

  /** Merge an item into another. Returns why it failed (full / incompatible). */
  'item:merge': { args: [sourceId: string, targetId: string]; result: MergeResult }

  /** Split a sub-item out of a bundle into a new standalone item. */
  'item:split': { args: [req: DragRequest]; result: boolean }

  /** Update a persisted setting. */
  'settings:update': { args: [patch: Partial<Settings>]; result: Settings }

  /** Re-read launch-at-login from Windows and persist it into settings. */
  'startup:refresh': { args: []; result: Settings }

  /** Pause/resume global shortcut registration temporarily (e.g. while recording a new hotkey). */
  'hotkey:pause': { args: [paused: boolean]; result: void }

  /** Toggle whether the window is interactive (mouse-ignore). */
  'window:set-interactive': { args: [interactive: boolean]; result: void }

  /** Toggle whether the flyout preview is active (widens the window). */
  'window:set-preview-mode': { args: [active: boolean]; result: void }

  /** Minimize the window (used by Onboarding). */
  'window:minimize': { args: []; result: void }

  /** Request explicit OS focus for the main window (e.g. for recording hotkeys). */
  'window:focus': { args: [focusable?: boolean]; result: void }

  /** Quit the application process. */
  'app:quit': { args: []; result: void }

  /** Reveal a file in native File Explorer / Finder. */
  'file:reveal': { args: [path: string]; result: boolean }

  /** Get the list of connected displays. */
  'displays:list': { args: []; result: import('./types').DisplayInfo[] }
}

/* ------------------------------------------------------------------ */
/* Main -> Renderer  (webContents.send / ipcRenderer.on)              */
/* ------------------------------------------------------------------ */

export interface EventMap {
  /** Full new item list whenever the history changes. `reason` tells the
   *  renderer WHY: 'usage' pushes come from manual drag gestures (drag-out
   *  recency bumps and drag-in imports) and must never trigger the capture
   *  copy-indicator. */
  'state:items': [items: ClipboardItemDto[], meta?: { reason?: 'usage' | 'capture' }]
  /** Settings changed (e.g. from the tray menu). */
  'state:settings': [settings: Settings]
  /** Toggle the panel open/closed from the main process (e.g. tray). */
  'window:toggle': [open?: boolean, options?: { focus?: boolean }]
  /** Open the panel directly to settings from the main process (e.g. tray). */
  'window:open-settings': []
  /**
   * Frost backdrop for the blade: a downscaled snapshot of the desktop taken
   * while the panel was retracted. `null` means "no snapshot" (frost disabled,
   * geometry changed, or capture failed) and the blade falls back to flat white.
   */
  'window:backdrop': [backdrop: { url: string; width: number; height: number } | null]
  /**
   * High-clarity raw RGBA desktop band captured right before the panel surfaces
   * so Liquid Glass can compute real-time Snell refraction + 5-band prism
   * dispersion + SDF directional specular lighting with zero PNG encode delay.
   */
  'window:liquid-backdrop': [
    payload: {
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
  ]
  /**
   * Whether the live acrylic layer is actually on screen behind the blade.
   * The blade keeps its opaque sheet until this turns true and then fades to
   * the glass, so the frosted *rectangle* can never be seen before the rounded
   * blade has finished growing into it.
   */
  'window:frost-live': [on: boolean]
  /** Fired when an OS drag initiated by the app has completed. */
  'item:drag-end': []
  /** Tutorial step sync */
  'tutorial:step': [step: number]
  /** Internal drop triggered by the main process when startDrag ends inside the window */
  'item:internal-drop': [pos: { x: number; y: number }]
  /**
   * Transient user-facing notice (e.g. "Stack is full (10 max)"). The renderer
   * shows it as a toast; `id` lets it dedupe/dismiss.
   */
  'ui:toast': [toast: { id: string; message: string; tone: 'info' | 'error'; params?: Record<string, string | number> }]
  /** Fired when an OS copy event (Ctrl+C) is detected by the main process watcher. */
  'ui:copy-flare': []
  /** Remaining item IDs in the sequential paste queue after main pops an entry via Alt+V. */
  'queue:updated': [ids: string[]]
  /**
   * Main-process cursor poll signals: fired when the cursor enters/leaves
   * the screen-edge hot zone. The renderer uses this to open/close the panel
   * instead of relying on `forward:true` pointermove (which is unreliable on
   * Windows transparent windows).
   * payload: { x, y, inEdge, inZone }
   */
  'window:cursor-edge': [data: {
    x: number
    y: number
    inEdge: boolean
    inZone: boolean
    stickPosition: import('./types').StickPosition
    displayWidth: number
    displayHeight: number
  }]
}

/* ------------------------------------------------------------------ */
/* Renderer -> Main  (ipcMain.on / ipcRenderer.send) — fire & forget  */
/* ------------------------------------------------------------------ */
//
// Used for time-critical, one-way gestures where the renderer must not block
// on a round-trip. The canonical example is native drag-out: Electron's
// `startDrag` only works when called synchronously from the `dragstart` event,
// so the renderer `send`s the request and main calls `event.sender.startDrag`.
export interface SendMap {
  /** Begin a native OS drag of an item (or one file of a bundle) out of the app. */
  'item:start-drag': { args: [req: DragRequest] }
  /** Pre-stage drag file and warm icon in background before drag begins. */
  'item:prestage-drag': { args: [req: DragRequest] }
  /** Synchronize tutorial step */
  'tutorial:set-step': { args: [step: number] }
  /**
   * Report the blade's rect inside the panel window (CSS px), so the live
   * acrylic layer (see electron/main/acrylic.ts) can be placed exactly behind
   * it. Main adds the window's own position; the renderer never guesses screen
   * coordinates.
   */
  'window:blade-rect': {
    args: [rect: { left: number; top: number; width: number; height: number } | null]
  }
  /**
   * The open clip-path animation has finished: the blade now fills its rounded
   * rect. Main uses this (instead of a guessed timeout) to bring the live
   * acrylic layer up, which is what keeps the glass in step with the shape.
   */
  'window:panel-expanded': { args: [] },
  /** The blade started retracting: drop the glass on that frame. */
  'window:panel-collapsed': { args: [] },
  /** Briefly reveal the idle-hidden overlay window for edge hints / beacons. */
  'window:peek': { args: [durationMs?: number] }
}

/* ------------------------------------------------------------------ */
/* Keys                                                                */
/* ------------------------------------------------------------------ */

/** Typed keyof helpers so channel names can never drift. */
export const INVOKE_CHANNELS = Object.keys({} as InvokeMap) as (keyof InvokeMap)[]
export const EVENT_CHANNELS = Object.keys({} as EventMap) as (keyof EventMap)[]
export const SEND_CHANNELS = Object.keys({} as SendMap) as (keyof SendMap)[]

export type InvokeChannel = keyof InvokeMap
export type EventChannel = keyof EventMap
export type SendChannel = keyof SendMap

/** Argument tuple for an invoke channel. */
export type InvokeArgs<C extends InvokeChannel> = InvokeMap[C]['args']
/** Return type for an invoke channel. */
export type InvokeResult<C extends InvokeChannel> = InvokeMap[C]['result']
/** Argument tuple for an event channel. */
export type EventArgs<C extends EventChannel> = EventMap[C]
/** Argument tuple for a fire-and-forget send channel. */
export type SendArgs<C extends SendChannel> = SendMap[C]['args']

