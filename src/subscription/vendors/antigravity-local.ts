/**
 * Antigravity local-app transport.
 *
 * The Antigravity desktop app runs Google's own language server and keeps the
 * signed-in account in it. Instead of impersonating OAuth traffic from this
 * plugin, we talk to that already-running local service over the same Connect
 * WebSocket the app's own UI uses:
 *
 *   ws://127.0.0.1:<httpPort>/connect-websocket
 *   LanguageServerService/{GetUserStatus,StartCascade,SendUserCascadeMessage,
 *                         StreamAgentStateUpdates}
 *
 * A generation is a real Antigravity conversation: it appears in the app's
 * history, runs the app's own model/subagent, and writes its image into the
 * app's brain directory. This is the most faithful and least forgeable path.
 * The module itself only depends on Node builtins, so it can be unit-tested
 * without the plugin host.
 */
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

import { spawn } from 'node:child_process'

export interface AntigravityLocalSession {
  httpPort: number
  csrfToken: string
  pid: number
  version?: string
  uiUrl: string
}

export interface AntigravityLocalUser {
  email: string
  name?: string
  models: Array<{ label?: string; model?: string; supportsImages?: boolean }>
}

export interface AntigravityLocalImage {
  data: Uint8Array
  mimeType: string
}

interface ConnectEnvelope {
  streamId?: string
  type?: string
  statusCode?: number
  payload?: unknown
  error?: { code?: string | number; message?: string } | string
}

interface PendingRequest {
  resolve: (payload: unknown) => void
  reject: (error: Error) => void
  last?: unknown
  onData?: (payload: unknown) => void
}

/** The daemon hub discovery directory for the current OS/user. */
function daemonDir(): string {
  return path.join(homedir(), '.gemini', 'antigravity', 'daemon')
}

/** app_storage.json holds the last login email as a convenience for badges. */
export function antigravityAppStorage(): Record<string, unknown> | undefined {
  const home = homedir()
  const candidates = process.platform === 'darwin'
    ? [path.join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json')]
    : process.platform === 'win32'
      ? [path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Antigravity', 'app_storage.json')]
      : [path.join(home, '.config', 'Antigravity', 'app_storage.json')]
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed !== null && typeof parsed === 'object') return parsed as Record<string, unknown>
    } catch {
      // Best effort only.
    }
  }
  return undefined
}

/** Is a pid alive and (on Linux) really the Antigravity language server? */
function isLanguageServerPid(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    const cmdline = readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8')
    return cmdline.includes('language_server')
  } catch {
    // Non-Linux platforms do not expose /proc; the pid check is the best we can do.
    return true
  }
}

/**
 * Discover the active Antigravity daemon hub from its discovery file. The file
 * is written by the app's own language server and contains the CSRF token it
 * expects with every Connect request; no OAuth client id/secret is involved.
 */
export function findAntigravityLocalSession(): AntigravityLocalSession | undefined {
  let files: string[]
  try {
    files = readdirSync(daemonDir()).filter(name => /^hub_\d+\.json$/.test(name))
  } catch {
    return undefined
  }
  const ordered = files.map(name => {
    const file = path.join(daemonDir(), name)
    let mtime = 0
    try { mtime = statSync(file).mtimeMs } catch { /* ignore */ }
    return { file, mtime }
  }).sort((a, b) => b.mtime - a.mtime)
  for (const { file } of ordered) {
    try {
      const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (raw === null || typeof raw !== 'object') continue
      const hub = raw as Record<string, unknown>
      const httpPort = Number(hub.httpPort)
      const pid = Number(hub.pid)
      const csrfToken = typeof hub.csrfToken === 'string' ? hub.csrfToken : ''
      if (!Number.isInteger(httpPort) || httpPort <= 0 || httpPort > 65535) continue
      if (!Number.isInteger(pid) || !isLanguageServerPid(pid)) continue
      if (csrfToken.length < 8) continue
      return {
        httpPort,
        csrfToken,
        pid,
        ...(typeof hub.lsVersion === 'string' ? { version: hub.lsVersion } : {}),
        uiUrl: `http://127.0.0.1:${String(httpPort)}/`,
      }
    } catch {
      // Stale or partially written discovery file: try the next one.
    }
  }
  return undefined
}

