// ImagineArt 原生异步协议：生图（imagineart-2.0 / -edit / 1.5 Pro）与生视频
// （seedance-2.5 / -frames）的请求拼装、素材上传、轮询与前置拒绝。全部用桩
// fetch：断言「发给上游的 JSON / 路径长什么样」和「不该发的时候直接报错」，
// 不需要网络、不需要密钥，不产生任何付费调用。
// Run: node scripts/smoke-imagineart.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 诊断/信号落盘指到临时目录，别写进真实 ~/.dsh。
const home = mkdtempSync(join(tmpdir(), 'dsh-imagineart-smoke-'))
process.env.DSH_HOME = home
const { generateImage, ImageGenError } = await import('../src/engine.ts')
const { generateVideo, VideoGenError } = await import('../src/video-engine.ts')
const { describeModel, modelFamily } = await import('../src/model-catalog.ts')
const { describeVideoModel } = await import('../src/video-model-catalog.ts')
const { IMAGE_PRESETS } = await import('../src/presets.ts')

// 引擎的轮询 sleep 用 unref 定时器（真实宿主有 HTTP server 保活）；离线套件
// 没有其他句柄，必须自己留一个，否则 Node 会在等待轮询时直接退出。
const keepAlive = setInterval(() => {}, 1000)

const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082', 'hex')
const pngB64 = pngBytes.toString('base64')
const mp4Bytes = Buffer.from('00000018667479706d7034320000000069736f6d6d703431', 'hex')
const BASE_URL = 'https://api.imagine.art/v1'

const calls = []
let generationSeq = 0
let uploadSeq = 0
let polls = new Map()
let handler = defaultHandler

function defaultHandler(url, init) {
  if (url === `${BASE_URL}/assets/files/uploads` && init?.method === 'POST') {
    const id = `asset-${++uploadSeq}`
    return {
      status: 200,
      body: { status: 'success', data: { id, upload_url: `https://storage.example.test/${id}` } },
    }
  }
  if (url.startsWith('https://storage.example.test/') && init?.method === 'PUT') {
    return { status: 200, body: '' }
  }
  const assetStatus = new RegExp(`^${BASE_URL.replaceAll('.', '\\.')}/assets/files/([^/]+)/status$`).exec(url)
  if (assetStatus) {
    return { status: 200, body: { status: 'success', data: { id: assetStatus[1], status: 'finished' } } }
  }
  if ((url === `${BASE_URL}/image/generate` || url === `${BASE_URL}/video/generate`) && init?.method === 'POST') {
    const id = `gen-${++generationSeq}`
    polls.set(id, 0)
    return { status: 202, body: { status: 'success', data: { id, status: 'pending' } } }
  }
  const generationStatus = new RegExp(`^${BASE_URL.replaceAll('.', '\\.')}/generations/([^/]+)/status$`).exec(url)
  if (generationStatus) {
    const id = generationStatus[1]
    const seen = (polls.get(id) ?? 0) + 1
    polls.set(id, seen)
    if (seen < 2) {
      return { status: 200, body: { status: 'success', data: { id, status: 'processing' } } }
    }
    return {
      status: 200,
      body: {
        status: 'success',
        data: {
          id,
          status: 'completed',
          images: [{ url: 'https://asset.imagine.art/result.png' }],
          videos: [{ url: 'https://asset.imagine.art/result.mp4' }],
        },
      },
    }
  }
  if (url === 'https://asset.imagine.art/result.png') {
    return { status: 200, body: pngBytes, headers: { 'content-type': 'image/png' } }
  }
  if (url === 'https://asset.imagine.art/result.mp4') {
    return { status: 200, body: mp4Bytes, headers: { 'content-type': 'video/mp4' } }
  }
  throw new Error(`unexpected request: ${init?.method ?? 'GET'} ${url}`)
}

globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), init })
  const result = handler(String(url), init)
  const payload = result.body instanceof Uint8Array ? result.body : typeof result.body === 'string' ? result.body : JSON.stringify(result.body)
  return new Response(payload, {
    status: result.status,
    headers: result.headers ?? { 'content-type': 'application/json' },
  })
}
const reset = next => {
  calls.length = 0
  generationSeq = 0
  uploadSeq = 0
  polls = new Map()
  handler = next ?? defaultHandler
}

const upstream = { apiUrl: BASE_URL, apiKey: 'test-imagine-key', preset: 'imagineart', channelName: 'ImagineArt 测试' }
const imageBase = { mode: 'text', model: 'imagineart-2.0', prompt: '一只猫', size: '16:9', quality: '2k', n: 1, detail: '' }
const videoBase = { mode: 'text', model: 'seedance-2.5', prompt: '一只猫奔跑', aspectRatio: '16:9', resolution: '720P', seconds: 5 }

