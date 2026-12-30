// Gemini Live ephemeral token provider.
// Mints a single-use short-lived token via REST so the master API key never reaches the browser.
import { L } from '../../shared/lang'
import { REALTIME_PROVIDER_DEFAULTS, type RealtimeSessionGrant } from '../../shared/realtime'
import type { FetchLike, MintSessionInput, RealtimeProvider } from './provider'

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com'
const GEMINI_WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage'
const TOKEN_TTL_MS = 30 * 60 * 1000
const NEW_SESSION_TTL_MS = 2 * 60 * 1000

const toModelResource = (model: string): string => (model.startsWith('models/') ? model : `models/${model}`)

interface AuthTokenResponse {
  name?: string
  expireTime?: string
  error?: { message?: string; status?: string; code?: number }
}

async function requestToken(
  version: 'v1beta' | 'v1alpha',
  apiKey: string,
  body: Record<string, unknown>,
  fetchImpl: FetchLike
): Promise<{ status: number; data: AuthTokenResponse }> {
  const res = await fetchImpl(`${GEMINI_API_BASE}/${version}/auth_tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify(body)
  })
  const data = (await res.json().catch(() => ({}))) as AuthTokenResponse
  return { status: res.status, data }
}

export const geminiProvider: RealtimeProvider = {
  id: 'gemini',
  defaultModel: REALTIME_PROVIDER_DEFAULTS.gemini.defaultModel,

  async mintSession(input: MintSessionInput, fetchImpl: FetchLike = fetch): Promise<RealtimeSessionGrant> {
    const model = input.model.trim() || this.defaultModel
    const now = Date.now()
    const expireTime = new Date(now + TOKEN_TTL_MS).toISOString()
    const newSessionExpireTime = new Date(now + NEW_SESSION_TTL_MS).toISOString()

    const payload: Record<string, unknown> = {
      uses: 1,
      expireTime,
      newSessionExpireTime
    }

    let version: 'v1beta' | 'v1alpha' = 'v1alpha'
    let result = await requestToken(version, input.apiKey, payload, fetchImpl)
    if (result.status === 404) {
      version = 'v1beta'
      result = await requestToken(version, input.apiKey, payload, fetchImpl)
    }

    if (result.status < 200 || result.status >= 300 || !result.data.name) {
      const detail = result.data.error?.message?.trim()
      throw new Error(
        detail
          ? L('core.realtime.geminiTokenFailedDetail', { detail })
          : L('core.realtime.geminiTokenFailed', { status: String(result.status) })
      )
    }

    const parsedExpire = result.data.expireTime ? Date.parse(result.data.expireTime) : NaN
    const expiresAt = Number.isFinite(parsedExpire) ? parsedExpire : now + TOKEN_TTL_MS

    return {
      transport: 'websocket',
      provider: 'gemini',
      url: `${GEMINI_WS_BASE}.${version}.GenerativeService.BidiGenerateContentConstrained`,
      token: result.data.name,
      model: toModelResource(model),
      ...(input.voice?.trim() ? { voice: input.voice.trim() } : {}),
      expiresAt,
      idleTimeoutSec: input.idleTimeoutSec,
      conversationId: input.conversationId,
      systemPrompt: input.systemPrompt,
      recentTurns: input.recentTurns,
      tools: input.tools,
      compressionTokens: input.compressionTokens
    }
  }
}