/** Connect WebSocket endpoint used by the Antigravity renderer itself. */
function websocketUrl(session: AntigravityLocalSession): string {
  return `ws://127.0.0.1:${String(session.httpPort)}/connect-websocket`
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error !== null && typeof error === 'object') {
    const record = error as Record<string, unknown>
    if (typeof record.message === 'string') return record.message
  }
  return String(error)
}

/** Small Connect-over-WebSocket client matching the app's own frame shapes. */
class LocalLanguageServer {
  private readonly pending = new Map<string, PendingRequest>()
  private closed = false
  private readonly socket: WebSocket
  private readonly csrfToken: string

  constructor(socket: WebSocket, csrfToken: string) {
    this.socket = socket
    this.csrfToken = csrfToken
    socket.addEventListener('message', event => { this.onMessage(event.data) })
    socket.addEventListener('close', () => {
      this.closed = true
      for (const request of this.pending.values()) request.reject(new Error('Antigravity language server connection closed'))
      this.pending.clear()
    })
    socket.addEventListener('error', () => {
      // The close event that normally follows rejects pending calls; surface an
      // error only if the transport already died before any handler was set up.
      if (!this.closed) {
        this.closed = true
        for (const request of this.pending.values()) request.reject(new Error('Antigravity language server connection failed'))
        this.pending.clear()
      }
    })
  }

  static async open(session: AntigravityLocalSession, timeoutMs = 8_000): Promise<LocalLanguageServer> {
    if (typeof WebSocket !== 'function') {
      throw new Error('本机 Node 运行时没有 WebSocket，无法连接 Antigravity 应用（需要 Node 22+）')
    }
    const socket = new WebSocket(websocketUrl(session))
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接 Antigravity 本地服务超时')), timeoutMs)
      timer.unref?.()
      socket.addEventListener('open', () => { clearTimeout(timer); resolve() })
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('无法连接 Antigravity 本地服务')) })
    })
    return new LocalLanguageServer(socket, session.csrfToken)
  }

  private onMessage(data: unknown): void {
    const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data)
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0 || trimmed[0] !== '{') continue
      let envelope: ConnectEnvelope
      try {
        envelope = JSON.parse(trimmed) as ConnectEnvelope
      } catch {
        continue
      }
      if (typeof envelope.streamId !== 'string') continue
      const request = this.pending.get(envelope.streamId)
      if (request === undefined) continue
      if (envelope.type === 'data') {
        request.last = envelope.payload
        request.onData?.(envelope.payload)
        continue
      }
      if (envelope.type === 'end') {
        this.pending.delete(envelope.streamId)
        const code = envelope.statusCode ?? 200
        if (code >= 400) {
          const detail = errorMessage(envelope.error ?? envelope.payload ?? '')
          request.reject(new Error(`Antigravity 本地服务返回 ${String(code)}${detail.length > 0 ? `: ${detail.slice(0, 300)}` : ''}`))
        } else {
          request.resolve(request.last)
        }
        continue
      }
      if (envelope.type === 'error') {
        this.pending.delete(envelope.streamId)
        request.reject(new Error(`Antigravity 本地服务错误: ${errorMessage(envelope.error ?? '')}`))
      }
    }
  }

  call(procedure: string, payload: Record<string, unknown>, stream: boolean, onData?: (payload: unknown) => void, timeoutMs?: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('Antigravity language server connection is closed'))
    const streamId = randomUUID()
    return new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.pending.delete(streamId)
          reject(new Error(`Antigravity 本地服务操作超时（${String(timeoutMs)}ms）`))
        }, timeoutMs)
        timer.unref?.()
      }
      this.pending.set(streamId, {
        resolve: value => { if (timer !== undefined) clearTimeout(timer); resolve(value) },
        reject: error => { if (timer !== undefined) clearTimeout(timer); reject(error) },
        ...(onData === undefined ? {} : { onData }),
      })
      try {
        this.socket.send(JSON.stringify({
          streamId,
          type: 'start',
          procedure: `/exa.language_server_pb.LanguageServerService/${procedure}`,
          stream,
          headers: {
            'Content-Type': [stream ? 'application/connect+json' : 'application/json'],
            'x-codeium-csrf-token': [this.csrfToken],
          },
          payload,
        }))
      } catch (error) {
        this.pending.delete(streamId)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  close(): void {
    this.closed = true
    try { this.socket.close() } catch { /* already gone */ }
  }
}