// 1) 族判定：点分 seedance 是 ImagineArt，横线分仍是火山方舟。
{
  assert.equal(modelFamily('imagineart-2.0'), 'imagineart')
  assert.equal(modelFamily('imagineart-2.0-edit'), 'imagineart')
  assert.equal(describeModel('imagineart-1.5-pro').known, true)
  assert.equal(describeVideoModel('seedance-2.5').family, 'imagineart')
  assert.equal(describeVideoModel('seedance-2.5-frames').family, 'imagineart')
  assert.equal(describeVideoModel('seedance-2.0-fast').family, 'imagineart')
  assert.deepEqual(describeVideoModel('seedance-2.0-fast').resolutions, ['480P', '720P'])
  assert.deepEqual(describeVideoModel('seedance-2.5-flash').resolutions, ['480P', '720P'])
  assert.equal(describeVideoModel('doubao-seedance-2-0-260128').family, 'seedance', 'Ark ids keep their family')
  assert.equal(describeVideoModel('seedance-2-0').family, 'seedance', 'dashed gateway alias stays Ark')
  assert.deepEqual(describeVideoModel('seedance-2.5').modes, ['text', 'image', 'keyframe'])
  const preset = IMAGE_PRESETS.find(row => row.id === 'imagineart')
  assert.ok(preset, 'preset channel exists')
  assert.equal(preset.apiUrl, BASE_URL)
  assert.deepEqual(preset.models.map(row => row.id), ['imagineart-2.0', 'imagineart-2.0-edit', 'imagineart-1.5-pro'])
  assert.deepEqual(preset.videoModels.map(row => row.id), ['seedance-2.5'])
}

// 2) 文生图：{ model, input } 信封、Bearer、轮询信封状态、下载结果。
{
  reset()
  const result = await generateImage(upstream, { ...imageBase })
  assert.equal(calls[0].url, `${BASE_URL}/image/generate`)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.authorization, 'Bearer ' + upstream.apiKey)
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    model: 'imagineart-2.0',
    input: { prompt: '一只猫', aspect_ratio: '16:9' },
  }, 'only declared inputs are sent: no quality/size/n passthrough')
  assert.equal(calls[1].url, `${BASE_URL}/generations/gen-1/status`)
  assert.equal(calls[2].url, `${BASE_URL}/generations/gen-1/status`, 'envelope success must not read as completed')
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].b64, pngB64)
  assert.equal(result.images[0].mime, 'image/png')
}

// 3) auto 比例省略 aspect_ratio；n 由并行单图任务满足。
{
  reset()
  await generateImage(upstream, { ...imageBase, size: 'auto' })
  assert.deepEqual(JSON.parse(calls[0].init.body).input, { prompt: '一只猫' })
  reset()
  const many = await generateImage(upstream, { ...imageBase, n: 3 })
  assert.equal(calls.filter(call => call.url === `${BASE_URL}/image/generate`).length, 3)
  assert.equal(many.images.length, 3)
}

// 4) 图生图：参考图先走素材上传（签名 PUT 不带密钥），模型切到 -edit。
{
  reset()
  const edited = await generateImage(upstream, {
    ...imageBase,
    mode: 'edit',
    image: `data:image/png;base64,${pngB64}`,
    images: [`data:image/png;base64,${pngB64}`],
  })
  const create = calls.find(call => call.url === `${BASE_URL}/assets/files/uploads`)
  assert.ok(create, 'edit uploads references first')
  assert.equal(create.init.headers.authorization, 'Bearer ' + upstream.apiKey)
  assert.deepEqual(JSON.parse(create.init.body), { content_type: 'image/png', content_length: pngBytes.byteLength })
  const put = calls.find(call => call.url.startsWith('https://storage.example.test/'))
  assert.equal(put.init.method, 'PUT')
  assert.equal(put.init.headers.authorization, undefined, 'the API key never goes to the storage host')
  const submit = calls.find(call => call.url === `${BASE_URL}/image/generate`)
  const body = JSON.parse(submit.init.body)
  assert.equal(body.model, 'imagineart-2.0-edit', 'edit switches to the edit model id')
  assert.deepEqual(body.input.image_urls, [
    'https://asset.imagine.art/processed/asset-1',
    'https://asset.imagine.art/processed/asset-2',
  ])
  assert.equal(edited.images.length, 1)
}

// 5) 前置拒绝：超长提示词、不支持的比例/编辑组合、参考图超限都不发网络。
{
  reset()
  await assert.rejects(
    generateImage(upstream, { ...imageBase, prompt: '猫'.repeat(2001) }),
    error => error instanceof ImageGenError && error.code === 'prompt-too-long',
  )
  await assert.rejects(
    generateImage(upstream, { ...imageBase, model: 'imagineart-1.5-pro', size: '21:9' }),
    error => error instanceof ImageGenError && error.code === 'size-unsupported',
  )
  await assert.rejects(
    generateImage(upstream, { ...imageBase, model: 'imagineart-1.5-pro', mode: 'edit', image: `data:image/png;base64,${pngB64}` }),
    error => error instanceof ImageGenError && error.code === 'edit-unsupported',
  )
  await assert.rejects(
    generateImage(upstream, { ...imageBase, model: 'imagineart-2.0-edit' }),
    error => error instanceof ImageGenError && error.code === 'edit-image-missing',
  )
  await assert.rejects(
    generateImage(upstream, {
      ...imageBase,
      mode: 'edit',
      image: `data:image/png;base64,${pngB64}`,
      images: Array.from({ length: 3 }, () => `data:image/png;base64,${pngB64}`),
    }),
    error => error instanceof ImageGenError && error.code === 'edit-image-too-many',
  )
  assert.equal(calls.length, 0, 'local rejections happen before any network call')
}

