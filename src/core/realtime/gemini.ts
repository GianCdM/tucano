// Gemini Live ephemeral token provider.
// Mints a single-use short-lived token via REST so the master API key never reaches the browser.
import { L } from '../../shared/lang'
import { basicRealtimeOptions, REALTIME_PROVIDER_DEFAULTS, type RealtimeOptions, type RealtimeSessionGrant, type VoiceOption } from '../../shared/realtime'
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
const MAX_PAGES = 5
// Transcription, translation and speech-only models take bidiGenerateContent too, but never talk back.
export const NOT_CONVERSATION = /transcri|translat|tts/i

// The models this key may open a live call with: those that take bidiGenerateContent. The recommended one
// first even when the key's list doesn't name it (it may be new to the list, or not open to this key yet: the
// call then says so).
async function liveModels(apiKey: string, fetchImpl: FetchLike): Promise<string[]> {
  const ids: string[] = []
  let token = ''
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await fetchImpl(`${GEMINI_API_BASE}/v1beta/models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, { headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`models ${res.status}`)
    const data = (await res.json()) as { models?: { name?: string; supportedGenerationMethods?: string[] }[]; nextPageToken?: string }
    for (const m of data.models ?? []) {
      const id = m.name?.replace(/^models\//, '')
      if (id && m.supportedGenerationMethods?.includes('bidiGenerateContent') && !NOT_CONVERSATION.test(id)) ids.push(id)
    }
    if (!data.nextPageToken) break
    token = data.nextPageToken
  }
  return ids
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
    const [models, voices] = await Promise.allSettled([liveModels(apiKey, fetchImpl), liveVoices(apiKey, language, fetchImpl)])
    for (const r of [models, voices]) if (r.status === 'rejected') console.warn('[realtime] gemini options', r.reason instanceof Error ? r.reason.message : r.reason)
    // The basic ones (the recommended first) lead even when the key's list doesn't name them: gemini-live-1
    // opens calls and isn't in it. One the key can't open is said so when the call starts.
    const lead = basic.models.map((m) => m.id)
    const listed = models.status === 'fulfilled' && models.value.length ? [...lead, ...models.value.filter((m) => !lead.includes(m))] : undefined
    const heard = voices.status === 'fulfilled' && voices.value.length ? voices.value : undefined
    return {
      models: listed ? listed.map((id) => ({ id })) : basic.models,
      voices: heard ?? basic.voices,
      listed: { models: !!listed, voices: !!heard }
    }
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
      compressionTokens: input.compressionTokens
    }
  }
}
