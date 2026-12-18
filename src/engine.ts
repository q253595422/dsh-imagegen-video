/**
 * Upstream proxy engine: forwards a generate request to the configured
 * OpenAI-compatible image endpoint (/images/generations for text-to-image,
 * /images/edits for image-to-image) and normalizes the response to base64
 * images so the browser never fetches the upstream itself.
 *
 * Framework-free (no cordis imports) so the route layer and tests can drive
 * it directly.
 */

import { isChatCompletionsUrl, qwenDrawBaseUrl, resolveChannelProtocol, type ChannelProtocolPreference, type GeneratedImage, type GenerateRequest, type GenerateResult } from './protocol.ts'
import { detectImageMime } from './image-format.ts'
import { clampGifFrameCount, clampGifFrameDurationMs, modelFamily, promptCharLimit, supportsGifOutput } from './model-catalog.ts'
import { bodyByteLength, excerptOf, networkErrorFields, readResponseExcerpt, readResponseText, recordDiagnostic, type DiagnosticPhase } from './diagnostics-store.ts'
import { recordSignal } from './signal-store.ts'
import { googleNativeUrl } from './prompt-enhancer.ts'
import { imagineArtData, uploadImagineArtImage } from './imagineart.ts'
import { diagnoseNonJsonBody } from './upstream-diagnosis.ts'

/** The upstream credentials the panel's settings card configures. */
export interface UpstreamConfig {
  /** Base URL of the OpenAI-compatible endpoint, e.g. https://api.openai.com/v1 */
  apiUrl: string
  /** Bearer API key. */
  apiKey: string
  /** Use apiUrl verbatim as the generation endpoint instead of appending /images/*. */
  apiUrlFull?: boolean
  /** Request protocol; auto infers chat-completions from an exact chat URL. */
  protocol?: ChannelProtocolPreference
  /**
   * Preset id the channel was created from, when known. A preset can carry a
   * documented wire quirk that is not inferable from the model id alone (the
   * CloseAI gateway accepts ratio strings in `size`, official OpenAI does not).
   */
  preset?: string
  /** Use the selected adapter's reference ceiling; false pins 5 images. */
  autoReferenceLimit?: boolean
  /** Channel display name, recorded in diagnostics so a failure maps to a settings row. */
  channelName?: string
  /** Seedream 水印开关：缺省为开启，仅在 false 且上游支持时发送 watermark=false (#56)。 */
  watermark?: boolean
}

/** A generation failure with a user-presentable message. */
export class ImageGenError extends Error {
  /** Stable wire code. */
  readonly code: string

  constructor(message: string, code = 'generate-failed') {
    super(message)
    this.name = 'ImageGenError'
    this.code = code
  }
}

/** Total budget for the upstream generation call (image models are slow). */
const UPSTREAM_TIMEOUT_MS = 240_000

/** Total budget for downloading one result image URL, including retries. */
const IMAGE_FETCH_TIMEOUT_MS = 180_000

/** Budget for one attempt; a stalled CDN connection resumes with Range. */
const IMAGE_FETCH_ATTEMPT_TIMEOUT_MS = 45_000

/** A flaky result CDN may need several resumed attempts to finish. */
const IMAGE_FETCH_MAX_ATTEMPTS = 6

/** Pause before re-requesting a result URL. */
const IMAGE_FETCH_RETRY_DELAY_MS = 500

/** Cap on the reference image payload (edit mode), in bytes. */
const MAX_EDIT_IMAGE_BYTES = 10 * 1024 * 1024

/** Sizes dall-e-3 accepts; anything else falls back to its square default. */
const DALLE3_SIZES = new Set(['1024x1024', '1792x1024', '1024x1792'])

/** The wire model id for a request: `upstream` (host-filled alias mapping)
 *  wins, then the alias, then the family default. */
function wireModel(request: GenerateRequest): string {
  const upstream = request.upstream?.trim()
  if (upstream !== undefined && upstream !== '') return upstream
  const alias = request.model.trim()
  return alias === '' ? 'gpt-image-2' : alias
}

/** Whether the model is an xAI Grok Imagine model (grok-imagine-image,
 *  grok-imagine-image-2.0, …). Grok Imagine speaks JSON on both endpoints
 *  and exposes its own aspect-ratio / response-format knobs instead of the
 *  OpenAI size/quality/detail passthrough. */
function isGrokImagine(model: string): boolean {
  return modelFamily(model) === 'grok'
}

/** Whether the model belongs to the Google Nano Banana family (nanobanana2 /
 *  nanobanana2-lite / nanobanana-pro, plus the official Gemini image IDs the
 *  gateways expose). OpenAI-compatible gateways serve these with their own
 *  aspect_ratio / image_size vocabulary instead of the OpenAI size/quality
 *  passthrough. */
function isNanoBanana(model: string): boolean {
  return modelFamily(model) === 'nanobanana'
}

/** Whether the model belongs to the ByteDance Seedream family (seedream-5.0-pro,
 *  seedream-5.0, seedream-4.x, doubao-seedream-…). OpenAI-compatible gateways
 *  serve Seedream through a unified generate-and-edit architecture:
 *  generation AND editing both go to /images/generations and reference images
 *  are a JSON URL / data-URL array. */
function isSeedream(model: string): boolean {
  return modelFamily(model) === 'seedream'
}

/** Whether the model belongs to the Agnes AI image family (agnes-image-2.5-flash,
 *  agnes-image-2.1-flash, agnes-image-2.0-flash). Agnes has no /images/edits
 *  endpoint: generation AND editing both go to /images/generations, references
 *  travel as a JSON `extra_body.image` URL/data-URI array, the size is a tier
 *  (`1K` / `2K` / `3K` / `4K`) paired with `ratio`, and the OpenAI `quality`
 *  field is rejected outright ("quality is not supported by text image queue"). */
function isAgnes(model: string): boolean {
  return modelFamily(model) === 'agnes'
}

/** Agnes size tiers, keyed by the panel's clarity vocabulary. */
const AGNES_TIERS: Readonly<Record<string, string>> = {
  '1k': '1K',
  '2k': '2K',
  '3k': '3K',
  '4k': '4K',
}

/** Aspect ratios the Agnes image API documents. */
const AGNES_RATIOS = new Set(['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9'])

/** Whether the model is an ImagineArt image model (`imagineart-2.0`, …).
 *  ImagineArt speaks its own async contract (submit `POST /image/generate`,
 *  poll `GET /generations/{id}/status`), not the OpenAI Images API, and
 *  rejects any input field the model does not declare. */
function isImagineArtImage(model: string): boolean {
  return modelFamily(model) === 'imagineart'
}

/** Aspect ratios ImagineArt 2.0 documents; the 1.5 line drops 21:9 / 4:5 / 5:4. */
const IMAGINEART_RATIOS = new Set(['1:1', '9:16', '16:9', '4:3', '3:4', '2:3', '3:2', '21:9', '4:5', '5:4'])
const IMAGINEART_15_RATIOS = new Set(['1:1', '9:16', '16:9', '4:3', '3:4', '2:3', '3:2', '1:3', '3:1'])

/** Reference ceiling of `imagineart-2.0-edit`. */
const IMAGINEART_MAX_REFERENCES = 3

/** Whether the model uses the official Zhipu image-generation contract. */
function isZhipuImage(model: string): boolean {
  return modelFamily(model) === 'zhipu'
}

/** Whether the model is Alibaba Qwen-Image, which speaks the DashScope native
 *  multimodal-generation contract (NOT OpenAI-compatible): a chat-style
 *  messages body, `宽*高` pixel sizes, and image URLs in the reply content. */
function isQwenImage(model: string): boolean {
  return modelFamily(model) === 'qwen'
}

/** ModelScope's OpenAI-compatible image inference API always queues tasks. */
function isModelScopeInference(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'api-inference.modelscope.cn'
  } catch {
    return false
  }
}

/**
 * The CloseAI-backed image gateway documented as `api.closeai.hk`.
 *
 * Its `size` field accepts an aspect ratio (`16:9`, `4:3`, `21:9`) in
 * addition to WIDTHxHEIGHT. Official OpenAI endpoints only take their three
 * pixel sizes, so the exact-ratio form is scoped to this gateway (or a
 * channel created from its preset) instead of changing every gpt-image call.
 */
function isCloseAiImageGateway(upstream: UpstreamConfig): boolean {
  if (upstream.preset === 'yeahzi-closeai') return true
  try {
    return new URL(upstream.apiUrl).hostname.toLowerCase() === 'api.closeai.hk'
  } catch {
    return false
  }
}

/** Normalize ModelScope's documented service-origin URL to its OpenAI API root. */
function normalizeModelScopeBaseUrl(baseUrl: string, apiUrlFull: boolean): string {
  if (apiUrlFull || !isModelScopeInference(baseUrl)) return baseUrl
  try {
    const url = new URL(baseUrl)
    if (url.pathname === '' || url.pathname === '/') url.pathname = '/v1'
    return url.toString().replace(/\/$/, '')
  } catch {
    return baseUrl
  }
}

/** Recover the versioned API base when a channel stores the exact generation URL. */
function modelScopeTaskBaseUrl(baseUrl: string, apiUrlFull: boolean): string {
  if (!apiUrlFull) return baseUrl
  try {
    const url = new URL(baseUrl)
    url.pathname = url.pathname.replace(/\/images\/(?:generations|edits)\/?$/i, '')
    url.search = ''
    url.hash = ''
    return url.toString().replace(/\/$/, '')
  } catch {
    return baseUrl
  }
}

/** Whether the model is MiniMax image-01, which speaks MiniMax's native
 *  `/image_generation` contract (NOT OpenAI-compatible): `aspect_ratio`,
 *  `subject_reference` for image-to-image, `data.image_base64[]` results, and
 *  errors reported as HTTP 200 + non-zero `base_resp.status_code`. */
function isMiniMaxImage(model: string): boolean {
  return modelFamily(model) === 'minimax'
}

/** Aspect ratios MiniMax image-01 documents (the panel vocabulary is a superset). */
const MINIMAX_RATIOS = new Set(['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9'])

/** MiniMax caps one request at 9 images. */
const MINIMAX_MAX_N = 9

/** MiniMax image-01 rejects prompts of 1500+ characters; the exact number
 *  lives in model-catalog.ts so the panel counter and this guard agree. */

function isGlmImage(model: string): boolean {
  return /^glm-image(?:-|$)/i.test(model.trim())
}

/** Whether this is the official Volcengine Ark model naming convention. */
function isVolcSeedream(model: string): boolean {
  return /^doubao-seedream(?:-|$)/i.test(model.trim())
}

/** Whether the channel points at an official ByteDance image host (Volcengine
 *  Ark or BytePlus). Only these document Seedream's `watermark` field, so the
 *  opt-out stays off third-party relays, which may reject unknown body fields
 *  with a 400. */
function isByteDanceImageHost(apiUrl: string): boolean {
  try {
    const host = new URL(apiUrl).hostname.toLowerCase()
    return host.endsWith('volces.com') || host.endsWith('byteplus.com') || host.endsWith('bytepluses.com')
  } catch {
    return false
  }
}

/** Whether Seedream's watermark switch may travel to this upstream: the
 *  official model id (`doubao-seedream-…`) or any model on an official
 *  ByteDance host. Model-name matching alone would miss the bundled Ark preset
 *  (`seedream-5.0-pro`) and inference-endpoint aliases (#56). */
function supportsSeedreamWatermark(model: string, upstream: UpstreamConfig): boolean {
  return isVolcSeedream(model) || isByteDanceImageHost(upstream.apiUrl)
}

/**
 * Volcengine's own `size` grammar: `size` is EITHER a tier (`1K`/`2K`/`4K`) OR
 * an explicit `<width>x<height>`, never both, and the pixel form has a
 * per-model budget. Ark has no aspect-ratio parameter at all, so a tier alone
 * throws the panel's ratio away — a 16:9 request rendered as 1:1. The pixel
 * form is the only way to honour what the user picked.
 */
interface ArkSizeBudget {
  /** Lowest total pixel count the model accepts. */
  min: number
  /** Highest total pixel count the model accepts. */
  max: number
}

/** Documented per-model pixel budgets (width × height), keyed by id prefix. */
const ARK_SIZE_BUDGETS: ReadonlyArray<{ test: RegExp; budget: ArkSizeBudget }> = [
  // 5.0 pro / flash: total pixels [1280x720, 2048x2048x1.1025].
  { test: /^doubao-seedream-5-(?:0|1)-(?:pro|flash)/i, budget: { min: 921_600, max: 4_624_220 } },
  // 5.0 lite: [2560x1440, 4096x4096].
  { test: /^doubao-seedream-5-(?:0|1)-lite/i, budget: { min: 3_686_400, max: 16_777_216 } },
  // 4.5: [2560x1440, 4096x4096].
  { test: /^doubao-seedream-4-5/i, budget: { min: 3_686_400, max: 16_777_216 } },
  // 4.0: [1280x720, 4096x4096].
  { test: /^doubao-seedream-4-0/i, budget: { min: 921_600, max: 16_777_216 } },
  // 3.0 t2i: [512x512, 2048x2048] and pixel sizes only.
  { test: /^doubao-seedream-3-0/i, budget: { min: 262_144, max: 4_194_304 } },
]

/** Total pixels the panel's clarity tier aims for before the budget clamps it. */
const ARK_TIER_PIXELS: Readonly<Record<string, number>> = {
  '1k': 1_048_576,
  '2k': 4_194_304,
  '4k': 16_777_216,
}

