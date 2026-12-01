/**
 * In-memory + on-disk store for clipboard history.
 *
 * Responsibilities:
 *   - Keep an ordered list (most recent first) of ClipboardItem.
 *   - Deduplicate by content signature so re-copies bump `hitCount` instead of
 *     adding a clone.
 *   - Enforce a size cap, evicting the oldest *unpinned* items.
 *   - Persist the index to JSON and image bytes to per-item PNG files.
 *   - Convert internal items to the serializable DTO form for the renderer.
 */
import { existsSync, readFileSync, writeFileSync, rmSync, statSync, readdirSync, renameSync, copyFileSync } from 'node:fs'
import { join, extname, basename as pathBasename, normalize, resolve } from 'node:path'
import { nativeImage, safeStorage } from 'electron'
import { thumbnailUrlForFile, thumbnailUrlForStoredImage } from '../main/imageProtocol'
import {
  type ClipboardItem,
  type ClipboardItemDto,
  type DragRequest,
  type ItemData,
  type MergeResult,
  type FileEntry,
  MAX_STACK
} from '../../shared/types'
import { PATHS } from './paths'
import { createId } from './ids'
import { contentSignature } from './signature'
import { MAX_ITEM_HTML_CHARS } from '../clipboard/formats'

/** Maps a signature -> item id so dedup is O(1). */
interface Index {
  items: ClipboardItem[]
}

/**
 * Invoked with every batch of items permanently removed from history, no
 * matter which door removed them (manual delete, batch delete, clear,
 * auto-delete prune, or silent capacity eviction). The staged-temp lifecycle
 * manager uses it to reap orphaned artifacts.
 */
export type ItemsRemovedListener = (removed: readonly ClipboardItem[]) => void

const TEXT_PAYLOAD_ENC_PREFIX = 'EAVE_ENC_V1:'
const TEXT_PAYLOAD_CACHE_MAX = 64

export class ItemStore {
  private items: ClipboardItem[] = []
  private sigToId = new Map<string, string>()
  private idToSig = new Map<string, string>()
  /** Lazily rebuilt normalized file-path allowlist for O(1) edgelocal://file/ checks. */
  private knownFilePaths = new Set<string>()
  private knownFilePathsDirty = true
  /** Small, bounded in-memory cache of >300-char text payloads for fast search/drag. */
  private textPayloadCache = new Map<string, string>()

  constructor(private readonly onRemoved?: ItemsRemovedListener) {}

  private invalidateFilePathIndex(): void {
    this.knownFilePathsDirty = true
  }

  private ensureKnownFilePaths(): Set<string> {
    if (!this.knownFilePathsDirty) return this.knownFilePaths
    this.knownFilePaths.clear()
    for (const it of this.items) {
      if (it.data.kind === 'files') {
        for (const p of it.data.paths) {
          this.knownFilePaths.add(resolve(normalize(p)).toLowerCase())
        }
      }
    }
    this.knownFilePathsDirty = false
    return this.knownFilePaths
  }

  /** Trim bounded in-memory caches during idle periods to reclaim RAM. */
  public trimIdleCaches(maxTextPayloads = 16): void {
    const cap = Math.max(0, maxTextPayloads)
    while (this.textPayloadCache.size > cap) {
      const oldest = this.textPayloadCache.keys().next().value
      if (oldest === undefined) break
      this.textPayloadCache.delete(oldest)
    }
    pruneExpiredFileEntryCache()
  }

  private isPathWithinDir(filePath: string, dirPath: string): boolean {
    if (!filePath || !dirPath) return false
    const target = resolve(normalize(filePath)).toLowerCase()
    const root = resolve(normalize(dirPath)).toLowerCase()
    return target.startsWith(root + '\\') || target.startsWith(root + '/')
  }

  private isManagedImagePath(filePath: string): boolean {
    return this.isPathWithinDir(filePath, PATHS.imagesDir()) || this.isPathWithinDir(filePath, PATHS.tempDir())
  }

  private extractManagedImageId(filePath: string): string | null {
    if (!this.isPathWithinDir(filePath, PATHS.imagesDir())) return null
    const base = pathBasename(filePath)
    const dot = base.lastIndexOf('.')
    if (dot <= 0) return null
    return base.slice(0, dot)
  }

  private registerSig(id: string, sig: string): void {
    const prev = this.idToSig.get(id)
    if (prev && prev !== sig && this.sigToId.get(prev) === id) {
      this.sigToId.delete(prev)
    }
    this.sigToId.set(sig, id)
    this.idToSig.set(id, sig)
  }

  private unregisterItem(it: ClipboardItem): void {
    const sig = this.idToSig.get(it.id)
    if (sig !== undefined) {
      if (this.sigToId.get(sig) === it.id) {
        this.sigToId.delete(sig)
      }
      this.idToSig.delete(it.id)
    } else {
      const computed =
        it.data.kind === 'text' && it.data.hasFullPayload
          ? contentSignature({ ...it.data, text: this.getFullText(it.id) })
          : contentSignature(it.data)
      if (this.sigToId.get(computed) === it.id) {
        this.sigToId.delete(computed)
      }
    }
  }

