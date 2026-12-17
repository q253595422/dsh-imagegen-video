/**
 * Google Antigravity (Nano Banana Pro) subscription image vendor.
 *
 * Protocol adapted from opencode-antigravity-auth-remix (MIT,
 * (c) 2026 Darkstarrd-dev, based on NoeFabris/opencode-antigravity-auth):
 * Google OAuth with the Antigravity CLI's public client credentials, managed
 * project discovery via loadCodeAssist, and image generation through the
 * v1internal:streamGenerateContent endpoint with the gemini-3-pro-image
 * model. Reference: dist/src/constants.js, dist/src/plugin/image.js,
 * dist/src/plugin/project.js.
 *
 * The dsh-subscriptions antigravity vendor left the OAuth client empty
 * (Google's is confidential); the remix package ships the Antigravity CLI's
 * own embedded client id/secret, which the community treats as public the
 * same way Codex CLI's and grok-cli's are.
 */
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { buildAuthorizeUrl, formTokenRequest, type Pkce } from '../oauth.js'
import type { SubscriptionBlob } from '../blob.js'

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN = 'https://oauth2.googleapis.com/token'
const SCOPE = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
  'https://www.googleapis.com/auth/aicode',
].join(' ')

/** Antigravity OAuth is experimental and requires user-supplied client credentials. */
export const ANTIGRAVITY_REDIRECT_URI = 'http://localhost:51121/oauth-callback'

/**
 * Endpoint fallback order for generation. The real Antigravity language
 * server talks to daily-cloudcode-pa first; keep that endpoint ahead of the
 * public production host so the request path matches the installed app.
 */
export const ANTIGRAVITY_ENDPOINTS = [
  'https://daily-cloudcode-pa.googleapis.com',
  'https://cloudcode-pa.googleapis.com',
  'https://daily-cloudcode-pa.sandbox.googleapis.com',
  'https://autopush-cloudcode-pa.sandbox.googleapis.com',
] as const

/** Project discovery follows the same endpoint order as the real client. */
const LOAD_ENDPOINTS = [
  'https://daily-cloudcode-pa.googleapis.com',
  'https://cloudcode-pa.googleapis.com',
  'https://daily-cloudcode-pa.sandbox.googleapis.com',
  'https://autopush-cloudcode-pa.sandbox.googleapis.com',
] as const

/** The image model the Antigravity account catalog exposes to this plugin. */
export const ANTIGRAVITY_IMAGE_MODEL = 'gemini-3.1-flash-image'

/**
 * Antigravity client version carried in the browser User-Agent. Google's
 * backend routes by this: a non-Antigravity or outdated UA lands in the
 * enterprise-license check and fails with the misleading 403 #3501
 * "You do not have a valid license of this product". The official
 * auto-updater publishes the current version; changelog scrape and the
 * hardcoded fallback keep the header sane when the updater is unreachable
 * (same strategy as the reference implementation's version.js).
 */
const ANTIGRAVITY_VERSION_FALLBACK = '2.0.6'
/** Build CL carried in the language server's User-Agent. */
const ANTIGRAVITY_CL = '1045694864'
const VERSION_URL = 'https://antigravity-auto-updater-974169037036.us-central1.run.app'
const CHANGELOG_URL = 'https://antigravity.google/changelog'
const VERSION_FETCH_TIMEOUT_MS = 5_000
const CHANGELOG_SCAN_CHARS = 5_000
const VERSION_REGEX = /\d+\.\d+\.\d+/

let antigravityVersion: string | undefined
let detectedAntigravityVersion: string | undefined

/** Read the version of the locally installed Antigravity app (app.asar package.json). */
function detectAntigravityVersion(): string | undefined {
  if (detectedAntigravityVersion !== undefined) return detectedAntigravityVersion
  for (const dir of antigravityInstallCandidates()) {
    try {
      const asarPath = path.join(dir, 'resources', 'app.asar')
      if (!existsSync(asarPath)) continue
      const text = readFileSync(asarPath).toString('latin1')
      const m = text.match(/"name":\s*"antigravity"[\s\S]{0,200}?"version":\s*"(\d+\.\d+\.\d+)"/)
      if (m?.[1] !== undefined) {
        detectedAntigravityVersion = m[1]
        return detectedAntigravityVersion
      }
    } catch {
      // Missing/permission-denied install dir: try the next candidate.
    }
  }
  return undefined
}

