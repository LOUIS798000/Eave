/**
 * Real live frosted glass for the blade, drawn by Windows.UI.Composition.
 *
 * Why this exists: DWM's acrylic (`SetWindowCompositionAttribute`) always fills
 * the whole window rectangle and cannot be shaped — measured here with
 * SetWindowRgn, DWMWCP_ROUND and DWM_BB_BLURREGION, all of which were accepted
 * and all of which left the corners tinted. A rectangular sheet under a 24 px
 * rounded blade always leaks four square corners, and the accent adds its own
 * hairline, which is exactly what looked wrong.
 *
 * The compositor can do it properly: a SpriteVisual whose brush is
 *   CompositionBackdropBrush -> GaussianBlur -> CompositionEffectBrush
 * is a live, blurred copy of whatever is behind the window, and a RectangleClip
 * with per-corner radii shapes it. So the glass is finally the same rounded
 * rectangle as the blade, with no window rectangle to leak out of.
 *
 * Everything is driven through koffi: this machine has no C++ or .NET SDK, so
 * WinRT is called through raw COM vtables. The non-obvious parts, all verified
 * on Windows 11 26200:
 *
 *   - The compositor refuses to activate (E_ACCESSDENIED, "caller must
 *     initialize DispatcherQueue") unless the thread owns a DispatcherQueue
 *     created with threadType = DQTYPE_THREAD_CURRENT (2). 1 means
 *     DQTYPE_THREAD_DEDICATED, which builds the queue on another thread.
 *   - WinRT interface methods start at absolute slot 6 (IInspectable owns
 *     0..5). Interop interfaces from *.interop.h (`ICompositorDesktopInterop`,
 *     `IGraphicsEffectD2D1Interop`) derive from IUnknown, so theirs start at 3.
 *   - Pointer out-params need an `_Out_` struct with a single `void *` field; a
 *     bare `void **` is silently dropped and `_Out_ void **` crashes.
 *   - There is no Compositor.Commit(); changes flush on the next frame.
 *   - A bare backdrop brush renders nothing — it is only an effect source.
 *   - RectangleClip uses absolute coordinates, not insets, so Right/Bottom must
 *     be set to the visual's size or the visual is clipped away entirely.
 */
import { BrowserWindow, screen } from 'electron'
import koffi from 'koffi'
import type { GlassStyle } from '../../shared/types'
import { computeBevelTransform } from '../../shared/glass'

export interface GlassRect {
  left: number
  top: number
  width: number
  height: number
}

export interface CornerRadii {
  topLeft: number
  topRight: number
  bottomRight: number
  bottomLeft: number
}

export const ZERO_RADII: CornerRadii = { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 }

// ─────────────────────────────────────────────────────────────── Win32 flags
const WS_POPUP = 0x80000000
const WS_VISIBLE = 0x10000000
const WS_EX_NOREDIRECTIONBITMAP = 0x00200000
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_NOACTIVATE = 0x08000000
const WS_EX_TRANSPARENT = 0x00000020
const WS_EX_TOPMOST = 0x00000008

const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOZORDER = 0x0004
const SWP_NOACTIVATE = 0x0010
const SWP_NOOWNERZORDER = 0x0200

const SW_SHOWNOACTIVATE = 4

// ──────────────────────────────────────────────────────────────── GUID utils
function guidBuf(text: string): Buffer {
  const m = /^\{?([0-9a-fA-F]{8})-([0-9a-fA-F]{4})-([0-9a-fA-F]{4})-([0-9a-fA-F]{4})-([0-9a-fA-F]{12})\}?$/.exec(
    text.trim()
  )
  if (!m) throw new Error(`bad GUID: ${text}`)
  const buf = Buffer.alloc(16)
  buf.writeUInt32LE(parseInt(m[1], 16), 0)
  buf.writeUInt16LE(parseInt(m[2], 16), 4)
  buf.writeUInt16LE(parseInt(m[3], 16), 6)
  const tail = (m[4] + m[5]).match(/../g) ?? []
  for (let i = 0; i < 8; i++) buf[8 + i] = parseInt(tail[i], 16)
  return buf
}

const IID = {
  ICompositor: guidBuf('{B403CA50-7F8C-4E83-985F-CC45060036D8}'),
  ICompositor2: guidBuf('{735081DC-5E24-45DA-A38F-E32CC349A9A0}'),
  ICompositor7: guidBuf('{D3483FAD-9A12-53BA-BFC8-88B7FF7977C6}'),
  ICompositorDesktopInterop: guidBuf('{29E691FA-4567-4DCA-B319-D0F207EB6807}'),
  ICompositionTarget: guidBuf('{A1BEA8BA-D726-4663-8129-6B5E7927FFA6}'),
  IContainerVisual: guidBuf('{02F6BC74-ED20-4773-AFE6-D49B4A93DB32}'),
  IVisual: guidBuf('{117E202D-A859-4C89-873B-C2AA566788E3}'),
  ISpriteVisual: guidBuf('{08E05581-1AD1-4F97-9757-402D76E4233B}'),
  IVisualCollection: guidBuf('{8B745505-FD3E-4A98-84A8-E949468C6BCB}'),
  ICompositionBrush: guidBuf('{AB0D7608-30C0-40E9-B568-B60A6BD1FB46}'),
  ICompositionClip: guidBuf('{1CCD2A52-CFC7-4ACE-9983-146BB8EB6A3C}'),
  IRectangleClip: guidBuf('{B3E7549E-00B4-5B53-8BE8-353F6C433101}'),
  IPropertyValueStatics: guidBuf('{629BDBC8-D932-4FF4-96B9-8D96C5C1E858}'),
  ICompositionEffectSourceParameterFactory: guidBuf('{B3D9F276-ABA3-4724-ACF3-D0397464DB1C}'),
  IGraphicsEffect: guidBuf('{CB51C0CE-8FE6-4636-B202-861FAA07D8F3}'),
  IGraphicsEffectSource: guidBuf('{2D8F9DDC-4339-4EB9-9216-F9DEB75658A2}'),
  IGraphicsEffectD2D1Interop: guidBuf('{2FC57384-A068-44D7-A331-30982FCF7177}'),
  IUnknown: guidBuf('{00000000-0000-0000-C000-000000000046}'),
  IInspectable: guidBuf('{AF86E2E0-B12D-4C6A-9C5A-D7AA65101E90}')
}

const CLSID_D2D1_GAUSSIAN_BLUR = guidBuf('{1FEB6D69-2FE6-4AC9-8C58-1D7F93E7A6A5}')
const CLSID_D2D1_2D_AFFINE_TRANSFORM = guidBuf('{6AA97485-6354-4CFC-908C-E4A74F62C96C}')
const CLSID_D2D1_CONTRAST = guidBuf('{B648A78A-0ED5-4F80-A94A-8E825ACA6B77}')
const CLSID_D2D1_EXPOSURE = guidBuf('{B56C8CFA-F634-41EE-BEE0-FFA617106004}')
const S_OK = 0
const E_NOINTERFACE = 0x80004002 | 0
const E_INVALIDARG = 0x80070057 | 0
const E_BOUNDS = 0x8000000b | 0
const E_FAIL = 0x80004005 | 0
const INSPECTABLE_SLOTS = 6
const VTABLE_SLOTS = 56

// ─────────────────────────────────────────────────────────── koffi bindings
type OutBox = { value: unknown }
type Wrapped = { ptr: unknown; slots: unknown[]; className?: string }

let bindings: ReturnType<typeof loadBindings> | null = null
let bindingsError: string | null = null