  private isImageIdReferenced(imageId: string): boolean {
    const targetLower = imageId.toLowerCase()
    for (const it of this.items) {
      if (it.data.kind === 'image' && it.data.imageId.toLowerCase() === targetLower) return true
      if (it.data.kind === 'image-collection' && it.data.images.some((img) => img.imageId.toLowerCase() === targetLower)) {
        return true
      }
      if (it.data.kind === 'files') {
        for (const p of it.data.paths) {
          const managedId = this.extractManagedImageId(p)
          if (managedId && managedId.toLowerCase() === targetLower) return true
        }
      }
    }
    return false
  }

  private cleanupItemAssets(it: ClipboardItem): void {
    if (it.data.kind === 'image') {
      if (!this.isImageIdReferenced(it.data.imageId)) {
        this.removeImageFile(it.data.imageId)
      }
    } else if (it.data.kind === 'image-collection') {
      for (const img of it.data.images) {
        if (!this.isImageIdReferenced(img.imageId)) {
          this.removeImageFile(img.imageId)
        }
      }
    } else if (it.data.kind === 'files') {
      for (const p of it.data.paths) {
        const managedId = this.extractManagedImageId(p)
        if (managedId && !this.isImageIdReferenced(managedId)) {
          this.removeImageFile(managedId)
        }
      }
    } else if (it.data.kind === 'text') {
      this.removeTextPayload(it.id)
    }
  }

  private notifyRemoved(removed: ClipboardItem[]): void {
    if (removed.length === 0) return
    try {
      this.onRemoved?.(removed)
    } catch (err) {
      console.error('[ItemStore] onRemoved listener failed:', err)
    }
  }

  private parseRawIndex(rawStr: string): { index: Index | null; needsMigration: boolean } {
    let parsedJson: any = null
    try {
      parsedJson = JSON.parse(rawStr)
    } catch {
      return { index: null, needsMigration: false }
    }

    if (parsedJson && parsedJson.encrypted === true && typeof parsedJson.payload === 'string') {
      if (safeStorage.isEncryptionAvailable()) {
        try {
          const decryptedStr = safeStorage.decryptString(Buffer.from(parsedJson.payload, 'base64'))
          return { index: JSON.parse(decryptedStr) as Index, needsMigration: false }
        } catch (err) {
          console.error('[ItemStore] DPAPI decryption failed:', err)
        }
      } else {
        console.warn('[ItemStore] safeStorage unavailable to decrypt items.json')
      }
      return { index: null, needsMigration: false }
    }

    if (parsedJson && Array.isArray(parsedJson.items)) {
      return { index: parsedJson as Index, needsMigration: true }
    }

    return { index: null, needsMigration: false }
  }

  /** Load persisted state from disk. Called once at startup. */
  load(): void {
    try {
      const file = PATHS.indexFile()
      const bakFile = `${file}.bak`
      if (!existsSync(file) && !existsSync(bakFile)) {
        this.items = []
        this.rebuildIndex()
        return
      }

      const rawBuffer = existsSync(file) ? readFileSync(file) : Buffer.alloc(0)
      const rawStr = rawBuffer.toString('utf8').trim()
      let { index: parsedIndex, needsMigration } = rawStr
        ? this.parseRawIndex(rawStr)
        : { index: null, needsMigration: false }

      // Recover automatically from the last known-good backup when primary is truncated/corrupted.
      if ((!parsedIndex || !Array.isArray(parsedIndex.items)) && existsSync(bakFile)) {
        try {
          const bakRaw = readFileSync(bakFile, 'utf8').trim()
          const recovered = this.parseRawIndex(bakRaw)
          if (recovered.index && Array.isArray(recovered.index.items)) {
            console.warn('[ItemStore] Primary items.json was unreadable; recovered from .bak backup')
            parsedIndex = recovered.index
            needsMigration = true
          }
        } catch { /* ignore backup read errors */ }
      }

      if (parsedIndex && Array.isArray(parsedIndex.items)) {
        this.items = parsedIndex.items.filter((it) => it && it.data && typeof it.id === 'string')

        // Auto-migrate large text items to disk payload files
        let migratedAnyPayloads = false
        for (const it of this.items) {
          if (it.data.kind === 'text') {
            if (!it.data.hasFullPayload && it.data.text.length > 300) {
              this.writeTextPayload(it.id, it.data.text)
              it.data.hasFullPayload = true
              it.data.previewText = it.data.text.slice(0, 300)
              it.data.text = it.data.previewText
              migratedAnyPayloads = true
            }
            if (it.data.html && it.data.html.length > MAX_ITEM_HTML_CHARS) {
              delete it.data.html
              migratedAnyPayloads = true
            }
          }
        }

        this.rebuildIndex()
        this.reconcileOrphanAssets()

        // Auto-migrate legacy plain JSON: create backup & upgrade to DPAPI encryption
        if (needsMigration || migratedAnyPayloads) {
          console.log('[ItemStore] Migrating items.json to DPAPI safeStorage encryption and disk payloads...')
          try {
            const backupFile = `${file}.v1.bak`
            if (!existsSync(backupFile) && rawBuffer.length > 0) {
              writeFileSync(backupFile, rawBuffer)
            }
            this.persist()
          } catch (err) {
            console.error('[ItemStore] Auto-migration backup/persist failed:', err)
          }
        }
      } else {
        console.warn('[ItemStore] Index file could not be parsed; preserving data without wiping')
        const backupFile = `${file}.corrupted.${Date.now()}`
        try { writeFileSync(backupFile, rawBuffer) } catch { /* ignore */ }
      }
    } catch (err) {
      console.error('[ItemStore] Failed to load index file:', err)
      this.items = []
      this.sigToId.clear()
      this.idToSig.clear()
    }
  }

