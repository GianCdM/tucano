// Gemini Live ephemeral token provider.
// Mints a single-use short-lived token via REST so the master API key never reaches the browser.
import { L } from '../../shared/lang'
import { basicRealtimeOptions, PAST_DEFAULT_MODELS, REALTIME_PROVIDER_DEFAULTS, VOICE_MODELS, type RealtimeOptions, type RealtimeSessionGrant, type VoiceOption } from '../../shared/realtime'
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

// A function's parameters in the Live API are its OpenAPI subset, not JSON Schema: a key outside it (the MCP's
// schemas all say additionalProperties: false) fails the session's setup. Kept: the keys the API documents.
const SCHEMA_KEYS = new Set(['type', 'format', 'title', 'description', 'nullable', 'enum', 'maxItems', 'minItems', 'properties', 'required', 'minProperties', 'maxProperties', 'minLength', 'maxLength', 'pattern', 'example', 'anyOf', 'propertyOrdering', 'default', 'items', 'minimum', 'maximum'])
export function geminiSchema(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(geminiSchema)
  if (!v || typeof v !== 'object') return v
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) {
    if (!SCHEMA_KEYS.has(k)) continue
    // Under properties the keys are the parameters' names, any of them.
    out[k] = k === 'properties' && x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([name, p]) => [name, geminiSchema(p)])) : k === 'items' || k === 'anyOf' ? geminiSchema(x) : x
  }
  return out
}

const LIST_TIMEOUT_MS = 8_000

function isLiveConversationModel(id: string, methods: string[] | undefined): boolean {
  return !PAST_DEFAULT_MODELS.gemini.includes(id) && id.startsWith('gemini-') && /(?:^|-)(?:live|native-audio)(?:-|$)/.test(id) &&
    !/(?:^|-)(?:asr|transcrib[a-z]*|translat[a-z]*|tts)(?:-|$)/.test(id) &&
    !!methods?.some((method) => method.toLowerCase() === 'bidigeneratecontent')
}

async function liveModels(apiKey: string, fetchImpl: FetchLike): Promise<{ ids: string[]; refused?: boolean }> {
  const ids = new Set<string>()
  const signal = AbortSignal.timeout(LIST_TIMEOUT_MS)
  const pages = new Set<string>()
  let page: string | undefined
  do {
    const url = new URL(GEMINI_API_BASE + '/v1beta/models?pageSize=1000')
    if (page) url.searchParams.set('pageToken', page)
    const res = await fetchImpl(String(url), { headers: { 'x-goog-api-key': apiKey }, signal })
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: { message?: string; details?: { reason?: string }[] } }
      // Invalid keys may be reported as a 400 instead of a 401 or 403.
      const refused = res.status === 401 || res.status === 403 || (res.status === 400 &&
        (data.error?.details?.some((d) => d.reason === 'API_KEY_INVALID') || /api key/i.test(data.error?.message ?? '')))
      return { ids: [], refused }
    }
    const data = (await res.json()) as { models?: { name?: string; supportedGenerationMethods?: string[] }[]; nextPageToken?: string }
    for (const model of data.models ?? []) {
      const id = model.name?.replace(/^models\//, '')
      if (id && isLiveConversationModel(id, model.supportedGenerationMethods)) ids.add(id)
    }
    page = data.nextPageToken
    if (!page || pages.has(page)) break
    pages.add(page)
  } while (true)
  return { ids: [...ids].sort() }
}

// The provider's ready-made voices for the call's language, with how each sounds and its gender when told.
async function liveVoices(apiKey: string, language: string, fetchImpl: FetchLike): Promise<VoiceOption[]> {
  const res = await fetchImpl(`${GEMINI_API_BASE}/v1beta/voices?type=prebuilt&languageCode=${encodeURIComponent(language)}&pageSize=200`, { headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`voices ${res.status}`)
  const data = (await res.json()) as { voices?: Record<string, unknown>[] }
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 160) : undefined)
  return (data.voices ?? []).flatMap((v) => {
    const id = text(v['id'])
    if (!id) return []
    const gender = v['gender']
    const style = text(v['description']) ?? text(v['persona'])
    return [{ id, name: text(v['displayName']) ?? text(v['display_name']) ?? id, ...(style ? { style } : {}), ...(gender === 'female' || gender === 'male' || gender === 'neutral' ? { gender } : {}) }]
  })
}

export const geminiProvider: RealtimeProvider = {
  id: 'gemini',
  defaultModel: REALTIME_PROVIDER_DEFAULTS.gemini.defaultModel,

  async listOptions(apiKey: string, language: string, fetchImpl: FetchLike = fetch): Promise<RealtimeOptions> {
    const basic = basicRealtimeOptions('gemini')
    const [catalog, voices] = await Promise.allSettled([liveModels(apiKey, fetchImpl), liveVoices(apiKey, language, fetchImpl)])
    for (const r of [catalog, voices]) if (r.status === 'rejected') console.warn('[realtime] gemini options', r.reason instanceof Error ? r.reason.message : r.reason)
    if (catalog.status === 'fulfilled' && catalog.value.refused) return { ...basic, error: L('core.realtime.geminiKeyInvalid') }
    const found = catalog.status === 'fulfilled' ? catalog.value.ids : []
    // The catalog can omit a model that opens calls, such as gemini-live-1.
    const models = [...new Set([...VOICE_MODELS.gemini, ...found])].map((id) => ({ id }))
    const heard = voices.status === 'fulfilled' && voices.value.length ? voices.value : undefined
    return { models, voices: heard ?? basic.voices, listed: { models: !!found.length, voices: !!heard } }
  },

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
      tools: input.tools.map((t) => ({ ...t, parameters: geminiSchema(t.parameters) as Record<string, unknown> })),
      compressionTokens: input.compressionTokens,
      ...(input.language ? { language: input.language } : {})
    }
  }
}