function loadBindings() {
  const combase = koffi.load('combase.dll')
  const coremessaging = koffi.load('CoreMessaging.dll')
  const ole32 = koffi.load('ole32.dll')
  const user32 = koffi.load('user32.dll')

  koffi.struct('EaveV2', { x: 'float', y: 'float' })
  // IVisual.Offset is a Vector3. Passing a Vector2 struct here corrupts the
  // stack: the callee reads three floats, not two.
  koffi.struct('EaveV3', { x: 'float', y: 'float', z: 'float' })
  koffi.struct('EaveOut', { value: 'void *' })
  koffi.struct('EaveColor', { a: 'uint8_t', r: 'uint8_t', g: 'uint8_t', b: 'uint8_t' })
  koffi.struct('EaveDQOptions', {
    dwSize: 'uint32_t',
    threadType: 'int',
    apartmentType: 'int'
  })

  const proto = {
    qi: koffi.proto('long EaveQi(void *self, uint8_t *iid, _Out_ EaveOut *out)'),
    addRef: koffi.proto('uint32_t EaveAddRef(void *self)'),
    className: koffi.proto('long EaveClassName(void *self, _Out_ EaveOut *out)'),
    create: koffi.proto('long EaveCreate(void *self, _Out_ EaveOut *out)'),
    createFrom: koffi.proto('long EaveCreateFrom(void *self, void *arg, _Out_ EaveOut *out)'),
    createTarget: koffi.proto(
      'long EaveCreateTarget(void *self, uintptr_t hwnd, int topmost, _Out_ EaveOut *out)'
    ),
    getObj: koffi.proto('long EaveGetObj(void *self, _Out_ EaveOut *out)'),
    putObj: koffi.proto('long EavePutObj(void *self, void *value)'),
    putObj2: koffi.proto('long EavePut2(void *self, void *a, void *b)'),
    putV2: koffi.proto('long EavePutV2(void *self, EaveV2 value)'),
    putV3: koffi.proto('long EavePutV3(void *self, EaveV3 value)'),
    putFloat: koffi.proto('long EavePutFloat(void *self, float value)'),
    putBool: koffi.proto('long EavePutBool(void *self, uint8_t value)'),
    createSingle: koffi.proto(
      'long EaveCreateSingle(void *self, float value, _Out_ EaveOut *out)'
    ),
    createU32: koffi.proto(
      'long EaveCreateU32(void *self, uint32_t value, _Out_ EaveOut *out)'
    ),
    createBool: koffi.proto(
      'long EaveCreateBool(void *self, uint8_t value, _Out_ EaveOut *out)'
    ),
    createSingleArray: koffi.proto(
      'long EaveCreateSingleArray(void *self, uint32_t len, const float *values, _Out_ EaveOut *out)'
    ),
    createParam: koffi.proto('long EaveCreateParam(void *self, void *name, _Out_ EaveOut *out)'),
    createFactory: koffi.proto(
      'long EaveCreateFactory(void *self, void *effect, _Out_ EaveOut *out)'
    ),
    createFactoryWithProps: koffi.proto(
      'long EaveCreateFactoryProps(void *self, void *effect, void *props, _Out_ EaveOut *out)'
    ),
    // IGraphicsEffectD2D1Interop
    effectId: koffi.proto('long EdgeFxEffectId(void *self, void *out)'),
    namedMapping: koffi.proto(
      'long EdgeFxNamedMapping(void *self, void *name, void *index, void *mapping)'
    ),
    propCount: koffi.proto('long EdgeFxPropCount(void *self, void *out)'),
    getProperty: koffi.proto('long EdgeFxGetProperty(void *self, uint32_t index, void *out)'),
    getSource: koffi.proto('long EdgeFxGetSource(void *self, uint32_t index, void *out)'),
    sourceCount: koffi.proto('long EdgeFxSourceCount(void *self, void *out)'),
    getIids: koffi.proto('long EdgeFxGetIids(void *self, void *count, void *iids)'),
    trustLevel: koffi.proto('long EdgeFxTrustLevel(void *self, void *out)'),
    getName: koffi.proto('long EdgeFxGetName(void *self, void *out)'),
    putName: koffi.proto('long EdgeFxPutName(void *self, void *value)'),
    release: koffi.proto('uint32_t EdgeFxRelease(void *self)')
  }

  return {
    combase,
    coremessaging,
    ole32,
    user32,
    proto,
    fn: {
      WindowsCreateString: combase.func(
        'long WindowsCreateString(const uint16_t *source, uint32_t length, _Out_ EaveOut *out)'
      ),
      WindowsDeleteString: combase.func('long WindowsDeleteString(void *hstring)'),
      WindowsGetStringRawBuffer: combase.func(
        'const uint16_t *WindowsGetStringRawBuffer(void *hstring, _Out_ uint32_t *length)'
      ),
      RoInitialize: combase.func('long RoInitialize(int initType)'),
      RoActivateInstance: combase.func(
        'long RoActivateInstance(void *cls, _Out_ EaveOut *out)'
      ),
      RoGetActivationFactory: combase.func(
        'long RoGetActivationFactory(void *cls, uint8_t *iid, _Out_ EaveOut *out)'
      ),
      CreateDispatcherQueueController: coremessaging.func(
        'long CreateDispatcherQueueController(EaveDQOptions options, _Out_ EaveOut *out)'
      ),
      CoTaskMemAlloc: ole32.func('void *CoTaskMemAlloc(size_t cb)'),
      CreateWindowExW: user32.func(
        'uintptr_t CreateWindowExW(uint32_t exStyle, str16 className, str16 windowName, uint32_t style, int x, int y, int cx, int cy, uintptr_t parent, uintptr_t menu, uintptr_t instance, void *param)'
      ),
      DestroyWindow: user32.func('bool DestroyWindow(uintptr_t hwnd)'),
      ShowWindow: user32.func('bool ShowWindow(uintptr_t hwnd, int cmd)'),
      SetWindowPos: user32.func(
        'bool SetWindowPos(uintptr_t hwnd, uintptr_t after, int x, int y, int cx, int cy, uint32_t flags)'
      )
    }
  }
}

function api(): NonNullable<typeof bindings> {
  if (bindings) return bindings
  if (bindingsError) throw new Error(bindingsError)
  try {
    bindings = loadBindings()
    return bindings
  } catch (err) {
    bindingsError = err instanceof Error ? err.message : String(err)
    throw err
  }
}

// ────────────────────────────────────────────────────────────── COM helpers
function hresult(code: number, what: string): number {
  if (code < 0) {
    throw new Error(`${what} failed: 0x${(code >>> 0).toString(16).padStart(8, '0')}`)
  }
  return code
}

const outBox = (): OutBox => ({ value: null })
const asPtr = (value: unknown) =>
  typeof value === 'number' ? BigInt(value) : (value as bigint | object)

function wrap(ptr: unknown): Wrapped {
  if (!ptr) throw new Error('null interface pointer')
  const vptr = koffi.decode(ptr as never, 'void *')
  return { ptr, slots: koffi.decode(vptr as never, koffi.array('void *', VTABLE_SLOTS)) as unknown[] }
}

/** Call an interface method by its interface-relative index (after IInspectable). */
function method(o: Wrapped, index: number, proto: unknown, ...args: unknown[]): number {
  return koffi.call(o.slots[INSPECTABLE_SLOTS + index] as never, proto as never, o.ptr as never, ...args) as number
}

function inspectable(o: Wrapped, absoluteIndex: number, proto: unknown, ...args: unknown[]): number {
  return koffi.call(o.slots[absoluteIndex] as never, proto as never, o.ptr as never, ...args) as number
}

function queryInterface(target: Wrapped | unknown, iid: Buffer): Wrapped {
  const o = (target as Wrapped)?.slots ? (target as Wrapped) : wrap(target)
  const box = outBox()
  hresult(inspectable(o, 0, api().proto.qi, iid, box), 'QueryInterface')
  return wrap(box.value)
}

function runtimeClassName(o: Wrapped): string {
  const box = outBox()
  hresult(inspectable(o, 4, api().proto.className, box), 'GetRuntimeClassName')
  const len = [0] as unknown as number[]
  const chars = api().fn.WindowsGetStringRawBuffer(box.value as never, len as never)
  const text = chars
    ? String.fromCharCode(...(koffi.decode(chars as never, koffi.array('uint16_t', len[0])) as number[]))
    : ''
  api().fn.WindowsDeleteString(box.value as never)
  return text
}