/** Width/height for a ratio, rounded to even numbers and inside `budget`. */
function arkPixelSize(ratio: string, quality: string, budget: ArkSizeBudget): string {
  const [w, h] = ratio.split(':').map(part => Number.parseFloat(part))
  const aspect = Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? w / h : 1
  const target = Math.min(budget.max, Math.max(budget.min, ARK_TIER_PIXELS[quality] ?? ARK_TIER_PIXELS['2k']!))
  // Solve width × height = target with width / height = aspect, then make both
  // even. Rounding to even can push the product a few pixels OVER the ceiling
  // (4K at 16:9 lands on 16779264 > 4096²), and Ark rejects that outright, so
  // the rounded value is a starting point: scan nearby even heights and keep
  // the closest ratio whose pixel count is genuinely inside the budget.
  const idealHeight = Math.sqrt(target / aspect)
  let best: { width: number; height: number; drift: number } | undefined
  for (let delta = -48; delta <= 48; delta += 2) {
    const height = Math.max(2, Math.round(idealHeight / 2) * 2 + delta)
    const width = Math.max(2, Math.round((height * aspect) / 2) * 2)
    const pixels = width * height
    if (pixels < budget.min || pixels > budget.max) continue
    const drift = Math.abs(Math.log((width / height) / aspect))
    if (best === undefined || drift < best.drift) best = { width, height, drift }
  }
  if (best !== undefined) return `${best.width}x${best.height}`
  // No even pair near the ideal fits (only possible for a very narrow budget):
  // scale the rounded solution down into range rather than emitting an
  // out-of-budget size. Both dimensions stay even and the ratio is preserved
  // to within one pixel.
  let height = Math.max(2, Math.round(idealHeight / 2) * 2)
  let width = Math.max(2, Math.round((height * aspect) / 2) * 2)
  const scale = Math.sqrt(target / (width * height))
  height = Math.max(2, Math.floor((height * scale) / 2) * 2)
  width = Math.max(2, Math.floor((width * scale) / 2) * 2)
  return `${width}x${height}`
}

/**
 * The `size` an official Ark Seedream model should receive.
 *
 * `auto` has no ratio to honour, so it falls back to the tier string (the
 * documented "let the model choose" form). A known ratio becomes an explicit
 * pixel size inside that model's budget; an unrecognised ratio keeps the
 * tier mapping so a new id cannot start failing on a bad string.
 *
 * The tier lists are NOT interchangeable: 5.0 pro/flash ship 1K/1.5K/2K only,
 * while lite and 4.5 start at 2K. Sending `1K` to a lite model is a 400, so the
 * panel's finest tier is snapped UP to the cheapest tier the model documents.
 */
function arkSeedreamSize(model: string, quality: string, ratio: string): string {
  const id = model.trim()
  const budget = ARK_SIZE_BUDGETS.find(row => row.test.test(id))?.budget
  const known = ratio !== '' && ratio !== 'auto' && /^\d+:\d+$/.test(ratio)
  if (budget !== undefined && known) return arkPixelSize(ratio, quality, budget)
  if (/^doubao-seedream-5-(?:0|1)-(?:pro|flash)/i.test(id)) {
    return quality === '1k' ? '1K' : '2K'
  }
  // 5.0 lite and 4.5 document 2K and up only (lite adds 3K).
  if (/^doubao-seedream-(?:5-(?:0|1)-lite|4-5)/i.test(id)) {
    return quality === '4k' ? '4K' : '2K'
  }
  // 3.0 t2i documents pixel values only, so give it a square default.
  if (/^doubao-seedream-3-0/i.test(id)) {
    return quality === '4k' ? '2048x2048' : '1024x1024'
  }
  return quality === '1k' ? '1K' : quality === '4k' ? '4K' : '2K'
}

/** Kept for the gateway (non-Ark) Seedream path: tier vocabulary only. */
function seedreamSize(quality: string): string {
  // Seedream 5.0 Pro currently caps at 2K; keep 4K requests valid by
  // degrading them to the highest supported tier instead of sending 4K.
  if (quality === '1k') return '1K'
  return '2K'
}

/** The panel's aspect ratios mapped to Qwen-Image's `宽*高` pixel sizes.
 *  The classic series (qwen-image / -plus / -max) documents this fixed list;
 *  2.0 / 3.0-series models accept any size within their pixel budget and
 *  recommend the larger set. */
const QWEN_SIZE_CLASSIC: Readonly<Record<string, string>> = {
  '16:9': '1664*928',
  '21:9': '1664*928',
  '4:3': '1472*1104',
  '3:2': '1472*1104',
  '1:1': '1328*1328',
  '3:4': '1104*1472',
  '2:3': '1104*1472',
  '9:16': '928*1664',
}

const QWEN_SIZE_HD: Readonly<Record<string, string>> = {
  '16:9': '2688*1536',
  '21:9': '2688*1536',
  '4:3': '2368*1728',
  '3:2': '2368*1728',
  '1:1': '2048*2048',
  '3:4': '1728*2368',
  '2:3': '1728*2368',
  '9:16': '1536*2688',
}

/** Versioned ids (qwen-image-2.0 / -3.0-pro / …) take the large size set. */
function isVersionedQwenImage(model: string): boolean {
  return /^qwen-image-\d+\.\d/i.test(model.trim())
}

function qwenSize(model: string, ratio: string): string | undefined {
  if (ratio === '' || ratio === 'auto') return undefined
  return (isVersionedQwenImage(model) ? QWEN_SIZE_HD : QWEN_SIZE_CLASSIC)[ratio]
}

/** The panel's aspect ratios mapped to the closest OpenAI pixel size
 *  (gpt-image-2 / generic OpenAI-compatible endpoints). */
const OPENAI_SIZE_BY_RATIO: Readonly<Record<string, string>> = {
  '1:1': '1024x1024',
  '3:4': '1024x1536',
  '4:3': '1536x1024',
  '9:16': '1024x1792',
  '2:3': '1024x1536',
  '3:2': '1536x1024',
  '16:9': '1792x1024',
  '21:9': '1792x1024',
}

/** The panel's aspect ratios mapped to a FRAME size for GIF output.
 *  Every frame shares one image's pixel budget, so the 1024/1536 tiers above
 *  would leave each frame too small to read once 9+ frames are packed in.
 *  These are the documented working shape (512x512 for 9 frames) scaled by
 *  ratio; every edge stays a multiple of 16, which the API requires. */
const GIF_SIZE_BY_RATIO: Readonly<Record<string, string>> = {
  '1:1': '512x512',
  '3:4': '480x640',
  '4:3': '640x480',
  '9:16': '432x768',
  '2:3': '480x720',
  '3:2': '720x480',
  '16:9': '768x432',
  '21:9': '672x288',
}

/** Panel ratios that need renaming for a model's vocabulary. Grok documents
 *  20:9 as its ultra-wide ratio, so the panel's 21:9 label is sent as 20:9. */
const GROK_ASPECT_ALIASES: Readonly<Record<string, string>> = {
  '21:9': '20:9',
}

/**
 * One request-scoped timeout that is cleared as soon as its fetch settles.
 * AbortSignal.timeout() cannot be disposed early; using it inside a long-lived
 * task queue leaves an otherwise idle Node process holding every timeout.
 */
function requestSignal(source: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const abortFromSource = () => { controller.abort(source?.reason) }
  if (source?.aborted === true) abortFromSource()
  else source?.addEventListener('abort', abortFromSource, { once: true })
  const timeout = setTimeout(() => { controller.abort(new DOMException('The operation timed out.', 'TimeoutError')) }, timeoutMs)
  timeout.unref()
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timeout)
      source?.removeEventListener('abort', abortFromSource)
    },
  }
}

/** Whether an error was produced by a requestSignal budget timeout. These can
 * surface from the fetch call itself or from reading the response body, so the
 * budget must stay armed until the body has been consumed. */
function isBudgetTimeout(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === 'TimeoutError'
}

/** Content-type extension hints for URL-fetched images. */function mimeOfExtension(path: string): string | undefined {
  const match = /\.([a-z0-9]+)$/i.exec(path)
  if (match === null) return undefined
  switch (match[1]!.toLowerCase()) {
    case 'png': return 'image/png'
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'webp': return 'image/webp'
    case 'gif': return 'image/gif'
    default: return undefined
  }
}

/** Parse `data:<mime>;base64,<payload>` into its parts; undefined when malformed. */
function parseDataUrl(dataUrl: string): { mime: string; base64: string } | undefined {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl.trim())
  if (match === null || match[3] === undefined) return undefined
  if (match[2] === undefined) {
    // Plain (non-base64) data URLs are not supported for reference images.
    return undefined
  }
  return { mime: match[1] ?? 'application/octet-stream', base64: match[3] }
}

/** Strip a data: prefix from an upstream b64 payload if a gateway added one. */
function bareBase64(value: string): string {
  const parsed = parseDataUrl(value)
  return parsed !== undefined && parsed.base64 !== undefined ? parsed.base64 : value
}

/** Whether a result URL carries cloud-storage signing credentials. */
function isPresignedUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  const params = new Set(Array.from(url.searchParams.keys(), key => key.toLowerCase()))
  if (params.has('x-goog-signature') || params.has('x-goog-credential')) return true
  if (params.has('x-amz-signature') || params.has('x-amz-credential')) return true
  return params.has('signature') && (
    params.has('expires') || params.has('googleaccessid') || params.has('awsaccesskeyid')
  )
}

/** Resolve the request URL for a channel: base URL + path, or the exact URL. */
function endpointUrl(upstream: UpstreamConfig, baseUrl: string, path: string): string {
  return upstream.apiUrlFull === true ? baseUrl : `${baseUrl}${path}`
}

/**
 * Whether a result URL lives on the same origin as the configured API base.
 * The upstream Bearer key is only ever forwarded to this origin: a provider
 * (or a compromised relay) that hands back an image URL on a foreign host
 * must not be able to harvest the key through that download.
 */
function isSameOriginAsApi(value: string, apiUrl: string): boolean {
  try {
    return new URL(value).origin === new URL(apiUrl).origin
  } catch {
    return false
  }
}

/** Clamp the requested image count into the API-accepted range. */
function clampCount(n: number): number {
  if (!Number.isFinite(n)) return 1
  return Math.min(4, Math.max(1, Math.round(n)))
}

/**
 * Refuse a GIF request the upstream cannot serve, before any network call.
 *
 * Called from generateImage() ahead of the protocol dispatch, NOT from
 * effectiveParams(): the chat-completions and native-family branches return
 * before that point, so a gate placed there would let those requests through.
 *
 * Two hard limits: only gpt-image-2.6 takes `output_format: 'gif'`, and the
 * upstream guide states /images/edits does not produce GIF — an edit request
 * carrying the parameter would either be ignored or rejected, and either way
 * the user paid for a still they did not ask for. Saying so up front is the
 * only honest answer.
 */
function assertGifRequestSupported(request: GenerateRequest, model: string): void {
  if (request.outputFormat !== 'gif') return
  if (!supportsGifOutput(model)) {
    throw new ImageGenError('该模型不支持 GIF 动图，请切换到 gpt-image-2.6', 'gif-unsupported')
  }
  if (request.mode === 'edit') {
    throw new ImageGenError('GIF 动图只支持文字生成，参考图不参与动图请求', 'gif-edit-unsupported')
  }
}

/** Pick the effective per-model request parameters. Never includes `n`: the
 *  batch parameter is rejected by Responses-API-based gateways (tools[0].n),
 *  so the count is satisfied by parallel single-image requests instead. */