interface UserStatusPayload {
  userStatus?: {
    email?: string
    name?: string
    cascadeModelConfigData?: {
      clientModelConfigs?: Array<{
        label?: string
        supportsImages?: boolean
        modelOrAlias?: { model?: string; alias?: string }
      }>
    }
  }
}

/** Query the running app for its signed-in account and model catalog. */
export async function antigravityLocalUser(session = findAntigravityLocalSession()): Promise<AntigravityLocalUser | undefined> {
  if (session === undefined) return undefined
  let client: LocalLanguageServer | undefined
  try {
    client = await LocalLanguageServer.open(session)
    const response = await client.call('GetUserStatus', {}, false, undefined, 8_000) as UserStatusPayload
    const user = response.userStatus
    const email = typeof user?.email === 'string' ? user.email : ''
    if (email.length === 0) return undefined
    const configs = user?.cascadeModelConfigData?.clientModelConfigs ?? []
    return {
      email,
      ...(typeof user?.name === 'string' && user.name.length > 0 ? { name: user.name } : {}),
      models: configs.map(config => ({
        ...(typeof config.label === 'string' ? { label: config.label } : {}),
        ...(typeof config.modelOrAlias?.model === 'string' ? { model: config.modelOrAlias.model } : {}),
        ...(typeof config.supportsImages === 'boolean' ? { supportsImages: config.supportsImages } : {}),
      })),
    }
  } catch {
    return undefined
  } finally {
    client?.close()
  }
}

/** Pick the app's normal agent model (never a special image endpoint). */
function pickCascadeModel(user: AntigravityLocalUser): string {
  const fromEnv = (process.env.ANTIGRAVITY_CASCADE_MODEL ?? '').trim()
  if (fromEnv.length > 0) return fromEnv
  const models = user.models.filter(model => typeof model.model === 'string' && model.model.length > 0)
  const byLabel = (needles: string[]): string | undefined =>
    models.find(model => needles.every(needle => (model.label ?? '').toLowerCase().includes(needle.toLowerCase())))?.model
  return byLabel(['hydrogen', 'medium'])
    ?? byLabel(['gemini 4 hydrogen'])
    ?? models[0]?.model
    ?? 'MODEL_PLACEHOLDER_M526'
}