/** Current client version: the fetched one, or the fallback until fetched. */
export function getAntigravityVersion(): string {
  return antigravityVersion ?? detectAntigravityVersion() ?? ANTIGRAVITY_VERSION_FALLBACK
}

/** Test seam: pin the version so unit tests never depend on the network. */
export function setAntigravityVersionForTest(version: string | undefined): void {
  antigravityVersion = version
}

/** Fetch and cache the current version once; failures keep the fallback. */
export async function initAntigravityVersion(): Promise<void> {
  if (antigravityVersion !== undefined) return
  const local = detectAntigravityVersion()
  if (local !== undefined) {
    antigravityVersion = local
    return
  }
  const parsed = await fetchVersionText(VERSION_URL)
    ?? await fetchVersionText(CHANGELOG_URL, CHANGELOG_SCAN_CHARS)
  if (parsed !== undefined) antigravityVersion = parsed
}

async function fetchVersionText(url: string, maxChars?: number): Promise<string | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(VERSION_FETCH_TIMEOUT_MS) })
    if (!response.ok) return undefined
    let text = await response.text()
    if (maxChars !== undefined) text = text.slice(0, maxChars)
    const match = text.match(VERSION_REGEX)
    return match === null ? undefined : match[0]
  } catch {
    return undefined
  }
}

/** Hardcoded fallback project when Antigravity returns none (workspace accounts). */
const DEFAULT_PROJECT_ID = 'rising-fact-p41fc'

/** Generation timeout mirroring the reference implementation. */
const IMAGE_TIMEOUT_MS = 120_000

/** Aspect ratios the generationConfig.imageConfig accepts. */
const ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '21:9'] as const

/** Safety settings the image endpoint requires to not block benign prompts. */
const SAFETY_SETTINGS_OFF = [
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'OFF' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'OFF' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'OFF' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'OFF' },
  { category: 'HARM_CATEGORY_CIVIC_INTEGRITY', threshold: 'OFF' },
]

export interface AntigravityConfig {
  clientId: string
  clientSecret: string
  redirectUri: string
}

interface DetectedAntigravityCreds {
  clientId: string
  clientSecret: string
}

let antigravityCredsCache: DetectedAntigravityCreds | undefined

/** Candidate install roots for a local Google Antigravity desktop app. */
export function antigravityInstallCandidates(): string[] {
  const roots: string[] = []
  const envDir = (process.env.ANTIGRAVITY_HOME ?? process.env.ANTIGRAVITY_DIR ?? '').trim()
  if (envDir !== '') roots.push(envDir)
  const home = homedir()
  for (const rel of [
    'Desktop/Antigravity-x64',
    'Desktop/antigravity-x64',
    'Applications/Antigravity-x64',
    'Desktop/Antigravity',
    'Applications/Antigravity',
  ]) {
    roots.push(path.join(home, rel))
  }
  roots.push('/opt/Antigravity-x64', '/usr/share/antigravity-x64')
  // Windows: Electron per-user install under %LOCALAPPDATA%\Programs\Antigravity,
  // plus all-users installs under Program Files.
  const localAppData = (process.env.LOCALAPPDATA ?? '').trim()
  if (localAppData !== '') {
    for (const rel of ['Programs/Antigravity', 'Programs/Antigravity-x64', 'Programs/antigravity', 'Antigravity']) {
      roots.push(path.join(localAppData, rel))
    }
  }
  for (const envKey of ['ProgramFiles', 'ProgramFiles(x86)']) {
    const base = (process.env[envKey] ?? '').trim()
    if (base === '') continue
    for (const rel of ['Antigravity', 'Antigravity-x64']) roots.push(path.join(base, rel))
  }
  return roots
}

/**
 * Find the GOCSPX secret the Antigravity language server ships for cloudcode-pa.
 * The binary is ~250 MB, so it is streamed in 4 MB chunks with a small overlap
 * instead of reading the whole file into memory.
 */
function scanAntigravitySecret(binPath: string): string {
  const fd = openSync(binPath, 'r')
  try {
    const chunkSize = 4 * 1024 * 1024
    const overlap = 256
    const buf = Buffer.alloc(chunkSize + overlap)
    const size = statSync(binPath).size
    let pos = 0
    let carry = 0
    while (pos < size) {
      const n = readSync(fd, buf, carry, chunkSize, pos)
      if (n <= 0) break
      const text = buf.subarray(0, carry + n).toString('latin1')
      const m = text.match(/GOCSPX-[A-Za-z0-9_-]{20,}(?=cloudcode-pa)/)
      if (m) return m[0]
      const keep = Math.min(overlap, carry + n)
      buf.copy(buf, 0, carry + n - keep, carry + n)
      carry = keep
      pos += n
    }
  } finally {
    closeSync(fd)
  }
  return ''
}