function hstring(text: string): unknown {
  const buf = Buffer.from(text, 'utf16le')
  const box = outBox()
  hresult(api().fn.WindowsCreateString(buf as never, text.length, box), 'WindowsCreateString')
  return box.value
}

function addRef(target: Wrapped | unknown): number {
  const o = (target as Wrapped)?.slots ? (target as Wrapped) : wrap(target)
  return koffi.call(o.slots[1] as never, api().proto.addRef as never, o.ptr as never) as number
}

function releaseCom(target: Wrapped | null | undefined): void {
  if (!target?.ptr || !target.slots?.[2]) return
  try {
    koffi.call(target.slots[2] as never, api().proto.release as never, target.ptr as never)
  } catch { /* ignore */ }
}

function verify(ptr: unknown, expected?: string): Wrapped {
  const o = wrap(ptr)
  o.className = runtimeClassName(o)
  if (expected && o.className !== expected) {
    throw new Error(`unexpected runtime class "${o.className}", expected "${expected}"`)
  }
  return o
}

// ─────────────────────────────────────── the Gaussian blur effect object
interface EffectState {
  sigma: number
  sourceParameter: unknown
  refs: number
  effectFace: unknown
  interopFace: unknown
}

const keepAlive: unknown[] = []

function encodePtr(address: unknown, value: unknown): void {
  koffi.encode(address as never, 'void *', asPtr(value) as never)
}
function encodeU32(address: unknown, value: number): void {
  koffi.encode(address as never, 'uint32_t', value as never)
}
function encodeBytes(address: unknown, bytes: Buffer): void {
  koffi.encode(address as never, 'uint8_t', Array.from(bytes) as never, bytes.length as never)
}
function decodeGuid(address: unknown): number[] {
  return Array.from(koffi.decode(address as never, koffi.array('uint8_t', 16)) as Uint8Array)
}
function decodeWide(address: unknown, maxChars = 64): string {
  const chars = koffi.decode(address as never, koffi.array('uint16_t', maxChars)) as number[]
  let text = ''
  for (const code of chars) {
    if (code === 0) break
    text += String.fromCharCode(code)
  }
  return text
}
const sameGuid = (a: number[], b: number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i])
const plausible = (address: unknown): boolean => {
  const value = typeof address === 'bigint' ? address : BigInt((address as number) || 0)
  return value > 0x1000n && value < 0x800000000000n
}

function registerFace(
  protos: unknown[],
  handlers: ((...args: unknown[]) => number)[]
): unknown {
  const pointers = protos.map((proto, index) =>
    koffi.register(
      ((...args: unknown[]) => {
        try {
          return handlers[index](...args)
        } catch {
          return E_FAIL // never let a JS exception unwind into COM
        }
      }) as never,
      koffi.pointer(proto as never) as never
    )
  )
  keepAlive.push(...pointers)
  const vtable = koffi.alloc('uint8_t', 8 * protos.length)
  pointers.forEach((pointer, index) => koffi.encode(vtable, 8 * index, 'void *', pointer as never))
  const instance = koffi.alloc('uint8_t', 8)
  encodePtr(instance, vtable)
  keepAlive.push(vtable, instance)
  return instance
}

function propertyValue(which: 'single' | 'uint32' | 'bool', value: number): unknown {
  const statics = (propertyValueStatics ??= roGetActivationFactory(
    'Windows.Foundation.PropertyValue',
    IID.IPropertyValueStatics
  ))
  const box = outBox()
  if (which === 'single') {
    hresult(method(statics, 8, api().proto.createSingle, value, box), 'PropertyValue.CreateSingle')
  } else if (which === 'bool') {
    hresult(method(statics, 11, api().proto.createBool, value ? 1 : 0, box), 'PropertyValue.CreateBoolean')
  } else {
    hresult(method(statics, 5, api().proto.createU32, value, box), 'PropertyValue.CreateUInt32')
  }
  return box.value
}

function propertyValueSingleArray(values: readonly number[]): unknown {
  const statics = (propertyValueStatics ??= roGetActivationFactory(
    'Windows.Foundation.PropertyValue',
    IID.IPropertyValueStatics
  ))
  const box = outBox()
  hresult(
    method(statics, 27, api().proto.createSingleArray, values.length, new Float32Array(values), box),
    'PropertyValue.CreateSingleArray'
  )
  return box.value
}
let propertyValueStatics: Wrapped | null = null
let effectParameterFactory: Wrapped | null = null

function roGetActivationFactory(className: string, iid: Buffer): Wrapped {
  const cls = hstring(className)
  const box = outBox()
  try {
    hresult(
      api().fn.RoGetActivationFactory(cls as never, iid as never, box),
      `RoGetActivationFactory(${className})`
    )
  } finally {
    api().fn.WindowsDeleteString(cls as never)
  }
  return wrap(box.value)
}

function createEffectSourceParameter(name: string): Wrapped {
  effectParameterFactory ??= roGetActivationFactory(
    'Windows.UI.Composition.CompositionEffectSourceParameter',
    IID.ICompositionEffectSourceParameterFactory
  )
  const text = hstring(name)
  const box = outBox()
  try {
    hresult(
      method(effectParameterFactory, 0, api().proto.createParam, text, box),
      'CreateEffectSourceParameter'
    )
  } finally {
    api().fn.WindowsDeleteString(text as never)
  }
  return wrap(box.value)
}

let sharedBlurEffect: EffectState | null = null

/** Build (once) or update the singleton effect describing CLSID_D2D1GaussianBlur. */
function getOrUpdateBlurEffect(sigma: number, sourceParameter: unknown): EffectState {
  if (sharedBlurEffect) {
    sharedBlurEffect.sigma = sigma
    sharedBlurEffect.sourceParameter = sourceParameter
    return sharedBlurEffect
  }
  const state: EffectState = {
    sigma,
    sourceParameter,
    refs: 1,
    effectFace: null,
    interopFace: null
  }
  const proto = api().proto

  const qi = (_self: unknown, iid: unknown, out: unknown): number => {
    const requested = decodeGuid(iid)
    const wantsInterop = sameGuid(requested, Array.from(IID.IGraphicsEffectD2D1Interop))
    const wantsEffect =
      sameGuid(requested, Array.from(IID.IUnknown)) ||
      sameGuid(requested, Array.from(IID.IInspectable)) ||
      sameGuid(requested, Array.from(IID.IGraphicsEffect)) ||
      sameGuid(requested, Array.from(IID.IGraphicsEffectSource))
    if (!wantsInterop && !wantsEffect) return E_NOINTERFACE
    encodePtr(out, wantsInterop ? state.interopFace : state.effectFace)
    state.refs++
    return S_OK
  }
  const addref = (): number => ++state.refs
  const release = (): number => (--state.refs > 0 ? state.refs : 0)
  const getIids = (_self: unknown, count: unknown, iids: unknown): number => {
    if (!plausible(count) || !plausible(iids)) return E_INVALIDARG
    const memory = api().fn.CoTaskMemAlloc(16)
    encodeBytes(memory, IID.IGraphicsEffectD2D1Interop)
    encodeU32(count, 1)
    encodePtr(iids, memory)
    return S_OK
  }
  const className = (_self: unknown, out: unknown): number => {
    encodePtr(out, null)
    return S_OK
  }
  const trustLevel = (_self: unknown, out: unknown): number => {
    if (!plausible(out)) return E_INVALIDARG
    encodeU32(out, 0)
    return S_OK
  }
  const getName = (_self: unknown, out: unknown): number => {
    encodePtr(out, null)
    return S_OK
  }
  const putName = (): number => S_OK
  const effectId = (_self: unknown, out: unknown): number => {
    if (!plausible(out)) return E_INVALIDARG
    encodeBytes(out, CLSID_D2D1_GAUSSIAN_BLUR)
    return S_OK
  }
  const namedMapping = (_self: unknown, name: unknown, index: unknown, mapping: unknown): number => {
    const text = decodeWide(name)
    const map: Record<string, number> = { BlurAmount: 0, Optimization: 1, BorderMode: 2 }
    if (!(text in map)) return E_INVALIDARG
    encodeU32(index, map[text])
    encodeU32(mapping, 0) // GRAPHICS_EFFECT_PROPERTY_MAPPING_DIRECT
    return S_OK
  }
  const propCount = (_self: unknown, out: unknown): number => {
    if (!plausible(out)) return E_INVALIDARG
    encodeU32(out, 3)
    return S_OK
  }
  const getProperty = (_self: unknown, index: unknown, out: unknown): number => {
    const slot = Number(index)
    let value: unknown = null
    if (slot === 0) value = propertyValue('single', state.sigma)
    else if (slot === 1) value = propertyValue('uint32', 1) // BALANCED
    else if (slot === 2) value = propertyValue('uint32', 1) // BORDER_MODE_SOFT
    if (!value) return E_BOUNDS
    encodePtr(out, value)
    return S_OK
  }
  const getSource = (_self: unknown, index: unknown, out: unknown): number => {
    if (Number(index) !== 0) return E_BOUNDS
    encodePtr(out, state.sourceParameter)
    addRef(state.sourceParameter)
    return S_OK
  }
  const sourceCount = (_self: unknown, out: unknown): number => {
    if (!plausible(out)) return E_INVALIDARG
    encodeU32(out, 1)
    return S_OK
  }

  // IGraphicsEffect derives from IInspectable, IGraphicsEffectD2D1Interop from
  // IUnknown -- hence the different number of leading slots in each face.
  state.effectFace = registerFace(
    [proto.qi, proto.addRef, proto.release, proto.getIids, proto.className, proto.trustLevel, proto.getName, proto.putName],
    [qi, addref, release, getIids, className, trustLevel, getName, putName]
  )
  state.interopFace = registerFace(
    [proto.qi, proto.addRef, proto.release, proto.effectId, proto.namedMapping, proto.propCount, proto.getProperty, proto.getSource, proto.sourceCount],
    [qi, addref, release, effectId, namedMapping, propCount, getProperty, getSource, sourceCount]
  )
  keepAlive.push(state)
  sharedBlurEffect = state
  return state
}

