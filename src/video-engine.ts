/**
 * Video generation engine: the async submit → poll → download contract for
 * each supported video family.
 *
 * Video is fundamentally different from the synchronous image engine next to
 * this file:
 *  - the upstream call returns a *task id*, not pixels, so the engine polls
 *    until the provider reports a terminal state;
 *  - the finished asset is a clip served from a URL, so the engine downloads
 *    the bytes instead of returning base64 (a 5s clip base64-inflated would
 *    be far too large to keep in a JSON response).
 *
 * Family request/response shapes below are recorded from measured upstream
 * behavior, not from provider documentation — the docs are wrong in three
 * places that are noted inline at the code that compensates for them.
 *
 * Framework-free apart from the platform fetch/AbortSignal, so the host route
 * layer can drive it directly.
 */

import type { UpstreamConfig } from './engine.ts'
import {
  clampVideoSeconds,
  describeVideoModel,
  isComemoeVideoModel,
  normalizeVideoResolution,
  type VideoCatalogEntry,
} from './video-model-catalog.ts'
import {
  SNAPGEN_API_BASE,
  SnapgenError,
  SnapgenSession,
  fetchSnapgenHistory,
  mintSnapgenTurnstile,
  parseSnapgenCredentials,
  snapgenWire,
  snapgenWireParams,
  submitSnapgenVideo,
} from './snapgen-engine.ts'
import {
  bodyByteLength,
  excerptOf,
  networkErrorFields,
  readResponseText,
  recordDiagnostic,
  type DiagnosticPhase,
} from './diagnostics-store.ts'
import { recordSignal } from './signal-store.ts'
import { bodyShapeOf, diagnoseNonJsonBody } from './upstream-diagnosis.ts'
import type { VideoGenerateRequest, VideoMode, VideoResolution } from './protocol.ts'
import { imagineArtData, uploadImagineArtImage } from './imagineart.ts'

/** A video generation failure with a user-presentable message. */
export class VideoGenError extends Error {
  /** Stable wire code. */
  readonly code: string
  /**
   * Whether retrying the exact same request could plausibly succeed. Only the
   * poll loop reads this: a transient status (5xx / rate limit) is retried
   * against the same deadline, everything else is surfaced as-is.
   */
  readonly retryable: boolean
  /**
   * The HTTP status, when the failure came with one.
   *
   * Carried on the error because the poll loop only ever sees the error, never
   * the response: a retryable status that does NOT recover still has to be
   * recorded with its wire code, and "503 five times running" and "429 five
   * times running" are different conversations (#38, video parity).
   */
  readonly status?: number

  constructor(message: string, code = 'video-failed', retryable = false, status?: number) {
    super(message)
    this.name = 'VideoGenError'
    this.code = code
    this.retryable = retryable
    this.status = status
  }
}

/**
 * Whether a family can stop a render on the PROVIDER's side (#10-2).
 *
 * Every entry is `'unsupported'` on purpose, and this is measured rather than
 * lazy:
 *
 *  - The request shapes in this file were recorded from observed upstream
 *    behaviour; the repository has never seen a cancel/delete call from any of
 *    these providers, so there is no path to copy.
 *  - OpenAI's Videos API is the one family whose documentation we could check
 *    from a primary source: `DELETE /videos/{id}` is documented as
 *    "permanently delete a completed or failed video and its stored assets" —
 *    it removes an artifact that already exists, it does not abort a render in
 *    progress. Calling it on a running task is therefore not a cancel, and
 *    claiming otherwise would let the user believe the billing stopped.
 *
 * Consequence, and the reason this table exists as data rather than as an `if`:
 * adding a real endpoint for a family is a one-line change here plus a branch in
 * {@link cancelRemoteVideo}; nothing in the queue or the panel has to learn a new
 * concept.
 */
const REMOTE_CANCEL: Record<string, 'supported' | 'unsupported'> = {
  agnes: 'unsupported',
  comemoe: 'unsupported',
  'openai-video': 'unsupported',
  seedance: 'unsupported',
  xai: 'unsupported',
  minimax: 'unsupported',
  qihang: 'unsupported',
  unknown: 'unsupported',  snapgen: 'unsupported',
  muse: 'unsupported',
  imagineart: 'unsupported',

}

/** The families this build knows how to cancel remotely (none, today). */
export function cancelableFamilies(): string[] {
  return Object.keys(REMOTE_CANCEL).filter(family => REMOTE_CANCEL[family] === 'supported')
}

/**
 * Ask the provider to stop one render, when this build knows how.
 *
 * Returns the honest outcome: `'unsupported'` means no request was made and the
 * provider is very likely still rendering and billing, `'stopped'` means the
 * provider acknowledged, `'unconfirmed'` means the request failed or its answer
 * was unusable. It never throws — the caller has already told the user the task
 * is cancelled locally, and a cancel that fails must not resurrect it.
 *
 * @param upstream credentials for the channel the render was submitted through.
 * @param target the provider task id plus its family and model, for diagnostics.
 */
export async function cancelRemoteVideo(
  upstream: VideoUpstreamConfig,
  target: { taskId: string; family: string; model: string; mode: string; signal?: AbortSignal },
): Promise<'stopped' | 'unconfirmed' | 'unsupported'> {
  if (target.taskId.trim() === '') return 'unsupported'
  if ((REMOTE_CANCEL[target.family] ?? 'unsupported') !== 'supported') return 'unsupported'
  // 每个协议族都是 'unsupported' 时这里走不到。等某一天真测到了取消端点，
  // 把那个族改成 'supported'，再在这里补发请求并把结果映射成
  // 'stopped' / 'unconfirmed'——不要在那之前先写一段猜出来的 DELETE。
  return 'unsupported'
}

/** Upstream credentials for one video request (mirrors the image upstream). */
export type VideoUpstreamConfig = UpstreamConfig

/** One downloaded clip, ready for the store to persist. */
export interface VideoBytes {
  bytes: Buffer
  mime: string
  /**
   * The provider's own result URL. Retained so a local persistence failure
   * still leaves the user a playable link for a render they already paid for.
   */
  sourceUrl: string
  duration?: number
  poster?: string
  revisedPrompt?: string
}

/** Successful engine outcome. */
export interface VideoEngineResult {
  videos: VideoBytes[]
}

/** Total budget for one submit call (submitting is fast; rendering is not). */
const SUBMIT_TIMEOUT_MS = 120_000

/** Budget for downloading one finished clip. */
const DOWNLOAD_TIMEOUT_MS = 300_000

/** Cap on one downloaded clip, in bytes (safety valve against a bad URL). */
const MAX_VIDEO_BYTES = 512 * 1024 * 1024

/**
 * Status codes worth one more poll. Rendering takes minutes, and the status
 * endpoint is a third party: a 5xx or a rate limit there says "ask again",
 * not "this render failed". Everything else — notably 401/403/404 — is a
 * permanent answer and must reach the user unchanged.
 */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])

/**
 * Poll budgets per family. Rendering a short clip is slow: Agnes took several
 * minutes in testing and comemoe took ~9 minutes for a 5s clip, so the poll
 * deadline is generous and the interval is family-tuned rather than shared
 * with the image path.
 */
const POLL_POLICY: Record<string, { intervalMs: number; deadlineMs: number }> = {
  // Agnes documents a 1-2s poll cadence, and its render queue can sit in
  // `queued` for a long time (measured: a 4s clip still queued after 35
  // minutes), so the 20-minute ceiling used to time out on renders that were
  // still coming. Match the documented cadence and give the queue room.
  agnes: { intervalMs: 2_000, deadlineMs: 40 * 60_000 },
  // comemoe measured at ~522s for a 5s clip: allow a much longer deadline and
  // a slower poll so a long render does not hammer the status endpoint.
  comemoe: { intervalMs: 6_000, deadlineMs: 40 * 60_000 },
  'openai-video': { intervalMs: 5_000, deadlineMs: 20 * 60_000 },
  // Seedance renders 5s clips in roughly a minute or two, but 1080p/long
  // durations queue: keep the same interval and a 30-minute ceiling.
  seedance: { intervalMs: 5_000, deadlineMs: 30 * 60_000 },
  // xAI renders take "up to several minutes"; the default poll cadence is fine,
  // the deadline matches the other async video families.
  xai: { intervalMs: 5_000, deadlineMs: 20 * 60_000 },
  // snapgen answers with a history uuid and a numeric status; measured renders
  // of a 6s clip landed in 1-2 minutes, and a queue slot can add a wait, so the
  // shared cadence with a 20-minute ceiling is enough.
  snapgen: { intervalMs: 5_000, deadlineMs: 20 * 60_000 },
  // Muse measured at 1-2 minutes for a 5s clip; the shared cadence with the
  // same ceiling covers a queue slot as well.
  muse: { intervalMs: 5_000, deadlineMs: 20 * 60_000 },
  // MiniMax-H3 measured at ~3 minutes for a 5s clip; the documented advice is
  // to poll every 5-10s, so the shared cadence with a longer ceiling covers a
  // queue slot without hammering the status endpoint.
  minimax: { intervalMs: 5_000, deadlineMs: 30 * 60_000 },
  // A local tela render starts immediately (no queue slot) but the GPU is the
  // render farm: measured ~3 minutes for a 5s clip on a 22GB Turing card with
  // the INT4 checkpoint, and ~90 minutes for 30s (720 frames). Poll slowly --
  // the host is one machine, not a fleet -- and give a three-hour ceiling so
  // a long clip is never declared dead while it is still rendering.
  tela: { intervalMs: 20_000, deadlineMs: 180 * 60_000 },
  // 启航AIGC documents a 3s cadence and asks clients to keep polling for at
  // least an hour; Wan renders queue for minutes and a long clip can take
  // longer than the other families' ceilings.
  qihang: { intervalMs: 3_000, deadlineMs: 60 * 60_000 },
  // ImagineArt documents a 5s video poll cadence and stopping after about
  // ten minutes; the ceiling matches the other async families so a queued
  // render is not dropped at the documented suggestion.
  imagineart: { intervalMs: 5_000, deadlineMs: 20 * 60_000 },
  unknown: { intervalMs: 5_000, deadlineMs: 20 * 60_000 },
}

/** Whether a model id is a wired-up video family (the route/tool gate). */
export function isVideoModel(model: string): boolean {
  const family = describeVideoModel(model).family
  return family !== 'unknown'
}

/** Reference frames a request carries, decoded from data URLs. */
interface DecodedReferences {
  /** Single primary reference (image / first frame). */
  primary?: { mime: string; base64: string }
  /** All reference frames in order. */
  all: Array<{ mime: string; base64: string }>
}

/** Reject a data URL we cannot send upstream. */
function requireDataUrl(value: string, what: string): { mime: string; base64: string } {
  const match = /^data:([^;,]+)?;base64,(.*)$/s.exec(value.trim())
  if (match === null || match[2] === undefined || match[2] === '') {
    throw new VideoGenError(`${what}不是有效的 base64 图片数据`, 'video-bad-reference')
  }
  return { mime: match[1] ?? 'image/png', base64: match[2] }
}

