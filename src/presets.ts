/**
 * Built-in provider catalog (presets). A preset is an official or well-known
 * OpenAI-compatible endpoint with its known model list, so the user only fills
 * in the API key. The list ships with the package and is served to the
 * settings card through a host route, so it can later be refreshed online like
 * the template library.
 *
 * Framework-free (pure data), safe for the host routes to serve directly.
 */

import { DEFAULT_SUBSCRIPTION_MODELS, type ModelMapping, type SubscriptionProvider } from './protocol.ts'

/** One built-in provider the settings card can instantiate a channel from. */
export interface PresetProvider {
  /** Stable preset id stored on channels created from it ('' = custom). */
  id: string
  /** Display name shown in the picker (also the channel's default name). */
  name: string
  /** Official base URL prefilled into the channel. */
  apiUrl: string
  /** Public provider page (console, keys or documentation) opened from the picker. */
  link?: string
  /** One-line description shown in the picker. */
  hint: string
  /** Known model list prefilled into the channel's model catalog. */
  models: ModelMapping[]
  /** Known video model list prefilled into the channel's video catalog. */
  videoModels?: ModelMapping[]
  /** Set for subscription-backed presets; fixed model, no API URL/key. */
  subscription?: SubscriptionProvider
  /** True when the subscription relies on an undocumented interface. */
  experimental?: boolean
}