// ─────────────────────────────────────── Liquid Glass singleton effect graphs
interface DynamicEffectNode {
  clsid: Buffer
  propMap: Record<string, number>
  getProps: () => Array<() => unknown>
  getSources: () => unknown[]
  refs: number
  effectFace: unknown
  interopFace: unknown
}

function createDynamicEffectNode(
  clsid: Buffer,
  propMap: Record<string, number>,
  getProps: () => Array<() => unknown>,
  getSources: () => unknown[]
): DynamicEffectNode {
  const node: DynamicEffectNode = {
    clsid,
    propMap,
    getProps,
    getSources,
    refs: 1,
    effectFace: null,
    interopFace: null
  }
  const proto = api().proto
  const qi = (_self: unknown, iid: unknown, out: unknown): number => {
    const requested = decodeGuid(iid)
    const wantsInterop = sameGuid(requested, Array.from(IID.IGraphicsEffectD2D1Interop))
    const wantsEffect =
      sameGuid(requested, Array.from(IID.IUnknown)) ||
      sameGuid(requested, Array.from(IID.IInspectable)) ||
      sameGuid(requested, Array.from(IID.IGraphicsEffect)) ||
      sameGuid(requested, Array.from(IID.IGraphicsEffectSource))
    if (!wantsInterop && !wantsEffect) return E_NOINTERFACE
    encodePtr(out, wantsInterop ? node.interopFace : node.effectFace)
    node.refs++
    return S_OK
  }
  const addref = (): number => ++node.refs
  const release = (): number => (--node.refs > 0 ? node.refs : 0)
  const getIids = (_self: unknown, count: unknown, iids: unknown): number => {
    if (!plausible(count) || !plausible(iids)) return E_INVALIDARG
    const memory = api().fn.CoTaskMemAlloc(16)
    encodeBytes(memory, IID.IGraphicsEffectD2D1Interop)
    encodeU32(count, 1)
    encodePtr(iids, memory)
    return S_OK
  }
  const className = (_self: unknown, out: unknown): number => {
    encodePtr(out, null)
    return S_OK
  }
  const trustLevel = (_self: unknown, out: unknown): number => {
    if (!plausible(out)) return E_INVALIDARG
    encodeU32(out, 0)
    return S_OK
  }
  const getName = (_self: unknown, out: unknown): number => {
    encodePtr(out, null)
    return S_OK
  }
  const putName = (): number => S_OK
  const effectId = (_self: unknown, out: unknown): number => {
    if (!plausible(out)) return E_INVALIDARG
    encodeBytes(out, node.clsid)
    return S_OK
  }
  const namedMapping = (_self: unknown, name: unknown, index: unknown, mapping: unknown): number => {
    const text = decodeWide(name)
    if (!(text in node.propMap)) return E_INVALIDARG
    encodeU32(index, node.propMap[text])
    encodeU32(mapping, 0)
    return S_OK
  }
  const propCount = (_self: unknown, out: unknown): number => {
    if (!plausible(out)) return E_INVALIDARG
    encodeU32(out, node.getProps().length)
    return S_OK
  }
  const getProperty = (_self: unknown, index: unknown, out: unknown): number => {
    const props = node.getProps()
    const slot = Number(index)
    if (slot < 0 || slot >= props.length) return E_BOUNDS
    const val = props[slot]()
    if (!val) return E_BOUNDS
    encodePtr(out, val)
    return S_OK
  }
  const getSource = (_self: unknown, index: unknown, out: unknown): number => {
    const sources = node.getSources()
    const slot = Number(index)
    if (slot < 0 || slot >= sources.length) return E_BOUNDS
    const src = sources[slot]
    encodePtr(out, src)
    addRef(src)
    return S_OK
  }
  const sourceCount = (_self: unknown, out: unknown): number => {
    if (!plausible(out)) return E_INVALIDARG
    encodeU32(out, node.getSources().length)
    return S_OK
  }

  node.effectFace = registerFace(
    [proto.qi, proto.addRef, proto.release, proto.getIids, proto.className, proto.trustLevel, proto.getName, proto.putName],
    [qi, addref, release, getIids, className, trustLevel, getName, putName]
  )
  node.interopFace = registerFace(
    [proto.qi, proto.addRef, proto.release, proto.effectId, proto.namedMapping, proto.propCount, proto.getProperty, proto.getSource, proto.sourceCount],
    [qi, addref, release, effectId, namedMapping, propCount, getProperty, getSource, sourceCount]
  )
  keepAlive.push(node)
  return node
}

interface LiquidInteriorGraph {
  sigma: number
  contrast: number
  exposure: number
  sourceParameter: unknown
  root: DynamicEffectNode
}

interface LiquidBevelGraph {
  sigma: number
  matrix: [number, number, number, number, number, number]
  contrast: number
  exposure: number
  sourceParameter: unknown
  root: DynamicEffectNode
}

let sharedLiquidInterior: LiquidInteriorGraph | null = null
let sharedLiquidBevel: LiquidBevelGraph | null = null

/** Singleton effect chain: Backdrop -> GaussianBlur -> Contrast -> Exposure. */
function getOrUpdateLiquidInterior(
  sigma: number,
  contrast: number,
  exposure: number,
  sourceParameter: unknown
): LiquidInteriorGraph {
  if (sharedLiquidInterior) {
    sharedLiquidInterior.sigma = sigma
    sharedLiquidInterior.contrast = contrast
    sharedLiquidInterior.exposure = exposure
    sharedLiquidInterior.sourceParameter = sourceParameter
    return sharedLiquidInterior
  }
  const g: LiquidInteriorGraph = {
    sigma,
    contrast,
    exposure,
    sourceParameter,
    root: null as unknown as DynamicEffectNode
  }
  const blur = createDynamicEffectNode(
    CLSID_D2D1_GAUSSIAN_BLUR,
    { BlurAmount: 0, Optimization: 1, BorderMode: 2 },
    () => [
      () => propertyValue('single', g.sigma),
      () => propertyValue('uint32', 1), // BALANCED
      () => propertyValue('uint32', 1) // BORDER_MODE_SOFT
    ],
    () => [g.sourceParameter]
  )
  const con = createDynamicEffectNode(
    CLSID_D2D1_CONTRAST,
    { Contrast: 0, ClampSource: 1 },
    () => [() => propertyValue('single', g.contrast), () => propertyValue('bool', 1)],
    () => [blur.effectFace]
  )
  const exp = createDynamicEffectNode(
    CLSID_D2D1_EXPOSURE,
    { Exposure: 0 },
    () => [() => propertyValue('single', g.exposure)],
    () => [con.effectFace]
  )
  g.root = exp
  sharedLiquidInterior = g
  return g
}