  /** Remove orphaned payload/image files left behind by past crashes or bugs. */
  public reconcileOrphanAssets(): void {
    const liveIds = new Set(this.items.map((it) => it.id))
    const liveImageIds = new Set<string>()
    for (const it of this.items) {
      if (it.data.kind === 'image') liveImageIds.add(it.data.imageId.toLowerCase())
      else if (it.data.kind === 'image-collection') {
        for (const img of it.data.images) liveImageIds.add(img.imageId.toLowerCase())
      } else if (it.data.kind === 'files') {
        for (const p of it.data.paths) {
          const managedId = this.extractManagedImageId(p)
          if (managedId) liveImageIds.add(managedId.toLowerCase())
        }
      }
    }

    try {
      const payloadsDir = PATHS.payloadsDir()
      if (existsSync(payloadsDir)) {
        for (const f of readdirSync(payloadsDir)) {
          if (!f.endsWith('.txt')) continue
          const id = f.slice(0, -4)
          if (id && !liveIds.has(id)) {
            try { rmSync(join(payloadsDir, f), { force: true }) } catch { /* ignore */ }
          }
        }
      }
    } catch { /* ignore */ }

    try {
      const imagesDir = PATHS.imagesDir()
      if (existsSync(imagesDir)) {
        for (const f of readdirSync(imagesDir)) {
          const dot = f.lastIndexOf('.')
          if (dot <= 0) continue
          const imageId = f.slice(0, dot)
          if (/^[a-z0-9]{6,12}-[a-z0-9]{6,12}$/i.test(imageId) && !liveImageIds.has(imageId.toLowerCase())) {
            try { rmSync(join(imagesDir, f), { force: true }) } catch { /* ignore */ }
          }
        }
      }
    } catch { /* ignore */ }
  }

  private rebuildIndex(): void {
    this.invalidateFilePathIndex()
    const prevIdToSig = new Map(this.idToSig)
    this.sigToId.clear()
    this.idToSig.clear()
    for (const it of this.items) {
      if (it.data.kind === 'text' && it.data.hasFullPayload) {
        const cachedSig = prevIdToSig.get(it.id)
        if (cachedSig) {
          this.registerSig(it.id, cachedSig)
        } else {
          const full = this.getFullText(it.id)
          this.registerSig(it.id, contentSignature({ ...it.data, text: full }))
        }
      } else {
        this.registerSig(it.id, contentSignature(it.data))
      }
    }
  }

  private persistTimer: ReturnType<typeof setTimeout> | null = null