function cascadeConfig(model: string): Record<string, unknown> {
  return {
    plannerConfig: {
      planModel: model,
      toolConfig: {
        runCommand: { autoCommandConfig: { autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_AUTO' } },
        antigravityBrowser: { enableBrowserSubagentWebview: false },
      },
      useAiCredits: false,
      supportsLatexRendering: true,
    },
    executorConfig: { useCoreDirect: true },
    conversationHistoryConfig: {},
  }
}

function agentSpec(): Record<string, unknown> {
  return {
    builtinAgent: {
      defaultAgent: { isGoogle: false, isInteractive: true, surface: 'AGENT_SURFACE_HUB' },
    },
  }
}

function imageMime(file: string): string | undefined {
  const ext = path.extname(file).toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.gif') return 'image/gif'
  return undefined
}

/**
 * The image-generator subagent stores its pictures in its own conversation
 * directory, not the main conversation's. The main conversation's transcript
 * records the full path (media[].uri and "Generated image is saved at ..."),
 * so that is the authoritative link between this request and its images.
 */
function collectTranscriptImages(conversationId: string, sinceMs: number): string[] {
  const base = path.join(homedir(), '.gemini', 'antigravity', 'brain', conversationId, '.system_generated', 'logs')
  const candidates = [path.join(base, 'transcript_full.jsonl'), path.join(base, 'transcript.jsonl')]
  const found = new Set<string>()
  const take = (rawPath: string): void => {
    let target = rawPath
    if (target.startsWith('file://')) {
      try { target = fileURLToPath(target) } catch { return }
    }
    if (!target.endsWith('.png') && !target.endsWith('.jpg') && !target.endsWith('.jpeg') && !target.endsWith('.webp') && !target.endsWith('.gif')) return
    // Copies of attached reference images live under .system_generated; they
    // are inputs, not the picture the app generated.
    if (target.includes(`${path.sep}.system_generated${path.sep}`) || target.includes('/.system_generated/')) return
    if (target.includes(`${path.sep}.user_uploaded${path.sep}`) || target.includes('/.user_uploaded/')) return
    try {
      if (!existsSync(target) || statSync(target).mtimeMs < sinceMs) return
    } catch {
      return
    }
    found.add(target)
    if (process.env.ANTIGRAVITY_LOCAL_DEBUG === '1') console.error('[antigravity-local] image', target)
  }
  for (const file of candidates) {
    let lines: string[]
    try { lines = readFileSync(file, 'utf8').split('\n') } catch { continue }
    for (const line of lines) {
      if (line.length === 0) continue
      let record: unknown
      try { record = JSON.parse(line) } catch { continue }
      // User input records can contain the reference image we attached; only
      // the app's own model/tool records identify images it generated.
      if (record === null || typeof record !== 'object' || (record as { source?: unknown }).source !== 'MODEL') continue
      walkStrings(record, (_key, text) => {
        for (const match of text.matchAll(/file:\/\/[^\s)"'<>]+/g)) take(match[0])
        for (const match of text.matchAll(/(?:\/[\w.@%+\-]+)+\.(?:png|jpe?g|webp|gif)/gi)) take(match[0])
      })
    }
  }
  return [...found]
}

/** Latest app-side error message, used to explain a failed run to the user. */
function collectTranscriptError(conversationId: string): string {
  const base = path.join(homedir(), '.gemini', 'antigravity', 'brain', conversationId, '.system_generated', 'logs')
  const candidates = [path.join(base, 'transcript_full.jsonl'), path.join(base, 'transcript.jsonl')]
  let latest = ''
  for (const file of candidates) {
    let lines: string[]
    try { lines = readFileSync(file, 'utf8').split('\n') } catch { continue }
    for (const line of lines) {
      if (line.length === 0) continue
      let record: unknown
      try { record = JSON.parse(line) } catch { continue }
      if (record === null || typeof record !== 'object') continue
      const typed = record as { source?: unknown; type?: unknown; content?: unknown }
      if (typed.source !== 'MODEL' || typeof typed.content !== 'string') continue
      const content = typed.content.trim()
      if (typed.type === 'PLANNER_RESPONSE' && /could not|error|quota|capacity|429|failed|unable/i.test(content)) latest = content
      if (typed.type === 'GENERIC' && /Encountered error in step execution/i.test(content)) latest = content
    }
  }
  return latest.replace(/\s+/g, ' ').slice(0, 600)
}

function walkStrings(value: unknown, visit: (key: string, text: string) => void, depth = 0): void {
  if (depth > 12 || value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) walkStrings(item, visit, depth + 1)
    return
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (typeof child === 'string') visit(key, child)
    else if (child !== null && typeof child === 'object') walkStrings(child, visit, depth + 1)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

const LOCAL_TIMEOUT_MS = 300_000

interface AntigravityRunFailure {
  message: string
  final: boolean
}

/** Read the reset timestamp Google puts in RESOURCE_EXHAUSTED error details. */
function quotaResetTimestamp(details: unknown): string | undefined {
  let payload = details
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload) as unknown
    } catch {
      return undefined
    }
  }
  if (payload === null || typeof payload !== 'object') return undefined
  const error = (payload as { error?: unknown }).error
  if (error === null || typeof error !== 'object') return undefined
  const list = (error as { details?: unknown }).details
  if (!Array.isArray(list)) return undefined
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') continue
    const metadata = (entry as { metadata?: unknown }).metadata
    if (metadata === null || typeof metadata !== 'object') continue
    const stamp = (metadata as { quotaResetTimeStamp?: unknown }).quotaResetTimeStamp
    if (typeof stamp === 'string' && stamp.length > 0) return stamp
  }
  return undefined
}

function planQuotaMessage(details: unknown): string | undefined {
  const stamp = quotaResetTimestamp(details)
  if (stamp === undefined) return undefined
  const reset = new Date(stamp)
  if (Number.isNaN(reset.getTime())) return undefined
  const when = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(reset)
  return `Your plan's baseline quota will refresh on ${when}. Request an upgrade from your Workspace administrator for higher limits and uninterrupted access.`
}

function normalizeAppError(message: string): string {
  return message
    .trim()
    .replace(/^transport error \([^)]*\):\s*/i, '')
    .replace(/\s+/g, ' ')
    .slice(0, 1_000)
}