/** Singleton effect chain: Backdrop -> GaussianBlur(1.8) -> 2DAffineTransform -> Contrast -> Exposure. */
function getOrUpdateLiquidBevel(
  sigma: number,
  matrix: [number, number, number, number, number, number],
  contrast: number,
  exposure: number,
  sourceParameter: unknown
): LiquidBevelGraph {
  if (sharedLiquidBevel) {
    sharedLiquidBevel.sigma = sigma
    sharedLiquidBevel.matrix = matrix
    sharedLiquidBevel.contrast = contrast
    sharedLiquidBevel.exposure = exposure
    sharedLiquidBevel.sourceParameter = sourceParameter
    return sharedLiquidBevel
  }
  const g: LiquidBevelGraph = {
    sigma,
    matrix,
    contrast,
    exposure,
    sourceParameter,
    root: null as unknown as DynamicEffectNode
  }
  const blur = createDynamicEffectNode(
    CLSID_D2D1_GAUSSIAN_BLUR,
    { BlurAmount: 0, Optimization: 1, BorderMode: 2 },
    () => [
      () => propertyValue('single', g.sigma),
      () => propertyValue('uint32', 1),
      () => propertyValue('uint32', 1)
    ],
    () => [g.sourceParameter]
  )
  const affine = createDynamicEffectNode(
    CLSID_D2D1_2D_AFFINE_TRANSFORM,
    { InterpolationMode: 0, BorderMode: 1, TransformMatrix: 2, Sharpness: 3 },
    () => [
      () => propertyValue('uint32', 1), // LINEAR
      () => propertyValue('uint32', 1), // BORDER_MODE_SOFT
      () => propertyValueSingleArray(g.matrix),
      () => propertyValue('single', 0)
    ],
    () => [blur.effectFace]
  )
  const con = createDynamicEffectNode(
    CLSID_D2D1_CONTRAST,
    { Contrast: 0, ClampSource: 1 },
    () => [() => propertyValue('single', g.contrast), () => propertyValue('bool', 1)],
    () => [affine.effectFace]
  )
  const exp = createDynamicEffectNode(
    CLSID_D2D1_EXPOSURE,
    { Exposure: 0 },
    () => [() => propertyValue('single', g.exposure)],
    () => [con.effectFace]
  )
  g.root = exp
  sharedLiquidBevel = g
  return g
}

// ─────────────────────────────────────────────────────────── Compositor
class Compositor {
  readonly name: string
  private readonly compositor: Wrapped
  private readonly i1: Wrapped
  private readonly i2: Wrapped
  private readonly i7: Wrapped
  private readonly desktop: Wrapped

  constructor() {
    ensureDispatcherQueue()
    const init = api().fn.RoInitialize(0)
    if (init < 0 && init !== -2147417850) {
      throw new Error(`RoInitialize failed: 0x${(init >>> 0).toString(16)}`)
    }
    const cls = hstring('Windows.UI.Composition.Compositor')
    const box = outBox()
    try {
      hresult(api().fn.RoActivateInstance(cls as never, box), 'RoActivateInstance(Compositor)')
    } finally {
      api().fn.WindowsDeleteString(cls as never)
    }
    this.compositor = verify(box.value, 'Windows.UI.Composition.Compositor')
    this.name = this.compositor.className ?? ''
    this.i1 = queryInterface(this.compositor, IID.ICompositor)
    this.i2 = queryInterface(this.compositor, IID.ICompositor2)
    this.i7 = queryInterface(this.compositor, IID.ICompositor7)
    this.desktop = queryInterface(this.compositor, IID.ICompositorDesktopInterop)
  }

  createContainer(): Wrapped {
    const box = outBox()
    hresult(method(this.i1, 3, api().proto.create, box), 'CreateContainerVisual')
    return verify(box.value, 'Windows.UI.Composition.ContainerVisual')
  }

  createSprite(): Wrapped {
    const box = outBox()
    hresult(method(this.i1, 16, api().proto.create, box), 'CreateSpriteVisual')
    return verify(box.value, 'Windows.UI.Composition.SpriteVisual')
  }

  createBackdropBrush(): Wrapped {
    const box = outBox()
    hresult(method(this.i2, 2, api().proto.create, box), 'CreateBackdropBrush')
    return verify(box.value, 'Windows.UI.Composition.CompositionBackdropBrush')
  }

  createRectangleClip(): Wrapped {
    const box = outBox()
    hresult(method(this.i7, 2, api().proto.create, box), 'CreateRectangleClip')
    return verify(box.value, 'Windows.UI.Composition.RectangleClip')
  }

  /** Slot 5 is `(effect, out)`; slot 6 also takes the animatable properties. */
  createEffectFactory(effectFace: unknown): Wrapped {
    const box = outBox()
    let hr = method(this.i1, 5, api().proto.createFactory, effectFace, box)
    if (hr < 0) {
      box.value = null
      hr = method(this.i1, 6, api().proto.createFactoryWithProps, effectFace, null, box)
    }
    hresult(hr, 'CreateEffectFactory')
    return verify(box.value, 'Windows.UI.Composition.CompositionEffectFactory')
  }

  private bindBackdropEffect(effectFace: unknown, parameter: Wrapped): Wrapped {
    const backdrop = this.createBackdropBrush()
    const factory = this.createEffectFactory(effectFace)
    const box = outBox()
    let brush: Wrapped | null = null
    try {
      hresult(method(factory, 0, api().proto.create, box), 'CreateBrush')
      brush = verify(box.value, 'Windows.UI.Composition.CompositionEffectBrush')
      const text = hstring('backdrop')
      const bound = queryInterface(backdrop, IID.ICompositionBrush)
      try {
        hresult(method(brush, 1, api().proto.putObj2, text, bound.ptr), 'SetSourceParameter')
      } finally {
        releaseCom(bound)
        api().fn.WindowsDeleteString(text as never)
      }
      return brush
    } finally {
      releaseCom(factory)
      releaseCom(parameter)
      releaseCom(backdrop)
    }
  }

  /** Backdrop -> GaussianBlur, bound to the desktop behind the window. */
  createBlurBrush(sigma: number): Wrapped {
    const parameter = createEffectSourceParameter('backdrop')
    const effect = getOrUpdateBlurEffect(sigma, parameter.ptr)
    return this.bindBackdropEffect(effect.effectFace, parameter)
  }

  /** Liquid Glass interior: Backdrop -> low GaussianBlur -> Contrast -> Exposure. */
  createLiquidInteriorBrush(sigma: number, contrast = 0.13, exposure = 0.04): Wrapped {
    const parameter = createEffectSourceParameter('backdrop')
    const graph = getOrUpdateLiquidInterior(sigma, contrast, exposure, parameter.ptr)
    return this.bindBackdropEffect(graph.root.effectFace, parameter)
  }

  /** Liquid Glass refractive bevel: Backdrop -> tight Blur -> 2D Affine lens scale -> Contrast -> Exposure. */
  createLiquidBevelBrush(
    matrix: [number, number, number, number, number, number],
    sigma = 1.8,
    contrast = 0.18,
    exposure = 0.09
  ): Wrapped {
    const parameter = createEffectSourceParameter('backdrop')
    const graph = getOrUpdateLiquidBevel(sigma, matrix, contrast, exposure, parameter.ptr)
    return this.bindBackdropEffect(graph.root.effectFace, parameter)
  }