/** Decode the reference frames this request's mode actually uses. */
function referencesOf(request: VideoGenerateRequest): DecodedReferences {
  const all: Array<{ mime: string; base64: string }> = []
  const push = (value: string | undefined, what: string): void => {
    if (value === undefined || value.trim() === '') return
    all.push(requireDataUrl(value, what))
  }
  switch (request.mode) {
    case 'image':
      push(request.image, '参考图片')
      break
    case 'keyframe':
      push(request.firstFrame, '首帧图片')
      push(request.lastFrame, '尾帧图片')
      break
    case 'reference':
      push(request.image, '参考图片')
      for (const extra of request.images ?? []) push(extra, '参考图片')
      break
    default:
      break
  }
  return { ...all.length > 0 ? { primary: all[0]! } : {}, all }
}

/** A data URL for one decoded reference (the wire form providers expect). */
function dataUrlOf(reference: { mime: string; base64: string }): string {
  return `data:${reference.mime};base64,${reference.base64}`
}

/**
 * Seedance's accepted durations.
 *
 * The panel offers 5 and 10 seconds; 2.x accepts 4-15 and 1.0 accepts 2-12.
 * A value outside the window is CLAMPED rather than rejected: the panel's own
 * options are valid on every id, but a caller (Agent tool, graph runner) can
 * pass anything, and a 400 from the provider explains nothing.
 */
function seedanceSeconds(model: string, seconds: number): number {
  const seedance2 = /seedance[-_.]?2/i.test(model)
  const min = seedance2 ? 4 : 2
  const max = seedance2 ? 15 : 12
  return Math.min(max, Math.max(min, Math.round(seconds)))
}

/**
 * Seedance resolutions, lowercase, narrowed for the fast/mini ids.
 *
 * `doubao-seedance-2-0-fast-*` and `-mini-*` reject 1080p and 4k upstream, so
 * asking for 1080P on those would be a guaranteed 400 — downgrade to 720p.
 */
function seedanceResolution(model: string, resolution: VideoResolution): string {
  // The id is `doubao-seedance-2-0-fast-260128`: a minor version sits between
  // the major and the tier word, so `2-fast` alone never matches.
  const light = /seedance[-_.]?2(?:[-_.]\d+)*[-_.](?:fast|mini)/i.test(model)
  if (light) return resolution === '480P' ? '480p' : '720p'
  return resolution.toLowerCase()
}

/** Wan 3.0 on 启航AIGC: integer seconds, 4-30 inclusive. */
function qihangSeconds(seconds: number): number {
  return Math.min(30, Math.max(4, Math.round(seconds)))
}

/** Map the panel's video mode onto 启航's mode vocabulary. */
function qihangMode(mode: VideoMode, referenceCount: number): string {
  if (mode === 'text') return 'text-to-video'
  if (mode === 'reference') return 'reference'
  if (mode === 'keyframe') {
    // `first-last` is a two-frame mode; a keyframe request with only a first
    // frame is a first-frame request, and sending it as first-last would make
    // the gateway reject a render that has everything it needs.
    return referenceCount >= 2 ? 'first-last' : 'first-frame'
  }
  return 'first-frame'
}

/** Wan 3.0 accepts at most ten reference images per request. */
const MAX_QIHANG_REFERENCES = 10

/** Map the panel's video mode onto a family's own mode vocabulary. */
function familyMode(family: string, mode: VideoMode): string {
  if (family === 'agnes') {
    // Agnes speaks 'text' | 'keyframe' | 'reference'; a single image-to-video
    // frame is sent as a one-element reference list.
    if (mode === 'text') return 'text'
    if (mode === 'keyframe') return 'keyframe'
    return 'reference'
  }
  return mode === 'text' ? 'text' : 'image'
}

/** Resolve the request URL: base URL + path, or the exact configured URL. */
function endpointUrl(upstream: VideoUpstreamConfig, baseUrl: string, path: string): string {
  // `apiUrlFull` means "this is the exact submit URL". It used to apply only to
  // the `/videos` path, which made the switch silently do nothing for a family
  // whose submit path differs (xAI's `/videos/generations`).
  return upstream.apiUrlFull === true ? baseUrl : `${baseUrl}${path}`
}

/**
 * Submit and status paths for one family.
 *
 * xAI is the odd one out: it serves `POST /videos/generations` and returns a
 * `request_id`, while polling is the same `GET /videos/{id}` every other family
 * uses. Posting to `/videos` — what the generic family did — answers 404 (#5).
 */
const VIDEO_PATHS: Record<string, { submit: string; status: string }> = {
  xai: { submit: '/videos/generations', status: '/videos/{id}' },
  // Volcengine Ark's task API: create under the collection, read one by id.
  seedance: { submit: '/contents/generations/tasks', status: '/contents/generations/tasks/{id}' },
  // 启航AIGC: flat parameters on submit, one shared task reader for every
  // modality under `/tasks/{id}`.
  qihang: { submit: '/videos/generations', status: '/tasks/{id}' },
  // ImagineArt: one async contract for every modality -- submit under
  // `/video/generate`, poll the shared generation reader.
  imagineart: { submit: '/video/generate', status: '/generations/{id}/status' },
}

/**
 * The status URL for a task id.
 *
 * `apiUrlFull` names the exact SUBMIT url, so the status url is derived from it
 * rather than from the base: without this, a user who configured
 * `https://api.x.ai/v1/videos/generations` got polled at
 * `…/videos/generations/videos/{id}`, which is a 404 every time (#5).
 */
function statusUrlFor(upstream: VideoUpstreamConfig, baseUrl: string, family: string, taskId: string): string {
  const path = (VIDEO_PATHS[family]?.status ?? '/videos/{id}').replace('{id}', encodeURIComponent(taskId))
  if (upstream.apiUrlFull !== true) return `${baseUrl}${path}`
  // Trim the submit path off the configured URL; its origin+prefix is the base.
  const configured = baseUrl.replace(/\/+$/, '')
  const submitPath = VIDEO_PATHS[family]?.submit ?? '/videos'
  const base = configured.endsWith(submitPath)
    ? configured.slice(0, configured.length - submitPath.length)
    : configured
  return `${base}${path}`
}

/**
 * Resolve a provider-supplied result URL against the configured API base.
 *
 * Most families answer with an absolute CDN URL, but some (Muse) answer with a
 * RELATIVE path such as `/v1/videos/{id}/content` meant to be resolved against
 * whichever host issued the task. Left relative it breaks twice: the download
 * `fetch` cannot parse it at all, and the same-origin check throws inside
 * `new URL` and silently drops the key that endpoint requires (401).
 */
function resolveResultUrl(value: string, apiUrl: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value
  try {
    return new URL(value, apiUrl.endsWith('/') ? apiUrl : `${apiUrl}/`).href
  } catch {
    return value
  }
}

/** Whether a URL lives on the same origin as the configured API base. */
function isSameOriginAsApi(value: string, apiUrl: string): boolean {
  try {
    return new URL(value).origin === new URL(apiUrl).origin
  } catch {
    return false
  }
}