/**
 * Read the Antigravity OAuth client id/secret from an installed Antigravity
 * app: the id comes from the client configured with the `auth/aicode` scope in
 * resources/app.asar, the secret from the matching `cloudcode-pa` entry in
 * resources/bin/language_server.
 */
function readAntigravityOAuthCreds(): DetectedAntigravityCreds {
  if (antigravityCredsCache !== undefined) return antigravityCredsCache
  let clientId = ''
  let clientSecret = ''
  for (const dir of antigravityInstallCandidates()) {
    try {
      const asarPath = path.join(dir, 'resources', 'app.asar')
      const lsPath = ['language_server', 'language_server.exe']
        .map((name) => path.join(dir, 'resources', 'bin', name))
        .find((candidate) => existsSync(candidate)) ?? ''
      if (clientId === '' && existsSync(asarPath)) {
        const text = readFileSync(asarPath).toString('latin1')
        const re = /clientId:\s*'([0-9A-Za-z_-]+\.apps\.googleusercontent\.com)'/g
        let m: RegExpExecArray | null
        let fallbackId = ''
        while ((m = re.exec(text)) !== null) {
          if (fallbackId === '') fallbackId = m[1]
          const block = text.slice(m.index, m.index + 2000)
          if (block.includes('auth/aicode')) {
            clientId = m[1]
            break
          }
        }
        if (clientId === '') clientId = fallbackId
      }
      if (clientSecret === '' && lsPath !== '') clientSecret = scanAntigravitySecret(lsPath)
      if (clientId !== '' && clientSecret !== '') break
    } catch {
      // Missing/permission-denied install dir: try the next candidate.
    }
  }
  if (clientId !== '' && clientSecret !== '') antigravityCredsCache = { clientId, clientSecret }
  return { clientId, clientSecret }
}

export function antigravityConfig(): AntigravityConfig {
  let clientId = process.env.ANTIGRAVITY_CLIENT_ID?.trim() ?? ''
  let clientSecret = process.env.ANTIGRAVITY_CLIENT_SECRET?.trim() ?? ''
  if (clientId === '' || clientSecret === '') {
    const detected = readAntigravityOAuthCreds()
    if (clientId === '') clientId = detected.clientId
    if (clientSecret === '') clientSecret = detected.clientSecret
  }
  if (clientId === '' || clientSecret === '') {
    throw new Error('Google 实验订阅需要设置 ANTIGRAVITY_CLIENT_ID 和 ANTIGRAVITY_CLIENT_SECRET 环境变量，或安装 Antigravity（会自动读取其 OAuth 凭据）')
  }
  return { clientId, clientSecret, redirectUri: ANTIGRAVITY_REDIRECT_URI }
}

export function antigravityAuthorizeUrl(cfg: AntigravityConfig, pkce: Pkce): string {
  return buildAuthorizeUrl({
    authUrl: AUTH,
    clientId: cfg.clientId,
    redirectUri: cfg.redirectUri,
    challenge: pkce.challenge,
    state: pkce.state,
    scope: SCOPE,
    // offline_access equivalent for Google: force a refresh token each login.
    extra: { access_type: 'offline', prompt: 'consent' },
  })
}

function antigravityOsType(): string {
  if (process.platform === 'win32') return 'windows'
  if (process.platform === 'darwin') return 'darwin'
  return 'linux'
}

function antigravityArch(): string {
  return process.arch === 'arm64' ? 'arm64' : 'amd64'
}

/**
 * The language server identifies itself with this exact Go-style client
 * User-Agent (`antigravity/hub/<version> (aidev_client; ...)`) and the
 * consumer account-track header. The public Antigravity API routes image
 * requests using this identity; browser/Electron UAs and the Google API
 * client metadata headers do not match the real app.
 */
function antigravityHeaders(): Record<string, string> {
  return {
    'User-Agent': `antigravity/hub/${getAntigravityVersion()} (aidev_client; os_type=${antigravityOsType()}; arch=${antigravityArch()}; cl=${ANTIGRAVITY_CL}; datacollection_opt_in=false; telemetry_force_disabled=true)`,
    'X-Aicode-Account-Track': 'consumer',
  }
}