export const IMAGE_PRESETS: PresetProvider[] = [
  {
    id: 'yeahzi-closeai',
    name: 'CloseAI',
    apiUrl: 'https://api.closeai.hk/v1',
    link: 'https://api.closeai.hk/sign-up?aff=xgJN',
    hint: 'OpenAI 图片接口：gpt-image-2 / 2.5 / 2.6 与 chatgpt-image-latest；文生图走 /images/generations，参考图走 /images/edits；结果链接约 1 小时后失效，插件会立即转存。',
    models: [
      { alias: 'gpt-image-2.6', id: 'gpt-image-2.6' },
      { alias: 'gpt-image-2.5', id: 'gpt-image-2.5' },
      { alias: 'gpt-image-2', id: 'gpt-image-2' },
      { alias: 'chatgpt-image-latest', id: 'chatgpt-image-latest' },
    ],
  },
  {
    id: 'nbility-minimax-h3',
    name: 'Nbility · MiniMax-H3',
    apiUrl: 'https://api.nbility.ai/v1',
    link: 'https://nbility.ai/auth/register?aff=LTZe',
    hint: 'Nbility 网关的 MiniMax-H3 视频：提交 POST /v1/videos，轮询 GET /v1/videos/{id}；固定 768P、1–15 秒，支持文生视频、首尾帧与最多 9 张参考图（本地图会先上传到 /v1/media/uploads）。',
    models: [],
    videoModels: [
      { alias: 'MiniMax-H3', id: 'MiniMax-H3' },
    ],
  },
  {
    id: 'volc-ark-seedream',
    name: '字节 · 火山方舟（Seedream / Seedance）',
    apiUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    link: 'https://console.volcengine.com/ark',
    hint: '字节跳动官方接口：Seedream 文生图/图生图 与 Seedance 文生视频/首尾帧；模型 ID 请用方舟控制台的 doubao-seedream-* / doubao-seedance-*（协议族按该 ID 判断）',
    models: [
      { alias: 'doubao-seedream-5-0-pro-260628', id: 'doubao-seedream-5-0-pro-260628' },
      { alias: 'doubao-seedream-5-0-260128', id: 'doubao-seedream-5-0-260128' },
      { alias: 'doubao-seedream-4-5-251128', id: 'doubao-seedream-4-5-251128' },
      { alias: 'doubao-seedream-4-0-250828', id: 'doubao-seedream-4-0-250828' },
      { alias: 'seedream-5.0-pro', id: 'seedream-5.0-pro' },
      { alias: 'seedream-4.0', id: 'seedream-4.0' },
    ],
    videoModels: [
      { alias: 'doubao-seedance-2-0-260128', id: 'doubao-seedance-2-0-260128' },
      { alias: 'doubao-seedance-2-0-fast-260128', id: 'doubao-seedance-2-0-fast-260128' },
      { alias: 'doubao-seedance-1-0-pro-250528', id: 'doubao-seedance-1-0-pro-250528' },
    ],
  },
  {
    id: 'agnes-official',
    name: 'Agnes AI 官方',
    apiUrl: 'https://apihub.agnes-ai.com/v1',
    link: 'https://agnes-ai.com',
    hint: 'Agnes 官方图像接口：agnes-image-2.5-flash / 2.1-flash / 2.0-flash；文生图与图生图共用 /images/generations（参考图走 extra_body.image，尺寸用 1K/2K/3K/4K 档位 + ratio）',
    models: [
      { alias: 'agnes-image-2.5-flash', id: 'agnes-image-2.5-flash' },
      { alias: 'agnes-image-2.1-flash', id: 'agnes-image-2.1-flash' },
      { alias: 'agnes-image-2.0-flash', id: 'agnes-image-2.0-flash' },
    ],
    videoModels: [
      { alias: 'agnes-video-2.5-flash', id: 'agnes-video-2.5-flash' },
    ],
  },
  {
    id: 'qihang-aigc',
    name: '启航AIGC（Wan 3.0）',
    apiUrl: 'https://qh.token6688.com/v1',
    link: 'https://qh.token6688.com',
    hint: '启航AIGC 聚合网关：Wan 3.0 视频（提交 POST /v1/videos/generations，轮询 GET /v1/tasks/{id}）；密钥填「API 密钥」页创建的 sk-…。',
    models: [],
    videoModels: [
      { alias: 'wan-3-0', id: 'wan-3-0' },
    ],
  },
  {
    id: 'openai-official',
    name: 'OpenAI 官方',
    apiUrl: 'https://api.openai.com/v1',
    link: 'https://platform.openai.com/api-keys',
    hint: 'OpenAI 官方图像生成接口（gpt-image-2.5 支持手绘草图生图）',
    models: [
      { alias: 'gpt-image-2.5', id: 'gpt-image-2.5' },
      { alias: 'gpt-image-2', id: 'gpt-image-2' },
    ],
  },
  {
    id: 'zhipu-official',
    name: '智谱 AI 官方',
    apiUrl: 'https://open.bigmodel.cn/api/paas/v4',
    link: 'https://open.bigmodel.cn/',
    hint: '智谱官方 GLM-Image 图像生成接口',
    models: [
      { alias: 'glm-image', id: 'glm-image' },
    ],
  },
  {
    id: 'aliyun-dashscope-qwen',
    name: '阿里云百炼（Qwen-Image）',
    apiUrl: 'https://dashscope.aliyuncs.com/api/v1',
    link: 'https://bailian.console.aliyun.com/',
    hint: '阿里云百炼 DashScope 原生接口：通义千问 Qwen-Image 系列（该渠道不可复用于提示词增强）',
    models: [
      { alias: 'qwen-image-3.0-pro', id: 'qwen-image-3.0-pro' },
      { alias: 'qwen-image-3.0', id: 'qwen-image-3.0' },
      { alias: 'qwen-image-2.0-pro', id: 'qwen-image-2.0-pro' },
      { alias: 'qwen-image-2.0', id: 'qwen-image-2.0' },
      { alias: 'qwen-image-max', id: 'qwen-image-max' },
      { alias: 'qwen-image-plus', id: 'qwen-image-plus' },
      { alias: 'qwen-image', id: 'qwen-image' },
    ],
  },
  {
    id: 'minimax-official',
    name: 'MiniMax 官方（国际站）',
    apiUrl: 'https://api.minimax.io/v1',
    link: 'https://platform.minimax.io/',
    hint: 'MiniMax 原生 /image_generation 接口：image-01（国内站请把地址改为 https://api.minimaxi.com/v1；/models 不列出图片模型，请直接使用预填目录）',
    models: [
      { alias: 'image-01', id: 'image-01' },
    ],
  },
  {
    id: 'xai-grok',
    name: 'xAI（Grok）',
    apiUrl: 'https://api.x.ai/v1',
    link: 'https://console.x.ai/',
    hint: 'xAI 官方接口：Grok Imagine 系列',
    models: [
      { alias: 'grok-imagine-image', id: 'grok-imagine-image' },
    ],
    videoModels: [
      { alias: 'grok-imagine-video-1.5', id: 'grok-imagine-video-1.5' },
      { alias: 'grok-imagine-video-1.5-lite', id: 'grok-imagine-video-1.5-lite' },
    ],
  },
  {
    id: 'google-gemini-native',
    name: 'Google Gemini 官方（原生）',
    apiUrl: 'https://generativelanguage.googleapis.com/v1beta',
    link: 'https://aistudio.google.com/apikey',
    hint: 'Google Generative Language 原生 :generateContent 接口：密钥填 Google API Key，接口协议请手动选择「Google 原生」；Gemini 图像模型支持最多 5 张参考图',
    models: [
      { alias: 'gemini-3-pro-image', id: 'gemini-3-pro-image' },
      { alias: 'gemini-2.5-flash-image', id: 'gemini-2.5-flash-image' },
    ],
  },
  {
    id: 'imagineart',
    name: 'ImagineArt 官方',
    apiUrl: 'https://api.imagine.art/v1',
    link: 'https://platform.imagine.art/docs',
    hint: 'ImagineArt 官方异步接口：生图 imagineart-2.0（图生图自动切换 imagineart-2.0-edit，参考图最多 3 张）与 1.5 Pro；生视频 seedance-2.5（带帧图时自动切换 seedance-2.5-frames 首尾帧）。提交 POST /image/generate 或 /video/generate，轮询 GET /generations/{id}/status；本地参考图会先上传到素材接口换取公网地址。',
    models: [
      { alias: 'imagineart-2.0', id: 'imagineart-2.0' },
      { alias: 'imagineart-2.0-edit', id: 'imagineart-2.0-edit' },
      { alias: 'imagineart-1.5-pro', id: 'imagineart-1.5-pro' },
    ],
    videoModels: [
      { alias: 'seedance-2.5', id: 'seedance-2.5' },
    ],
  },
  {
    id: 'snapgen',
    name: 'snapgen.ai',
    apiUrl: 'https://api.snapgen.ai',
    link: 'https://snapgen.ai/',
    hint: 'snapgen.ai 视频接口（非 OpenAI 兼容）：密钥填 refresh_token，提交时还需要本机 CDP Chrome 换取 Turnstile',
    models: [],
    // Only the video half is wired: the endpoints speak multipart + a history
    // uuid + a numeric status, so neither the image nor the generic video
    // schema applies.
    videoModels: [
      { alias: 'grok-1.5-lite', id: 'grok-1.5-lite' },
      { alias: 'grok-video', id: 'grok-video' },
      { alias: 'grok-lower', id: 'grok-lower' },
      { alias: 'muse-ai-video', id: 'muse-ai-video' },
      { alias: 'vela-ai-video', id: 'vela-ai-video' },
    ],
  },
  {
    id: 'chatgpt-subscription',
    name: 'ChatGPT 订阅（实验）',
    apiUrl: '',
    link: 'https://chatgpt.com/',
    hint: '浏览器授权登录后使用 gpt-image-2.5-flare；非官方 Codex 图像接口',
    models: [{ alias: DEFAULT_SUBSCRIPTION_MODELS['chatgpt-sub'], id: DEFAULT_SUBSCRIPTION_MODELS['chatgpt-sub'] }],
    subscription: 'chatgpt-sub',
    experimental: true,
  },
  {
    id: 'grok-subscription',
    name: 'Grok 订阅',
    apiUrl: '',
    link: 'https://grok.com/',
    hint: 'SuperGrok / X Premium 登录后使用 grok-imagine-image-2.0',
    models: [{ alias: DEFAULT_SUBSCRIPTION_MODELS['grok-sub'], id: DEFAULT_SUBSCRIPTION_MODELS['grok-sub'] }],
    subscription: 'grok-sub',
  },
  {
    id: 'google-subscription',
    name: 'Google 订阅（实验）',
    apiUrl: '',
    link: 'https://gemini.google.com/',
    hint: 'Google 授权登录后使用 gemini-3-pro-image；非官方 Antigravity 接口',
    models: [{ alias: DEFAULT_SUBSCRIPTION_MODELS['google-sub'], id: DEFAULT_SUBSCRIPTION_MODELS['google-sub'] }],
    subscription: 'google-sub',
    experimental: true,
  },
  {
    id: 'openrouter-subscription',
    name: 'OpenRouter 账号',
    apiUrl: '',
    link: 'https://openrouter.ai/',
    hint: 'OpenRouter 官方 OAuth 登录，使用 google/gemini-3-pro-image',
    models: [{ alias: DEFAULT_SUBSCRIPTION_MODELS['openrouter-sub'], id: DEFAULT_SUBSCRIPTION_MODELS['openrouter-sub'] }],
    subscription: 'openrouter-sub',
  },
]

/** Look up one built-in provider by id. */
export function presetById(id: string): PresetProvider | undefined {
  return IMAGE_PRESETS.find(preset => preset.id === id)
}