function effectiveParams(request: GenerateRequest, upstream: UpstreamConfig): {
  model: string
  size?: string
  quality?: string
  detail?: string
  aspect_ratio?: string
  image_size?: string
  resolution?: string
  ratio?: string
  response_format?: string
  watermark?: boolean
  output_format?: string
  frame_count?: number
  frame_duration_ms?: number
} {
  const model = wireModel(request)
  // Animated GIF: only gpt-image-2.6 answers this, and only in generation
  // mode. The frame knobs travel next to the ordinary OpenAI fields, and the
  // per-frame size comes from GIF_SIZE_BY_RATIO because every frame shares one
  // image's pixel budget.
  if (request.outputFormat === 'gif') {
    return {
      model,
      ...request.size !== '' && request.size !== 'auto' && GIF_SIZE_BY_RATIO[request.size] !== undefined
        ? { size: GIF_SIZE_BY_RATIO[request.size] }
        : {},
      ...request.quality === '1k' ? { quality: 'low' } : {},
      ...request.quality === '2k' ? { quality: 'medium' } : {},
      ...request.quality === '4k' ? { quality: 'high' } : {},
      output_format: 'gif',
      frame_count: clampGifFrameCount(request.frameCount),
      frame_duration_ms: clampGifFrameDurationMs(request.frameDurationMs),
    }
  }
  // dall-e-3 has no quality/detail knobs and only produces one image.
  if (model === 'dall-e-3') {
    const pixel = OPENAI_SIZE_BY_RATIO[request.size]
    const size = (pixel !== undefined && DALLE3_SIZES.has(pixel)) ? pixel : '1024x1024'
    return { model, size }
  }
  // Grok Imagine: the panel's aspect ratios are sent as-is (21:9 aliased to
  // the documented 20:9), the clarity tiers become the resolution parameter
  // (the API documents 1k / 2k only, so 4k falls back to 2k), and base64
  // output keeps the temporary signed result URLs from expiring before the
  // host downloads them.
  if (isGrokImagine(model)) {
    return {
      model,
      ...request.size !== '' && request.size !== 'auto'
        ? { aspect_ratio: GROK_ASPECT_ALIASES[request.size] ?? request.size }
        : {},
      ...request.quality !== '' && request.quality !== 'auto'
        ? { resolution: request.quality === '4k' ? '2k' : request.quality }
        : {},
      response_format: 'b64_json',
    }
  }
  // Google Nano Banana: the panel's aspect ratios are sent as-is (the family
  // documents 1:1 … 21:9 natively), the clarity tiers become image_size
  // (1K / 2K / 4K — Gen 1 and 2-Lite are 1K-only upstream, but which gateway
  // rejects higher tiers is its own call), and base64 output keeps any signed
  // result URLs from expiring before the host downloads them.
  if (isNanoBanana(model)) {
    return {
      model,
      ...request.size !== '' && request.size !== 'auto'
        ? { aspect_ratio: request.size }
        : {},
      ...request.quality !== '' && request.quality !== 'auto'
        ? { image_size: request.quality.toUpperCase() }
        : {},
      response_format: 'b64_json',
    }
  }
  // ByteDance Seedream: the official Volcengine Ark API has no aspect-ratio
  // parameter and defaults `watermark` to TRUE (a visible "AI生成" stamp), so
  // an Ark request carries an explicit pixel size for the chosen ratio.
  // Gateways keep the plain tier + base64 fallback. The platform watermark
  // is on by default upstream; a channel may opt out, and the field is only
  // ever sent on hosts that document it (#56).
  if (isSeedream(model)) {
    const ark = isVolcSeedream(model)
    return {
      model,
      size: ark ? arkSeedreamSize(model, request.quality, request.size) : seedreamSize(request.quality),
      response_format: ark ? 'url' : 'b64_json',
      ...upstream.watermark === false && supportsSeedreamWatermark(model, upstream) ? { watermark: false } : {},
    }
  }
  // Agnes AI: the panel's clarity tier becomes the documented size tier (1K …
  // 4K) and the canvas ratio rides as `ratio`. `quality` is rejected upstream,
  // and `response_format` is only valid INSIDE extra_body — the endpoint's own
  // docs call a top-level response_format out as an error, so neither is sent.
  if (isAgnes(model)) {
    return {
      model,
      size: AGNES_TIERS[request.quality] ?? '1K',
      ...AGNES_RATIOS.has(request.size) ? { ratio: request.size } : {},
    }
  }
  // Zhipu's official image API accepts OpenAI-style JSON but uses its own
  // quality vocabulary. GLM-Image currently supports hd only; CogView uses
  // the standard tier. Size remains a valid custom pixel size for both.
  if (isZhipuImage(model)) {
    return {
      model,
      ...request.size !== '' && request.size !== 'auto' && OPENAI_SIZE_BY_RATIO[request.size] !== undefined
        ? { size: OPENAI_SIZE_BY_RATIO[request.size] }
        : {},
      quality: isGlmImage(model) ? 'hd' : 'standard',
    }
  }
  // OpenAI-compatible endpoints: nearest pixel size, clarity tiers mapped to
  // the quality levels (1k→low / 2k→medium / 4k→high), detail passthrough.
  const closeai = isCloseAiImageGateway(upstream)
  return {
    model,
    ...request.size !== '' && request.size !== 'auto'
      ? closeai
        ? { size: request.size }
        : OPENAI_SIZE_BY_RATIO[request.size] !== undefined
          ? { size: OPENAI_SIZE_BY_RATIO[request.size] }
          : {}
      : {},
    ...request.quality === '1k' ? { quality: 'low' } : {},
    ...request.quality === '2k' ? { quality: 'medium' } : {},
    ...request.quality === '4k' ? { quality: 'high' } : {},
    ...request.detail !== '' ? { detail: request.detail } : {},
    // CloseAI's temporary result host (tuye.closeai.hk) is unreachable from
    // some networks even though the generation itself succeeds. The gateway
    // accepts b64_json for both generations and edits, so keep the bytes out
    // of that CDN entirely.
    ...closeai ? { response_format: 'b64_json' } : {},
  }
}

/** How many single-image requests to issue for the requested image count. */
function effectiveCount(request: GenerateRequest): number {
  const model = wireModel(request)
  // One animated GIF per call: frame count, frame size and image count share a
  // single pixel budget upstream, so asking for four animations at 16 frames
  // would be rejected rather than produced.
  if (request.outputFormat === 'gif') return 1
  if (model === 'dall-e-3') return 1
  return clampCount(request.n)
}

/** Parse `Content-Range` for a resumed result download. */
function parseContentRange(value: string | null): { start?: number; total?: number } | undefined {
  if (value === null || value.trim() === '') return undefined
  const match = /^bytes\s+(?:(\d+)-(\d+)|\*)\/(\d+|\*)$/i.exec(value.trim())
  if (match === null) return undefined
  const total = match[3] === undefined || match[3] === '*' ? undefined : Number(match[3])
  return {
    ...match[1] === undefined ? {} : { start: Number(match[1]) },
    ...total === undefined || !Number.isFinite(total) ? {} : { total },
  }
}

/** Whether an HTTP status is worth retrying for a result download. */
function retryableResultStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

/** Wait between result-download attempts, but wake immediately on cancel. */
async function waitForResultRetry(signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) throw new ImageGenError('任务已取消', 'cancelled')
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new ImageGenError('任务已取消', 'cancelled'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, IMAGE_FETCH_RETRY_DELAY_MS)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Reject a URL result that ended cleanly but is visibly a truncated image. */
function resultLooksComplete(buffer: Buffer): boolean {
  if (buffer.length === 0) return false
  const mime = detectImageMime(buffer)
  if (mime === 'image/png') {
    return buffer.length >= 12 && buffer.subarray(-8, -4).toString('latin1') === 'IEND'
  }
  if (mime === 'image/webp') {
    return buffer.length >= 12
      && buffer.toString('latin1', 0, 4) === 'RIFF'
      && buffer.readUInt32LE(4) + 8 === buffer.length
  }
  if (mime === 'image/jpeg') {
    return buffer.length >= 2 && buffer[buffer.length - 2] === 0xff && buffer[buffer.length - 1] === 0xd9
  }
  if (mime === 'image/gif') return buffer[buffer.length - 1] === 0x3b
  return true
}

/**
 * Download one result URL with ranged retries.
 *
 * Gateways commonly return a pre-signed or CDN URL instead of base64. That URL
 * can be slow or reset mid-body from some networks even while the generation
 * itself succeeded. A plain `arrayBuffer()` turns that into a paid failure:
 * every retry starts from byte zero, so a throttled 1.5 MB image never lands.
 * This path keeps every byte it already has and asks for the remainder, and it
 * turns a timeout into a diagnostic row instead of a raw `DOMException`.
 */
async function downloadResultImage(
  url: string,
  upstream: UpstreamConfig,
  signal: AbortSignal | undefined,
  context: AttemptContext,
): Promise<{ buffer: Buffer; contentType: string | null }> {
  const deadline = Date.now() + IMAGE_FETCH_TIMEOUT_MS
  const chunks: Buffer[] = []
  let received = 0
  let total: number | undefined
  let attempts = 0
  let lastStatus: number | undefined
  let lastBody: string | undefined
  let lastError: unknown
  let contentType: string | null = null
  const forwardKey = upstream.apiKey !== ''
    && !isPresignedUrl(url)
    && isSameOriginAsApi(url, upstream.apiUrl)

  while (attempts < IMAGE_FETCH_MAX_ATTEMPTS && Date.now() < deadline) {
    attempts += 1
    const remaining = deadline - Date.now()
    const budget = requestSignal(signal, Math.max(1, Math.min(IMAGE_FETCH_ATTEMPT_TIMEOUT_MS, remaining)))
    try {
      let response: Response
      try {
        response = await fetch(url, {
          headers: {
            accept: 'image/*',
            ...forwardKey ? { authorization: `Bearer ${upstream.apiKey}` } : {},
            ...received > 0 ? { range: `bytes=${received}-` } : {},
          },
          signal: budget.signal,
        })
      } catch (error) {
        lastError = error
        if (signal?.aborted === true) throw new ImageGenError('任务已取消', 'cancelled')
        await waitForResultRetry(signal)
        continue
      }

      lastStatus = response.status
      const contentRange = parseContentRange(response.headers.get('content-range'))
      if (response.status === 416) {
        // The server says the requested range starts at/after EOF. If the
        // bytes already in hand cover its total, the download is complete.
        if (received > 0 && contentRange?.total !== undefined && received >= contentRange.total) {
          return { buffer: Buffer.concat(chunks, received), contentType }
        }
        lastError = new Error('result server rejected the resume range')
        break
      }
      if (!response.ok) {
        lastBody = await readResponseExcerpt(response)
        lastError = new Error(`HTTP ${response.status}`)
        if (!retryableResultStatus(response.status)) break
        await waitForResultRetry(signal)
        continue
      }

      // A 200 answer ignores Range and restarts the whole body; a 206 answer
      // continues it. Any unexpected 206 offset is safer to restart than to
      // append two different byte ranges together.
      const resumed = response.status === 206
      const rangeStart = contentRange?.start
      if (resumed && rangeStart !== undefined && rangeStart !== received) {
        lastError = new Error(`result server resumed at byte ${rangeStart}, expected ${received}`)
        await waitForResultRetry(signal)
        continue
      }
      if (!resumed) {
        chunks.length = 0
        received = 0
      }
      contentType = response.headers.get('content-type') ?? contentType
      if (resumed) {
        if (contentRange?.total !== undefined) total = contentRange.total
      } else {
        const length = Number(response.headers.get('content-length'))
        total = Number.isFinite(length) && length > 0 ? length : undefined
      }

      const reader = response.body?.getReader()
      if (reader === undefined) {
        const buffer = Buffer.from(await response.arrayBuffer())
        chunks.push(buffer)
        received += buffer.length
      } else {
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (value !== undefined) {
              const chunk = Buffer.from(value)
              chunks.push(chunk)
              received += chunk.length
            }
          }
        } catch (error) {
          lastError = error
          await reader.cancel().catch(() => undefined)
          if (signal?.aborted === true) throw new ImageGenError('任务已取消', 'cancelled')
          await waitForResultRetry(signal)
          continue
        }
      }

      if (total !== undefined && received < total) {
        lastError = new Error(`result body ended early (${received}/${total} bytes)`)
        await waitForResultRetry(signal)
        continue
      }
      const buffer = Buffer.concat(chunks, received)
      if (!resultLooksComplete(buffer)) {
        lastError = new Error('downloaded image is incomplete')
        await waitForResultRetry(signal)
        continue
      }
      return { buffer, contentType }
    } finally {
      budget.dispose()
    }
  }

  if (signal?.aborted === true) throw new ImageGenError('任务已取消', 'cancelled')
  const network = lastError === undefined ? undefined : networkErrorFields(lastError)
  const detail = [
    lastStatus === undefined ? '' : `HTTP ${lastStatus}`,
    network?.detail ?? (lastError === undefined ? 'no usable response' : ''),
  ].filter(part => part !== '').join(' · ')
  const progress = received > 0
    ? ` after ${received}${total === undefined ? '' : `/${total}`} bytes`
    : ''
  const failure = new ImageGenError(
    `failed to fetch the generated image url: ${detail === '' ? 'download failed' : detail}${progress} (${attempts} attempt${attempts === 1 ? '' : 's'})`,
  )
  recordFailure(context, failure, { status: lastStatus, bodyExcerpt: lastBody })
  throw failure
}

/** Normalize one upstream data item into a base64 image. */
async function normalizeItem(
  item: Record<string, unknown>,
  upstream: UpstreamConfig,
  signal?: AbortSignal,
): Promise<{ b64: string; mime: string; revisedPrompt?: string }> {
  const revisedPrompt = typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined
  if (typeof item.b64_json === 'string' && item.b64_json.trim() !== '') {
    const b64 = bareBase64(item.b64_json)
    if (b64.trim() !== '') {
      return { b64, mime: detectImageMime(Buffer.from(b64, 'base64')) ?? 'image/png', revisedPrompt }
    }
  }
  if (typeof item.url !== 'string' || item.url === '') {
    throw new ImageGenError('upstream image item has neither b64_json nor url')
  }
  const url = item.url
  if (url.startsWith('data:')) {
    const parsed = parseDataUrl(url)
    if (parsed === undefined) throw new ImageGenError('upstream returned a malformed data: url')
    return { b64: parsed.base64, mime: detectImageMime(Buffer.from(parsed.base64, 'base64')) ?? parsed.mime, revisedPrompt }
  }
  const resultContext: AttemptContext = {
    phase: 'fetch-result',
    channel: upstream.channelName?.trim() || '默认渠道',
    model: '',
    mode: 'result',
    url: displayUrl(url),
    method: 'GET',
    hadAuth: upstream.apiKey !== '' && !isPresignedUrl(url) && isSameOriginAsApi(url, upstream.apiUrl),
    startedAt: Date.now(),
  }
  const { buffer, contentType } = await downloadResultImage(url, upstream, signal, resultContext)
  const mime = detectImageMime(buffer)
    ?? (contentType !== null && contentType !== ''
    ? contentType.split(';')[0]!.trim()
    : mimeOfExtension(url) ?? 'image/png')
  return { b64: buffer.toString('base64'), mime, revisedPrompt }
}

/** Expand a provider image item whose URL may be a string or an array. */
function imageItemsOf(value: unknown): Array<Record<string, unknown>> {
  if (typeof value === 'string' && value.trim() !== '') return [{ url: value.trim() }]
  if (value === null || typeof value !== 'object') return []
  const item = value as Record<string, unknown>
  if (Array.isArray(item.url)) {
    return item.url.filter((url): url is string => typeof url === 'string' && url !== '').map(url => ({ ...item, url }))
  }
  return [item]
}

/** Return the data records from the response shapes shared by sync gateways. */
function dataRecordsOf(payload: Record<string, unknown>): Array<Record<string, unknown>> | undefined {
  const data = Array.isArray(payload.data)
    ? payload.data
    : payload.data !== null && typeof payload.data === 'object'
      ? [payload.data]
      : Array.isArray(payload.images)
        ? payload.images
        : Array.isArray(payload.output)
          ? payload.output
          : undefined
  if (data === undefined) return undefined
  return data.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
}