  dispose(): void {
    releaseCom(this.desktop)
    releaseCom(this.i7)
    releaseCom(this.i2)
    releaseCom(this.i1)
    releaseCom(this.compositor)
  }

  createDesktopWindowTarget(hwnd: number, topmost: boolean): Wrapped {
    const box = outBox()
    // ICompositorDesktopInterop is IUnknown-based: CreateDesktopWindowTarget is
    // its first method, i.e. absolute slot 3.
    const hr = koffi.call(
      this.desktop.slots[3] as never,
      api().proto.createTarget as never,
      this.desktop.ptr as never,
      hwnd as never,
      (topmost ? 1 : 0) as never,
      box as never
    ) as number
    hresult(hr, 'CreateDesktopWindowTarget')
    return verify(box.value)
  }
}

let dispatcherQueue: unknown = null
function ensureDispatcherQueue(): void {
  if (dispatcherQueue) return
  const box = outBox()
  const hr = api().fn.CreateDispatcherQueueController(
    // threadType 2 = DQTYPE_THREAD_CURRENT (1 would build the queue on a new
    // thread, leaving this one without one and the compositor refused).
    { dwSize: 12, threadType: 2, apartmentType: 2 },
    box
  )
  if (hr < 0 || !box.value) {
    throw new Error(
      `CreateDispatcherQueueController failed: 0x${(hr >>> 0).toString(16).padStart(8, '0')}`
    )
  }
  dispatcherQueue = box.value
}

// ─────────────────────────────────────────────────────── visual helpers
function asVisual(o: Wrapped): Wrapped {
  return queryInterface(o, IID.IVisual)
}
function childrenOf(container: Wrapped): Wrapped {
  const cv = queryInterface(container, IID.IContainerVisual)
  const box = outBox()
  try {
    hresult(method(cv, 0, api().proto.getObj, box), 'get_Children')
    const raw = wrap(box.value)
    try {
      return queryInterface(raw, IID.IVisualCollection)
    } finally {
      releaseCom(raw)
    }
  } finally {
    releaseCom(cv)
  }
}
function insertAtTop(collection: Wrapped, visual: Wrapped): void {
  hresult(method(collection, 3, api().proto.putObj, visual.ptr), 'InsertAtTop')
}
function setSpriteBrush(sprite: Wrapped, brush: Wrapped): void {
  const sv = queryInterface(sprite, IID.ISpriteVisual)
  const b = queryInterface(brush, IID.ICompositionBrush)
  try {
    hresult(method(sv, 1, api().proto.putObj, b.ptr), 'put_Brush')
  } finally {
    releaseCom(b)
    releaseCom(sv)
  }
}
function setRoot(target: Wrapped, visual: Wrapped): void {
  const t = queryInterface(target, IID.ICompositionTarget)
  const v = queryInterface(visual, IID.IVisual)
  try {
    hresult(method(t, 1, api().proto.putObj, v.ptr), 'put_Root')
  } finally {
    releaseCom(v)
    releaseCom(t)
  }
}
function setSize(visual: Wrapped, width: number, height: number): void {
  hresult(method(visual, 30, api().proto.putV2, { x: width, y: height }), 'put_Size')
}
function setOffset(visual: Wrapped, x: number, y: number): void {
  hresult(method(visual, 15, api().proto.putV3, { x, y, z: 0 }), 'put_Offset')
}
function setClip(visual: Wrapped, clip: Wrapped): void {
  hresult(method(visual, 9, api().proto.putObj, clip.ptr), 'put_Clip')
}
function setVisible(visual: Wrapped, visible: boolean): void {
  hresult(method(visual, 13, api().proto.putBool, visible ? 1 : 0), 'put_IsVisible')
}
function setOpacity(visual: Wrapped, opacity: number): void {
  hresult(method(visual, 17, api().proto.putFloat, opacity), 'put_Opacity')
}

function applyClip(
  rc: Wrapped,
  width: number,
  height: number,
  radii: CornerRadii
): void {
  // RectangleClip is absolute, not inset: Right/Bottom must be the size.
  hresult(method(rc, 7, api().proto.putFloat, 0), 'put_Left')
  hresult(method(rc, 11, api().proto.putFloat, 0), 'put_Top')
  hresult(method(rc, 9, api().proto.putFloat, width), 'put_Right')
  hresult(method(rc, 1, api().proto.putFloat, height), 'put_Bottom')
  hresult(method(rc, 13, api().proto.putV2, { x: radii.topLeft, y: radii.topLeft }), 'put_TopLeftRadius')
  hresult(method(rc, 15, api().proto.putV2, { x: radii.topRight, y: radii.topRight }), 'put_TopRightRadius')
  hresult(method(rc, 5, api().proto.putV2, { x: radii.bottomRight, y: radii.bottomRight }), 'put_BottomRightRadius')
  hresult(method(rc, 3, api().proto.putV2, { x: radii.bottomLeft, y: radii.bottomLeft }), 'put_BottomLeftRadius')
}

// ───────────────────────────────────────────────────────────── the layer
/**
 * One compositor-owned overlay window that covers the panel and draws a
 * rounded, blurred copy of the desktop exactly where the blade is.
 */
export class GlassLayer {
  private compositor: Compositor | null = null
  private hwnd = 0
  private target: Wrapped | null = null
  private root: Wrapped | null = null
  private sprite: Wrapped | null = null
  private clip: Wrapped | null = null
  private rectClip: Wrapped | null = null
  private spriteVisual: Wrapped | null = null
  // Additional concentric layers used only when `style === 'liquid'` to form a
  // smooth GPU-composited optical meniscus (refracted bevel -> feathered transition -> crystal interior).
  private midSprite: Wrapped | null = null
  private midVisual: Wrapped | null = null
  private midClip: Wrapped | null = null
  private midRectClip: Wrapped | null = null
  private innerSprite: Wrapped | null = null
  private innerVisual: Wrapped | null = null
  private innerClip: Wrapped | null = null
  private innerRectClip: Wrapped | null = null
  private brush: Wrapped | null = null
  private bevelBrush: Wrapped | null = null
  private bevelW = 0
  private bevelH = 0
  private bevelScale = 0
  private spriteUsingBevel = false
  private style: GlassStyle = 'frosted'
  private rect: GlassRect | null = null
  private radii: CornerRadii = ZERO_RADII
  private sigma = 24
  private visible = false
  private panel: BrowserWindow | null = null
  private scale = 1
  private lastLayoutKey = ''
  private onVisibility: ((visible: boolean) => void) | null = null

  isReady(): boolean {
    return !!this.target && !!this.sprite
  }

  setVisibilityListener(cb: (visible: boolean) => void): void {
    this.onVisibility = cb
  }

  /** Create the overlay window and its visual tree (idempotent). */
  create(panel: BrowserWindow | null): boolean {
    if (this.hwnd) {
      if (panel) this.panel = panel
      return true
    }
    if (panel) this.panel = panel
    try {
      this.compositor = new Compositor()
      this.hwnd = this.createWindow()
      this.target = this.compositor.createDesktopWindowTarget(this.hwnd, true)
      this.root = this.compositor.createContainer()

      this.sprite = this.compositor.createSprite()
      this.spriteVisual = asVisual(this.sprite)
      this.clip = this.compositor.createRectangleClip()
      this.rectClip = queryInterface(this.clip, IID.IRectangleClip)

      this.midSprite = this.compositor.createSprite()
      this.midVisual = asVisual(this.midSprite)
      this.midClip = this.compositor.createRectangleClip()
      this.midRectClip = queryInterface(this.midClip, IID.IRectangleClip)
      setOpacity(this.midVisual, 0.56)
      setVisible(this.midVisual, false)

      this.innerSprite = this.compositor.createSprite()
      this.innerVisual = asVisual(this.innerSprite)
      this.innerClip = this.compositor.createRectangleClip()
      this.innerRectClip = queryInterface(this.innerClip, IID.IRectangleClip)
      setVisible(this.innerVisual, false)

      this.brush = this.buildPrimaryBrush(this.sigma)
      setSpriteBrush(this.sprite, this.brush)
      setSpriteBrush(this.midSprite, this.brush)
      setSpriteBrush(this.innerSprite, this.brush)
      this.spriteUsingBevel = false

      setClip(this.spriteVisual, this.clip)
      setClip(this.midVisual, this.midClip)
      setClip(this.innerVisual, this.innerClip)

      const children = childrenOf(this.root)
      try {
        insertAtTop(children, this.sprite)
        insertAtTop(children, this.midSprite)
        insertAtTop(children, this.innerSprite)
      } finally {
        releaseCom(children)
      }
      setRoot(this.target, this.root)
      this.layout()
      this.applyVisibility()
      return true
    } catch (err) {
      console.warn('[Glass] composition layer unavailable:', err)
      this.destroy()
      return false
    }
  }