/** Turn an app error value (string or generated errorMessage object) into text. */
function appErrorText(value: unknown): string {
  if (typeof value === 'string') return normalizeAppError(value)
  if (value === null || typeof value !== 'object') return ''
  const record = value as Record<string, unknown>
  const planMessage = planQuotaMessage(record.details)
  if (planMessage !== undefined) return planMessage
  for (const key of ['userErrorMessage', 'message', 'shortError', 'error']) {
    const inner = record[key]
    if (typeof inner === 'string' && inner.trim().length > 0) return normalizeAppError(inner)
    if (inner !== null && typeof inner === 'object') {
      const nested = appErrorText(inner)
      if (nested.length > 0) return nested
    }
  }
  return ''
}

/**
 * Find an error carried by a StreamAgentStateUpdates update. The app reports
 * quota/model failures in two places: the generator metadata `error` (often
 * the first, transport-level message) and a CORTEX_STEP_TYPE_ERROR_MESSAGE
 * step (the clean user-facing message). We wait briefly for the second form
 * when only the first has arrived.
 */
function appRunFailure(update: unknown): AntigravityRunFailure | undefined {
  if (update === null || typeof update !== 'object') return undefined
  const main = (update as { mainTrajectoryUpdate?: unknown }).mainTrajectoryUpdate
  if (main === null || typeof main !== 'object') return undefined
  const mainRecord = main as Record<string, unknown>
  const stepsUpdate = mainRecord.stepsUpdate
  if (stepsUpdate !== null && typeof stepsUpdate === 'object') {
    const steps = (stepsUpdate as { steps?: unknown }).steps
    if (Array.isArray(steps)) {
      for (const step of steps) {
        if (step === null || typeof step !== 'object') continue
        const errorMessage = (step as { errorMessage?: unknown }).errorMessage
        if (errorMessage === undefined) continue
        const message = appErrorText(errorMessage)
        if (message.length > 0) return { message, final: true }
      }
    }
  }
  const metasUpdate = mainRecord.generatorMetadatasUpdate
  if (metasUpdate !== null && typeof metasUpdate === 'object') {
    const metas = (metasUpdate as { generatorMetadatas?: unknown }).generatorMetadatas
    if (Array.isArray(metas)) {
      for (const meta of metas) {
        if (meta === null || typeof meta !== 'object') continue
        const error = (meta as { error?: unknown }).error
        if (error === undefined) continue
        const message = appErrorText(error)
        if (message.length > 0) return { message, final: false }
      }
    }
  }
  return undefined
}

/**
 * Generate through the running Antigravity app as a normal conversation.
 * Returns every image the app saved for this conversation. Throws a clear,
 * user-actionable error when the app is closed or the run produced no image.
 */