/** Remove reasoning-model wrappers before treating chat content as a user-visible error. */
function stripChatReasoning(value: string): string {
  const withoutClosed = value.replace(/<think>[\s\S]*?<\/think>/gi, '')
  const dangling = /<think>/i.exec(withoutClosed)
  return (dangling === null ? withoutClosed : withoutClosed.slice(0, dangling.index)).trim()
}

/** Whether a URL returned in chat content is plausibly an image resource. */
function isLikelyImageUrl(value: string): boolean {
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(value)) return true
  try {
    const url = new URL(value)
    if (mimeOfExtension(url.pathname) !== undefined) return true
    const signal = `${url.hostname}${url.pathname}${url.search}`.toLowerCase()
    return /(?:image|img|photo|picture|cdn|blob|cloudinary|googleusercontent|oaidalle|replicate|fal\.media|files\.oai)/.test(signal)
  } catch {
    return false
  }
}

/** Parse a complete or fenced JSON value embedded in chat text. */
function parseEmbeddedJson(value: string): unknown {
  const cleaned = stripChatReasoning(value).replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim()
  if (cleaned === '') return undefined
  const attempts = [cleaned]
  const objectStart = cleaned.indexOf('{')
  const objectEnd = cleaned.lastIndexOf('}')
  const arrayStart = cleaned.indexOf('[')
  const arrayEnd = cleaned.lastIndexOf(']')
  if (objectStart >= 0 && objectEnd > objectStart) attempts.push(cleaned.slice(objectStart, objectEnd + 1))
  if (arrayStart >= 0 && arrayEnd > arrayStart) attempts.push(cleaned.slice(arrayStart, arrayEnd + 1))
  for (const attempt of attempts) {
    try {
      const parsed: unknown = JSON.parse(attempt)
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch { /* try the next candidate */ }
  }
  return undefined
}

/** Collect image references from structured Chat Completions content. */
function collectChatImageItems(
  value: unknown,
  out: Array<Record<string, unknown>>,
  seen: Set<object>,
  depth = 0,
): void {
  if (depth > 6 || value === null || value === undefined) return
  if (typeof value === 'string') {
    const parsed = parseEmbeddedJson(value)
    if (parsed !== undefined && parsed !== value) collectChatImageItems(parsed, out, seen, depth + 1)
    const markdown = /!\[[^\]]*\]\((?:<)?(https?:\/\/[^)\s>]+|data:image\/[^)\s>]+)(?:>)?\)/gi
    for (const match of value.matchAll(markdown)) if (match[1] !== undefined) out.push({ url: match[1] })
    const html = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi
    for (const match of value.matchAll(html)) if (match[1] !== undefined) out.push({ url: match[1] })
    const urls = value.match(/(?:https?:\/\/|data:image\/)[^\s"'<>)\]}]+/gi) ?? []
    for (const raw of urls) {
      const url = raw.replace(/[.,;:!?]+$/, '')
      if (isLikelyImageUrl(url)) out.push({ url })
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectChatImageItems(item, out, seen, depth + 1)
    return
  }
  if (typeof value !== 'object') return
  const record = value as Record<string, unknown>
  if (seen.has(record)) return
  seen.add(record)

  if (typeof record.b64_json === 'string' && record.b64_json.trim() !== '') {
    out.push({ b64_json: record.b64_json })
  }
  for (const key of ['url', 'image_url', 'image', 'output_url']) {
    const item = record[key]
    if (typeof item === 'string' && item !== '') {
      if (key !== 'url' || isLikelyImageUrl(item)) out.push({ url: item })
    } else if (item !== null && typeof item === 'object') {
      const nested = item as Record<string, unknown>
      if (key !== 'url' && typeof nested.url === 'string' && nested.url !== '') out.push({ url: nested.url })
      else collectChatImageItems(item, out, seen, depth + 1)
    }
  }
  for (const key of ['images', 'content', 'message', 'data', 'output', 'result']) {
    if (key in record) collectChatImageItems(record[key], out, seen, depth + 1)
  }
}

/** Extract every image candidate from one Chat Completions response. */
function chatImageItemsOf(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  const seenValues = new Set<object>()
  const data = dataRecordsOf(payload)
  if (data !== undefined) {
    for (const record of data) collectChatImageItems(record, out, seenValues)
  }
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  for (const choice of choices) {
    if (choice === null || typeof choice !== 'object') continue
    const message = (choice as Record<string, unknown>).message
    collectChatImageItems(message, out, seenValues)
    const delta = (choice as Record<string, unknown>).delta
    collectChatImageItems(delta, out, seenValues)
  }
  if (out.length === 0) collectChatImageItems(payload.images, out, seenValues)

  const unique = new Map<string, Record<string, unknown>>()
  for (const item of out) {
    const url = typeof item.url === 'string' ? item.url.trim() : ''
    const b64 = typeof item.b64_json === 'string' ? item.b64_json.trim() : ''
    const key = url !== '' ? `url:${url}` : b64 !== '' ? `b64:${b64.slice(0, 128)}` : ''
    if (key !== '' && !unique.has(key)) unique.set(key, item)
  }
  return [...unique.values()]
}

/** User-visible text from a Chat response, used only when no image was found. */
function chatErrorTextOf(payload: Record<string, unknown>): string | undefined {
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const first = choices[0]
  const content = first !== null && typeof first === 'object'
    ? (first as { message?: { content?: unknown } }).message?.content
    : undefined
  const pieces: string[] = []
  if (typeof content === 'string') pieces.push(stripChatReasoning(content))
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') pieces.push(stripChatReasoning(part))
      else if (part !== null && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
        pieces.push(stripChatReasoning((part as { text: string }).text))
      }
    }
  }
  if (pieces.join('\n').trim() !== '') return pieces.join('\n').trim()
  if (typeof payload.message === 'string' && payload.message.trim() !== '') return payload.message.trim()
  const error = payload.error
  if (error !== null && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message.trim()
  }
  return undefined
}

const ASYNC_PENDING_STATUSES = new Set(['submitted', 'pending', 'processing', 'running', 'in_progress', 'queued'])
const ASYNC_COMPLETED_STATUSES = new Set(['completed', 'succeeded', 'succeed', 'success', 'done'])
const ASYNC_FAILED_STATUSES = new Set(['failed', 'failure', 'cancelled', 'canceled', 'error'])
const ASYNC_POLL_MAX_MS = 240_000
const ASYNC_POLL_REQUEST_TIMEOUT_MS = 30_000

/** Read a provider error message from the common nested locations. */
function asyncErrorMessage(payload: unknown, fallback: string): string {
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    const candidates: unknown[] = [record.message, record.error]
    const data = record.data
    const entries = Array.isArray(data) ? data : [data]
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue
      const item = entry as Record<string, unknown>
      candidates.push(item.message, item.error)
      const nested = item.error
      if (nested !== null && typeof nested === 'object') candidates.push((nested as Record<string, unknown>).message)
    }
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
      if (candidate !== null && typeof candidate === 'object') {
        const message = (candidate as Record<string, unknown>).message
        if (typeof message === 'string' && message.trim() !== '') return message
      }
    }
  }
  return fallback
}