  private buildPrimaryBrush(sigma: number): Wrapped {
    if (!this.compositor) throw new Error('compositor not initialized')
    if (this.style === 'liquid') {
      try {
        return this.compositor.createLiquidInteriorBrush(sigma)
      } catch (err) {
        console.warn('[Glass] Liquid interior effect unavailable, falling back to blur:', err)
      }
    }
    return this.compositor.createBlurBrush(sigma)
  }

  private ensureBevelBrush(width: number, height: number, scale: number, exact = false): void {
    if (this.style !== 'liquid' || !this.compositor || !this.sprite) return
    if (width < 48 || height < 36) return
    const dw = Math.abs(width - this.bevelW)
    const dh = Math.abs(height - this.bevelH)
    const ds = Math.abs(scale - this.bevelScale)
    const thresholdW = exact ? 4 : 28
    const thresholdH = exact ? 4 : 20
    if (this.bevelBrush && dw < thresholdW && dh < thresholdH && ds < 0.05) {
      if (!this.spriteUsingBevel) {
        setSpriteBrush(this.sprite, this.bevelBrush)
        this.spriteUsingBevel = true
      }
      return
    }
    try {
      const matrix = computeBevelTransform(width, height, scale)
      const next = this.compositor.createLiquidBevelBrush(matrix)
      setSpriteBrush(this.sprite, next)
      releaseCom(this.bevelBrush)
      this.bevelBrush = next
      this.bevelW = width
      this.bevelH = height
      this.bevelScale = scale
      this.spriteUsingBevel = true
    } catch (err) {
      console.warn('[Glass] Liquid bevel effect unavailable, using interior brush:', err)
      if (this.brush && this.spriteUsingBevel) {
        setSpriteBrush(this.sprite, this.brush)
        this.spriteUsingBevel = false
      }
    }
  }

  private createWindow(): number {
    const bounds = this.currentPanelPhysicalBounds()
    const exStyle =
      WS_EX_NOREDIRECTIONBITMAP | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_TOPMOST
    const hwnd = api().fn.CreateWindowExW(
      exStyle,
      'STATIC',
      '',
      WS_POPUP | WS_VISIBLE,
      bounds.x,
      bounds.y,
      bounds.width,
      bounds.height,
      0,
      0,
      0,
      null
    )
    if (!hwnd) throw new Error('CreateWindowExW failed')
    api().fn.ShowWindow(hwnd, SW_SHOWNOACTIVATE)
    return hwnd
  }

  private currentPanelPhysicalBounds(): { x: number; y: number; width: number; height: number } {
    const panel = this.panel && !this.panel.isDestroyed() ? this.panel : null
    if (!panel) return { x: 0, y: 0, width: 8, height: 8 }
    const b = panel.getBounds()
    this.scale = screen.getDisplayMatching(b).scaleFactor || 1
    if (typeof screen.dipToScreenRect === 'function') {
      const phys = screen.dipToScreenRect(panel, b)
      return {
        x: Math.round(phys.x),
        y: Math.round(phys.y),
        width: Math.max(8, Math.round(phys.width)),
        height: Math.max(8, Math.round(phys.height))
      }
    }
    return {
      x: Math.round(b.x * this.scale),
      y: Math.round(b.y * this.scale),
      width: Math.max(8, Math.round(b.width * this.scale)),
      height: Math.max(8, Math.round(b.height * this.scale))
    }
  }

  /** Keep the overlay exactly on top of the panel's client area without disturbing Z-order. */
  moveToPanel(): void {
    if (!this.hwnd) return
    const bounds = this.currentPanelPhysicalBounds()
    api().fn.SetWindowPos(
      this.hwnd,
      0,
      bounds.x,
      bounds.y,
      bounds.width,
      bounds.height,
      SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER
    )
    this.layout()
  }

  /** Put the glass directly under the panel window, never above it. */
  raise(isVisible: boolean): void {
    if (!this.hwnd) return
    const panelHwnd = this.panelHwnd()
    api().fn.SetWindowPos(
      this.hwnd,
      panelHwnd,
      0,
      0,
      0,
      0,
      SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_NOOWNERZORDER
    )
    this.setVisible(isVisible)
  }

  /**
   * Re-insert the glass under the panel without touching its visibility.
   *
   * Activating the panel (the hotkey recorder and the search field make the
   * window focusable for a moment) can leave the deactivated panel *below*
   * this topmost overlay, which then paints the blur on top of the cards: the
   * "everything went blurry until I show the desktop" report. One SetWindowPos
   * puts it back. Cheap enough to be called on every focus transition.
   */
  reassertOrder(): void {
    if (!this.hwnd || !this.visible) return
    const panelHwnd = this.panelHwnd()
    if (!panelHwnd) return
    api().fn.SetWindowPos(
      this.hwnd,
      panelHwnd,
      0,
      0,
      0,
      0,
      SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_NOOWNERZORDER
    )
  }