// 6) 生图失败状态透传上游消息。
{
  reset(url => {
    if (url === `${BASE_URL}/image/generate`) {
      return { status: 202, body: { status: 'success', data: { id: 'gen-bad', status: 'pending' } } }
    }
    if (url === `${BASE_URL}/generations/gen-bad/status`) {
      return { status: 200, body: { status: 'success', data: { id: 'gen-bad', status: 'failed', error: { message: '内容审核未通过' } } } }
    }
    throw new Error(`unexpected request: ${url}`)
  })
  await assert.rejects(
    generateImage(upstream, { ...imageBase }),
    error => error.code === 'upstream-rejected' && error.message.includes('内容审核未通过'),
  )
}

// 7) 文生视频：基础模型 id、input 信封、轮询取 data.videos[0].url。
{
  reset()
  const result = await generateVideo(upstream, { ...videoBase })
  const submit = calls.find(call => call.url === `${BASE_URL}/video/generate`)
  assert.ok(submit, 'video submits to /video/generate')
  assert.equal(submit.init.headers.authorization, 'Bearer ' + upstream.apiKey)
  assert.deepEqual(JSON.parse(submit.init.body), {
    model: 'seedance-2.5',
    input: { prompt: '一只猫奔跑', duration: 5, resolution: '720P', aspect_ratio: '16:9' },
  })
  assert.ok(calls.some(call => call.url === `${BASE_URL}/generations/gen-1/status`), 'polls the shared generation reader')
  assert.equal(result.videos[0].bytes.length, mp4Bytes.length)
  assert.equal(result.videos[0].mime, 'video/mp4')
}

// 8) 首尾帧：帧图上传后切到 -frames 变体，image_url / end_image_url 就位。
{
  reset()
  const png = `data:image/png;base64,${pngB64}`
  const result = await generateVideo(upstream, {
    ...videoBase,
    mode: 'keyframe',
    firstFrame: png,
    lastFrame: png,
    seconds: 10,
    resolution: '1080P',
  })
  const submit = calls.find(call => call.url === `${BASE_URL}/video/generate`)
  const body = JSON.parse(submit.init.body)
  assert.equal(body.model, 'seedance-2.5-frames', 'frame-bearing requests run the frames variant')
  assert.equal(body.input.image_url, 'https://asset.imagine.art/processed/asset-1')
  assert.equal(body.input.end_image_url, 'https://asset.imagine.art/processed/asset-2')
  assert.equal(body.input.duration, 10)
  assert.equal(body.input.resolution, '1080P')
  assert.equal(body.input.aspect_ratio, 'adaptive', '2.5 frames accept only adaptive')
  assert.equal(result.videos[0].bytes.length, mp4Bytes.length)

  // 单帧图生视频同样走 -frames，但不带 end_image_url。
  reset()
  await generateVideo(upstream, { ...videoBase, mode: 'image', image: png })
  const single = JSON.parse(calls.find(call => call.url === `${BASE_URL}/video/generate`).init.body)
  assert.equal(single.model, 'seedance-2.5-frames')
  assert.ok(single.input.image_url)
  assert.equal(single.input.end_image_url, undefined)
}

// 9) 视频前置拒绝：空提示词与多参考图模式不发网络。
{
  reset()
  await assert.rejects(
    generateVideo(upstream, { ...videoBase, prompt: '  ' }),
    error => error instanceof VideoGenError && error.code === 'video-bad-prompt',
  )
  await assert.rejects(
    generateVideo(upstream, { ...videoBase, mode: 'reference', image: `data:image/png;base64,${pngB64}` }),
    error => error instanceof VideoGenError && error.code === 'video-bad-reference',
  )
  assert.equal(calls.length, 0)
}

// 10) 2.0 线时长上限 15 秒：面板外的超长请求夹到上限而不是发给上游被拒。
{
  reset()
  await generateVideo(upstream, { ...videoBase, model: 'seedance-2.0', seconds: 20 })
  const body = JSON.parse(calls.find(call => call.url === `${BASE_URL}/video/generate`).init.body)
  assert.equal(body.model, 'seedance-2.0')
  assert.equal(body.input.duration, 15)
}

clearInterval(keepAlive)
rmSync(home, { recursive: true, force: true })
console.log('IMAGINEART SMOKE OK')