/** Wait between async-provider polls, but wake immediately when cancelled. */
function waitForPoll(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const done = () => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    const timer = setTimeout(done, ms)
    timer.unref()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Poll an asynchronous provider task until it yields image records (including ModelScope response fields).
 * The total deadline is shared by every poll and the final image downloads;
 * local task cancellation propagates through every request and sleep.
 */
async function pollAsyncTask(
  baseUrl: string,
  upstream: UpstreamConfig,
  taskId: string,
  signal?: AbortSignal,
  modelScope = false,
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + ASYNC_POLL_MAX_MS
  let delay = 1000
  const pollUrl = `${baseUrl}/tasks/${encodeURIComponent(taskId)}`
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    const budget = requestSignal(signal, Math.min(ASYNC_POLL_REQUEST_TIMEOUT_MS, remaining))
    const context: AttemptContext = {
      phase: 'poll-task',
      channel: upstream.channelName?.trim() || '默认渠道',
      model: '',
      mode: 'poll',
      url: displayUrl(pollUrl),
      method: 'GET',
      hadAuth: upstream.apiKey.trim() !== '',
      startedAt: Date.now(),
    }
    try {
      let response: Response
      try {
        response = await fetch(pollUrl, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${upstream.apiKey.trim()}`,
            ...(modelScope ? { 'X-ModelScope-Task-Type': 'image_generation' } : {}),
          },
          signal: budget.signal,
        })
      } catch (error) {
        const failure = signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : isBudgetTimeout(error)
            ? new ImageGenError('上游异步任务轮询超时', 'upstream-timeout')
            : new ImageGenError(`无法轮询上游异步任务：${error instanceof Error ? error.message : String(error)}`, 'upstream-unreachable')
        recordFailure(context, failure)
        throw failure
      }
      // Parsing reads the RAW body: a poll response carries the result images.
      const responseText = await readResponseText(response)
      let payload: unknown
      try {
        payload = JSON.parse(responseText)
      } catch (error) {
        const failure = isBudgetTimeout(error)
          ? new ImageGenError('上游异步任务轮询超时', 'upstream-timeout')
          : nonJsonFailure('上游任务接口', pollUrl, response, responseText)
        recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
        throw failure
      }
      if (!response.ok || payload === null || typeof payload !== 'object') {
        const failure = new ImageGenError(asyncErrorMessage(payload, `上游任务轮询失败（HTTP ${response.status}）`), 'upstream-rejected')
        recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
        throw failure
      }
      const record = payload as Record<string, unknown>
      const data = record.data
      const statusRecord = Array.isArray(data) ? data[0] : data !== null && typeof data === 'object' ? data : record
      const statusValue = statusRecord !== null && typeof statusRecord === 'object'
        ? ((statusRecord as Record<string, unknown>).task_status ?? (statusRecord as Record<string, unknown>).status)
        : undefined
      const status = typeof statusValue === 'string' ? statusValue.toLowerCase() : ''
      if (ASYNC_FAILED_STATUSES.has(status)) {
        throw new ImageGenError(asyncErrorMessage(payload, `上游异步任务失败（${status || 'unknown'}）`), 'upstream-rejected')
      }
      const nested = statusRecord !== null && typeof statusRecord === 'object' ? statusRecord as Record<string, unknown> : record
      const result = nested.result ?? (nested.output !== null && typeof nested.output === 'object' ? (nested.output as Record<string, unknown>).result : undefined) ?? record.result
      const resultRecord = result !== null && typeof result === 'object' ? result as Record<string, unknown> : undefined
      const images = resultRecord?.images
        ?? resultRecord?.output_images
        ?? nested.images
        ?? nested.output_images
        ?? record.images
        ?? record.output_images
      if (ASYNC_COMPLETED_STATUSES.has(status) || images !== undefined) {
        const items = Array.isArray(images) ? images.flatMap(imageItemsOf) : imageItemsOf(images)
        if (items.length > 0) return items
        if (ASYNC_COMPLETED_STATUSES.has(status)) throw new ImageGenError('上游异步任务完成但没有图片结果', 'upstream-empty')
      }
      if (status !== '' && !ASYNC_PENDING_STATUSES.has(status) && !ASYNC_COMPLETED_STATUSES.has(status)) {
        throw new ImageGenError(`上游返回了未知异步任务状态：${status}`, 'upstream-invalid')
      }
    } finally {
      budget.dispose()
    }
    await waitForPoll(Math.min(delay, Math.max(1, deadline - Date.now())), signal)
    delay = Math.min(5000, delay * 2)
  }
  throw new ImageGenError('上游异步任务轮询超时（240 秒）', 'upstream-timeout')
}

/**
 * Issue one single-image request (never sends `n`). The response is kept as a
 * list so a gateway that happens to return several images per call still works.
 */
async function requestOneImage(
  baseUrl: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  params: ReturnType<typeof effectiveParams>,
  signal?: AbortSignal,
): Promise<GeneratedImage[]> {
  const modelScope = isModelScopeInference(baseUrl)
  const headers: Record<string, string> = {
    authorization: `Bearer ${upstream.apiKey.trim()}`,
    ...(modelScope ? { 'X-ModelScope-Async-Mode': 'true' } : {}),
  }
  const toBlobPart = (bytes: Buffer): ArrayBuffer => {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    return copy.buffer
  }
  const primaryBlob = (bytes: Buffer, mime: string): Blob => new Blob([toBlobPart(bytes)], { type: mime })

  let body: BodyInit
  if (request.mode === 'edit') {
    if (typeof request.image !== 'string' || request.image === '') {
      throw new ImageGenError('图生图需要上传参考图片', 'edit-image-missing')
    }
    const decodeReference = (dataUrl: string): { bytes: Buffer; mime: string; filename: string } => {
      const parsed = parseDataUrl(dataUrl)
      if (parsed === undefined) throw new ImageGenError('参考图片格式无效', 'edit-image-invalid')
      let bytes: Buffer
      try {
        bytes = Buffer.from(parsed.base64, 'base64')
      } catch {
        throw new ImageGenError('参考图片数据无法解码', 'edit-image-invalid')
      }
      if (bytes.byteLength > MAX_EDIT_IMAGE_BYTES) {
        throw new ImageGenError('参考图片超过 10MB 上限', 'edit-image-too-large')
      }
      return { bytes, mime: parsed.mime, filename: `reference.${extensionOf(parsed.mime)}` }
    }
    const primary = decodeReference(request.image)
    // The host ceiling follows the same switch the panel uses: 20 on the
    // CloseAI gateway unless the channel pins the safe 5, and 5 elsewhere.
    const referenceLimit = upstream.autoReferenceLimit === false
      ? 5
      : isCloseAiImageGateway(upstream)
        ? 20
        : 5
    const extras = (request.images ?? [])
      .filter(img => typeof img === 'string' && img !== '')
      .slice(0, Math.max(0, referenceLimit - 1))
      .map(decodeReference)
    // Grok Imagine /images/edits takes a JSON image_url object (a base64 data
    // URI is accepted) instead of OpenAI's multipart form-data upload.
    if (isGrokImagine(params.model)) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify({
        model: params.model,
        prompt: request.prompt,
        image: { url: request.image, type: 'image_url' },
        ...params.aspect_ratio !== undefined ? { aspect_ratio: params.aspect_ratio } : {},
        response_format: 'b64_json',
      })
    } else if (isNanoBanana(params.model)) {
      // Nano Banana OpenAI-compatible gateways accept the standard multipart
      // edit upload, with the family's own aspect_ratio / image_size knobs.
      const form = new FormData()
      form.append('image', primaryBlob(primary.bytes, primary.mime), primary.filename)
      form.append('prompt', request.prompt)
      form.append('model', params.model)
      if (params.aspect_ratio !== undefined) form.append('aspect_ratio', params.aspect_ratio)
      if (params.image_size !== undefined) form.append('image_size', params.image_size)
      body = form
    } else if (isSeedream(params.model)) {
      // Seedream unifies generation and editing on /images/generations; the
      // reference image is a JSON URL / data-URL array, never multipart, and
      // the protocol natively accepts several references. Ark also defaults
      // `watermark` to true, so the edit path must switch it off too — a
      // generated image silently stamped "AI生成" is not what the panel showed.
      headers['content-type'] = 'application/json'
      body = JSON.stringify({
        model: params.model,
        prompt: request.prompt,
        image: [request.image, ...(request.images ?? []).filter(img => typeof img === 'string' && img !== '').slice(0, 4)],
        ...params.size !== undefined ? { size: params.size } : {},
        ...params.resolution !== undefined ? { resolution: params.resolution } : {},
        response_format: isVolcSeedream(params.model) ? 'url' : 'b64_json',
        ...params.watermark !== undefined ? { watermark: params.watermark } : {},
      })
    } else if (isAgnes(params.model)) {
      // Agnes editing is a generations call: the references go into
      // `extra_body.image` as URLs or data URIs (several for multi-image
      // composition), the output format belongs inside `extra_body` too, and
      // `/images/edits` does not exist on the gateway (503 no available
      // server). The tier `size` plus `ratio` pair is the documented way to
      // ask for a predictable canvas.
      headers['content-type'] = 'application/json'
      body = JSON.stringify({
        model: params.model,
        prompt: request.prompt,
        size: params.size ?? '1K',
        ...params.ratio !== undefined ? { ratio: params.ratio } : {},
        extra_body: {
          image: [request.image, ...(request.images ?? []).filter(img => typeof img === 'string' && img !== '').slice(0, 4)],
          response_format: 'b64_json',
        },
      })
    } else {
      const form = new FormData()
      if (extras.length > 0) {
        // OpenAI-style multi-reference upload: repeat the image[] field so
        // every connected canvas reference reaches the gateway.
        for (const [index, reference] of [primary, ...extras].entries()) {
          form.append('image[]', primaryBlob(reference.bytes, reference.mime), `reference-${index}.${extensionOf(reference.mime)}`)
        }
      } else {
        form.append('image', primaryBlob(primary.bytes, primary.mime), primary.filename)
      }
      form.append('prompt', request.prompt)
      form.append('model', params.model)
      if (params.size !== undefined) form.append('size', params.size)
      if (params.quality !== undefined) form.append('quality', params.quality)
      if (params.detail !== undefined) form.append('detail', params.detail)
      if (params.response_format !== undefined) form.append('response_format', params.response_format)
      body = form
    }
  } else {
    headers['content-type'] = 'application/json'
    body = JSON.stringify({ prompt: request.prompt, ...params } as Record<string, unknown>)
  }

  const budget = requestSignal(signal, UPSTREAM_TIMEOUT_MS)
  try {
    let response: Response
    // Seedream and Agnes have no /images/edits endpoint: both modes hit
    // generations (Agnes with the reference in extra_body.image).
    const endpoint = request.mode === 'edit' && !isSeedream(params.model) && !isAgnes(params.model)
      ? '/images/edits'
      : '/images/generations'
    const requestUrl = endpointUrl(upstream, baseUrl, endpoint)
    const context = attemptContext(upstream, request, 'generate', requestUrl, 'POST', body, Date.now())
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers,
        body,
        signal: budget.signal,
      })
    } catch (error) {
      // A rejected fetch means the request never reached the application: the
      // URL and the network code are the only way to tell a wrong path from a
      // refused socket (#38). Both go into the message so the cause is visible
      // without opening diagnostics.
      const network = networkErrorFields(error)
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('上游接口响应超时（240 秒）', 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(
            `无法连接上游接口：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(requestUrl)}`,
            'upstream-unreachable',
          )
      recordFailure(context, failure)
      throw failure
    }

    let payload: unknown
    // Parsing reads the RAW body; redaction happens only when storing (#38).
    const responseText = await readResponseText(response)
    try {
      // The budget stays armed through the body read: a gateway that returns
      // headers but never completes the body must not hang the task forever.
      payload = JSON.parse(responseText)
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('上游接口响应超时（240 秒）', 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : nonJsonFailure('上游接口', requestUrl, response, responseText)
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (!response.ok || payload === null || typeof payload !== 'object') {
      // Carry the status and the address into the message: an upstream that
      // answers 404/405 is usually a URL-shape mismatch, and seeing which
      // address was called settles it without a second attempt (#38).
      const failure = new ImageGenError(
        `${upstreamMessage(payload, response.status)}（HTTP ${response.status} · ${displayUrl(requestUrl)}）`,
        'upstream-rejected',
      )
      recordFailure(context, failure, {
        status: response.status,
        bodyExcerpt: responseText,
        responseBytes: Buffer.byteLength(responseText, 'utf8'),
      })
      throw failure
    }

    const record = payload as Record<string, unknown>
    const modelScopeTaskId = modelScope && typeof record.task_id === 'string' ? record.task_id.trim() : ''
    if (modelScopeTaskId !== '') {
      const taskBaseUrl = modelScopeTaskBaseUrl(baseUrl, upstream.apiUrlFull === true)
      const taskItems = await pollAsyncTask(taskBaseUrl, upstream, modelScopeTaskId, signal, true)
      if (taskItems.length === 0) throw new ImageGenError('魔搭异步任务已完成，但没有图片结果', 'upstream-empty')
      return Promise.all(taskItems.flatMap(imageItemsOf).map(item => normalizeItem(item, upstream, signal)))
    }
    const data = dataRecordsOf(record)
    if (data === undefined) {
      throw new ImageGenError('上游响应缺少 data 数组', 'upstream-invalid')
    }
    if (data.length === 0) {
      throw new ImageGenError('上游返回了 0 张图片', 'upstream-empty')
    }
    const asyncEntries = data.filter(entry => typeof entry.task_id === 'string' && entry.task_id.trim() !== '')
    if (asyncEntries.length > 0) {
      const asyncRecords = (await Promise.all(asyncEntries.map(entry => pollAsyncTask(baseUrl, upstream, entry.task_id as string, signal)))).flat()
      if (asyncRecords.length === 0) throw new ImageGenError('上游异步任务完成但没有图片结果', 'upstream-empty')
      return Promise.all(asyncRecords.flatMap(imageItemsOf).map(item => normalizeItem(item, upstream, signal)))
    }
    return Promise.all(data.flatMap(imageItemsOf).map(item => normalizeItem(item, upstream, signal)))
  } finally {
    budget.dispose()
  }
}

/**
 * Google Generative Language native generation (:generateContent with an
 * x-goog-api-key). The body has no `n`, so the requested count is satisfied
 * with parallel single-image calls and flattened in order.
 */
async function generateGoogleNativeImages(
  upstream: UpstreamConfig,
  baseUrl: string,
  request: GenerateRequest,
  signal?: AbortSignal,
): Promise<GeneratedImage[]> {
  const count = effectiveCount(request)
  const batches = await Promise.all(
    Array.from({ length: count }, () => requestOneGoogleNativeImage(upstream, baseUrl, request, signal)),
  )
  return batches.flat()
}

/** Extract the image parts of one :generateContent reply. Thinking parts are
 *  skipped (drafts, not the answer); camelCase and snake_case inlineData are
 *  both accepted because gateways differ, and a missing mimeType falls back
 *  to byte sniffing. */
function googleNativeImages(body: Record<string, unknown>): GeneratedImage[] {
  const candidates = Array.isArray(body.candidates) ? body.candidates : []
  const images: GeneratedImage[] = []
  for (const candidate of candidates) {
    if (candidate === null || typeof candidate !== 'object') continue
    const parts = (candidate as { content?: { parts?: unknown } }).content?.parts
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      if (part === null || typeof part !== 'object') continue
      const record = part as Record<string, unknown>
      if (record.thought === true) continue
      const inline = (record.inlineData ?? record.inline_data) as { data?: unknown; mimeType?: unknown; mime_type?: unknown } | undefined
      if (inline === null || typeof inline !== 'object' || typeof inline.data !== 'string' || inline.data === '') continue
      const bytes = Buffer.from(inline.data, 'base64')
      const mime = typeof inline.mimeType === 'string' && inline.mimeType !== '' ? inline.mimeType
        : typeof inline.mime_type === 'string' && inline.mime_type !== '' ? inline.mime_type
          : detectImageMime(bytes) ?? 'image/png'
      images.push({ b64: inline.data, mime })
    }
  }
  return images
}

/** One :generateContent call: prompt plus up to five inline references,
 *  synchronous base64 answer. Shares requestOneImage's diagnostics contract
 *  so every failure lands in the buffer with URL, status and excerpt. */
async function requestOneGoogleNativeImage(
  upstream: UpstreamConfig,
  baseUrl: string,
  request: GenerateRequest,
  signal?: AbortSignal,
): Promise<GeneratedImage[]> {
  const parts: Array<Record<string, unknown>> = []
  if (request.mode === 'edit') {
    if (typeof request.image !== 'string' || request.image === '') {
      throw new ImageGenError('图生图需要上传参考图片', 'edit-image-missing')
    }
    const references = [request.image, ...(request.images ?? []).filter(img => typeof img === 'string' && img !== '')].slice(0, 5)
    for (const dataUrl of references) {
      const parsed = parseDataUrl(dataUrl)
      if (parsed === undefined) throw new ImageGenError('参考图片格式无效', 'edit-image-invalid')
      const bytes = Buffer.from(parsed.base64, 'base64')
      if (bytes.byteLength > MAX_EDIT_IMAGE_BYTES) {
        throw new ImageGenError('参考图片超过 10MB 上限', 'edit-image-too-large')
      }
      parts.push({ inlineData: { mimeType: parsed.mime, data: parsed.base64 } })
    }
  }
  parts.push({ text: request.prompt })
  // imageConfig nests inside generationConfig (same shape the Antigravity
  // subscription adapter sends); auto/empty knobs are omitted, never widened.
  const imageConfig: Record<string, string> = {}
  if (request.size !== '' && request.size !== 'auto') imageConfig.aspectRatio = request.size
  if (request.quality !== '' && request.quality !== 'auto') imageConfig.imageSize = request.quality.toUpperCase()
  const body = JSON.stringify({
    contents: [{ role: 'user', parts }],
    generationConfig: {
      candidateCount: 1,
      responseModalities: ['TEXT', 'IMAGE'],
      ...Object.keys(imageConfig).length > 0 ? { imageConfig } : {},
    },
  })
  const requestUrl = googleNativeUrl(baseUrl, wireModel(request))
  const budget = requestSignal(signal, UPSTREAM_TIMEOUT_MS)
  const context = attemptContext(upstream, request, 'generate', requestUrl, 'POST', body, Date.now())
  try {
    let response: Response
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': upstream.apiKey.trim() },
        body,
        signal: budget.signal,
      })
    } catch (error) {
      const network = networkErrorFields(error)
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('上游接口响应超时（240 秒）', 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(
            `无法连接上游接口：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(requestUrl)}`,
            'upstream-unreachable',
          )
      recordFailure(context, failure)
      throw failure
    }
    const responseText = await readResponseText(response)
    let payload: unknown
    try {
      payload = JSON.parse(responseText)
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('上游接口响应超时（240 秒）', 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : nonJsonFailure('上游接口', requestUrl, response, responseText)
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (!response.ok || payload === null || typeof payload !== 'object') {
      const failure = new ImageGenError(
        `${upstreamMessage(payload, response.status)}（HTTP ${response.status} · ${displayUrl(requestUrl)}）`,
        'upstream-rejected',
      )
      recordFailure(context, failure, {
        status: response.status,
        bodyExcerpt: responseText,
        responseBytes: Buffer.byteLength(responseText, 'utf8'),
      })
      throw failure
    }
    const images = googleNativeImages(payload as Record<string, unknown>)
    if (images.length === 0) {
      const feedback = (payload as { promptFeedback?: { blockReason?: unknown } }).promptFeedback
      const reason = typeof feedback?.blockReason === 'string' && feedback.blockReason !== '' ? `：${feedback.blockReason}` : ''
      const failure = new ImageGenError(`Google 原生接口没有返回图片${reason}`, 'upstream-empty')
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    return images
  } finally {
    budget.dispose()
  }
}

/**
 * Qwen-Image (DashScope native multimodal-generation): one chat-style request
 * carries the prompt (plus the reference image for edit mode) and answers
 * synchronously with image URLs in the reply content. The versioned series
 * batches natively (n ≤ 6; the panel caps at 4), the classic series is
 * single-image per call.
 */
async function generateQwenImage(
  baseUrl: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  options: { signal?: AbortSignal },
): Promise<GenerateResult> {
  const model = wireModel(request)
  const content: Array<Record<string, unknown>> = []
  if (request.mode === 'edit') {
    if (typeof request.image !== 'string' || request.image === '') {
      throw new ImageGenError('图生图需要上传参考图片', 'edit-image-missing')
    }
    // DashScope multimodal messages take the reference image as a content
    // item; a base64 data URI rides in the same field as a remote URL.
    const parsed = parseDataUrl(request.image)
    if (parsed === undefined) throw new ImageGenError('参考图片格式无效', 'edit-image-invalid')
    const bytes = Buffer.from(parsed.base64, 'base64')
    if (bytes.byteLength > MAX_EDIT_IMAGE_BYTES) {
      throw new ImageGenError('参考图片超过 10MB 上限', 'edit-image-too-large')
    }
    content.push({ image: request.image })
  }
  content.push({ text: request.prompt })

  const batchable = isVersionedQwenImage(model)
  const count = batchable ? clampCount(request.n) : 1
  const size = qwenSize(model, request.size)
  const body = {
    model,
    input: { messages: [{ role: 'user', content }] },
    parameters: {
      ...size !== undefined ? { size } : {},
      ...count > 1 ? { n: count } : {},
    },
  }

  const budget = requestSignal(options.signal, UPSTREAM_TIMEOUT_MS)
  try {
    let response: Response
    const requestUrl = `${baseUrl}/services/aigc/multimodal-generation/generation`
    const context = attemptContext(upstream, request, 'generate', requestUrl, 'POST', JSON.stringify(body), Date.now())
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${upstream.apiKey.trim()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: budget.signal,
      })
    } catch (error) {
      const network = networkErrorFields(error)
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('上游接口响应超时（240 秒）', 'upstream-timeout')
        : options.signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(
            `无法连接上游接口：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(requestUrl)}`,
            'upstream-unreachable',
          )
      recordFailure(context, failure)
      throw failure
    }

    let payload: unknown
    const responseText = await readResponseText(response)
    try {
      // Budget stays armed through the body read (same rationale as the OpenAI path).
      payload = JSON.parse(responseText)
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('上游接口响应超时（240 秒）', 'upstream-timeout')
        : options.signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : nonJsonFailure('上游接口', requestUrl, response, responseText)
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (!response.ok || payload === null || typeof payload !== 'object') {
      const failure = new ImageGenError(
        `${upstreamMessage(payload, response.status)}（HTTP ${response.status} · ${displayUrl(requestUrl)}）`,
        'upstream-rejected',
      )
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }

  // output.choices[].message.content[] mixes text and { image: url } items.
  const record = payload as Record<string, unknown>
  const output = record.output as Record<string, unknown> | undefined
  const choices = output !== undefined && Array.isArray(output.choices) ? output.choices : []
  const urls: string[] = []
  for (const choice of choices) {
    const message = choice !== null && typeof choice === 'object'
      ? (choice as Record<string, unknown>).message
      : undefined
    const items = message !== null && typeof message === 'object' && Array.isArray((message as Record<string, unknown>).content)
      ? (message as Record<string, unknown>).content as unknown[]
      : []
    for (const item of items) {
      if (item !== null && typeof item === 'object') {
        const image = (item as Record<string, unknown>).image
        if (typeof image === 'string' && image !== '') urls.push(image)
      }
    }
  }
  if (urls.length === 0) {
    throw new ImageGenError('上游响应缺少图片内容', 'upstream-empty')
  }
  const images = await Promise.all(urls.map(async url => {
    const normalized = await normalizeItem({ url }, upstream)
    return { b64: normalized.b64, mime: normalized.mime }
  }))
  return { images }
  } finally {
    budget.dispose()
  }
}

/**
 * 千问生图 API（自建 ComfyUI HTTP 封装）的异步任务状态词表。它先 POST
 * /api/draw 拿任务 id，再轮询 GET /api/jobs/{id}，成功后从 result.url 下载
 * 图片——与 OpenAI 的同步 /images/generations 返回形状完全不同。
 */
const QWEN_DRAW_PENDING_STATES = new Set(['queued', 'pending', 'running', 'processing', 'in_progress'])
const QWEN_DRAW_DONE_STATES = new Set(['done', 'completed', 'succeeded', 'success'])
const QWEN_DRAW_FAILED_STATES = new Set(['failed', 'failure', 'error', 'cancelled', 'canceled'])

/** 千问生图 API 文档列出的比例；21:9 没有对应档位，按最接近的 16:9 发送。 */
const QWEN_DRAW_RATIOS = new Set(['1:1', '3:4', '4:3', '2:3', '3:2', '16:9', '9:16'])

/** 面板清晰度 → API 的 megapixels。上游上限是 2MP，2k/4k 都取最高档。 */
const QWEN_DRAW_MEGAPIXELS: Readonly<Record<string, number>> = {
  '1k': 1,
  '2k': 2,
  '4k': 2,
}

/** 轮询一个千问生图任务，直到返回 result.url。 */
async function pollQwenDrawJob(
  baseUrl: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  taskId: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + ASYNC_POLL_MAX_MS
  let delay = 700
  const pollUrl = `${baseUrl}/api/jobs/${encodeURIComponent(taskId)}`
  while (Date.now() < deadline) {
    const budget = requestSignal(signal, Math.min(ASYNC_POLL_REQUEST_TIMEOUT_MS, Math.max(1, deadline - Date.now())))
    const context = attemptContext(upstream, request, 'poll-task', pollUrl, 'GET', undefined, Date.now())
    try {
      let response: Response
      try {
        response = await fetch(pollUrl, {
          method: 'GET',
          headers: qwenDrawAuthHeaders(upstream),
          signal: budget.signal,
        })
      } catch (error) {
        const failure = signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : isBudgetTimeout(error)
            ? new ImageGenError('千问生图 API 轮询超时', 'upstream-timeout')
            : new ImageGenError(`无法轮询千问生图 API：${error instanceof Error ? error.message : String(error)}`, 'upstream-unreachable')
        recordFailure(context, failure)
        throw failure
      }
      const responseText = await readResponseText(response)
      let payload: unknown
      try {
        payload = JSON.parse(responseText)
      } catch (error) {
        const failure = isBudgetTimeout(error)
          ? new ImageGenError('千问生图 API 轮询超时', 'upstream-timeout')
          : nonJsonFailure('千问生图 API 任务接口', pollUrl, response, responseText)
        recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
        throw failure
      }
      if (!response.ok || payload === null || typeof payload !== 'object') {
        const failure = new ImageGenError(asyncErrorMessage(payload, `千问生图 API 任务轮询失败（HTTP ${response.status}）`), 'upstream-rejected')
        recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
        throw failure
      }
      const record = payload as Record<string, unknown>
      const stateText = record.state ?? record.status
      const state = typeof stateText === 'string' ? stateText.toLowerCase() : ''
      if (QWEN_DRAW_FAILED_STATES.has(state)) {
        throw new ImageGenError(asyncErrorMessage(payload, `千问生图 API 任务失败（${state || 'unknown'}）`), 'upstream-rejected')
      }
      if (QWEN_DRAW_DONE_STATES.has(state)) {
        const result = record.result
        if (result !== null && typeof result === 'object' && typeof (result as Record<string, unknown>).url === 'string' && (result as Record<string, unknown>).url !== '') {
          return result as Record<string, unknown>
        }
        throw new ImageGenError('千问生图 API 任务完成但没有返回图片地址', 'upstream-empty')
      }
      if (state !== '' && !QWEN_DRAW_PENDING_STATES.has(state)) {
        throw new ImageGenError(`千问生图 API 返回了未知任务状态：${state}`, 'upstream-invalid')
      }
    } finally {
      budget.dispose()
    }
    await waitForPoll(Math.min(delay, Math.max(1, deadline - Date.now())), signal)
    delay = Math.min(2500, delay * 1.4)
  }
  throw new ImageGenError('千问生图 API 出图超时（240 秒）', 'upstream-timeout')
}

/** Optional Bearer header for 千问生图 API (the service can run without auth). */
function qwenDrawAuthHeaders(upstream: UpstreamConfig): Record<string, string> {
  const key = upstream.apiKey.trim()
  return key === '' ? {} : { authorization: `Bearer ${key}` }
}

/** Upload one reference image to 千问生图 API and return its upload id.
 *  The wrapper takes the raw image bytes (not multipart), checks the magic
 *  header, and returns { ok, id } for the subsequent draw call. */
async function uploadQwenDrawReference(
  baseUrl: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  image: string,
  signal?: AbortSignal,
): Promise<string> {
  const parsed = parseDataUrl(image)
  if (parsed === undefined) throw new ImageGenError('参考图片格式无效', 'edit-image-invalid')
  const bytes = Buffer.from(parsed.base64, 'base64')
  if (bytes.byteLength > MAX_EDIT_IMAGE_BYTES) {
    throw new ImageGenError('参考图片超过 10MB 上限', 'edit-image-too-large')
  }
  const uploadUrl = `${baseUrl}/api/upload`
  const budget = requestSignal(signal, UPSTREAM_TIMEOUT_MS)
  const context = attemptContext(upstream, request, 'generate', uploadUrl, 'POST', undefined, Date.now())
  try {
    let response: Response
    try {
      response = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          ...qwenDrawAuthHeaders(upstream),
          'content-type': parsed.mime,
        },
        body: new Uint8Array(bytes),
        signal: budget.signal,
      })
    } catch (error) {
      const network = networkErrorFields(error)
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('千问生图 API 参考图上传超时（240 秒）', 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(
            `无法上传千问生图 API 参考图：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(uploadUrl)}`,
            'upstream-unreachable',
          )
      recordFailure(context, failure)
      throw failure
    }
    const responseText = await readResponseText(response)
    let payload: unknown
    try {
      payload = JSON.parse(responseText)
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('千问生图 API 参考图上传超时（240 秒）', 'upstream-timeout')
        : nonJsonFailure('千问生图 API 参考图上传', uploadUrl, response, responseText)
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (!response.ok || payload === null || typeof payload !== 'object') {
      const failure = new ImageGenError(
        `${asyncErrorMessage(payload, '千问生图 API 拒绝了参考图')}（HTTP ${response.status} · ${displayUrl(uploadUrl)}）`,
        'upstream-rejected',
      )
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    const record = payload as Record<string, unknown>
    if (record.ok === false) {
      const failure = new ImageGenError(asyncErrorMessage(record, '千问生图 API 拒绝了参考图'), 'upstream-rejected')
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    if (id === '') throw new ImageGenError('千问生图 API 参考图上传没有返回 id', 'upstream-invalid')
    return id
  } finally {
    budget.dispose()
  }
}

/** 一个千问生图请求；n 由并行的单图任务满足。 */
async function generateQwenDrawImages(
  baseUrlInput: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  signal?: AbortSignal,
): Promise<GeneratedImage[]> {
  const baseUrl = qwenDrawBaseUrl(baseUrlInput)
  const model = wireModel(request)
  let referenceIds: string[] = []
  if (request.mode === 'edit') {
    const references = [request.image, ...(request.images ?? [])]
      .filter((image): image is string => typeof image === 'string' && image !== '')
      .slice(0, 5)
    if (references.length === 0) {
      throw new ImageGenError('图生图需要上传参考图片', 'edit-image-missing')
    }
    referenceIds = await Promise.all(references.map(image => uploadQwenDrawReference(baseUrl, upstream, request, image, signal)))
  }
  const size = request.size === '' || request.size === 'auto'
    ? undefined
    : QWEN_DRAW_RATIOS.has(request.size)
      ? request.size
      : request.size === '21:9'
        ? '16:9'
        : undefined
  const megapixels = request.quality === '' || request.quality === 'auto'
    ? undefined
    : QWEN_DRAW_MEGAPIXELS[request.quality.trim().toLowerCase()]
  const body = JSON.stringify({
    prompt: request.prompt,
    model,
    ...referenceIds.length === 1 ? { image_id: referenceIds[0] } : {},
    ...referenceIds.length > 1 ? { image_ids: referenceIds } : {},
    ...size === undefined ? {} : { size },
    ...megapixels === undefined ? {} : { megapixels },
  })
  const count = effectiveCount(request)
  const images = await Promise.all(Array.from({ length: count }, async () => {
    const drawUrl = `${baseUrl}/api/draw`
    const context = attemptContext(upstream, request, 'generate', drawUrl, 'POST', body, Date.now())
    const budget = requestSignal(signal, UPSTREAM_TIMEOUT_MS)
    try {
      let response: Response
      try {
        response = await fetch(drawUrl, {
          method: 'POST',
          headers: {
            ...qwenDrawAuthHeaders(upstream),
            'content-type': 'application/json',
          },
          body,
          signal: budget.signal,
        })
      } catch (error) {
        const network = networkErrorFields(error)
        const failure = isBudgetTimeout(error)
          ? new ImageGenError('千问生图 API 提交超时（240 秒）', 'upstream-timeout')
          : signal?.aborted === true
            ? new ImageGenError('任务已取消', 'cancelled')
            : new ImageGenError(
              `无法连接千问生图 API：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(drawUrl)}`,
              'upstream-unreachable',
            )
        recordFailure(context, failure)
        throw failure
      }
      const responseText = await readResponseText(response)
      let payload: unknown
      try {
        payload = JSON.parse(responseText)
      } catch (error) {
        const failure = isBudgetTimeout(error)
          ? new ImageGenError('千问生图 API 提交超时（240 秒）', 'upstream-timeout')
          : nonJsonFailure('千问生图 API', drawUrl, response, responseText)
        recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
        throw failure
      }
      if (!response.ok || payload === null || typeof payload !== 'object') {
        const failure = new ImageGenError(
          `${asyncErrorMessage(payload, '千问生图 API 拒绝了请求')}（HTTP ${response.status} · ${displayUrl(drawUrl)}）`,
          'upstream-rejected',
        )
        recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
        throw failure
      }
      const record = payload as Record<string, unknown>
      if (record.ok === false) {
        const failure = new ImageGenError(asyncErrorMessage(record, '千问生图 API 拒绝了请求'), 'upstream-rejected')
        recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
        throw failure
      }
      const taskId = typeof record.id === 'string' ? record.id.trim() : ''
      if (taskId === '') throw new ImageGenError('千问生图 API 没有返回任务 id', 'upstream-invalid')
      const result = await pollQwenDrawJob(baseUrl, upstream, request, taskId, signal)
      const resultUrl = typeof result.url === 'string' ? result.url : ''
      if (resultUrl === '') throw new ImageGenError('千问生图 API 任务完成但没有返回图片地址', 'upstream-empty')
      const absoluteUrl = new URL(resultUrl, `${baseUrl}/`).toString()
      const normalized = await normalizeItem({ url: absoluteUrl }, upstream, signal)
      return { b64: normalized.b64, mime: normalized.mime }
    } finally {
      budget.dispose()
    }
  }))
  return images
}

/**
 * ImagineArt image generation (native async contract): submit
 * `POST {base}/image/generate` with a `{ model, input }` envelope, poll
 * `GET {base}/generations/{id}/status`, download `data.images[0].url`.
 * Only the inputs the model declares may be sent — an unknown field is a
 * 400 — so the body is exactly `prompt`, an optional `aspect_ratio`, and
 * `image_urls` on the edit model. Editing is a separate model id
 * (`imagineart-2.0-edit`), so an edit request on the base model switches
 * ids instead of adding a mode flag, and its references upload through
 * the assets endpoint first because `image_urls` takes public URLs only.
 * One generation yields one image; the requested count is satisfied with
 * parallel submissions, like the chat-completions path.
 */
async function generateImagineArtImages(
  baseUrl: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  options: { signal?: AbortSignal },
): Promise<GenerateResult> {
  const model = wireModel(request)
  const promptLimit = promptCharLimit(model)
  if (promptLimit !== null && request.prompt.length > promptLimit) {
    throw new ImageGenError(`ImagineArt 要求提示词不超过 ${promptLimit} 字符（当前 ${request.prompt.length}），请精简后重试`, 'prompt-too-long')
  }
  const editModel = model.toLowerCase().endsWith('-edit')
  let wire = model
  const input: Record<string, unknown> = { prompt: request.prompt }
  const ratio = request.size.trim()
  if (ratio !== '' && ratio !== 'auto') {
    const ratios = /^imagineart-1\.5/i.test(model) ? IMAGINEART_15_RATIOS : IMAGINEART_RATIOS
    if (!ratios.has(ratio)) {
      throw new ImageGenError(`ImagineArt ${model} 不支持 ${ratio} 宽高比，可选：${Array.from(ratios).join(' / ')}`, 'size-unsupported')
    }
    input.aspect_ratio = ratio
  }
  if (request.mode === 'edit') {
    if (!editModel && model.toLowerCase() !== 'imagineart-2.0') {
      throw new ImageGenError(`ImagineArt ${model} 不支持图生图，请改用 imagineart-2.0（编辑时自动切换到 imagineart-2.0-edit）`, 'edit-unsupported')
    }
    const references = [request.image, ...(request.images ?? [])]
      .filter((image): image is string => typeof image === 'string' && image !== '')
    if (references.length === 0) {
      throw new ImageGenError('图生图需要上传参考图片', 'edit-image-missing')
    }
    if (references.length > IMAGINEART_MAX_REFERENCES) {
      throw new ImageGenError(`ImagineArt 图生图最多支持 ${IMAGINEART_MAX_REFERENCES} 张参考图，本次是 ${references.length} 张`, 'edit-image-too-many')
    }
    const decoded = references.map(image => {
      const parsed = parseDataUrl(image)
      if (parsed === undefined) throw new ImageGenError('参考图片格式无效', 'edit-image-invalid')
      if (Buffer.from(parsed.base64, 'base64').byteLength > MAX_EDIT_IMAGE_BYTES) {
        throw new ImageGenError('参考图片超过 10MB 上限', 'edit-image-too-large')
      }
      return parsed
    })
    wire = editModel ? model : `${model}-edit`
    try {
      input.image_urls = await Promise.all(
        decoded.map(reference => uploadImagineArtImage(baseUrl, upstream.apiKey, reference, options.signal)),
      )
    } catch (error) {
      if (options.signal?.aborted === true) throw new ImageGenError('任务已取消', 'cancelled')
      throw new ImageGenError(error instanceof Error ? error.message : 'ImagineArt 参考图片上传失败', 'edit-image-upload-failed')
    }
  } else if (editModel) {
    throw new ImageGenError(`ImagineArt ${model} 需要参考图片，请切换到图生图模式或改用 imagineart-2.0`, 'edit-image-missing')
  }

  const body = JSON.stringify({ model: wire, input })
  const count = effectiveCount(request)
  const batches = await Promise.all(Array.from({ length: count }, async () => {
    const submitUrl = `${baseUrl}/image/generate`
    const context = attemptContext(upstream, request, 'generate', submitUrl, 'POST', body, Date.now())
    const budget = requestSignal(options.signal, UPSTREAM_TIMEOUT_MS)
    try {
      let response: Response
      try {
        response = await fetch(submitUrl, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${upstream.apiKey}`,
            'content-type': 'application/json',
          },
          body,
          signal: budget.signal,
        })
      } catch (error) {
        const network = networkErrorFields(error)
        const failure = isBudgetTimeout(error)
          ? new ImageGenError('ImagineArt 提交超时（240 秒）', 'upstream-timeout')
          : options.signal?.aborted === true
            ? new ImageGenError('任务已取消', 'cancelled')
            : new ImageGenError(
              `无法连接 ImagineArt：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(submitUrl)}`,
              'upstream-unreachable',
            )
        recordFailure(context, failure)
        throw failure
      }
      const responseText = await readResponseText(response)
      let payload: unknown
      try {
        payload = JSON.parse(responseText)
      } catch (error) {
        const failure = isBudgetTimeout(error)
          ? new ImageGenError('ImagineArt 提交超时（240 秒）', 'upstream-timeout')
          : options.signal?.aborted === true
            ? new ImageGenError('任务已取消', 'cancelled')
            : nonJsonFailure('ImagineArt 接口', submitUrl, response, responseText)
        recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
        throw failure
      }
      const generation = imagineArtData(payload)
      if (!response.ok || (payload !== null && typeof payload === 'object' && (payload as Record<string, unknown>).status === 'error')) {
        const failure = new ImageGenError(
          `${upstreamMessage(payload, response.status)}（HTTP ${response.status} · ${displayUrl(submitUrl)}）`,
          response.status === 401 || response.status === 403 ? 'upstream-unauthorized' : 'upstream-rejected',
        )
        recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
        throw failure
      }
      const taskId = typeof generation.id === 'string' ? generation.id.trim() : ''
      if (taskId === '') {
        const failure = new ImageGenError('ImagineArt 没有返回任务 id', 'upstream-invalid')
        recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
        throw failure
      }
      const finished = await pollImagineArtImage(baseUrl, upstream, request, taskId, budget.signal)
      const images = Array.isArray(finished.images) ? finished.images : []
      const urls = images
        .map(item => item !== null && typeof item === 'object' ? (item as Record<string, unknown>).url : undefined)
        .filter((url): url is string => typeof url === 'string' && url !== '')
      if (urls.length === 0) {
        throw new ImageGenError('ImagineArt 任务完成但没有返回图片地址', 'upstream-empty')
      }
      const normalized = await Promise.all(urls.map(async url => {
        const item = await normalizeItem({ url }, upstream, budget.signal)
        return { b64: item.b64, mime: item.mime }
      }))
      return normalized
    } finally {
      budget.dispose()
    }
  }))
  return { images: batches.flat() }
}