  private panelHwnd(): number {
    const panel = this.panel
    if (!panel || panel.isDestroyed()) return 0
    const buf = panel.getNativeWindowHandle()
    return Number(process.arch === 'x64' ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0)))
  }

  setRect(rect: GlassRect | null): void {
    this.rect = rect
    this.layout()
  }

  setRadii(radii: CornerRadii): void {
    this.radii = radii
    this.layout()
  }

  /** Update rect and corner radii atomically in a single compositor layout pass. */
  setShape(rect: GlassRect | null, radii: CornerRadii): void {
    this.rect = rect
    this.radii = radii
    this.layout()
  }

  /** Switch between classic frosted glass and optical Liquid Glass. */
  setStyle(style: GlassStyle, sigma?: number): void {
    const nextStyle: GlassStyle = style === 'liquid' ? 'liquid' : 'frosted'
    const nextSigma = sigma !== undefined ? Math.max(0, sigma) : this.sigma
    const styleChanged = nextStyle !== this.style
    const sigmaChanged = Math.abs(nextSigma - this.sigma) >= 0.35
    this.style = nextStyle
    this.sigma = nextSigma
    if (!this.compositor) return
    if (!styleChanged && !sigmaChanged) return
    try {
      const nextBrush = this.buildPrimaryBrush(nextSigma)
      if (this.midSprite) setSpriteBrush(this.midSprite, nextBrush)
      if (this.innerSprite) setSpriteBrush(this.innerSprite, nextBrush)
      if (this.style !== 'liquid' && this.sprite) {
        setSpriteBrush(this.sprite, nextBrush)
        this.spriteUsingBevel = false
      } else if (this.style === 'liquid' && this.sprite && !this.spriteUsingBevel) {
        setSpriteBrush(this.sprite, nextBrush)
      }
      releaseCom(this.brush)
      this.brush = nextBrush
    } catch (err) {
      console.warn('[Glass] failed to switch glass style:', err)
    }
    if (this.style !== 'liquid') {
      releaseCom(this.bevelBrush)
      this.bevelBrush = null
      this.bevelW = 0
      this.bevelH = 0
      this.bevelScale = 0
      this.spriteUsingBevel = false
    }
    this.lastLayoutKey = ''
    this.layout()
  }

  /** Blur strength, in logical pixels (the effect graph ignores DPI). */
  setBlur(sigma: number): void {
    const next = Math.max(0, sigma)
    if (Math.abs(next - this.sigma) < 0.35 || !this.compositor) {
      this.sigma = next
      return
    }
    this.sigma = next
    try {
      const brush = this.buildPrimaryBrush(next)
      if (this.midSprite) setSpriteBrush(this.midSprite, brush)
      if (this.innerSprite) setSpriteBrush(this.innerSprite, brush)
      if (this.sprite && (this.style !== 'liquid' || !this.spriteUsingBevel)) {
        setSpriteBrush(this.sprite, brush)
      }
      releaseCom(this.brush)
      this.brush = brush
    } catch (err) {
      console.warn('[Glass] failed to change blur strength:', err)
    }
  }

  /** Snap the Liquid Glass bevel transform to the exact settled panel size after open/resize. */
  syncSettledBevel(): void {
    if (this.style !== 'liquid' || !this.rect) return
    const s = this.scale || 1
    const width = Math.max(2, Math.round(this.rect.width * s))
    const height = Math.max(2, Math.round(this.rect.height * s))
    this.ensureBevelBrush(width, height, s, true)
  }

  private layout(): void {
    if (!this.spriteVisual || !this.rectClip) return
    const rect = this.rect
    if (!rect || rect.width < 2 || rect.height < 2) {
      if (this.lastLayoutKey !== 'hidden') {
        this.lastLayoutKey = 'hidden'
        setVisible(this.spriteVisual, false)
        if (this.midVisual) setVisible(this.midVisual, false)
        if (this.innerVisual) setVisible(this.innerVisual, false)
      }
      return
    }
    const s = this.scale || 1
    const left = Math.round(rect.left * s)
    const top = Math.round(rect.top * s)
    const width = Math.max(2, Math.round(rect.width * s))
    const height = Math.max(2, Math.round(rect.height * s))
    const r: CornerRadii = {
      topLeft: Math.round(this.radii.topLeft * s),
      topRight: Math.round(this.radii.topRight * s),
      bottomRight: Math.round(this.radii.bottomRight * s),
      bottomLeft: Math.round(this.radii.bottomLeft * s)
    }
    const key = `${this.style}|${left},${top},${width},${height}|${r.topLeft},${r.topRight},${r.bottomRight},${r.bottomLeft}|${this.visible ? 1 : 0}`
    if (key === this.lastLayoutKey) return
    this.lastLayoutKey = key

    setOffset(this.spriteVisual, left, top)
    setSize(this.spriteVisual, width, height)
    applyClip(this.rectClip, width, height, r)
    setVisible(this.spriteVisual, this.visible)

    if (
      this.style === 'liquid' &&
      this.midVisual &&
      this.midRectClip &&
      this.innerVisual &&
      this.innerRectClip
    ) {
      // Sides flush against the screen edge have both corners square (radius 0)
      // while the opposite corners are rounded. Only inset exposed glass edges.
      const flushTop = r.topLeft === 0 && r.topRight === 0 && (r.bottomLeft > 0 || r.bottomRight > 0)
      const flushBottom = r.bottomLeft === 0 && r.bottomRight === 0 && (r.topLeft > 0 || r.topRight > 0)
      const flushLeft = r.topLeft === 0 && r.bottomLeft === 0 && (r.topRight > 0 || r.bottomRight > 0)
      const flushRight = r.topRight === 0 && r.bottomRight === 0 && (r.topLeft > 0 || r.bottomLeft > 0)

      const midPx = Math.max(2, Math.round(4 * s))
      const inPx = Math.max(4, Math.round(9 * s))
      const iL = flushLeft ? 0 : inPx
      const iR = flushRight ? 0 : inPx
      const iT = flushTop ? 0 : inPx
      const iB = flushBottom ? 0 : inPx
      const innerW = width - iL - iR
      const innerH = height - iT - iB

      if (innerW >= 24 && innerH >= 24) {
        this.ensureBevelBrush(width, height, s, false)
        const mL = flushLeft ? 0 : midPx
        const mR = flushRight ? 0 : midPx
        const mT = flushTop ? 0 : midPx
        const mB = flushBottom ? 0 : midPx
        const midW = width - mL - mR
        const midH = height - mT - mB
        const midRadii: CornerRadii = {
          topLeft: Math.max(0, r.topLeft - midPx),
          topRight: Math.max(0, r.topRight - midPx),
          bottomRight: Math.max(0, r.bottomRight - midPx),
          bottomLeft: Math.max(0, r.bottomLeft - midPx)
        }
        const innerRadii: CornerRadii = {
          topLeft: Math.max(0, r.topLeft - inPx),
          topRight: Math.max(0, r.topRight - inPx),
          bottomRight: Math.max(0, r.bottomRight - inPx),
          bottomLeft: Math.max(0, r.bottomLeft - inPx)
        }
        setOffset(this.midVisual, left + mL, top + mT)
        setSize(this.midVisual, midW, midH)
        applyClip(this.midRectClip, midW, midH, midRadii)
        setVisible(this.midVisual, this.visible)

        setOffset(this.innerVisual, left + iL, top + iT)
        setSize(this.innerVisual, innerW, innerH)
        applyClip(this.innerRectClip, innerW, innerH, innerRadii)
        setVisible(this.innerVisual, this.visible)
      } else {
        setVisible(this.midVisual, false)
        setVisible(this.innerVisual, false)
      }
    } else {
      if (this.midVisual) setVisible(this.midVisual, false)
      if (this.innerVisual) setVisible(this.innerVisual, false)
      if (this.sprite && this.brush && this.spriteUsingBevel) {
        setSpriteBrush(this.sprite, this.brush)
        this.spriteUsingBevel = false
      }
    }
  }

  setVisible(next: boolean): void {
    if (this.visible === next) {
      this.applyVisibility()
      return
    }
    this.visible = next
    this.lastLayoutKey = ''
    this.applyVisibility()
    this.onVisibility?.(next)
  }

  private applyVisibility(): void {
    const hasShape = !!this.rect && this.rect.width >= 2 && this.rect.height >= 2
    if (this.visible && hasShape) {
      this.layout()
    } else {
      if (this.spriteVisual) setVisible(this.spriteVisual, false)
      if (this.midVisual) setVisible(this.midVisual, false)
      if (this.innerVisual) setVisible(this.innerVisual, false)
    }
    if (!this.hwnd) return
    api().fn.ShowWindow(this.hwnd, this.visible ? SW_SHOWNOACTIVATE : 0)
  }

  isVisible(): boolean {
    return this.visible && this.isReady()
  }

  destroy(): void {
    this.visible = false
    this.rect = null
    this.lastLayoutKey = ''
    this.bevelW = 0
    this.bevelH = 0
    this.bevelScale = 0
    this.spriteUsingBevel = false
    releaseCom(this.bevelBrush)
    releaseCom(this.brush)
    releaseCom(this.innerRectClip)
    releaseCom(this.innerClip)
    releaseCom(this.innerVisual)
    releaseCom(this.innerSprite)
    releaseCom(this.midRectClip)
    releaseCom(this.midClip)
    releaseCom(this.midVisual)
    releaseCom(this.midSprite)
    releaseCom(this.rectClip)
    releaseCom(this.clip)
    releaseCom(this.spriteVisual)
    releaseCom(this.sprite)
    releaseCom(this.root)
    releaseCom(this.target)
    this.compositor?.dispose()
    this.target = null
    this.root = null
    this.sprite = null
    this.spriteVisual = null
    this.clip = null
    this.rectClip = null
    this.midSprite = null
    this.midVisual = null
    this.midClip = null
    this.midRectClip = null
    this.innerSprite = null
    this.innerVisual = null
    this.innerClip = null
    this.innerRectClip = null
    this.brush = null
    this.bevelBrush = null
    this.compositor = null
    if (this.hwnd) {
      api().fn.DestroyWindow(this.hwnd)
      this.hwnd = 0
    }
  }
}