  /** Persist the current index to disk. Debounced to prevent main thread blocking during UI transitions. */
  private persist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persistSync()
    }, 150)
  }

  /** Synchronous atomic disk write (called by debounced timer or on app shutdown). */
  public persistSync(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    try {
      const indexObj: Index = { items: this.items }
      const jsonStr = JSON.stringify(indexObj)
      const file = PATHS.indexFile()
      const tmpFile = `${file}.tmp`
      const bakFile = `${file}.bak`

      let serialized: string
      if (safeStorage.isEncryptionAvailable()) {
        const encryptedBuf = safeStorage.encryptString(jsonStr)
        const envelope = {
          v: 2,
          encrypted: true,
          payload: encryptedBuf.toString('base64')
        }
        serialized = JSON.stringify(envelope)
      } else {
        serialized = jsonStr
      }

      // Preserve the previous good file as a rolling backup before replacing it.
      if (existsSync(file)) {
        try { copyFileSync(file, bakFile) } catch { /* best-effort backup */ }
      }

      // Atomic write-then-rename so abrupt shutdowns never leave half-written JSON.
      writeFileSync(tmpFile, serialized, 'utf8')
      try {
        renameSync(tmpFile, file)
      } catch {
        // Windows AV scanners can briefly hold a handle during rename; fall back cleanly.
        writeFileSync(file, serialized, 'utf8')
        try { rmSync(tmpFile, { force: true }) } catch { /* ignore */ }
      }
    } catch (err) {
      console.error('[ItemStore] Persistence failed:', err)
    }
  }

  /**
   * Enforce the size cap by evicting oldest *unpinned* items. Walks from the
   * tail (oldest) forward, skipping anything pinned so favorites survive.
   */
  private trim(limit: number): void {
    if (this.items.length <= limit) return
    const need = this.items.length - limit
    const survivors: ClipboardItem[] = []
    const evicted: ClipboardItem[] = []
    let stillNeed = need
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i]
      if (stillNeed > 0 && !it.pinned) {
        evicted.push(it)
        stillNeed--
      } else {
        survivors.unshift(it)
      }
    }
    this.items = survivors
    if (evicted.length > 0) this.invalidateFilePathIndex()
    for (const it of evicted) {
      this.unregisterItem(it)
      this.cleanupItemAssets(it)
    }
    this.notifyRemoved(evicted)
  }

  /** Check whether an equivalent item already exists in history (without mutating). */
  hasSignature(data: ItemData): boolean {
    return this.sigToId.has(contentSignature(data))
  }

  /**
   * Add or refresh a piece of content.
   * Returns true if the list actually changed (so callers can decide to push).
   */
  add(data: ItemData, limit: number): boolean {
    if (data.kind === 'text' && data.text.length > 500000) {
      data = { ...data, text: data.text.slice(0, 500000) }
    }
    const sig = contentSignature(data)
    const existingId = this.sigToId.get(sig)
    const now = Date.now()

    if (existingId) {
      const idx = this.items.findIndex((it) => it.id === existingId)
      if (idx >= 0) {
        const it = this.items[idx]
        // Bump count and move to front.
        const updated: ClipboardItem = { ...it, hitCount: it.hitCount + 1, capturedAt: now }
        this.items.splice(idx, 1)
        this.items.unshift(updated)
        this.persist()
        return true
      }
    }

    const id = createId()
    let finalData = data
    if (data.kind === 'text') {
      if (data.html && data.html.length > MAX_ITEM_HTML_CHARS) {
        delete data.html
      }
      if (data.text.length > 300) {
        this.writeTextPayload(id, data.text)
        finalData = {
          ...data,
          hasFullPayload: true,
          previewText: data.text.slice(0, 300),
          text: data.text.slice(0, 300)
        }
      }
    }

    const item: ClipboardItem = { id, data: finalData, capturedAt: now, hitCount: 1, pinned: false }
    this.items.unshift(item)
    if (finalData.kind === 'files') this.invalidateFilePathIndex()
    this.registerSig(id, sig)
    if (data.kind === 'image') this.writeImageFile(data.imageId)
    this.trim(limit)
    this.persist()
    return true
  }

  /**
   * Touch an item (e.g. on paste) to update its timestamp and hitCount,
   * moving unpinned items to the front of the Recent list.
   */
  touch(id: string): boolean {
    const idx = this.items.findIndex((it) => it.id === id)
    if (idx < 0) return false
    const it = this.items[idx]
    const now = Date.now()
    const updated: ClipboardItem = { ...it, hitCount: it.hitCount + 1, capturedAt: now }

    if (!it.pinned) {
      this.items.splice(idx, 1)
      this.items.unshift(updated)
    } else {
      this.items[idx] = updated
    }

    this.persist()
    return true
  }

  setPinned(id: string, pinned: boolean): void {
    const it = this.items.find((x) => x.id === id)
    if (!it) return
    it.pinned = pinned
    this.persist()
  }

  delete(id: string): void {
    const idx = this.items.findIndex((x) => x.id === id)
    if (idx < 0) return
    const [removed] = this.items.splice(idx, 1)
    if (removed.data.kind === 'files') this.invalidateFilePathIndex()
    this.unregisterItem(removed)
    this.cleanupItemAssets(removed)
    this.persistSync()
    this.notifyRemoved([removed])
  }

  deleteBatch(ids: string[]): void {
    if (!ids || ids.length === 0) return
    const set = new Set(ids)
    const toRemove: ClipboardItem[] = []
    this.items = this.items.filter((it) => {
      if (set.has(it.id)) {
        toRemove.push(it)
        return false
      }
      return true
    })

    if (toRemove.length > 0) this.invalidateFilePathIndex()
    for (const removed of toRemove) {
      this.unregisterItem(removed)
      this.cleanupItemAssets(removed)
    }
    this.persistSync()
    this.notifyRemoved(toRemove)
  }

  merge(sourceId: string, targetId: string): MergeResult {
    if (sourceId === targetId) return { ok: false }
    const srcIdx = this.items.findIndex(x => x.id === sourceId)
    const tgtIdx = this.items.findIndex(x => x.id === targetId)
    if (srcIdx < 0 || tgtIdx < 0) return { ok: false, reason: 'notfound' }

    const src = this.items[srcIdx]
    const tgt = this.items[tgtIdx]

    // Text and links cannot be merged into stacks.
    // NOTE: message is a translation key resolved renderer-side (see toast.*
    // in translations.ts), never display English from the store.
    if (src.data.kind === 'text' || tgt.data.kind === 'text') {
      return { ok: false, reason: 'incompatible', message: 'toast.mergeTextLinks' }
    }

    let newData: ItemData | null = null

    const getItemPaths = (item: ClipboardItem): string[] => {
      if (item.data.kind === 'files') return item.data.paths
      if (item.data.kind === 'image') return [this.imagePath(item.data.imageId, item.data.ext)]
      if (item.data.kind === 'image-collection') return item.data.images.map((img) => this.imagePath(img.imageId, img.ext))
      return []
    }

    const isPureImage = (item: ClipboardItem): boolean => {
      return item.data.kind === 'image' || item.data.kind === 'image-collection'
    }

    if (isPureImage(src) && isPureImage(tgt)) {
      // Pure Image(s) + Pure Image(s) -> Image Collection
      const srcData = src.data
      const tgtData = tgt.data
      const srcImages = srcData.kind === 'image-collection'
        ? srcData.images
        : srcData.kind === 'image'
          ? [{ imageId: srcData.imageId, width: srcData.width, height: srcData.height, bytes: srcData.bytes, ext: srcData.ext, source: srcData.source, fileName: srcData.fileName }]
          : []
      const tgtImages = tgtData.kind === 'image-collection'
        ? tgtData.images
        : tgtData.kind === 'image'
          ? [{ imageId: tgtData.imageId, width: tgtData.width, height: tgtData.height, bytes: tgtData.bytes, ext: tgtData.ext, source: tgtData.source, fileName: tgtData.fileName }]
          : []
      const seen = new Set(tgtImages.map((i) => i.imageId))
      const combined = [...tgtImages, ...srcImages.filter((i) => !seen.has(i.imageId))]

      if (combined.length > MAX_STACK) return { ok: false, reason: 'full', message: 'toast.mergeImagesFull' }
      newData = { kind: 'image-collection', images: combined }
    } else if (
      (src.data.kind === 'files' || src.data.kind === 'image' || src.data.kind === 'image-collection') &&
      (tgt.data.kind === 'files' || tgt.data.kind === 'image' || tgt.data.kind === 'image-collection')
    ) {
      // Mixed combinations: Files + Files, Image(s) + Files, Files + Image(s)
      const srcPaths = getItemPaths(src)
      const tgtPaths = getItemPaths(tgt)
      const seen = new Set(tgtPaths)
      const combined = [...tgtPaths, ...srcPaths.filter((p) => !seen.has(p))]

      if (combined.length > MAX_STACK) return { ok: false, reason: 'full', message: 'toast.mergeFilesFull' }
      newData = { kind: 'files', paths: combined }
    }

    if (!newData) {
      return { ok: false, reason: 'incompatible', message: 'toast.mergeIncompatible' }
    }

    // Update target item
    this.unregisterItem(tgt)
    tgt.data = newData
    this.invalidateFilePathIndex()
    this.registerSig(tgt.id, contentSignature(newData))
    tgt.capturedAt = Date.now() // bump time

    // Remove source item completely but DO NOT delete its underlying files/images
    // because they are now owned by the target!
    const [removed] = this.items.splice(srcIdx, 1)
    this.unregisterItem(removed)

    this.persist()
    return { ok: true }
  }

  public removeSubitem(req: DragRequest): boolean {
    const sourceItem = this.get(req.id)
    if (!sourceItem) return false
    const sourceIndex = this.items.findIndex(i => i.id === req.id)
    if (sourceIndex === -1) return false

    if (sourceItem.data.kind === 'image-collection' && req.imageId) {
      const imgIdx = sourceItem.data.images.findIndex(i => i.imageId === req.imageId)
      if (imgIdx === -1) return false
      
      sourceItem.data.images.splice(imgIdx, 1)
      
      if (sourceItem.data.images.length === 1) {
        sourceItem.data = { kind: 'image', ...sourceItem.data.images[0] }
      } else if (sourceItem.data.images.length === 0) {
        this.items.splice(sourceIndex, 1)
      }
      if (!this.isImageIdReferenced(req.imageId)) {
        this.removeImageFile(req.imageId)
      }
      this.rebuildIndex()
      this.persist()
      return true
    }

    if (req.paths && req.paths.length > 0 && sourceItem.data.kind === 'files') {
      const targetPaths = req.paths
      sourceItem.data.paths = sourceItem.data.paths.filter(p => !targetPaths.includes(p))
      
      if (sourceItem.data.paths.length === 0) {
        this.items.splice(sourceIndex, 1)
      }
      this.rebuildIndex()
      this.persist()
      return true
    }

    return false
  }

  public split(req: DragRequest): boolean {
    const sourceItem = this.get(req.id)
    if (!sourceItem) return false
    const sourceIndex = this.items.findIndex(i => i.id === req.id)
    if (sourceIndex === -1) return false

    // Splitting from an image collection
    if (sourceItem.data.kind === 'image-collection' && req.imageId) {
      const imgIdx = sourceItem.data.images.findIndex(i => i.imageId === req.imageId)
      if (imgIdx === -1) return false
      
      const targetImg = sourceItem.data.images[imgIdx]
      sourceItem.data.images.splice(imgIdx, 1)
      
      if (sourceItem.data.images.length === 1) {
        sourceItem.data = { kind: 'image', ...sourceItem.data.images[0] }
      } else if (sourceItem.data.images.length === 0) {
        this.items.splice(sourceIndex, 1)
      }

      const newItem: ClipboardItem = {
        id: createId(),
        capturedAt: Date.now(),
        hitCount: 1,
        pinned: false,
        data: { kind: 'image', ...targetImg }
      }
      this.items.splice(req.splitPlacement === 'after' ? sourceIndex + 1 : sourceIndex, 0, newItem)
      this.rebuildIndex()
      this.persist()
      return true
    }

    // Splitting from a file collection
    if (req.paths && req.paths.length > 0 && sourceItem.data.kind === 'files') {
      const sourcePaths = sourceItem.data.paths
      const targetPaths = req.paths
      
      sourceItem.data.paths = sourcePaths.filter(p => !targetPaths.includes(p))
      
      if (sourceItem.data.paths.length === 0) {
        this.items.splice(sourceIndex, 1)
      }

      let newData: ItemData = { kind: 'files', paths: targetPaths }
      if (targetPaths.length === 1) {
        const p = targetPaths[0]
        const isFromManagedDir = this.isManagedImagePath(p)
        if (isImageExt(p) && isFromManagedDir) {
          const imgName = pathBasename(p)
          let imageId = imgName.split('.')[0]
          const ext = (extname(p).slice(1) || 'png').toLowerCase()
          if (!/^[a-z0-9]{6,12}-[a-z0-9]{6,12}$/i.test(imageId)) {
            imageId = createId()
            try {
              if (existsSync(p)) {
                const rawBytes = readFileSync(p)
                this.stageImageBytes(imageId, rawBytes, ext)
              }
            } catch {}
          }
          let bytes = 0
          let width = 0
          let height = 0
          try {
            bytes = statSync(p).size
            const img = nativeImage.createFromPath(p)
            if (!img.isEmpty()) {
              const sz = img.getSize()
              width = sz.width
              height = sz.height
            }
          } catch {}
          newData = { kind: 'image', imageId, width, height, bytes, ext }
        }
      }

      const newItem: ClipboardItem = {
        id: createId(),
        capturedAt: Date.now(),
        hitCount: 1,
        pinned: false,
        data: newData
      }
      this.items.splice(req.splitPlacement === 'after' ? sourceIndex + 1 : sourceIndex, 0, newItem)
      this.rebuildIndex()
      this.persist()
      return true
    }

    return false
  }

  clearUnpinned(): void {
    const kept: ClipboardItem[] = []
    const removed: ClipboardItem[] = []
    for (const it of this.items) {
      if (it.pinned) kept.push(it)
      else removed.push(it)
    }
    this.items = kept
    if (removed.length > 0) this.invalidateFilePathIndex()
    for (const it of removed) {
      this.unregisterItem(it)
      this.cleanupItemAssets(it)
    }
    this.persistSync()
    this.notifyRemoved(removed)
  }

  pruneExpired(hours: number): boolean {
    if (!hours || hours <= 0) return false
    const cutoff = Date.now() - hours * 3600 * 1000
    const kept: ClipboardItem[] = []
    const expired: ClipboardItem[] = []
    for (const it of this.items) {
      if (it.pinned || it.capturedAt >= cutoff) {
        kept.push(it)
      } else {
        expired.push(it)
      }
    }
    if (expired.length > 0) {
      this.items = kept
      this.invalidateFilePathIndex()
      for (const it of expired) {
        this.unregisterItem(it)
        this.cleanupItemAssets(it)
      }
      this.persistSync()
      this.notifyRemoved(expired)
    }
    return expired.length > 0
  }

  /** Update a text item's content in-place (strips rich HTML formatting). */
  updateText(id: string, nextText: string): boolean {
    const item = this.items.find((x) => x.id === id)
    if (!item || item.data.kind !== 'text') return false
    const bounded = nextText.length > 500000 ? nextText.slice(0, 500000) : nextText
    const trimmed = bounded.trim()
    const isUrl = /^(https?:\/\/|www\.)[^\s]+$/i.test(trimmed)
    const isColor = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)

    this.unregisterItem(item)
    if (bounded.length > 300) {
      this.writeTextPayload(id, bounded)
      item.data = {
        kind: 'text',
        text: bounded.slice(0, 300),
        previewText: bounded.slice(0, 300),
        hasFullPayload: true,
        isUrl,
        isColor
      }
    } else {
      this.removeTextPayload(id)
      item.data = {
        kind: 'text',
        text: bounded,
        isUrl,
        isColor
      }
    }
    this.registerSig(id, contentSignature({ ...item.data, text: bounded }))
    this.persist()
    return true
  }

  /**
   * Full-text search across all stored items (including >300-char disk text
   * payloads, image filenames, and file paths/extensions).
   */
  searchIds(query: string): string[] {
    const needle = query.trim().toLowerCase()
    if (!needle) return this.items.map((it) => it.id)
    const matches: string[] = []
    for (const it of this.items) {
      if (it.data.kind === 'text') {
        const full = it.data.hasFullPayload ? this.getFullText(it.id) : it.data.text
        if (full.toLowerCase().includes(needle)) matches.push(it.id)
      } else if (it.data.kind === 'files') {
        if (it.data.paths.some((p) => p.toLowerCase().includes(needle))) matches.push(it.id)
      } else if (it.data.kind === 'image') {
        if (it.data.fileName && it.data.fileName.toLowerCase().includes(needle)) matches.push(it.id)
      } else if (it.data.kind === 'image-collection') {
        if (it.data.images.some((img) => img.fileName && img.fileName.toLowerCase().includes(needle))) {
          matches.push(it.id)
        }
      }
    }
    return matches
  }

  /**
   * Security allowlist for `edgelocal://file/` and `edgelocal://thumb/file/`:
   * only allow paths that belong to living history entries or app-managed dirs.
   */
  isKnownFilePath(filePath: string): boolean {
    if (!filePath) return false
    const target = resolve(normalize(filePath)).toLowerCase()
    const imagesRoot = resolve(PATHS.imagesDir()).toLowerCase()
    const tempRoot = resolve(PATHS.tempDir()).toLowerCase()
    if (target.startsWith(imagesRoot + '\\') || target.startsWith(imagesRoot + '/') ||
        target.startsWith(tempRoot + '\\') || target.startsWith(tempRoot + '/')) {
      return true
    }
    return this.ensureKnownFilePaths().has(target)
  }

  get(id: string): ClipboardItem | undefined {
    return this.items.find((x) => x.id === id)
  }

  list(): readonly ClipboardItem[] {
    return this.items
  }

  /* ----------------------------- image files ----------------------------- */

  /**
   * Stage an image's bytes from a clipboard capture. The image was already
   * written to userData/images by the clipboard watcher (which has the raw
   * nativeImage); here we just no-op because the file already exists.
   * Kept for symmetry / future use.
   */
  private writeImageFile(_imageId: string): void {
    /* no-op: bytes already on disk from capture */
  }

  public getImagePath(imageId: string, ext?: string): string {
    return this.imagePath(imageId, ext)
  }

  private imagePath(imageId: string, ext?: string): string {
    if (ext) {
      const cleanExt = ext.startsWith('.') ? ext.slice(1) : ext
      return join(PATHS.imagesDir(), `${imageId}.${cleanExt}`)
    }
    const dir = PATHS.imagesDir()
    if (existsSync(dir)) {
      try {
        const files = readdirSync(dir)
        for (const f of files) {
          if (f.startsWith(`${imageId}.`)) {
            return join(dir, f)
          }
        }
      } catch { /* ignore */ }
    }
    return join(PATHS.imagesDir(), `${imageId}.png`)
  }

  /**
   * Resolve the on-disk path for a stored image, recovering via a directory
   * scan when the exact extension path is missing (e.g. the capture was
   * re-staged with a different ext). Returns null only when the image is
   * genuinely unrecoverable — callers must surface that to the user instead
   * of silently degrading to low-res previews.
   */
  public resolveStoredImagePath(imageId: string, ext?: string): string | null {
    if (!imageId) return null
    if (ext) {
      const cleanExt = ext.startsWith('.') ? ext.slice(1) : ext
      const primary = join(PATHS.imagesDir(), `${imageId}.${cleanExt}`)
      if (existsSync(primary)) return primary
    }
    // Recovery: scan the images dir for any extension matching this id.
    try {
      const scanned = this.imagePath(imageId, undefined)
      if (existsSync(scanned)) return scanned
    } catch { /* ignore */ }
    return null
  }

  /**
   * True when at least one image of a collection is still recoverable on
   * disk. Used as a fast pre-check so paste can abort with an explicit error
   * before mutating any UI state.
   */
  public hasRecoverableCollectionImage(images: Array<{ imageId: string; ext?: string }>): boolean {
    return images.some((img) => this.resolveStoredImagePath(img.imageId, img.ext) !== null)
  }

  private removeImageFile(imageId: string): void {
    const dir = PATHS.imagesDir()
    if (!existsSync(dir)) return
    try {
      const files = readdirSync(dir)
      for (const f of files) {
        if (f.startsWith(`${imageId}.`)) {
          rmSync(join(dir, f), { force: true })
        }
      }
    } catch {
      /* ignore */
    }
  }

  private textPayloadPath(id: string): string {
    return join(PATHS.payloadsDir(), `${id}.txt`)
  }

  private cacheTextPayload(id: string, text: string): void {
    this.textPayloadCache.delete(id)
    this.textPayloadCache.set(id, text)
    if (this.textPayloadCache.size > TEXT_PAYLOAD_CACHE_MAX) {
      const first = this.textPayloadCache.keys().next().value
      if (first !== undefined) this.textPayloadCache.delete(first)
    }
  }

  private writeTextPayload(id: string, text: string): void {
    this.cacheTextPayload(id, text)
    try {
      let diskContent = text
      if (safeStorage.isEncryptionAvailable()) {
        try {
          const encrypted = safeStorage.encryptString(text).toString('base64')
          diskContent = `${TEXT_PAYLOAD_ENC_PREFIX}${encrypted}`
        } catch {
          diskContent = text
        }
      }
      writeFileSync(this.textPayloadPath(id), diskContent, 'utf8')
    } catch { /* ignore */ }
  }

  private removeTextPayload(id: string): void {
    this.textPayloadCache.delete(id)
    try {
      const p = this.textPayloadPath(id)
      if (existsSync(p)) rmSync(p, { force: true })
    } catch { /* ignore */ }
  }

  public getFullText(id: string): string {
    const item = this.items.find((x) => x.id === id)
    if (!item || item.data.kind !== 'text') return ''
    if (item.data.hasFullPayload) {
      const cached = this.textPayloadCache.get(id)
      if (cached !== undefined) return cached
      try {
        const p = this.textPayloadPath(id)
        if (existsSync(p)) {
          const raw = readFileSync(p, 'utf8')
          let resolved = raw
          if (raw.startsWith(TEXT_PAYLOAD_ENC_PREFIX) && safeStorage.isEncryptionAvailable()) {
            try {
              resolved = safeStorage.decryptString(Buffer.from(raw.slice(TEXT_PAYLOAD_ENC_PREFIX.length), 'base64'))
            } catch {
              resolved = item.data.text
            }
          }
          this.cacheTextPayload(id, resolved)
          return resolved
        }
      } catch { /* ignore */ }
    }
    return item.data.text
  }

  /* ------------------------------- DTO ----------------------------------- */

  /** Snapshot the whole list as renderer-safe DTOs (images inlined). */
  toDto(): ClipboardItemDto[] {
    return this.items.map((it) => {
      if (it.data.kind === 'image') {
        const { kind, imageId, width, height, bytes, ext, source, fileName } = it.data
        return {
          ...it,
          data: { kind, imageId, width, height, bytes, ext, source, fileName, preview: thumbnailUrlForStoredImage(imageId) }
        }
      }
      if (it.data.kind === 'image-collection') {
        const imagesWithPreviews = it.data.images.map((img) => ({
          ...img,
          preview: thumbnailUrlForStoredImage(img.imageId)
        }))
        return {
          ...it,
          data: { kind: 'image-collection', images: imagesWithPreviews }
        }
      }
      if (it.data.kind === 'files') {
        // Build per-file metadata entries. Generate image preview protocol URLs for image files.
        let imagePreviewCount = 0
        const entries = it.data.paths.map((p) => {
          const entry = buildFileEntry(p)
          if (entry.isImage && imagePreviewCount < 20) {
            imagePreviewCount++
            return {
              ...entry,
              preview: thumbnailUrlForFile(p)
            }
          }
          return entry
        })
        return {
          ...it,
          data: { ...it.data, entries }
        }
      }
      if (it.data.kind === 'text') {
        const d = it.data
        return {
          ...it,
          data: {
            kind: 'text',
            text: d.text,
            hasHtml: Boolean(d.html),
            isUrl: d.isUrl,
            isColor: d.isColor,
            hasFullPayload: d.hasFullPayload,
            previewText: d.previewText
          }
        }
      }
      return { ...it, data: it.data }
    })
  }

  /** Persist a brand-new image captured from the clipboard to its PNG file. */
  stageImageBytes(imageId: string, png: Buffer, ext = 'png'): void {
    try {
      writeFileSync(this.imagePath(imageId, ext), png)
    } catch {
      /* ignore */
    }
  }
}