export async function antigravityLocalGenerateImage(options: {
  prompt: string
  aspectRatio?: string
  referenceImages?: ReadonlyArray<{ data: Uint8Array; mediaType: string }>
  signal?: AbortSignal
}): Promise<AntigravityLocalImage[]> {
  const session = findAntigravityLocalSession()
  if (session === undefined) {
    throw new Error('Antigravity 桌面应用未运行或未登录。请先打开 Antigravity 并登录 Google 账号；插件会复用应用的本地会话，无需填写客户端 ID/密钥。')
  }
  const user = await antigravityLocalUser(session)
  if (user === undefined) {
    throw new Error('Antigravity 桌面应用已运行，但没有可用的已登录会话。请先在 Antigravity 中登录 Google 账号。')
  }
  const model = pickCascadeModel(user)
  const cascadeId = randomUUID()
  const senderWindowId = randomUUID()
  const clientMessageId = randomUUID()
  const subscriberId = randomUUID()
  const startedAt = Date.now()
  const text = options.prompt.trim()
  if (text.length === 0) throw new Error('prompt must be a non-empty string')

  const references = options.referenceImages ?? []
  const instruction = references.length > 0
    ? `\n\nEdit the attached image${references.length > 1 ? 's' : ''} according to the request above. Generate the edited image with the image generation tool, save it as a file, and reply with the saved path.`
    : '\n\nGenerate this as an image now with the image generation tool. Save the result as a file and reply with the saved path.'
  const ratioInstruction = options.aspectRatio !== undefined && options.aspectRatio.length > 0
    ? `\nUse an aspect ratio of ${options.aspectRatio}.`
    : ''
  const messageText = `${text}${ratioInstruction}${instruction}`

  let client: LocalLanguageServer | undefined
  try {
    client = await LocalLanguageServer.open(session)
    let lastStatus = ''
    let sawRunning = false
    let idleSince = 0
    let streamError = ''
    let runError = ''
    let pendingError = ''
    let pendingErrorAt = 0
    const conversation = await client.call('StartCascade', {
      source: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT',
      cascadeId,
      requestedModel: model,
      projectEnvConfig: { projectId: 'outside-of-project', defaultProjectEnvironment: {} },
    }, false, undefined, 20_000) as { cascadeId?: string }
    const conversationId = typeof conversation?.cascadeId === 'string' && conversation.cascadeId.length > 0 ? conversation.cascadeId : cascadeId

    const streamCall = client.call('StreamAgentStateUpdates', {
      conversationId,
      subscriberId,
      initialStepsPageBounds: { startIndex: -50 },
      trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI',
      initialGeneratorMetadatasPageBounds: { startIndex: -1 },
      initialExecutorMetadatasPageBounds: { endIndexExclusive: 0 },
      disableRehydration: true,
      enableLatencyTelemetry: true,
    }, true, payload => {
      const rawUpdate = (payload as { update?: unknown } | null)?.update
      if (rawUpdate === undefined || rawUpdate === null || typeof rawUpdate !== 'object') return
      const update = rawUpdate as { conversationId?: string; status?: string }
      if (update.conversationId !== conversationId) return
      const status = typeof update.status === 'string' ? update.status : ''
      if (status === 'CASCADE_RUN_STATUS_RUNNING') {
        sawRunning = true
        idleSince = 0
      }
      if (status === 'CASCADE_RUN_STATUS_IDLE') {
        if (sawRunning && idleSince === 0) idleSince = Date.now()
      } else {
        idleSince = 0
      }
      if (status.length > 0) lastStatus = status
      const failure = appRunFailure(rawUpdate)
      if (failure !== undefined) {
        if (failure.final) {
          runError = failure.message
          pendingError = ''
        } else if (runError.length === 0 && pendingError.length === 0) {
          pendingError = failure.message
          pendingErrorAt = Date.now()
        }
      }
    })
    streamCall.catch(error => { streamError = errorMessage(error) })

    await client.call('SendUserCascadeMessage', {
      cascadeId: conversationId,
      items: [{ text: messageText }],
      ...(references.length > 0 ? {
        media: references.map(image => ({
          mimeType: image.mediaType,
          inlineData: Buffer.from(image.data).toString('base64'),
        })),
      } : {}),
      cascadeConfig: cascadeConfig(model),
      customAgentSpec: agentSpec(),
      deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',
      senderWindowId,
      clientMessageId,
    }, false, undefined, 20_000)

    if (process.env.ANTIGRAVITY_LOCAL_DEBUG === '1') console.error('[antigravity-local] conversation', conversationId)
    const deadline = Date.now() + LOCAL_TIMEOUT_MS
    let images = collectTranscriptImages(conversationId, startedAt - 2_000)
    let imageSeenAt = 0
    while (Date.now() < deadline) {
      if (options.signal?.aborted === true) throw new Error('Antigravity 图片生成已取消')
      // Surface the app's own error immediately: waiting for the timeout would
      // leave the image workspace showing “Generating…” with no explanation.
      if (runError.length > 0) throw new Error(runError)
      if (pendingError.length > 0 && Date.now() - pendingErrorAt >= 1_200) throw new Error(pendingError)
      if (streamError.length > 0) throw new Error(streamError)
      images = collectTranscriptImages(conversationId, startedAt - 2_000)
      if (images.length > 0) {
        if (imageSeenAt === 0) imageSeenAt = Date.now()
        // Let the subagent finish writing the picture and any sibling images.
        if (Date.now() - imageSeenAt >= 1_500) break
      } else if (idleSince > 0) {
        // The agent announced a generation and went idle; the asynchronous
        // image tool normally finishes in seconds. Surface a definitive app
        // error early, otherwise give the tool two minutes.
        const failure = collectTranscriptError(conversationId)
        if (failure.length > 0 && Date.now() - idleSince >= 4_000) break
        if (Date.now() - idleSince >= 120_000) break
      }
      await sleep(300)
    }
    images = collectTranscriptImages(conversationId, startedAt - 2_000)
    if (images.length === 0) {
      if (runError.length > 0) throw new Error(runError)
      if (pendingError.length > 0) throw new Error(pendingError)
      if (Date.now() >= deadline) {
        throw new Error(`Antigravity 应用在超时前没有完成这次图片生成（最后状态：${lastStatus || '未知'}）。`)
      }
      const said = collectTranscriptError(conversationId)
      throw new Error(`Antigravity 应用完成了对话，但没有生成图片${said.length > 0 ? `。应用回复：${said}` : '。'}请确认账号可用的图像模型/额度后重试。`)
    }
    images.sort((a, b) => {
      try { return statSync(a).mtimeMs - statSync(b).mtimeMs } catch { return 0 }
    })
    return images.map(file => ({
      data: new Uint8Array(readFileSync(file)),
      mimeType: imageMime(file) ?? 'image/png',
    }))
  } finally {
    client?.close()
  }
}

/** Best-effort locate an Antigravity executable under the supplied roots. */
function findExecutable(roots: string[]): string | undefined {
  const names = process.platform === 'win32'
    ? ['Antigravity.exe', 'antigravity.exe']
    : process.platform === 'darwin'
      ? ['Antigravity.app/Contents/MacOS/Antigravity', 'Antigravity.app/Contents/MacOS/antigravity', 'antigravity']
      : ['antigravity', 'Antigravity']
  for (const root of roots) {
    for (const name of names) {
      const candidate = path.join(root, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * Start the installed Antigravity app when the user explicitly clicks login
 * and the app is not running yet. Returns the discovered session, if any.
 */
export async function launchAntigravityLocalApp(roots: string[], waitMs = 25_000): Promise<AntigravityLocalSession | undefined> {
  const existing = findAntigravityLocalSession()
  if (existing !== undefined) return existing
  const executable = findExecutable(roots)
  if (executable === undefined) return undefined
  try {
    const child = spawn(executable, [], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
      cwd: path.dirname(executable),
    })
    child.unref()
  } catch {
    return undefined
  }
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    await sleep(500)
    const session = findAntigravityLocalSession()
    if (session !== undefined) return session
  }
  return undefined
}