/** One abort signal with a budget, disposed by the caller. */
function requestSignal(source: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const abortFromSource = (): void => { controller.abort(source?.reason) }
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

/** Sleep that rejects immediately when the caller aborts. */
function waitForPoll(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) { reject(new VideoGenError('视频生成已取消', 'video-cancelled')); return }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new VideoGenError('视频生成已取消', 'video-cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Pull a human error string out of any provider error shape. */
function errorTextOf(payload: Record<string, unknown>, fallback: string): string {
  const error = payload.error
  if (typeof error === 'string' && error !== '') return error
  if (error !== null && typeof error === 'object') {
    const message = (error as Record<string, unknown>).message
    if (typeof message === 'string' && message !== '') return message
  }
  for (const key of ['message', 'msg', 'detail']) {
    const value = payload[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return fallback
}

/**
 * Read a JSON body AND keep its raw text for the diagnostics record.
 *
 * The body can only be consumed once, so the two consumers share one read:
 * parsing needs the RAW text, and the record needs a redacted excerpt of the
 * same text. Reading it twice would silently return an empty excerpt for every
 * non-2xx response, which is exactly the case the record exists for.
 */
async function readJsonWithText(response: Response): Promise<{ payload: Record<string, unknown>; text: string; bodyIsJson: boolean }> {
  const text = await readResponseText(response)
  if (text.trim() === '') return { payload: {}, text, bodyIsJson: true }
  try {
    const parsed: unknown = JSON.parse(text)
    return {
      payload: parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {},
      text,
      bodyIsJson: true,
    }
  } catch {
    // A non-JSON body is either an HTML error page or — the case measured
    // against a gateway whose base URL omitted `/v1` — the site's own homepage
    // served with 200. The shape comes from the shared classifier so this engine
    // cannot disagree with the image engine on what "HTML" means; the message
    // below keeps the paragraph for the generic error path, while
    // `nonJsonVideoFailure` builds the full sentence (with the address) for
    // callers that know which URL they called (#48).
    const shape = bodyShapeOf(text, response.headers.get('content-type') ?? '')
    return {
      payload: {
        message: shape === 'html'
          ? '返回的是网页而不是接口响应，通常是渠道的 API 地址少了路径（例如末尾缺 /v1）'
          : text.slice(0, 300),
      },
      text,
      bodyIsJson: false,
    }
  }
}

/**
 * The failure for a body that is not JSON, naming the address and the shape.
 *
 * Video is the pipeline where a wrong base URL is easiest to mistake for a
 * provider fault: the submit answers 200 with the site's homepage, so nothing
 * looks broken until the task id is missing. `code` stays the caller's —
 * "the render never started" and "the status endpoint stopped answering" are
 * different conversations and the panel groups by them.
 */
function nonJsonVideoFailure(attempt: VideoAttempt, response: Response, text: string, code: string, label: string, retryable = false): VideoGenError {
  return new VideoGenError(
    diagnoseNonJsonBody({
      label,
      url: attempt.url,
      status: response.status,
      contentType: response.headers.get('content-type') ?? '',
      text,
    }),
    code,
    retryable,
    response.status,
  )
}

/** The URL actually handed to fetch, with any query string dropped (#38). */
function displayUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return url.split('?')[0] ?? url
  }
}

/**
 * One leg of the video pipeline, ready to be recorded.
 *
 * Video is submit → poll → download rather than a single call, so the phase is
 * what tells the reader WHICH leg failed: a render that never started looks
 * nothing like a status endpoint that stopped answering, and the panel has to
 * say which one happened (#38, video parity).
 */
interface VideoAttempt {
  phase: DiagnosticPhase
  channel: string
  model: string
  mode: string
  url: string
  method: string
  hadAuth: boolean
  apiUrlFull?: boolean
  requestBytes?: number
  startedAt: number
}

/** Build the attempt context for one video request. */
function videoAttempt(
  upstream: VideoUpstreamConfig,
  request: VideoGenerateRequest,
  model: string,
  phase: DiagnosticPhase,
  url: string,
  method: string,
  body?: BodyInit,
): VideoAttempt {
  return {
    phase,
    channel: upstream.channelName?.trim() || '默认渠道',
    model,
    mode: request.mode,
    url: displayUrl(url),
    method,
    // Never the key itself, only whether one was sent -- the record is meant to
    // be pasted into a public issue.
    hadAuth: upstream.apiKey.trim() !== '',
    ...upstream.apiUrlFull === true ? { apiUrlFull: true } : {},
    ...body === undefined ? {} : { requestBytes: bodyByteLength(body) },
    startedAt: Date.now(),
  }
}

/**
 * Record one failed video attempt against the shared diagnostics buffer.
 *
 * The same buffer the image chain writes to: the panel is one surface, and a
 * user whose image call works and whose video call does not must be able to see
 * both in one place.
 */
function recordVideoFailure(attempt: VideoAttempt, error: VideoGenError, options: {
  status?: number
  bodyExcerpt?: string
  requestExcerpt?: string
  responseBytes?: number
} = {}): void {
  const network = networkErrorFields(error)
  recordDiagnostic({
    phase: attempt.phase,
    channel: attempt.channel,
    model: attempt.model,
    mode: attempt.mode,
    url: attempt.url,
    method: attempt.method,
    // The error carries its own status when the caller did not pass one, which
    // is how a retryable status recorded by the poll loop keeps its wire code.
    status: options.status ?? error.status,
    errorCode: network.errorCode,
    failureCode: error.code,
    message: error.message,
    bodyExcerpt: options.bodyExcerpt,
    requestExcerpt: options.requestExcerpt,
    requestBytes: attempt.requestBytes,
    responseBytes: options.responseBytes,
    durationMs: Date.now() - attempt.startedAt,
    hadAuth: attempt.hadAuth,
    apiUrlFull: attempt.apiUrlFull,
  })
  // Same rule as the image chain: diagnostics for this attempt, a signal for
  // the aggregate, and neither allowed to break the other.
  void recordSignal({
    kind: 'failure',
    pipeline: 'video',
    model: attempt.model,
    channel: attempt.channel,
    mode: attempt.mode,
    failureCode: error.code,
    source: 'auto',
  }).catch(() => { /* the diagnostics row above is the durable record of truth */ })
}

/**
 * Record the poll loop giving up on a status endpoint that kept failing.
 *
 * Only the exhausted budget is recorded: one blip is not worth a row (writing
 * every one would bury the failure that matters), but an endpoint that failed
 * the whole budget is exactly the "it just sat there" report this buffer
 * exists to answer. It is recorded as `video-status-failed` -- the transient
 * reading is over by then -- while still naming the task and the retries.
 */
function recordPollExhausted(statusAttempt: VideoAttempt, error: unknown, taskId: string, family: string, retries: number): void {
  const network = networkErrorFields(error)
  recordVideoFailure(
    statusAttempt,
    new VideoGenError(
      error instanceof VideoGenError
        ? error.message
        : `视频状态查询连续失败：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${statusAttempt.url}`,
      'video-status-failed',
      false,
      error instanceof VideoGenError ? error.status : undefined,
    ),
    { requestExcerpt: excerptOf({ taskId, family, retries }) },
  )
}

/**
 * The submit body worth keeping. Reference frames are data URLs measured in
 * megabytes, so they are replaced by their count: the panel shows what was
 * asked for without shipping the payload into the buffer.
 */
function videoRequestExcerpt(request: VideoGenerateRequest, body: Record<string, unknown>): string {
  const shapes = ['image_url', 'image', 'images', 'first_frame', 'last_frame']
  const shape: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body)) {
    if (shapes.includes(key)) {
      shape[`${key}<omitted>`] = Array.isArray(value) ? value.length : 1
    } else {
      shape[key] = value
    }
  }
  return excerptOf(shape) ?? ''
}

/** POST one submit request and return the parsed JSON body. */
async function postJson(attempt: VideoAttempt, request: VideoGenerateRequest, url: string, apiKey: string, body: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
  const excerpt = videoRequestExcerpt(request, body)
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    // A rejected fetch means the request never reached the provider: the URL
    // and the socket code are the only evidence, so both go into the message
    // AND the record. A cancellation is the caller's own decision and is not a
    // failure to explain, so it is passed through unrecorded.
    if (signal.aborted) throw error
    const network = networkErrorFields(error)
    const failure = new VideoGenError(
      `无法连接视频接口：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${attempt.url}`,
      'video-unreachable',
    )
    recordVideoFailure(attempt, failure, { requestExcerpt: excerpt })
    throw failure
  }
  const { payload, text, bodyIsJson } = await readJsonWithText(response)
  // A body that is not JSON never contains a task id, so the generic
  // "未返回任务 ID" is the wrong conversation: it hides that the address
  // answered with a webpage (#48).
  if (!bodyIsJson) {
    const failure = nonJsonVideoFailure(attempt, response, text, 'video-submit-failed', '视频接口')
    recordVideoFailure(attempt, failure, {
      status: response.status,
      requestExcerpt: excerpt,
      bodyExcerpt: excerptOf(text),
    })
    throw failure
  }
  if (!response.ok) {
    const failure = new VideoGenError(
      `${errorTextOf(payload, `视频提交失败（HTTP ${response.status}）`)}（HTTP ${response.status} · ${attempt.url}）`,
      'video-submit-failed',
    )
    recordVideoFailure(attempt, failure, {
      status: response.status,
      requestExcerpt: excerpt,
      // The raw body is what says WHY the gateway refused, so it is kept.
      bodyExcerpt: excerptOf(text),
      responseBytes: Buffer.byteLength(text, 'utf8'),
    })
    throw failure
  }
  return payload
}

/**
 * GET one status request and return the parsed JSON body.
 *
 * A status code that is worth retrying is flagged on the error (see
 * `RETRYABLE_STATUS`) so the poll loop can swallow one blip instead of failing
 * a render the provider is still working on. Every other status keeps the wire
 * code the route layer already reported.
 */