/** Poll one ImagineArt generation until it completes or fails. */
async function pollImagineArtImage(
  baseUrl: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  taskId: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const pollUrl = `${baseUrl}/generations/${encodeURIComponent(taskId)}/status`
  const deadline = Date.now() + ASYNC_POLL_MAX_MS
  for (;;) {
    const context = attemptContext(upstream, request, 'poll-task', pollUrl, 'GET', undefined, Date.now())
    let response: Response
    try {
      response = await fetch(pollUrl, {
        headers: { authorization: `Bearer ${upstream.apiKey}` },
        signal,
      })
    } catch (error) {
      const failure = signal?.aborted === true
        ? new ImageGenError('任务已取消', 'cancelled')
        : isBudgetTimeout(error)
          ? new ImageGenError('ImagineArt 任务轮询超时（240 秒）', 'upstream-timeout')
          : new ImageGenError(`无法轮询 ImagineArt 任务：${error instanceof Error ? error.message : String(error)}`, 'upstream-unreachable')
      recordFailure(context, failure)
      throw failure
    }
    const responseText = await readResponseText(response)
    let payload: unknown
    try {
      payload = JSON.parse(responseText)
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('ImagineArt 任务轮询超时（240 秒）', 'upstream-timeout')
        : nonJsonFailure('ImagineArt 任务接口', pollUrl, response, responseText)
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    const generation = imagineArtData(payload)
    const status = typeof generation.status === 'string' ? generation.status.toLowerCase() : ''
    if (!response.ok) {
      // The submission is already billed; a rate-limited or transiently
      // failing poll means wait for the next round, not abandon the job.
      if (retryableResultStatus(response.status) && Date.now() < deadline) {
        await waitForPoll(3_000, signal)
        continue
      }
      const failure = new ImageGenError(
        `${upstreamMessage(payload, response.status)}（HTTP ${response.status} · ${displayUrl(pollUrl)}）`,
        'upstream-rejected',
      )
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (status === 'completed') return generation
    if (status === 'failed' || status === 'error') {
      const failure = new ImageGenError(asyncErrorMessage(payload, 'ImagineArt 生成失败'), 'upstream-rejected')
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (status !== 'pending' && status !== 'processing') {
      const failure = new ImageGenError(`ImagineArt 返回了未知任务状态：${status || '（空）'}`, 'upstream-invalid')
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (Date.now() >= deadline) {
      throw new ImageGenError('ImagineArt 任务轮询超时（240 秒）', 'upstream-timeout')
    }
    await waitForPoll(3_000, signal)
  }
}

/**
 * MiniMax image-01 (native `/image_generation`): one JSON request that batches
 * up to 9 images and returns them inline as base64. Image-to-image rides the
 * `subject_reference` array (a character reference, data URL accepted). The
 * endpoint answers HTTP 200 even on failure, so `base_resp.status_code` is the
 * real verdict.
 */
async function generateMiniMaxImage(
  baseUrl: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  options: { signal?: AbortSignal },
): Promise<GenerateResult> {
  const model = wireModel(request)
  // image-01 rejects long prompts upstream ("prompt length must be less than
  // 1500"); fail fast with a clear local message instead of a wasted round trip.
  const promptLimit = promptCharLimit(model)
  if (promptLimit !== null && request.prompt.length >= promptLimit) {
    throw new ImageGenError(`MiniMax image-01 要求提示词少于 ${promptLimit} 字符（当前 ${request.prompt.length}），请精简后重试`, 'prompt-too-long')
  }
  const body: Record<string, unknown> = {
    model,
    prompt: request.prompt,
    response_format: 'base64',
  }
  const ratio = request.size.trim()
  if (ratio !== '' && ratio !== 'auto') {
    if (!MINIMAX_RATIOS.has(ratio)) {
      throw new ImageGenError(`MiniMax image-01 不支持 ${ratio} 宽高比，可选：${Array.from(MINIMAX_RATIOS).join(' / ')}`, 'size-unsupported')
    }
    body.aspect_ratio = ratio
  }
  const count = Math.min(MINIMAX_MAX_N, clampCount(request.n))
  if (count > 1) body.n = count
  if (request.mode === 'edit') {
    if (typeof request.image !== 'string' || request.image === '') {
      throw new ImageGenError('图生图需要上传参考图片', 'edit-image-missing')
    }
    const parsed = parseDataUrl(request.image)
    if (parsed === undefined) throw new ImageGenError('参考图片格式无效', 'edit-image-invalid')
    const bytes = Buffer.from(parsed.base64, 'base64')
    if (bytes.byteLength > MAX_EDIT_IMAGE_BYTES) {
      throw new ImageGenError('参考图片超过 10MB 上限', 'edit-image-too-large')
    }
    // image-01 takes exactly one character reference per request.
    body.subject_reference = [{ type: 'character', image_file: request.image }]
  }

  const budget = requestSignal(options.signal, UPSTREAM_TIMEOUT_MS)
  try {
    let response: Response
    const requestUrl = `${baseUrl}/image_generation`
    const context = attemptContext(upstream, request, 'generate', requestUrl, 'POST', JSON.stringify(body), Date.now())
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${upstream.apiKey.trim()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: budget.signal,
      })
    } catch (error) {
      const network = networkErrorFields(error)
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('上游接口响应超时（240 秒）', 'upstream-timeout')
        : options.signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(
            `无法连接上游接口：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(requestUrl)}`,
            'upstream-unreachable',
          )
      recordFailure(context, failure)
      throw failure
    }

    let payload: unknown
    const responseText = await readResponseText(response)
    try {
      payload = JSON.parse(responseText)
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('上游接口响应超时（240 秒）', 'upstream-timeout')
        : options.signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : nonJsonFailure('上游接口', requestUrl, response, responseText)
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (payload === null || typeof payload !== 'object') {
      const failure = new ImageGenError(
        `${upstreamMessage(payload, response.status)}（HTTP ${response.status} · ${displayUrl(requestUrl)}）`,
        'upstream-rejected',
      )
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    const record = payload as Record<string, unknown>
    const baseResp = record.base_resp
    if (baseResp !== null && typeof baseResp === 'object') {
      const status = (baseResp as Record<string, unknown>).status_code
      if (typeof status === 'number' && status !== 0) {
        const msg = (baseResp as Record<string, unknown>).status_msg
        throw new ImageGenError(
          `MiniMax 拒绝请求（${status}）：${typeof msg === 'string' && msg !== '' ? msg : 'unknown error'}`,
          status === 1004 || status === 2049 ? 'upstream-unauthorized' : 'upstream-rejected',
        )
      }
    }
    if (!response.ok) throw new ImageGenError(upstreamMessage(payload, response.status), 'upstream-rejected')

    const data = record.data
    const b64s = data !== null && typeof data === 'object' && Array.isArray((data as Record<string, unknown>).image_base64)
      ? ((data as Record<string, unknown>).image_base64 as unknown[]).filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : []
    const urls = data !== null && typeof data === 'object' && Array.isArray((data as Record<string, unknown>).image_urls)
      ? ((data as Record<string, unknown>).image_urls as unknown[]).filter((item): item is string => typeof item === 'string' && item !== '')
      : []
    if (b64s.length === 0 && urls.length === 0) {
      throw new ImageGenError('上游响应缺少图片内容', 'upstream-empty')
    }
    const images: GeneratedImage[] = b64s.map(raw => {
      const b64 = bareBase64(raw)
      return { b64, mime: detectImageMime(Buffer.from(b64, 'base64')) ?? 'image/jpeg' }
    })
    for (const url of urls) {
      const normalized = await normalizeItem({ url }, upstream, options.signal)
      images.push({ b64: normalized.b64, mime: normalized.mime })
    }
    return { images }
  } finally {
    budget.dispose()
  }
}

/** Resolve the exact Chat Completions endpoint for a channel. */
function chatEndpointUrl(upstream: UpstreamConfig, baseUrl: string): string {
  if (isChatCompletionsUrl(baseUrl)) return baseUrl
  if (upstream.apiUrlFull === true) return baseUrl
  return `${baseUrl}/chat/completions`
}

/** One chat-protocol image request; image count is satisfied by parallel calls. */
async function requestOneChatImage(
  upstream: UpstreamConfig,
  baseUrl: string,
  request: GenerateRequest,
  signal?: AbortSignal,
): Promise<GeneratedImage[]> {
  const content = request.mode === 'edit'
    ? [
        { type: 'text', text: request.prompt },
        ...[request.image, ...(request.images ?? [])]
          .filter((value): value is string => typeof value === 'string' && value !== '')
          .slice(0, 5)
          .map(url => ({ type: 'image_url', image_url: { url } })),
      ]
    : request.prompt
  const budget = requestSignal(signal, UPSTREAM_TIMEOUT_MS)
  try {
    let response: Response
    const requestUrl = chatEndpointUrl(upstream, baseUrl)
    const requestBody = JSON.stringify({
      model: wireModel(request),
      messages: [{ role: 'user', content }],
      stream: false,
    })
    const context = attemptContext(upstream, request, 'chat', requestUrl, 'POST', requestBody, Date.now())
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${upstream.apiKey.trim()}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: requestBody,
        signal: budget.signal,
      })
    } catch (error) {
      const network = networkErrorFields(error)
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('上游接口响应超时（240 秒）', 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(
            `无法连接上游接口：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(requestUrl)}`,
            'upstream-unreachable',
          )
      recordFailure(context, failure)
      throw failure
    }

    let payload: unknown
    // Parsing reads the RAW body: a chat image response carries base64 images.
    const responseText = await readResponseText(response)
    try {
      payload = JSON.parse(responseText)
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError('上游接口响应超时（240 秒）', 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : nonJsonFailure('上游接口', requestUrl, response, responseText)
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (!response.ok || payload === null || typeof payload !== 'object') {
      const failure = new ImageGenError(
        `${upstreamMessage(payload, response.status)}（HTTP ${response.status} · ${displayUrl(requestUrl)}）`,
        'upstream-rejected',
      )
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }

    const items = chatImageItemsOf(payload as Record<string, unknown>)
    if (items.length === 0) {
      const detail = chatErrorTextOf(payload as Record<string, unknown>)
      const failure = new ImageGenError(detail?.slice(0, 1200) || 'Chat Completions 响应中没有可用的图片结果', 'upstream-empty')
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    return await Promise.all(items.map(item => normalizeItem(item, upstream, signal)))
  } finally {
    budget.dispose()
  }
}

/** Run N parallel Chat Completions image calls and flatten the result. */
async function generateChatCompletionImages(
  upstream: UpstreamConfig,
  baseUrl: string,
  request: GenerateRequest,
  signal?: AbortSignal,
): Promise<GeneratedImage[]> {
  const count = effectiveCount(request)
  const batches = await Promise.all(
    Array.from({ length: count }, () => requestOneChatImage(upstream, baseUrl, request, signal)),
  )
  return batches.flat()
}

/**
 * Forward one generate request to the configured endpoint. The requested image
 * count is satisfied with N parallel single-image requests (the `n` batch
 * parameter is never sent, because Responses-API-based gateways reject it as
 * `tools[0].n`), then the results are flattened in order.
 */
export async function generateImage(upstream: UpstreamConfig, request: GenerateRequest, options: { signal?: AbortSignal } = {}): Promise<GenerateResult> {
  const configuredBaseUrl = upstream.apiUrl.trim().replace(/\/+$/, '')
  const baseUrl = normalizeModelScopeBaseUrl(configuredBaseUrl, upstream.apiUrlFull === true)
  if (baseUrl === '') throw new ImageGenError('api_url 未配置：请先在「设置 → 生图配置」中填写', 'config-missing')
  const protocol = resolveChannelProtocol(baseUrl, upstream.protocol)
  // 千问生图 API 可以关闭鉴权（首页现在明确写「无需鉴权」）；其余协议仍必须有 Key。
  if (upstream.apiKey.trim() === '' && protocol !== 'qwen-draw') {
    throw new ImageGenError('api_key 未配置：请先在「设置 → 生图配置」中填写', 'config-missing')
  }
  assertGifRequestSupported(request, wireModel(request))
  if (protocol === 'google-native') {
    // Gemini image models answer :generateContent with stills only; a GIF
    // request here would pay for a still the history labels an animation.
    if (request.outputFormat === 'gif') {
      throw new ImageGenError('当前渠道走 Google 原生协议，不支持 GIF 动图：请改用 /images/generations 渠道', 'gif-protocol-unsupported')
    }
    return { images: await generateGoogleNativeImages(upstream, baseUrl, request, options.signal) }
  }
  if (protocol === 'chat-completions') {
    // This body carries only model/messages/stream — there is no output_format
    // to send — so even a GIF-capable model answers with a still here, and the
    // history would label that still as an animation the user paid for.
    if (request.outputFormat === 'gif') {
      throw new ImageGenError('当前渠道走 chat/completions 协议，不支持 GIF 动图：请改用 /images/generations 渠道', 'gif-protocol-unsupported')
    }
    return { images: await generateChatCompletionImages(upstream, baseUrl, request, options.signal) }
  }
  if (protocol === 'qwen-draw') {
    if (request.outputFormat === 'gif') {
      throw new ImageGenError('千问生图 API 不支持 GIF 动图', 'gif-protocol-unsupported')
    }
    return { images: await generateQwenDrawImages(baseUrl, upstream, request, options.signal) }
  }
  // A complete URL is an explicit escape hatch to the exact provider endpoint:
  // use the generic OpenAI-compatible request shape instead of native family
  // routing or appending another path.
  if (upstream.apiUrlFull !== true) {
    // ModelScope exposes Qwen models through the OpenAI-compatible image API,
    // not DashScope's native multimodal-generation contract.
    if (!isModelScopeInference(baseUrl) && isQwenImage(wireModel(request))) return generateQwenImage(baseUrl, upstream, request, options)
    if (isMiniMaxImage(wireModel(request))) return generateMiniMaxImage(baseUrl, upstream, request, options)
    if (isImagineArtImage(wireModel(request))) return generateImagineArtImages(baseUrl, upstream, request, options)
    if (request.mode === 'edit' && isZhipuImage(wireModel(request))) {
      throw new ImageGenError('智谱 GLM-Image 当前仅支持文生图，请切换到文生图模式或选择支持图生图的模型', 'edit-unsupported')
    }
  }
  const params = effectiveParams(request, upstream)
  const count = effectiveCount(request)
  const batches = await Promise.all(
    Array.from({ length: count }, () => requestOneImage(baseUrl, upstream, request, params, options.signal)),
  )
  return { images: batches.flat() }
}

/**
 * The URL actually handed to fetch, with any query string dropped: the
 * diagnostics panel exists to answer "which address did it call", and a signed
 * query would leak credentials into a bug report.
 */
function displayUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return url.split('?')[0] ?? url
  }
}

/**
 * The failure for a body that would not parse as JSON, with the address and
 * the body's shape in the message (#48).
 *
 * Every parse site used to hand-build `（HTTP 404）`, which named neither the
 * URL that was called nor the fact that an HTML page came back — so a channel
 * whose base URL omitted `/v1` reported "non-JSON response" with nothing the
 * user could act on. The wording lives in `upstream-diagnosis.ts` so the image
 * engine, the video engine and model discovery cannot drift apart again.
 *
 * The error CODE stays `upstream-invalid`: callers and the diagnostics panel
 * key off it, and this change is about the sentence, not the classification.
 */
function nonJsonFailure(label: string, url: string, response: Response, body: string): ImageGenError {
  return new ImageGenError(
    diagnoseNonJsonBody({
      label,
      url,
      status: response.status,
      contentType: response.headers.get('content-type') ?? '',
      text: body,
    }),
    'upstream-invalid',
  )
}

/**
 * Everything one attempt needs to be recorded on failure. The engine's request
 * sites all share this shape so every failure path lands in the diagnostics
 * buffer with the same fields — the reporter of #38 had no way to tell a bad
 * URL from a refused connection, and that distinction is the whole point.
 */
interface AttemptContext {
  phase: DiagnosticPhase
  channel: string
  model: string
  mode: string
  url: string
  method: string
  hadAuth: boolean
  apiUrlFull?: boolean
  requestExcerpt?: string
  requestBytes?: number
  startedAt: number
}

/** Record a failed attempt against the diagnostics buffer. */
function recordFailure(context: AttemptContext, error: ImageGenError, options: {
  status?: number
  bodyExcerpt?: string
  responseBytes?: number
} = {}): void {
  const network = networkErrorFields(error)
  recordDiagnostic({
    phase: context.phase,
    channel: context.channel,
    model: context.model,
    mode: context.mode,
    url: context.url,
    method: context.method,
    status: options.status,
    errorCode: network.errorCode,
    failureCode: error.code,
    message: error.message,
    bodyExcerpt: options.bodyExcerpt,
    requestExcerpt: context.requestExcerpt,
    requestBytes: context.requestBytes,
    responseBytes: options.responseBytes,
    durationMs: Date.now() - context.startedAt,
    hadAuth: context.hadAuth,
    apiUrlFull: context.apiUrlFull,
  })
  // The same moment, a second destination. Diagnostics answer "what happened";
  // this answers "how often does this combination fail", and the answer has to
  // outlive the process. Fire-and-forget: a signal write must never turn one
  // upstream failure into two.
  void recordSignal({
    kind: 'failure',
    pipeline: 'image',
    model: context.model,
    channel: context.channel,
    mode: context.mode,
    failureCode: error.code,
    source: 'auto',
  }).catch(() => { /* the diagnostics row above is the durable record of truth */ })
}

/** Build the attempt context for one upstream call. */
function attemptContext(
  upstream: UpstreamConfig,
  request: GenerateRequest,
  phase: DiagnosticPhase,
  url: string,
  method: string,
  body: BodyInit | undefined,
  startedAt: number,
): AttemptContext {
  return {
    phase,
    channel: upstream.channelName?.trim() || '默认渠道',
    model: wireModel(request),
    mode: request.mode,
    url: displayUrl(url),
    method,
    hadAuth: upstream.apiKey.trim() !== '',
    ...upstream.apiUrlFull === true ? { apiUrlFull: true } : {},
    requestExcerpt: requestExcerptFor(request, body),
    requestBytes: bodyByteLength(body),
    startedAt,
  }
}

/**
 * The request excerpt worth keeping. Reference images are stripped (they are
 * megabytes of base64 already summarised by requestBytes), keeping the shape
 * and the prompt so the panel shows what was actually asked for.
 */
function requestExcerptFor(request: GenerateRequest, body: BodyInit | undefined): string | undefined {
  if (typeof body === 'string') return excerptOf(body)
  // multipart edits: no cheap text to quote, so describe the request instead.
  const shape: Record<string, unknown> = {
    mode: request.mode,
    model: wireModel(request),
    prompt: request.prompt,
    size: request.size,
    quality: request.quality,
    n: request.n,
  }
  if (request.image !== undefined) shape.referenceImages = 1 + (request.images?.length ?? 0)
  return excerptOf(shape)
}

/** Human-readable failure message from an upstream error payload. */
function upstreamMessage(payload: unknown, status: number): string {
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    const error = record.error
    if (error !== null && typeof error === 'object') {
      const message = (error as Record<string, unknown>).message
      if (typeof message === 'string' && message !== '') return message
    }
    if (typeof record.message === 'string' && record.message !== '') return record.message
    if (typeof record.error === 'string' && record.error !== '') return record.error
  }
  return `上游接口拒绝请求（HTTP ${status}）`
}

/** File extension for a MIME type (multipart reference image). */
function extensionOf(mime: string): string {
  switch (mime.split(';')[0]!.trim()) {
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
    case 'image/png':
    default: return 'png'
  }
}