function tokenBlobFromOAuth(json: Record<string, unknown>): SubscriptionBlob {
  const access = json.access_token
  const refresh = json.refresh_token
  const idToken = typeof json.id_token === 'string' ? json.id_token : ''
  return {
    accessToken: typeof access === 'string' ? access : '',
    refreshToken: typeof refresh === 'string' ? refresh : '',
    expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000,
    label: '',
    email: emailFromIdToken(idToken),
    accountId: '',
  }
}

/** Decode the id_token's JWT payload for the account email (identity only). */
function emailFromIdToken(idToken: string): string {
  const parts = idToken.split('.')
  if (parts.length < 2) return ''
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { email?: unknown }
    return typeof payload.email === 'string' ? payload.email : ''
  } catch {
    return ''
  }
}

export async function antigravityExchangeCode(cfg: AntigravityConfig, pkce: Pkce, code: string): Promise<SubscriptionBlob> {
  const json = await formTokenRequest(TOKEN, {
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: cfg.redirectUri,
    code_verifier: pkce.verifier,
  }, fetch)
  const blob = tokenBlobFromOAuth(json)
  if (blob.accessToken.length === 0) throw new Error('Antigravity token endpoint returned no access token')
  return blob
}

export async function antigravityRefresh(blob: SubscriptionBlob): Promise<SubscriptionBlob> {
  const cfg = antigravityConfig()
  const json = await formTokenRequest(TOKEN, {
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: blob.refreshToken,
  }, fetch)
  const next = tokenBlobFromOAuth(json)
  return {
    ...next,
    // Google does not always return a new refresh token; keep the old one.
    refreshToken: next.refreshToken.length > 0 ? next.refreshToken : blob.refreshToken,
    label: blob.label,
    email: blob.email.length > 0 ? blob.email : next.email,
    accountId: '',
  }
}

/**
 * Resolve the managed project id for the logged-in account. Most accounts
 * have one; when loadCodeAssist reports none, the hardcoded fallback keeps
 * generation working (mirrors the reference's ensureProjectContext).
 * Returns '' only when every endpoint fails, letting generate() throw then.
 */
export async function antigravityResolveProject(blob: SubscriptionBlob): Promise<string> {
  const metadata = { ideType: 'ANTIGRAVITY' }
  for (const base of LOAD_ENDPOINTS) {
    try {
      const response = await fetch(`${base}/v1internal:loadCodeAssist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${blob.accessToken}`, ...antigravityHeaders() },
        body: JSON.stringify({ metadata }),
        signal: AbortSignal.timeout(25_000),
      })
      if (!response.ok) continue
      const payload = await response.json().catch(() => null) as { cloudaicompanionProject?: unknown } | null
      if (payload === null) continue
      const project = payload.cloudaicompanionProject
      const id = typeof project === 'string' ? project
        : typeof project === 'object' && project !== null && typeof (project as { id?: unknown }).id === 'string' ? (project as { id: string }).id
        : ''
      if (id.length > 0) return id
    } catch {
      // try the next endpoint
    }
  }
  return DEFAULT_PROJECT_ID
}

/**
 * Build the streamGenerateContent request body for one image generation.
 * Ported from the reference buildImageRequest + the wrapping envelope: no
 * tools, no systemInstruction, no thinkingConfig; responseModalities asks
 * for TEXT+IMAGE. Reference images (edits) ride along as inlineData parts
 * before the text part, mirroring the reference implementation.
 */
export function antigravityImageBody(options: {
  prompt: string
  aspectRatio?: string
  hd?: boolean
  referenceImages?: ReadonlyArray<{ data: Uint8Array; mediaType: string }>
}): Record<string, unknown> {
  const ratio = options.aspectRatio !== undefined && (ASPECT_RATIOS as readonly string[]).includes(options.aspectRatio) ? options.aspectRatio : '1:1'
  const imageConfig: Record<string, unknown> = { aspectRatio: ratio }
  if (options.hd === true) imageConfig.imageSize = '4K'
  const parts: Array<Record<string, unknown>> = []
  for (const image of options.referenceImages ?? []) {
    parts.push({ inlineData: { mimeType: image.mediaType, data: Buffer.from(image.data).toString('base64') } })
  }
  parts.push({ text: options.prompt })
  return {
    contents: [{ role: 'user', parts }],
    generationConfig: { candidateCount: 1, imageConfig, responseModalities: ['TEXT', 'IMAGE'] },
    safetySettings: SAFETY_SETTINGS_OFF,
  }
}