async function getJson(attempt: VideoAttempt, url: string, apiKey: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  // A transport failure here is usually transient and the poll loop retries
  // it, so it is judged (and, if the retries run out, recorded) THERE rather
  // than here: recording every blip would bury the one failure that matters.
  const response = await fetch(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${apiKey}` },
    signal,
  })
  const { payload, text, bodyIsJson } = await readJsonWithText(response)
  if (!bodyIsJson) {
    // Keep the retry semantics: a 429/5xx that also answers with an HTML page
    // is still worth another try within the same deadline.
    const retryable = RETRYABLE_STATUS.has(response.status)
    const failure = nonJsonVideoFailure(
      attempt,
      response,
      text,
      retryable ? 'video-status-transient' : 'video-status-failed',
      '视频状态查询接口',
      retryable,
    )
    if (!retryable) {
      recordVideoFailure(attempt, failure, {
        status: response.status,
        bodyExcerpt: excerptOf(text),
        responseBytes: Buffer.byteLength(text, 'utf8'),
      })
    }
    throw failure
  }
  if (!response.ok) {
    const retryable = RETRYABLE_STATUS.has(response.status)
    const failure = new VideoGenError(
      errorTextOf(payload, `视频状态查询失败（HTTP ${response.status}）`),
      retryable ? 'video-status-transient' : 'video-status-failed',
      retryable,
      response.status,
    )
    // A permanent status is the end of the render: record it now. A transient
    // one is only recorded if the loop exhausts its retries.
    if (!retryable) {
      recordVideoFailure(attempt, failure, {
        status: response.status,
        bodyExcerpt: excerptOf(text),
        responseBytes: Buffer.byteLength(text, 'utf8'),
      })
    }
    throw failure
  }
  return payload
}

/** Extract the task id from any of the submit response shapes we have seen. */
function taskIdOf(payload: Record<string, unknown>): string {
  // The poll route is `GET <base>/videos/{id}`, so the id must be the RESOURCE
  // id, never the task id: comemoe returns both in one flat body, and polling
  // by its `task_id` would 404. Resource ids come first; `task_id` is only a
  // last resort for relays that return nothing else.
  //
  // comemoe returns a FLAT body ({"id","status","task_id"}), contradicting its
  // own documentation, which shows {"task":{"id":…}}. Agnes returns
  // video_id/task_id. Accept every shape rather than trusting one.
  const nested = payload.task
  // ImagineArt wraps the generation in a `{ status, data }` envelope; the
  // id that polls is `data.id`, and the envelope's own status word
  // (`success`) must never be read as the task state.
  const envelope = imagineArtData(payload)
  const candidates = [
    payload.video_id,
    envelope.id,
    payload.id,
    // xAI answers a submit with `{ request_id }` and nothing else.
    payload.request_id,
    nested !== null && typeof nested === 'object' ? (nested as Record<string, unknown>).id : undefined,
    payload.task_id,
    nested !== null && typeof nested === 'object' ? (nested as Record<string, unknown>).task_id : undefined,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
    if (typeof candidate === 'number') return String(candidate)
  }
  return ''
}

/**
 * Where the finished clip comes from once the task reaches a terminal state.
 *
 * Every family measured so far puts a URL in the poll body. OpenAI's video API
 * — and the OpenAI-compatible relays that copy it — do not: a completed task
 * carries no `url` anywhere, and the bytes are only served from
 * `GET /videos/{id}/content` (#9).
 */
type VideoClipSource =
  | { kind: 'url'; url: string }
  | { kind: 'content'; url: string }

/** Terminal state read from one poll response. */
type PollOutcome =
  | { kind: 'pending' }
  | { kind: 'done'; url: string; duration?: number; poster?: string }
  /** Finished, but the body had no URL: fetch the bytes from `/content`. */
  | { kind: 'done-content'; duration?: number; poster?: string }
  | { kind: 'failed'; message: string }

/**
 * Interpret one poll response.
 *
 * Status vocabularies differ and are incomplete in the docs: Agnes reports
 * `completed`/`failed`, while comemoe adds a `processing` state its docs omit
 * (they claim `queued → running → succeeded`). Treat the union as canonical
 * and resolve the URL from either the nested metadata or the flat top level.
 */
function readPoll(payload: Record<string, unknown>): PollOutcome {
  // ImagineArt's envelope status is `success` even while the generation
  // inside is still pending, so the inner record decides when present.
  const inner = imagineArtData(payload)
  const status = String(
    inner !== payload && typeof inner.status === 'string' ? inner.status : payload.status ?? '',
  ).toLowerCase().trim()
  if (['failed', 'error', 'cancelled', 'canceled', 'expired'].includes(status)) {
    const message = errorTextOf(inner !== payload ? { ...payload, ...inner } : payload, status === 'expired' ? '视频任务已过期' : '视频生成失败')
    // 启航 puts the machine-readable category beside the human message. Keep
    // both: the panel can show one line, but "content_blocked" is what tells a
    // caller whether editing the prompt is worth trying.
    const errorClass = typeof payload.error_class === 'string' ? payload.error_class.trim() : ''
    return {
      kind: 'failed',
      message: errorClass === '' || message.includes(errorClass) ? message : `${message}（${errorClass}）`,
    }
  }
  const metadata = payload.metadata !== null && typeof payload.metadata === 'object'
    ? payload.metadata as Record<string, unknown>
    : undefined
  // xAI nests the finished clip under `video.url`.
  const video = payload.video !== null && typeof payload.video === 'object'
    ? payload.video as Record<string, unknown>
    : undefined
  // comemoe puts the result at the top level (`url`); Agnes nests it under
  // `metadata.url`; Volcengine Ark nests it under `content.video_url` (and
  // optionally `content.last_frame_url`). Accept every shape regardless of
  // which family we are polling.
  const content = payload.content !== null && typeof payload.content === 'object'
    ? payload.content as Record<string, unknown>
    : undefined
  // 启航's task reader puts the authoritative address in `output_url` and
  // repeats it in `data[]` (and, for some task types, `result.videos[]`).
  const result = payload.result !== null && typeof payload.result === 'object'
    ? payload.result as Record<string, unknown>
    : undefined
  const firstData = Array.isArray(payload.data)
    ? payload.data.find(row => row !== null && typeof row === 'object') as Record<string, unknown> | undefined
    : undefined
  const firstResultVideo = Array.isArray(result?.videos)
    ? result.videos.find(row => row !== null && typeof row === 'object') as Record<string, unknown> | undefined
    : undefined
  // ImagineArt puts the finished clip at `data.videos[0].url`.
  const firstEnvelopeVideo = Array.isArray(inner.videos)
    ? inner.videos.find(row => row !== null && typeof row === 'object') as Record<string, unknown> | undefined
    : undefined
  const urlCandidates = [
    firstEnvelopeVideo?.url,
    payload.output_url,
    payload.url,
    payload.result_url,
    payload.video_url,
    firstData?.url,
    firstResultVideo?.url,
    content?.video_url,
    metadata?.url,
    video?.url,
  ]
  const url = urlCandidates.find(candidate => typeof candidate === 'string' && candidate.trim() !== '')
  if (['completed', 'succeeded', 'success', 'done', 'finished'].includes(status)) {
    const duration = typeof payload.duration === 'number' ? payload.duration
      : typeof metadata?.duration === 'number' ? metadata.duration as number
        : typeof video?.duration === 'number' ? video.duration as number
          : undefined
    // Ark reports the tail frame separately when `return_last_frame` was set;
    // it is a still, not the clip, so it is used as a poster rather than as the
    // result URL.
    const poster = typeof payload.poster === 'string' ? payload.poster
      : typeof metadata?.poster === 'string' ? metadata.poster as string
        : typeof content?.last_frame_url === 'string' ? content.last_frame_url
          : undefined
    // A terminal task with no URL is NOT a failure: the OpenAI video contract
    // keeps the clip behind `GET /videos/{id}/content`, so the poll loop turns
    // this into a content fetch instead of dropping a render the user paid for.
    if (typeof url !== 'string') {
      return {
        kind: 'done-content',
        ...duration === undefined ? {} : { duration },
        ...poster === undefined ? {} : { poster },
      }
    }
    return {
      kind: 'done',
      url,
      ...duration === undefined ? {} : { duration },
      ...poster === undefined ? {} : { poster },
    }
  }
  // Anything else (queued / processing / running / pending / in_progress) is
  // still in flight. A body that already carries a URL alongside a non-terminal
  // status is treated as done, because some relays only flip the status later.
  if (typeof url === 'string' && status === '') return { kind: 'done', url }
  return { kind: 'pending' }
}

/**
 * Delay before poll number `attempt` (0-based).
 *
 * Polling is quick-start then steady: the first few checks come fast so a fast
 * render (or an immediate rejection) surfaces in seconds, and the cadence then
 * settles into the family interval. A flat interval would make every user wait
 * the full 6-8s before even the first status, which is the worst case for the
 * common "provider rejected it instantly" path.
 */
function pollDelayMs(policy: { intervalMs: number }, attempt: number): number {
  if (attempt === 0) return 1_500
  if (attempt === 1) return 3_000
  return policy.intervalMs
}

/**
 * How many poll requests in a row may fail transiently before the loop gives
 * up. The retries share the family deadline, so a dead endpoint still ends in
 * `video-timeout` instead of retrying forever.
 */
const MAX_POLL_TRANSIENT_RETRIES = 4

/** Short backoff before re-asking a status endpoint that just failed. */
function pollRetryDelayMs(retry: number): number {
  const steps = [300, 700, 1_500, 3_000]
  return steps[Math.min(retry, steps.length) - 1] ?? 3_000
}

/**
 * The `/content` address for a finished task.
 *
 * OpenAI's video API serves the finished clip as a binary stream from
 * `GET /videos/{id}/content` and never puts a URL in the poll body. Appending
 * to the status URL keeps the `apiUrlFull`-derived base and the family's own
 * status path in one place, so a relay with a prefix polls and fetches through
 * the same prefix.
 */
function contentUrlFor(statusUrl: string): string {
  return `${statusUrl.replace(/\/+$/, '')}/content`
}

/**
 * Poll one task until terminal or the family deadline passes.
 *
 * `since.submittedAt` shifts the whole deadline: the budget belongs to the
 * RENDER, not to this process, so a resume starts with whatever is left. A
 * resume whose budget is already spent still gets one poll — a finished clip
 * must never be thrown away because the host happened to restart late.
 */
async function pollUntilDone(
  attempt: VideoAttempt,
  upstream: VideoUpstreamConfig,
  baseUrl: string,
  taskId: string,
  family: string,
  signal?: AbortSignal,
  since: { submittedAt?: number } = {},
): Promise<{ source: VideoClipSource; duration?: number; poster?: string }> {
  const policy = POLL_POLICY[family] ?? POLL_POLICY.unknown!
  const already = since.submittedAt === undefined ? 0 : Math.max(0, Date.now() - since.submittedAt)
  const deadline = since.submittedAt === undefined ? Date.now() + policy.deadlineMs : since.submittedAt + policy.deadlineMs
  // At least one poll even when the elapsed time already exceeds the budget:
  // the render may have finished while this process was down, and dropping it
  // would waste the exact money the resume path exists to save.
  let mustPollOnce = already >= policy.deadlineMs
  const statusUrl = statusUrlFor(upstream, baseUrl, family, taskId)
  const statusAttempt: VideoAttempt = {
    ...attempt,
    phase: 'video-poll',
    url: displayUrl(statusUrl),
    method: 'GET',
  }
  let attemptCount = 0
  // Consecutive transient poll failures. A render takes minutes, so one 5xx or
  // a dropped connection from the status endpoint must not fail a task the
  // provider is still working on; the retries stay inside the family deadline.
  let transientRetries = 0
  while (mustPollOnce || Date.now() < deadline) {
    mustPollOnce = false
    await waitForPoll(pollDelayMs(policy, attemptCount), signal)
    attemptCount += 1
    const budget = requestSignal(signal, SUBMIT_TIMEOUT_MS)
    try {
      const payload = await getJson(statusAttempt, statusUrl, upstream.apiKey, budget.signal)
      transientRetries = 0
      const outcome = readPoll(payload)
      if (outcome.kind === 'done') {
        return {
          source: { kind: 'url', url: outcome.url },
          ...outcome.duration === undefined ? {} : { duration: outcome.duration },
          ...outcome.poster === undefined ? {} : { poster: outcome.poster },
        }
      }
      // Finished with no URL in the body: the clip is behind `/content` (#9).
      // The bytes are fetched by the download leg like any other result, so the
      // same-origin key forwarding and the size cap still apply.
      if (outcome.kind === 'done-content') {
        return {
          source: { kind: 'content', url: contentUrlFor(statusUrl) },
          ...outcome.duration === undefined ? {} : { duration: outcome.duration },
          ...outcome.poster === undefined ? {} : { poster: outcome.poster },
        }
      }
      if (outcome.kind === 'failed') {
        // The provider ran the render and reported it failed: record the task
        // id and its own words, which is the only place the cause exists.
        const failure = new VideoGenError(outcome.message, 'video-failed')
        recordVideoFailure(statusAttempt, failure, {
          requestExcerpt: excerptOf({ taskId, family, ...payload }),
        })
        throw failure
      }
    } catch (error) {
      // Cancellation is the caller's decision: pass it straight through.
      if (signal?.aborted === true) throw error
      // A transient poll error is one the same request could survive: a
      // retryable status, a per-request budget timeout (the budget aborts with
      // a TimeoutError DOMException), or a transport failure (which node's
      // fetch reports as a TypeError). A provider failure that `readPoll`
      // recognised is a VideoGenError and never retryable, so it is surfaced
      // immediately; so is anything else unexpected.
      const transient = error instanceof VideoGenError
        ? error.retryable
        : error instanceof TypeError
          || (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError'))
      if (!transient) throw error
      transientRetries += 1
      if (transientRetries > MAX_POLL_TRANSIENT_RETRIES) {
        // The loop is giving up on a status endpoint that keeps failing. This
        // is the moment to record it: one transient blip is not worth a row,
        // an exhausted retry budget is exactly what the user needs to see.
        recordPollExhausted(statusAttempt, error, taskId, family, transientRetries)
        throw error
      }
      // Never spend the backoff past the family deadline: the retries are meant
      // to stay inside it, so a dead endpoint still ends in `video-timeout`
      // instead of running one more wait the deadline already passed.
      if (Date.now() + pollRetryDelayMs(transientRetries) >= deadline) break
      // Swallow the blip and ask the same endpoint again after a short backoff.
      await waitForPoll(pollRetryDelayMs(transientRetries), signal)
    } finally {
      budget.dispose()
    }
  }
  const timeout = new VideoGenError(`视频生成超时（已等待 ${Math.round(policy.deadlineMs / 60_000)} 分钟）`, 'video-timeout')
  // A timeout is the most common "it just sat there" report, so the record
  // carries which task was being polled and how far the polls got.
  recordVideoFailure(statusAttempt, timeout, {
    requestExcerpt: excerptOf({ taskId, family, polls: attemptCount, waitedMs: policy.deadlineMs }),
  })
  throw timeout
}

/** Download the finished clip, forwarding the key only to the API's origin. */
async function downloadVideo(attempt: VideoAttempt, upstream: VideoUpstreamConfig, rawUrl: string, signal?: AbortSignal): Promise<VideoBytes> {
  const budget = requestSignal(signal, DOWNLOAD_TIMEOUT_MS)
  // Some providers name the clip by a path relative to their own API base; it
  // has to be absolute before it can be fetched or origin-checked.
  const url = resolveResultUrl(rawUrl, upstream.apiUrl)
  // The recorded address is the RESOLVED one: a bare `/v1/videos/x/content`
  // in a failure row tells the reader nothing about which host was asked.
  const shown = displayUrl(url)
  try {
    // The upstream Bearer key is only attached for the provider's own origin;
    // a third-party CDN URL must not be able to harvest it.
    const headers: Record<string, string> = isSameOriginAsApi(url, upstream.apiUrl)
      ? { authorization: `Bearer ${upstream.apiKey}` }
      : {}
    let response: Response
    try {
      response = await fetch(url, { headers, signal: budget.signal })
    } catch (error) {
      if (signal?.aborted === true) throw error
      const network = networkErrorFields(error)
      const failure = new VideoGenError(
        `无法下载生成的视频：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 视频地址 ${shown}`,
        'video-download-failed',
      )
      recordVideoFailure(attempt, failure)
      throw failure
    }
    if (!response.ok) {
      const failure = new VideoGenError(`无法下载生成的视频（HTTP ${response.status} · ${shown}）`, 'video-download-failed')
      recordVideoFailure(attempt, failure, { status: response.status })
      throw failure
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.byteLength === 0) {
      const failure = new VideoGenError('生成的视频内容为空', 'video-download-failed')
      recordVideoFailure(attempt, failure, { status: response.status, responseBytes: 0 })
      throw failure
    }
    if (buffer.byteLength > MAX_VIDEO_BYTES) {
      const failure = new VideoGenError('生成的视频超出了单文件体积上限', 'video-too-large')
      // The size is the whole point here: it is what says the URL returned
      // something other than the clip that was asked for.
      recordVideoFailure(attempt, failure, { status: response.status, responseBytes: buffer.byteLength })
      throw failure
    }
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim()
    return { bytes: buffer, mime: videoMimeOf(contentType, url), sourceUrl: url }
  } finally {
    budget.dispose()
  }
}

/** Pick a video MIME type from the response header, falling back to the URL. */
function videoMimeOf(contentType: string | undefined, url: string): string {
  if (contentType !== undefined && /^video\/[a-z0-9.+-]+$/i.test(contentType)) return contentType
  const match = /\.([a-z0-9]+)(?:$|[?#])/i.exec(url)
  switch (match?.[1]?.toLowerCase()) {
    case 'webm': return 'video/webm'
    case 'mov': return 'video/quicktime'
    case 'mkv': return 'video/x-matroska'
    default: return 'video/mp4'
  }
}

/** Agnes reference cap (Flash: `images length must not exceed 5`). */
const MAX_AGNES_REFERENCES = 5

/**
 * MiniMax-H3's reference-image cap (`reference_image` items, up to 9).
 *
 * The canvas only ever wires four, but the tool surface can pass more, and the
 * upstream answers a 400 for the whole submit rather than dropping the extras.
 */
const MAX_MINIMAX_REFERENCES = 9

/**
 * Where Nbility's upload endpoint lives, relative to the API base.
 *
 * Not in {@link VIDEO_PATHS}: that table is about submit/status pairs, and an
 * upload is neither. It is resolved from the same base so a channel that sets
 * `apiUrlFull` still points at the right host.
 */
const MINIMAX_UPLOAD_PATH = '/media/uploads'

/** File name for one uploaded reference frame; the extension comes from mime. */
function uploadFileName(mime: string, index: number): string {
  const extension = mime === 'image/jpeg' ? 'jpg'
    : mime === 'image/webp' ? 'webp'
      : mime === 'image/heic' ? 'heic'
        : mime === 'image/heif' ? 'heif'
          : 'png'
  return `reference-${index + 1}.${extension}`
}

/**
 * The upload URL for a family that requires public reference URLs.
 *
 * Derived like {@link statusUrlFor}: with `apiUrlFull` the configured URL is the
 * exact SUBMIT address, so the submit path is trimmed off to recover the base.
 */
function uploadUrlFor(upstream: VideoUpstreamConfig, baseUrl: string, family: string): string {
  if (upstream.apiUrlFull !== true) return `${baseUrl}${MINIMAX_UPLOAD_PATH}`
  const configured = baseUrl.replace(/\/+$/, '')
  const submitPath = VIDEO_PATHS[family]?.submit ?? '/videos'
  const base = configured.endsWith(submitPath)
    ? configured.slice(0, configured.length - submitPath.length)
    : configured
  return `${base}${MINIMAX_UPLOAD_PATH}`
}

/**
 * Upload one reference frame and return the public URL the submit body needs.
 *
 * Nbility rejects data URIs outright (`Reference media requires a public HTTPS
 * URL; uploads and Base64 are not supported`), so for that family each frame
 * must be parked in its media storage first. The URL is valid for one hour,
 * which is why the task is submitted immediately after the uploads finish.
 */
async function uploadMinimaxMedia(
  upstream: VideoUpstreamConfig,
  request: VideoGenerateRequest,
  model: string,
  url: string,
  reference: { mime: string; base64: string },
  index: number,
  signal: AbortSignal,
): Promise<string> {
  const form = new FormData()
  form.append(
    'file',
    new Blob([new Uint8Array(Buffer.from(reference.base64, 'base64'))], { type: reference.mime }),
    uploadFileName(reference.mime, index),
  )
  // `video-upload` rather than `video-submit`: a frame the upstream refused to
  // store is a different conversation from a render request it rejected, and
  // the byte size and format limits only apply here.
  const attempt = videoAttempt(upstream, request, model, 'video-upload', url, 'POST')
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${upstream.apiKey}` },
      body: form,
      signal,
    })
  } catch (error) {
    if (signal.aborted) throw error
    const network = networkErrorFields(error)
    const failure = new VideoGenError(
      `无法上传参考图片：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${attempt.url}`,
      'video-unreachable',
    )
    recordVideoFailure(attempt, failure)
    throw failure
  }
  const { payload, text, bodyIsJson } = await readJsonWithText(response)
  if (!bodyIsJson) {
    const failure = nonJsonVideoFailure(attempt, response, text, 'video-upload-failed', '参考图片上传接口')
    recordVideoFailure(attempt, failure, { status: response.status, bodyExcerpt: excerptOf(text) })
    throw failure
  }
  const uploaded = typeof payload.url === 'string' ? payload.url.trim() : ''
  if (!response.ok || uploaded === '') {
    const failure = new VideoGenError(
      `${errorTextOf(payload, `参考图片上传失败（HTTP ${response.status}）`)}（HTTP ${response.status} · ${attempt.url}）`,
      'video-upload-failed',
      false,
      response.status,
    )
    recordVideoFailure(attempt, failure, { status: response.status, bodyExcerpt: excerptOf(text) })
    throw failure
  }
  return uploaded
}