/** Check if a file path points to an image by extension. */
function isImageExt(p: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico|tiff?|jfif|pjpeg|pjp)$/i.test(p)
}

/**
 * Build display metadata for a single file path. `size` is best-effort (0 when
 * the file can't be stat'd — e.g. a path on a disconnected drive); the renderer
 * hides the size label when it's 0. Cached with a 30s TTL so repeated toDto()
 * pushes do not synchronously stat every path on every mutation.
 */
const FILE_ENTRY_TTL_MS = 30_000
const fileEntryCache = new Map<string, { entry: FileEntry; at: number }>()

function pruneExpiredFileEntryCache(now = Date.now()): void {
  for (const [k, v] of fileEntryCache) {
    if (now - v.at >= FILE_ENTRY_TTL_MS) {
      fileEntryCache.delete(k)
    }
  }
}

function buildFileEntry(p: string): FileEntry {
  const now = Date.now()
  const cached = fileEntryCache.get(p)
  if (cached && now - cached.at < FILE_ENTRY_TTL_MS) {
    return cached.entry
  }
  let size = 0
  let isDirectory = false
  try {
    const st = statSync(p)
    size = st.size
    isDirectory = st.isDirectory()
  } catch {
    /* file missing / unreadable — size stays 0 */
  }
  const ext = isDirectory ? '' : (extname(p).slice(1) || '').toLowerCase()
  const name = pathBasename(p)
  const entry: FileEntry = {
    name,
    ext,
    size,
    isImage: !isDirectory && isImageExt(p),
    isDirectory
  }
  if (fileEntryCache.size >= 500) {
    const oldest = fileEntryCache.keys().next().value
    if (oldest !== undefined) fileEntryCache.delete(oldest)
  }
  fileEntryCache.set(p, { entry, at: now })
  return entry
}