/** Wrap the inner request in the Antigravity agent envelope. */
export function antigravityEnvelope(projectId: string, request: Record<string, unknown>): Record<string, unknown> {
  return {
    project: projectId,
    model: ANTIGRAVITY_IMAGE_MODEL,
    userAgent: 'antigravity',
    requestId: `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
    requestType: 'agent',
    request: { ...request, session_id: `sess-${randomUUID()}` },
  }
}

export interface AntigravityImageResult {
  b64: string
  mimeType: string
  text?: string
}

/**
 * Generate one image on the logged-in Antigravity account: resolve the
 * project, POST the wrapped body to each endpoint in fallback order, and
 * parse the SSE stream for the inlineData image part.
 */
export async function antigravityGenerateImage(options: {
  blob: SubscriptionBlob
  projectId: string
  prompt: string
  aspectRatio?: string
  hd?: boolean
  referenceImages?: ReadonlyArray<{ data: Uint8Array; mediaType: string }>
  signal?: AbortSignal
}): Promise<AntigravityImageResult> {
  // Content requests carry the browser UA with the client version, which the
  // license check keys on; warm the fetched version before building headers.
  await initAntigravityVersion()
  const inner = antigravityImageBody({
    prompt: options.prompt,
    ...(options.aspectRatio !== undefined ? { aspectRatio: options.aspectRatio } : {}),
    ...(options.hd !== undefined ? { hd: options.hd } : {}),
    ...(options.referenceImages !== undefined ? { referenceImages: options.referenceImages } : {}),
  })
  const body = antigravityEnvelope(options.projectId, inner)
  let lastError = 'no endpoint succeeded'
  for (const base of ANTIGRAVITY_ENDPOINTS) {
    const url = `${base}/v1internal:streamGenerateContent?alt=sse`
    const timeoutSignal = AbortSignal.timeout(IMAGE_TIMEOUT_MS)
    const signal = options.signal !== undefined ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          ...antigravityHeaders(),
          Authorization: `Bearer ${options.blob.accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(body),
        signal,
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        lastError = `HTTP ${String(response.status)}: ${text.slice(0, 200)}`
        // License/quota/network-class failures move on to the next endpoint.
        if (response.status === 403 || response.status === 404 || response.status === 429 || response.status >= 500) continue
        throw new Error(`antigravity ${lastError}`)
      }
      const text = await response.text()
      const parsed = parseSseImage(text)
      if (parsed !== undefined) return parsed
      // Endpoint answered but with no image; remember why and try the next.
      const reason = parseSseError(text)
      lastError = reason !== undefined ? reason : 'response contained no image'
      continue
    } catch (error) {
      if (options.signal?.aborted === true) throw error
      lastError = error instanceof Error ? error.message : String(error)
      continue
    }
  }
  throw new Error(`antigravity image generation failed: ${lastError}`)
}

/** Scan an SSE body for the first image part in any data: line. */
function parseSseImage(text: string): AntigravityImageResult | undefined {
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue
    const raw = line.slice('data: '.length).trim()
    if (raw.length === 0 || raw === '[DONE]') continue
    try {
      const data = JSON.parse(raw) as { response?: { candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> } }> } }
      for (const candidate of data.response?.candidates ?? []) {
        for (const part of candidate.content?.parts ?? []) {
          const inline = part.inlineData
          if (typeof inline?.data === 'string' && inline.data.length > 0 && typeof inline.mimeType === 'string' && inline.mimeType.startsWith('image/')) {
            return { b64: inline.data, mimeType: inline.mimeType }
          }
        }
      }
    } catch {
      // skip unparseable lines
    }
  }
  return undefined
}

/** Pull the first error block an SSE body reports, for better messages. */
function parseSseError(text: string): string | undefined {
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue
    const raw = line.slice('data: '.length).trim()
    if (raw.length === 0 || raw === '[DONE]') continue
    try {
      const data = JSON.parse(raw) as { error?: { code?: unknown; message?: unknown } }
      if (data.error !== undefined) {
        const code = typeof data.error.code === 'string' || typeof data.error.code === 'number' ? String(data.error.code) : ''
        const message = typeof data.error.message === 'string' ? data.error.message : ''
        const joined = `${code.length > 0 ? `${code}: ` : ''}${message}`.trim()
        if (joined.length > 0) return joined
      }
    } catch {
      // skip
    }
  }
  return undefined
}