/** Aspect ratios MiniMax-H3 accepts, in the panel's own vocabulary. */
const ENTRIES_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']

/**
 * The `role` one reference frame travels under.
 *
 * The contract separates "this is the first frame of the shot" from "use this
 * as a style/subject reference", and forbids mixing the two: `first_frame` /
 * `last_frame` are one each, `reference_image` up to nine.
 */
function minimaxRole(mode: VideoMode, index: number): string {
  if (mode === 'keyframe') return index === 0 ? 'first_frame' : 'last_frame'
  if (mode === 'reference') return 'reference_image'
  return 'first_frame'
}

/**
 * Build the MiniMax-H3 submit body, uploading every reference first.
 *
 * Text-only requests use the documented flat `prompt` form; anything carrying
 * frames needs the `content` array, whose media items can only hold URLs. The
 * `duration`/`ratio` names are the upstream's own -- sending the generic
 * `seconds`/`aspect_ratio`/`size` triple would be answered with the resolution
 * complaint instead of anything useful.
 */
async function minimaxSubmitBody(
  upstream: VideoUpstreamConfig,
  request: VideoGenerateRequest,
  model: string,
  references: DecodedReferences,
  baseUrl: string,
  seconds: number,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const ratio = ENTRIES_RATIOS.includes(request.aspectRatio) ? request.aspectRatio : '16:9'
  const prompt = request.prompt.trim()
  if (prompt === '') {
    // `Error` before any upload: an empty prompt is answered with a 400 whose
    // message never mentions the prompt, and the frames would already be paid
    // for in upload time.
    throw new VideoGenError('提示词不能为空：MiniMax-H3 要求文本项非空', 'video-bad-prompt')
  }
  if (references.all.length === 0) {
    return {
      model: request.upstream ?? request.model,
      prompt: request.prompt,
      resolution: '768P',
      duration: seconds,
      ratio,
    }
  }
  if (request.mode === 'reference' && references.all.length > MAX_MINIMAX_REFERENCES) {
    throw new VideoGenError(
      `MiniMax-H3 最多支持 ${MAX_MINIMAX_REFERENCES} 张参考图，本次是 ${references.all.length} 张`,
      'video-bad-reference',
    )
  }
  const uploadUrl = uploadUrlFor(upstream, baseUrl, 'minimax')
  const urls: string[] = []
  for (const [index, reference] of references.all.entries()) {
    urls.push(await uploadMinimaxMedia(upstream, request, model, uploadUrl, reference, index, signal))
  }
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: request.prompt }]
  for (const [index, url] of urls.entries()) {
    content.push({ type: 'image_url', image_url: { url }, role: minimaxRole(request.mode, index) })
  }
  return {
    model: request.upstream ?? request.model,
    content,
    resolution: '768P',
    duration: seconds,
    ratio,
  }
}

/**
 * Build the ImagineArt submit body, uploading frame references first.
 *
 * The wire shape is a `{ model, input }` envelope and only the inputs the
 * model declares may be sent. Text-to-video runs the base id
 * (`seedance-2.5`); a request carrying frames runs its `-frames` variant
 * with the first frame as `image_url` and an optional closing frame as
 * `end_image_url`. Those fields take public HTTPS URLs only, so local
 * frames upload through the assets endpoint before submitting.
 * `reference` mode is not offered for this family (see the catalog), so
 * anything beyond two frames is refused here instead of being silently
 * dropped.
 */
