/**
 * ImagineArt asset uploads, shared by the image and video engines.
 *
 * ImagineArt's URL inputs (`image_urls` for edits, `image_url` /
 * `end_image_url` for video frames) only accept public HTTPS URLs, so a
 * local reference frame has to be parked in ImagineArt's asset storage
 * first: create an upload, PUT the bytes to the signed URL it answers
 * (without the API key — the signature is the credential there), then
 * wait for processing to finish before the processed URL can be sent.
 *
 * Framework-free, like the engines that call it. Failures are plain
 * Errors with a user-presentable message; each engine wraps them in its
 * own error type and records its own diagnostic attempt.
 */

/** One decoded reference image waiting to become a public URL. */
export interface ImagineArtReference {
  mime: string
  base64: string
}

/** Pause between asset-processing polls. */
const ASSET_POLL_INTERVAL_MS = 2_000
/** Asset processing is normally seconds; a minute is a generous ceiling. */
const ASSET_POLL_MAX_MS = 60_000

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Unwrap ImagineArt's `{ status, data }` envelope; bare bodies pass through. */
export function imagineArtData(payload: unknown): Record<string, unknown> {
  if (payload === null || typeof payload !== 'object') return {}
  const record = payload as Record<string, unknown>
  const data = record.data
  return data !== null && typeof data === 'object' && !Array.isArray(data)
    ? data as Record<string, unknown>
    : record
}

/**
 * Upload one reference image and return its processed public URL.
 *
 * @param baseUrl - channel API base, e.g. `https://api.imagine.art/v1`
 * @param apiKey - the channel key, sent only to the API base itself
 * @param reference - decoded image bytes
 * @param signal - caller cancellation, forwarded to every leg
 */
export async function uploadImagineArtImage(
  baseUrl: string,
  apiKey: string,
  reference: ImagineArtReference,
  signal?: AbortSignal,
): Promise<string> {
  const bytes = Buffer.from(reference.base64, 'base64')
  if (bytes.byteLength === 0) throw new Error('参考图片为空，无法上传到 ImagineArt')
  const auth = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }

  const created = await fetch(`${baseUrl}/assets/files/uploads`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ content_type: reference.mime, content_length: bytes.byteLength }),
    signal,
  })
  const createdText = await created.text()
  let createdPayload: unknown
  try {
    createdPayload = JSON.parse(createdText)
  } catch {
    throw new Error(`ImagineArt 上传接口返回了非 JSON 响应（HTTP ${created.status}）`)
  }
  const upload = imagineArtData(createdPayload)
  const id = typeof upload.id === 'string' ? upload.id : ''
  const uploadUrl = typeof upload.upload_url === 'string' ? upload.upload_url : ''
  if (!created.ok || id === '' || uploadUrl === '') {
    throw new Error(`ImagineArt 未返回上传地址（HTTP ${created.status}）`)
  }

  // The signed URL is its own credential: sending the API key to the
  // storage host would hand the channel secret to a third party.
  const put = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': reference.mime },
    body: new Uint8Array(bytes),
    signal,
  })
  if (!put.ok) {
    await put.body?.cancel().catch(() => undefined)
    throw new Error(`ImagineArt 参考图片上传失败（HTTP ${put.status}）`)
  }
  await put.body?.cancel().catch(() => undefined)

  const deadline = Date.now() + ASSET_POLL_MAX_MS
  for (;;) {
    const statusResponse = await fetch(`${baseUrl}/assets/files/${encodeURIComponent(id)}/status`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal,
    })
    // A still-processing asset can briefly answer 500; keep polling
    // until the deadline instead of failing a render over it.
    if (statusResponse.status !== 500) {
      const statusText = await statusResponse.text()
      let statusPayload: unknown
      try {
        statusPayload = JSON.parse(statusText)
      } catch {
        throw new Error(`ImagineArt 素材状态接口返回了非 JSON 响应（HTTP ${statusResponse.status}）`)
      }
      const asset = imagineArtData(statusPayload)
      const state = typeof asset.status === 'string' ? asset.status.toLowerCase() : ''
      if (statusResponse.ok && state === 'finished') {
        return `https://asset.imagine.art/processed/${id}`
      }
      if (state === 'error' || state === 'failed') {
        throw new Error('ImagineArt 参考图片处理失败，请换一张图片重试')
      }
      if (!statusResponse.ok) {
        throw new Error(`ImagineArt 素材状态查询失败（HTTP ${statusResponse.status}）`)
      }
    } else {
      await statusResponse.body?.cancel().catch(() => undefined)
    }
    if (Date.now() >= deadline) throw new Error('ImagineArt 参考图片处理超时（60 秒）')
    await sleep(ASSET_POLL_INTERVAL_MS, signal)
  }
}