async function imagineArtSubmitBody(
  upstream: VideoUpstreamConfig,
  request: VideoGenerateRequest,
  model: string,
  references: DecodedReferences,
  baseUrl: string,
  seconds: number,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  if (request.prompt.trim() === '') {
    throw new VideoGenError('提示词不能为空：ImagineArt 要求非空提示词', 'video-bad-prompt')
  }
  if (request.mode === 'reference') {
    throw new VideoGenError('ImagineArt 视频暂不支持多参考图模式，请改用图生视频或首尾帧', 'video-bad-reference')
  }
  if (references.all.length > 2) {
    throw new VideoGenError(`ImagineArt 视频最多支持首尾两张帧图，本次是 ${references.all.length} 张`, 'video-bad-reference')
  }
  const entry = describeVideoModel(model)
  const resolution = normalizeVideoResolution(model, request.resolution)
  const input: Record<string, unknown> = {
    prompt: request.prompt,
    // Seedance on ImagineArt takes whole seconds: 4-30 on the 2.5 line,
    // 4-15 on 2.0. Clamp like the Ark family instead of forwarding a
    // guaranteed rejection.
    duration: Math.min(/^seedance-2\.5/i.test(model) ? 30 : 15, Math.max(4, Math.round(seconds))),
    // The catalog enum is uppercase (`720P`), matching the panel tiers.
    resolution,
  }
  // The 2.5 frames variants accept only `adaptive` (the frame decides);
  // every other variant takes the panel ratio.
  if (references.all.length > 0 && /^seedance-2\.5(?:-flash)?(?:-frames)?$/i.test(model)) {
    input.aspect_ratio = 'adaptive'
  } else if (entry.aspectRatios.includes(request.aspectRatio)) {
    input.aspect_ratio = request.aspectRatio
  }
  let wireModel = model
  if (references.all.length > 0) {
    wireModel = model.toLowerCase().endsWith('-frames') ? model : `${model}-frames`
    // With apiUrlFull the configured URL is the exact submit address; the
    // assets endpoint lives under the same base the status reader uses.
    const assetBase = upstream.apiUrlFull === true
      ? baseUrl.replace(/\/video\/generate\/?$/, '')
      : baseUrl
    const attempt = videoAttempt(upstream, request, model, 'video-upload', `${assetBase}/assets/files/uploads`, 'POST')
    try {
      const urls: string[] = []
      for (const reference of references.all) {
        urls.push(await uploadImagineArtImage(assetBase, upstream.apiKey, reference, signal))
      }
      input.image_url = urls[0]
      if (urls[1] !== undefined) input.end_image_url = urls[1]
    } catch (error) {
      if (signal.aborted) throw error
      const failure = new VideoGenError(
        error instanceof Error ? error.message : 'ImagineArt 参考图片上传失败',
        'video-upload-failed',
      )
      recordVideoFailure(attempt, failure)
      throw failure
    }
  } else if (model.toLowerCase().endsWith('-frames')) {
    // A frames id with no frame attached is a text render on the base id.
    wireModel = model.slice(0, -'-frames'.length)
  }
  return { model: wireModel, input }
}

/** Build the family-specific submit body. */
function submitBody(
  entry: VideoCatalogEntry,
  family: string,
  request: VideoGenerateRequest,
  references: DecodedReferences,
): Record<string, unknown> {
  const seconds = clampVideoSeconds(request.seconds)
  // Capabilities belong to the UPSTREAM id, not the alias: a channel can map
  // `seedance-2.0` → `doubao-seedance-2-0-fast-260128`, and the fast id is the
  // one that rejects 1080p. Using the alias here would miss that narrowing.
  const wireModel = (request.upstream ?? request.model).trim()
  const resolution = normalizeVideoResolution(wireModel, request.resolution)
  const familyName = entry.family

  if (familyName === 'comemoe') {
    // Measured contract: duration (seconds), aspect_ratio limited to
    // 16:9|9:16|1:1, resolution 'standard'|'720P'|'1080P'. wan2.2-t2v accepts
    // only 'standard'; the i2v-capable model takes a single image_url.
    const body: Record<string, unknown> = {
      model: request.upstream ?? request.model,
      prompt: request.prompt,
      duration: seconds,
      aspect_ratio: ['16:9', '9:16', '1:1'].includes(request.aspectRatio) ? request.aspectRatio : '16:9',
      resolution: entry.modes.includes('text') && entry.modes.length === 1 ? 'standard'
        : resolution === '1080P' ? '1080P' : '720P',
    }
    if (references.primary !== undefined && entry.modes.includes('image')) {
      body.image_url = dataUrlOf(references.primary)
    }
    return body
  }

  if (familyName === 'agnes') {
    const body: Record<string, unknown> = {
      model: request.upstream ?? request.model,
      prompt: request.prompt,
      mode: familyMode('agnes', request.mode),
      seconds: String(seconds),
      size: resolution,
    }
    // keyframe is the one mode that must NOT carry `aspect_ratio`: the upstream
    // answers `400 keyframe 模式不能设置 aspect_ratio` because the output ratio
    // follows the input frames (issue #69).
    if (request.mode !== 'keyframe' && entry.aspectRatios.includes(request.aspectRatio)) body.aspect_ratio = request.aspectRatio
    if (request.mode === 'keyframe') {
      if (references.all[0] !== undefined) body.first_frame = dataUrlOf(references.all[0])
      if (references.all[1] !== undefined) body.last_frame = dataUrlOf(references.all[1])
    } else if (request.mode === 'image' || request.mode === 'reference') {
      // `agnes-video-2.5-flash` rejects more than five references
      // (`400 images length must not exceed 5`), so the cap is applied here
      // instead of letting the canvas send a body the provider refuses.
      if (references.all.length > 0) body.images = references.all.slice(0, MAX_AGNES_REFERENCES).map(dataUrlOf)
    }
    if (entry.supportsSeed && request.seed !== undefined && Number.isFinite(request.seed)) body.seed = request.seed
    return body
  }

  if (familyName === 'seedance') {
    // Volcengine Ark's own contract (create-video-generation-task): the prompt
    // and every reference ride in a `content` ARRAY, images carry a `role`,
    // the ratio field is `ratio` (not aspect_ratio), resolution is lowercase,
    // duration is an integer number of seconds, and both `watermark` and
    // `generate_audio` default to TRUE upstream.
    const wireModelId = (request.upstream ?? request.model).trim()
    const content: Array<Record<string, unknown>> = [{ type: 'text', text: request.prompt }]
    const image = (reference: { mime: string; base64: string }, role: string): Record<string, unknown> => ({
      type: 'image_url',
      image_url: { url: dataUrlOf(reference) },
      role,
    })
    if (request.mode === 'keyframe') {
      if (references.all[0] !== undefined) content.push(image(references.all[0], 'first_frame'))
      if (references.all[1] !== undefined) content.push(image(references.all[1], 'last_frame'))
    } else if (request.mode === 'reference') {
      for (const reference of references.all) content.push(image(reference, 'reference_image'))
    } else if (request.mode === 'image' && references.primary !== undefined) {
      content.push(image(references.primary, 'first_frame'))
    }
    const body: Record<string, unknown> = {
      model: wireModelId,
      content,
      resolution: seedanceResolution(wireModelId, resolution),
      duration: seedanceSeconds(wireModelId, seconds),
      // Documented default is false, but sending it keeps the request explicit
      // and survives a future default change.
      watermark: false,
    }
    // `generate_audio` exists on 2.5 / 2.0 only. Its documented default is
    // TRUE, so a silent clip has to say so — and a 1.0 id must not receive the
    // field at all, because there is no audio track to switch off there.
    if (!/seedance[-_.]?1/i.test(wireModelId)) body.generate_audio = false
    if (entry.aspectRatios.includes(request.aspectRatio)) body.ratio = request.aspectRatio
    if (entry.supportsSeed && request.seed !== undefined && Number.isFinite(request.seed)) {
      // Documented range is [-1, 2147483647] (-1 = random).
      body.seed = Math.max(-1, Math.min(2_147_483_647, Math.round(request.seed)))
    }
    return body
  }

  if (familyName === 'qihang') {
    // 启航AIGC's flat video endpoint: every parameter is TOP-LEVEL (the
    // `params` envelope belongs to `/v1/media/generate`, not this endpoint).
    // References travel as data URIs in `images`; the gateway accepts base64
    // image data directly, so no upload leg is needed.
    if (request.prompt.trim() === '') {
      // The gateway rejects an empty prompt with a 400 that does not say which
      // field is missing, and the panel/tool boundary is the clearer place.
      throw new VideoGenError('Wan 3.0 需要非空提示词', 'video-bad-prompt')
    }
    const body: Record<string, unknown> = {
      model: request.upstream ?? request.model,
      prompt: request.prompt,
      mode: qihangMode(request.mode, references.all.length),
      duration: qihangSeconds(seconds),
      // The documented enum is lowercase 480p / 720p / 1080p.
      resolution: resolution.toLowerCase(),
    }
    if (entry.aspectRatios.includes(request.aspectRatio)) body.aspect_ratio = request.aspectRatio
    if (references.all.length > 0) {
      body.images = references.all
        .slice(0, MAX_QIHANG_REFERENCES)
        .map(dataUrlOf)
    }
    return body
  }

  if (familyName === 'xai') {
    // docs.x.ai: `duration` is seconds as a NUMBER, `resolution` is lowercase,
    // and an image goes as `{ url }` (a data URL is accepted in that slot).
    const body: Record<string, unknown> = {
      model: request.upstream ?? request.model,
      prompt: request.prompt,
      duration: seconds,
      resolution: resolution.toLowerCase(),
    }
    if (entry.aspectRatios.includes(request.aspectRatio)) body.aspect_ratio = request.aspectRatio
    if (references.primary !== undefined) body.image = { url: dataUrlOf(references.primary) }
    return body
  }

  if (familyName === 'muse') {
    // Measured against the upstream's /v1/videos: the body is a CLOSED set --
    // "invalid Muse video parameters; supported fields: model, prompt, duration,
    // aspect_ratio, resolution, image, images, videos, audios, files". Anything
    // else (the generic `seconds`/`size` pair included) is a 400 before the
    // task exists, so only these keys are ever sent.
    const body: Record<string, unknown> = {
      model: request.upstream ?? request.model,
      prompt: request.prompt,
      // A NUMBER here; the string "5" is rejected.
      duration: seconds,
      // Lowercase: "720P" is rejected, "720p" is accepted.
      resolution: resolution.toLowerCase(),
    }
    if (entry.aspectRatios.includes(request.aspectRatio)) body.aspect_ratio = request.aspectRatio
    // A bare data URL in `image` (no `{ url }` wrapper, unlike xAI).
    if (references.primary !== undefined && entry.modes.includes('image')) body.image = dataUrlOf(references.primary)
    return body
  }

  if (familyName === 'tela') {
    // Measured against the local serve (see the catalog entry): integer
    // `seconds`, references as data URIs, optional `seed`/`audio`. `size` and
    // `resolution` are deliberately absent -- tela's `size` is only ever
    // `<W>x<H>`/`<float>mp`, and leaving it unset lets the engine derive the
    // frame size from the reference and the duration. The cloud family's
    // upload leg is skipped entirely: tela reads a data URI directly.
    const body: Record<string, unknown> = {
      model: request.upstream ?? request.model,
      prompt: request.prompt,
      seconds,
    }
    if (request.audio === 'forced' || request.audio === 'generate' || request.audio === 'none') body.audio = request.audio
    if (request.mode === 'keyframe') {
      if (references.all[0] !== undefined) body.first_frame = dataUrlOf(references.all[0])
      if (references.all[1] !== undefined) body.last_frame = dataUrlOf(references.all[1])
    } else if (references.primary !== undefined) {
      body.input_reference = dataUrlOf(references.primary)
    }
    if (entry.supportsSeed && request.seed !== undefined && Number.isFinite(request.seed)) body.seed = Math.round(request.seed)
    return body
  }

  // Generic OpenAI-style video endpoint: best effort, widened parameters.
  const body: Record<string, unknown> = {
    model: request.upstream ?? request.model,
    prompt: request.prompt,
    seconds: String(seconds),
    size: resolution,
  }
  if (request.aspectRatio.trim() !== '') body.aspect_ratio = request.aspectRatio
  if (references.primary !== undefined) body.image = dataUrlOf(references.primary)
  return body
}

/**
 * A submit that landed: the only moment the provider task id exists (#10-1).
 *
 * Emitted so the host queue can persist the id without this module knowing how
 * video tasks are stored, and without `generation-runtime.ts` having to forward
 * anything. The listener is matched to its task by the `AbortSignal` the queue
 * created for that run, because the queue is the only place that knows the local
 * task id and it already owns that signal.
 */
export interface VideoSubmitEvent {
  /** The signal the caller passed to `generateVideo` (undefined for direct calls). */
  signal?: AbortSignal
  /** The provider's task id — the value a restart needs. */
  remoteTaskId: string
  family: string
  /** The upstream model id that was submitted. */
  model: string
  submittedAt: number
  upstream: VideoUpstreamConfig
  request: VideoGenerateRequest
}

const submitListeners = new Set<(event: VideoSubmitEvent) => void>()

/**
 * Observe successful submits (used by the task queue to persist the remote id).
 *
 * An observer that throws must not fail a render the user has already paid for,
 * so listener errors are swallowed — the same rule the queue applies to its own
 * listeners.
 *
 * @returns an unsubscribe function.
 */
export function onVideoSubmitted(listener: (event: VideoSubmitEvent) => void): () => void {
  submitListeners.add(listener)
  return () => { submitListeners.delete(listener) }
}

function publishSubmit(event: VideoSubmitEvent): void {
  for (const listener of submitListeners) {
    try {
      listener(event)
    } catch {
      // Observers are bookkeeping; the render is the product.
    }
  }
}

/** Build the credential session one snapgen channel carries. */
function snapgenSessionOf(upstream: VideoUpstreamConfig): SnapgenSession {
  return new SnapgenSession(parseSnapgenCredentials(upstream.apiKey))
}

/**
 * Translate a snapgen protocol failure into the shared video failure type.
 *
 * Every other family already speaks VideoGenError; keeping one error class at
 * the engine boundary is what lets routes.ts forward the code unchanged and the
 * panel render a single failure shape.
 */
function snapgenToVideoError(error: unknown): VideoGenError {
  if (error instanceof VideoGenError) return error
  if (error instanceof SnapgenError) {
    return new VideoGenError(error.message, error.code, error.retryable, error.status)
  }
  const reason = error instanceof Error ? error.message : String(error)
  return new VideoGenError('snapgen 调用失败：' + reason, 'snapgen-failed', true)
}

/** Convert a snapgen failure and record it on the leg that raised it. */
function failSnapgen(attempt: VideoAttempt, error: unknown): VideoGenError {
  const failure = snapgenToVideoError(error)
  const excerpt = error instanceof SnapgenError ? error.bodyExcerpt : undefined
  recordVideoFailure(attempt, failure, {
    ...failure.status === undefined ? {} : { status: failure.status },
    ...excerpt === undefined ? {} : { bodyExcerpt: excerpt },
  })
  return failure
}

/**
 * Poll one snapgen history uuid until it reports a terminal status.
 *
 * snapgen answers with a NUMERIC status (1 running, 2 finished, 3 failed) that
 * the shared readPoll cannot interpret, so this mirrors pollUntilDone -- same
 * delay policy, same transient-retry budget, same deadline rules -- on top of
 * the snapgen history reader.
 */
async function pollSnapgenUntilDone(
  attempt: VideoAttempt,
  upstream: VideoUpstreamConfig,
  session: SnapgenSession,
  uuid: string,
  signal?: AbortSignal,
  since: { submittedAt?: number } = {},
): Promise<{ source: VideoClipSource; duration?: number; poster?: string }> {
  const policy = POLL_POLICY.snapgen ?? POLL_POLICY.unknown!
  const already = since.submittedAt === undefined ? 0 : Math.max(0, Date.now() - since.submittedAt)
  const deadline = since.submittedAt === undefined
    ? Date.now() + policy.deadlineMs
    : since.submittedAt + policy.deadlineMs
  // Same rule as the shared loop: a resume whose budget is already spent still
  // gets one poll, because the render may have finished while nobody watched.
  let mustPollOnce = already >= policy.deadlineMs
  const statusAttempt: VideoAttempt = { ...attempt, phase: 'video-poll', method: 'GET' }
  let attemptCount = 0
  let transientRetries = 0
  while (mustPollOnce || Date.now() < deadline) {
    mustPollOnce = false
    await waitForPoll(pollDelayMs(policy, attemptCount), signal)
    attemptCount += 1
    const budget = requestSignal(signal, SUBMIT_TIMEOUT_MS)
    try {
      const state = await fetchSnapgenHistory(session, uuid, { signal: budget.signal })
      transientRetries = 0
      if (state.status === 2) {
        // The pre-signed object URL is preferred: the worker-proxied fallback
        // is unreachable from this machine and both point at the same object.
        const url = state.videoUrl !== '' ? state.videoUrl : state.fallbackUrl
        if (url === '') {
          const failure = new VideoGenError('snapgen 报告渲染完成，但没有返回视频地址', 'video-download-failed')
          recordVideoFailure(statusAttempt, failure, { requestExcerpt: excerptOf({ uuid, status: state.status }) })
          throw failure
        }
        return {
          source: { kind: 'url', url },
          ...state.durationSeconds === undefined ? {} : { duration: state.durationSeconds },
          ...state.poster === undefined ? {} : { poster: state.poster },
        }
      }
      if (state.status !== 0 && state.status !== 1) {
        // 3 is the measured failure status; any other unrecognised number is
        // treated the same way, because waiting on a status this build cannot
        // name would only turn a provider failure into a local timeout.
        const message = state.errorMessage !== undefined && state.errorMessage !== ''
          ? state.errorMessage
          : 'snapgen 渲染失败（status ' + state.status + '）'
        const failure = new VideoGenError(message, 'video-failed')
        recordVideoFailure(statusAttempt, failure, {
          requestExcerpt: excerptOf({ uuid, status: state.status, errorCode: state.errorCode }),
        })
        throw failure
      }
    } catch (error) {
      if (signal?.aborted === true) throw error
      // A named failure is final; a transport problem (timeout, dropped
      // connection, 5xx from the history endpoint) is worth another ask inside
      // the same deadline, exactly like the shared poll loop.
      const transient = error instanceof VideoGenError
        ? error.retryable
        : error instanceof SnapgenError
          ? error.retryable
          : error instanceof TypeError
            || (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError'))
      if (!transient) throw snapgenToVideoError(error)
      transientRetries += 1
      if (transientRetries > MAX_POLL_TRANSIENT_RETRIES) {
        const failure = snapgenToVideoError(error)
        recordPollExhausted(statusAttempt, failure, uuid, 'snapgen', transientRetries)
        throw failure
      }
      if (Date.now() + pollRetryDelayMs(transientRetries) >= deadline) break
      await waitForPoll(pollRetryDelayMs(transientRetries), signal)
    } finally {
      budget.dispose()
    }
  }
  const timeout = new VideoGenError(
    '视频生成超时（已等待 ' + Math.round(policy.deadlineMs / 60_000) + ' 分钟）',
    'video-timeout',
  )
  recordVideoFailure(statusAttempt, timeout, {
    requestExcerpt: excerptOf({ uuid, family: 'snapgen', polls: attemptCount, waitedMs: policy.deadlineMs }),
  })
  throw timeout
}

/**
 * Reattach to a submitted snapgen render: poll the history uuid, then download.
 *
 * Shares pollSnapgenUntilDone with the submit path so both shape the result and
 * record failures identically.
 */
async function resumeSnapgenVideo(
  upstream: VideoUpstreamConfig,
  request: VideoGenerateRequest,
  resume: { taskId: string; submittedAt?: number },
  options: { signal?: AbortSignal } = {},
): Promise<VideoEngineResult> {
  const model = (request.upstream ?? request.model).trim()
  const attempt = videoAttempt(
    upstream,
    request,
    model,
    'video-poll',
    displayUrl(SNAPGEN_API_BASE + '/history/' + encodeURIComponent(resume.taskId)),
    'GET',
  )
  let session: SnapgenSession
  try {
    session = snapgenSessionOf(upstream)
  } catch (error) {
    throw failSnapgen(attempt, error)
  }
  const finished = await pollSnapgenUntilDone(
    attempt,
    upstream,
    session,
    resume.taskId,
    options.signal,
    resume.submittedAt === undefined ? {} : { submittedAt: resume.submittedAt },
  )
  const downloadAttempt: VideoAttempt = {
    ...attempt,
    phase: 'video-download',
    url: displayUrl(resolveResultUrl(finished.source.url, upstream.apiUrl)),
    method: 'GET',
  }
  const downloaded = await downloadVideo(downloadAttempt, upstream, finished.source.url, options.signal)
  return {
    videos: [{
      ...downloaded,
      ...finished.duration === undefined ? {} : { duration: finished.duration },
      ...finished.poster === undefined ? {} : { poster: finished.poster },
    }],
  }
}

/**
 * Submit one snapgen render, then poll and download it.
 *
 * None of generateVideo transport applies here: the submit is multipart behind
 * the x-guard-id anti-bot header, the task id is a history uuid, and most models
 * additionally refuse the submit without a single-use Cloudflare Turnstile token
 * that only a running Chrome can mint.
 */
async function generateSnapgenVideo(
  upstream: VideoUpstreamConfig,
  request: VideoGenerateRequest,
  model: string,
  options: { signal?: AbortSignal } = {},
): Promise<VideoEngineResult> {
  if (request.mode !== 'text' && request.mode !== 'image') {
    // Measured: reference images ride the same multipart submit as `files`, and
    // the job reports them back as `reference_item` (a muse render with one PNG
    // finished normally). Only the single-frame mode is wired; first/last-frame
    // and multi-reference were never measured, so they stay refused up front
    // instead of failing after the user has waited for a submit.
    throw new VideoGenError('snapgen 渠道目前支持文生视频与单张图生视频：请把生成模式切成「文本」或「图生视频」', 'video-bad-reference')
  }
  const wire = snapgenWire(model)
  if (wire === undefined) {
    throw new VideoGenError('未知的 snapgen 视频模型：' + model, 'video-unknown-model')
  }
  const submitAttempt = videoAttempt(
    upstream,
    request,
    model,
    'video-submit',
    displayUrl(SNAPGEN_API_BASE + wire.endpoint),
    'POST',
  )
  if (upstream.apiKey.trim() === '') {
    const failure = new VideoGenError(
      'snapgen 渠道还没有填写密钥：请填入 refresh_token，或 {"refresh_token":"…","cdp_port":9333} 形式的 JSON',
      'snapgen-credentials',
    )
    recordVideoFailure(submitAttempt, failure)
    throw failure
  }
  let session: SnapgenSession
  let params: { aspectRatio: string; resolution: string; seconds: number }
  try {
    session = snapgenSessionOf(upstream)
    params = snapgenWireParams(model, {
      aspectRatio: request.aspectRatio,
      resolution: request.resolution,
      seconds: request.seconds,
    })
  } catch (error) {
    throw failSnapgen(submitAttempt, error)
  }
/** File name handed to snapgen for one decoded reference frame. */
function snapgenReferenceName(mime: string, index: number): string {
  const extension = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : mime === 'image/gif' ? 'gif' : 'png'
  return 'reference-' + (index + 1) + '.' + extension
}

  let turnstileToken: string | undefined
  if (wire.turnstile) {
    try {
      turnstileToken = await mintSnapgenTurnstile({ cdpPort: session.credentials.cdpPort })
    } catch (error) {
      throw failSnapgen(submitAttempt, error)
    }
  }
  // Image mode sends the single primary frame; text mode sends nothing.
  const references = referencesOf(request)
  if (request.mode === 'image' && references.primary === undefined) {
    throw new VideoGenError('图生视频需要一张参考图片', 'video-bad-reference')
  }
  const files = references.all.map((reference, index) => ({
    bytes: Buffer.from(reference.base64, 'base64'),
    mime: reference.mime,
    filename: snapgenReferenceName(reference.mime, index),
  }))
  const budget = requestSignal(options.signal, SUBMIT_TIMEOUT_MS)
  let uuid = ''
  try {
    const submitted = await submitSnapgenVideo(session, {
      model,
      prompt: request.prompt,
      aspectRatio: params.aspectRatio,
      resolution: params.resolution,
      seconds: params.seconds,
      ...turnstileToken === undefined ? {} : { turnstileToken },
      ...files.length === 0 ? {} : { files },
    }, { signal: budget.signal })
    uuid = submitted.uuid
  } catch (error) {
    throw failSnapgen(submitAttempt, error)
  } finally {
    budget.dispose()
  }
  // Publish before polling: the poll leg takes minutes, and a restart reattaches
  // to this uuid instead of paying for a second render.
  publishSubmit({
    ...options.signal === undefined ? {} : { signal: options.signal },
    remoteTaskId: uuid,
    family: 'snapgen',
    model,
    submittedAt: Date.now(),
    upstream,
    request,
  })
  const finished = await pollSnapgenUntilDone(submitAttempt, upstream, session, uuid, options.signal)
  const downloadAttempt: VideoAttempt = {
    ...submitAttempt,
    phase: 'video-download',
    url: displayUrl(resolveResultUrl(finished.source.url, upstream.apiUrl)),
    method: 'GET',
  }
  const downloaded = await downloadVideo(downloadAttempt, upstream, finished.source.url, options.signal)
  return {
    videos: [{
      ...downloaded,
      ...finished.duration === undefined ? {} : { duration: finished.duration },
      ...finished.poster === undefined ? {} : { poster: finished.poster },
    }],
  }
}

/**
 * Poll one already-submitted render and download its clip.
 *
 * This is the restart path (#10-1): it never submits, so reattaching a render
 * costs nothing beyond the polls. Shared with {@link generateVideo}'s tail so
 * both paths download and shape the result identically.
 *
 * `submittedAt` is the ONLY clock used for the deadline. Counting from the
 * restart instead would hand a render that has already run 35 minutes a fresh
 * 40-minute budget, so an abandoned task could sit in the queue for over an
 * hour.
 *
 * @returns the finished clip, ready for the store to persist.
 */
export async function resumeVideo(
  upstream: VideoUpstreamConfig,
  request: VideoGenerateRequest,
  resume: { taskId: string; family: string; submittedAt?: number },
  options: { signal?: AbortSignal } = {},
): Promise<VideoEngineResult> {
  const model = (request.upstream ?? request.model).trim()
  if (model === '') throw new VideoGenError('未指定视频模型', 'video-no-model')
  const family = resume.family.trim() === '' ? describeVideoModel(model).family : resume.family
  // snapgen subscribes to nothing OpenAI-shaped: the uuid is a history id whose
  // numeric status has to be read by the snapgen poller.
  if (family === 'snapgen') {
    return await resumeSnapgenVideo(upstream, request, resume, options)
  }
  const baseUrl = upstream.apiUrl.replace(/\/+$/, '')
  const statusUrl = statusUrlFor(upstream, baseUrl, family, resume.taskId)
  const attempt = videoAttempt(upstream, request, model, 'video-poll', statusUrl, 'GET')
  const finished = await pollUntilDone(
    attempt,
    upstream,
    baseUrl,
    resume.taskId,
    family,
    options.signal,
    resume.submittedAt === undefined ? {} : { submittedAt: resume.submittedAt },
  )
  const downloadAttempt: VideoAttempt = {
    ...attempt,
    phase: 'video-download',
    url: displayUrl(resolveResultUrl(finished.source.url, upstream.apiUrl)),
    method: 'GET',
  }
  const downloaded = await downloadVideo(downloadAttempt, upstream, finished.source.url, options.signal)
  return {
    videos: [{
      ...downloaded,
      ...finished.duration === undefined ? {} : { duration: finished.duration },
      ...finished.poster === undefined ? {} : { poster: finished.poster },
    }],
  }
}

/**
 * Generate one video: submit, poll to a terminal state, download the clip.
 *
 * `family` may be forced by the caller (the runtime passes the resolved
 * upstream family), otherwise it is derived from the model alias.
 */
export async function generateVideo(
  upstream: VideoUpstreamConfig,
  request: VideoGenerateRequest,
  options: { signal?: AbortSignal; family?: string } = {},
): Promise<VideoEngineResult> {
  const model = (request.upstream ?? request.model).trim()
  if (model === '') throw new VideoGenError('未指定视频模型', 'video-no-model')
  const entry = describeVideoModel(model)
  const family = options.family ?? entry.family
  if (entry.family === 'unknown' && options.family === undefined) {
    throw new VideoGenError(`无法识别视频模型「${model}」的协议族，请在渠道中改用已知的视频模型`, 'video-unknown-model')
  }
  if (family === 'unknown') {
    throw new VideoGenError(`视频模型「${model}」的协议族未知，无法生成`, 'video-unknown-model')
  }
  // Resume FIRST, before the reference-frame guards: a restarted render no
  // longer carries its frames (they were deliberately not persisted), so those
  // checks would reject a request that is perfectly valid — the provider
  // already has the frames and only polling is left.
  if (request.resume !== undefined) return await resumeVideo(upstream, request, request.resume, options)
  // snapgen cannot ride the shared submit path: multipart plus a guard header,
  // a history uuid instead of a task id, and a Turnstile token for most models.
  if (family === 'snapgen') {
    return await generateSnapgenVideo(upstream, request, model, options)
  }
  const references = referencesOf(request)
  if (request.mode === 'keyframe' && references.all.length === 0) {
    throw new VideoGenError('首尾帧模式至少需要一张首帧图片', 'video-bad-reference')
  }
  // Both image-bearing modes need at least one frame. `reference` used to slip
  // through: the panel only required a frame for `image`, so a reference-mode
  // submit with nothing attached reached the provider and came back as an
  // unexplained rejection instead of "this mode needs a reference image".
  if ((request.mode === 'image' || request.mode === 'reference') && references.primary === undefined) {
    throw new VideoGenError(
      request.mode === 'reference' ? '参考图模式至少需要一张参考图片' : '图生视频需要一张参考图片',
      'video-bad-reference',
    )
  }

  const baseUrl = upstream.apiUrl.replace(/\/+$/, '')
  const url = endpointUrl(upstream, baseUrl, VIDEO_PATHS[family]?.submit ?? '/videos')
  // One budget for the whole "get this render started" leg: for MiniMax-H3 that
  // includes parking each reference frame in media storage, and a task created
  // after the uploads outlive their own deadline is useless.
  const submitBudget = requestSignal(options.signal, SUBMIT_TIMEOUT_MS)
  let submitAttempt: VideoAttempt
  let taskId = ''
  try {
    const body = family === 'imagineart'
      ? await imagineArtSubmitBody(
        upstream,
        request,
        model,
        references,
        baseUrl,
        clampVideoSeconds(request.seconds),
        submitBudget.signal,
      )
      : family === 'minimax'
        ? await minimaxSubmitBody(
          upstream,
          request,
          model,
          references,
          baseUrl,
          clampVideoSeconds(request.seconds),
          submitBudget.signal,
        )
        : submitBody(entry, family, request, references)
    // The submit leg's own context: every failure from here to the task id is a
    // "the render never started" report, which is a different problem from a
    // render that started and then failed.
    submitAttempt = videoAttempt(upstream, request, model, 'video-submit', url, 'POST', JSON.stringify(body))
    const payload = await postJson(submitAttempt, request, url, upstream.apiKey, body, submitBudget.signal)
    taskId = taskIdOf(payload)
    if (taskId === '') {
      // A 2xx that carries no task id is just as unrecoverable as a rejection,
      // and the body is the only place the provider explains itself.
      const failure = new VideoGenError(errorTextOf(payload, '视频接口未返回任务 ID'), 'video-submit-failed')
      recordVideoFailure(submitAttempt, failure, { requestExcerpt: excerptOf(payload) })
      throw failure
    }
  } finally {
    submitBudget.dispose()
  }

  // The remote id exists only from here on. Publish it before polling so a
  // crash during the (minutes-long) poll still leaves the record a restart can
  // reattach — that gap is exactly what #10-1 reported.
  publishSubmit({
    ...options.signal === undefined ? {} : { signal: options.signal },
    remoteTaskId: taskId,
    family,
    model,
    submittedAt: Date.now(),
    upstream,
    request,
  })

  const finished = await pollUntilDone(submitAttempt, upstream, baseUrl, taskId, family, options.signal)
  // The download leg gets its own phase and its own URL: the clip usually
  // comes from a CDN, so "the status worked but the bytes did not" is a
  // distinct failure the address alone makes obvious. A `/content` source is
  // the same leg — only the address differs — which is what keeps the key
  // forwarding and the size cap in one place (#9).
  const downloadAttempt: VideoAttempt = {
    ...submitAttempt,
    phase: 'video-download',
    url: displayUrl(resolveResultUrl(finished.source.url, upstream.apiUrl)),
    method: 'GET',
  }
  const downloaded = await downloadVideo(downloadAttempt, upstream, finished.source.url, options.signal)
  return {
    videos: [{
      ...downloaded,
      ...finished.duration === undefined ? {} : { duration: finished.duration },
      ...finished.poster === undefined ? {} : { poster: finished.poster },
    }],
  }
}

/** Whether a request would be routed to the comemoe family. */
export function isComemoeRequest(model: string): boolean {
  return isComemoeVideoModel(model)
}
