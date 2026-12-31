// OpenAI Realtime over WebRTC. The core mints a short-lived client secret with the whole session in it
// (instructions, tools, voice, transcription, turn detection), so the API key never reaches the window and the
// window only opens the call: it posts its SDP offer to /v1/realtime/calls with that secret.
// https://developers.openai.com/api/docs/guides/realtime-webrtc
import { L } from '../../shared/lang'
import { openaiErrorOf, openaiProblem } from '../../shared/openai-realtime'
import { basicRealtimeOptions, OPENAI_DEFAULT_VOICE, REALTIME_PROVIDER_DEFAULTS, type RealtimeOptions, type RealtimeSessionGrant, type RealtimeToolDecl, type RealtimeTurn } from '../../shared/realtime'
import type { FetchLike, MintSessionInput, RealtimeProvider } from './provider'

const OPENAI_API = 'https://api.openai.com/v1'
// Only to open the call: the session it opens runs on past it.
const SECRET_TTL_SEC = 120
const LIST_TIMEOUT_MS = 8_000
// What the person says, written down for the transcript. Billed apart from the call, by the minute heard.
const TRANSCRIBE_MODEL = 'gpt-transcribe'
// Of the context past the instructions, the share kept when it's cut to fit compressionTokens.
const RETENTION_RATIO = 0.7

// Realtime models that talk: the ids with "realtime" that aren't transcription, translation or speech-only.
export const isOpenAiConversationModel = (id: string): boolean => /realtime/i.test(id) && !/transcri|whisper|translat|tts/i.test(id)

// A JSON Schema as function parameters take it: the MCP's as they are, without the keys only a document has.
export function openaiSchema(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(openaiSchema)
  if (!v || typeof v !== 'object') return v
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) {
    if (k === '$schema' || k === '$id') continue
    out[k] = k === 'properties' && x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([name, p]) => [name, openaiSchema(p)])) : openaiSchema(x)
  }
  return out
}

// The spoken lines of earlier calls, after the instructions: one prompt, cached as a whole, instead of items
// the call would have to send before it can listen.
export function withEarlierTurns(systemPrompt: string, turns: RealtimeTurn[]): string {
  if (!turns.length) return systemPrompt
  const lines = turns.map((t) => `- ${t.role === 'user' ? L('core.realtime.turnPerson') : L('core.realtime.voiceName')}: ${t.text}`)
  return `${systemPrompt}\n\n${L('core.realtime.earlierTurnsHeader')}\n${lines.join('\n')}`
}

export function openaiSession(input: MintSessionInput, model: string): Record<string, unknown> {
  const tools = input.tools.map((t: RealtimeToolDecl) => ({ type: 'function', name: t.name, description: t.description, parameters: openaiSchema(t.parameters) }))
  return {
    type: 'realtime',
    model,
    instructions: withEarlierTurns(input.systemPrompt, input.recentTurns),
    audio: {
      input: {
        transcription: { model: TRANSCRIBE_MODEL, ...(input.language ? { languages: [input.language] } : {}) },
        // Semantic: waits out a pause in the middle of a thought, so a breath isn't a turn (and a reply billed).
        turn_detection: { type: 'semantic_vad', create_response: true, interrupt_response: true },
        noise_reduction: { type: 'near_field' }
      },
      output: { voice: input.voice?.trim() || OPENAI_DEFAULT_VOICE }
    },
    tools,
    tool_choice: 'auto',
    // Every reply is billed on the whole context: past compressionTokens, the oldest part goes.
    truncation: { type: 'retention_ratio', retention_ratio: RETENTION_RATIO, token_limits: { post_instructions: input.compressionTokens } }
  }
}

async function conversationModels(apiKey: string, fetchImpl: FetchLike): Promise<string[]> {
  const res = await fetchImpl(`${OPENAI_API}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) })
  if (!res.ok) throw Object.assign(new Error(`models ${res.status}`), { problem: openaiProblem(res.status, await openaiErrorOf(res), '') })
  const data = (await res.json()) as { data?: { id?: string }[] }
  return (data.data ?? []).flatMap((m) => (m.id && isOpenAiConversationModel(m.id) ? [m.id] : [])).sort()
}

export const openaiProvider: RealtimeProvider = {
  id: 'openai',
  defaultModel: REALTIME_PROVIDER_DEFAULTS.openai.defaultModel,

  async listOptions(apiKey: string, _language: string, fetchImpl: FetchLike = fetch): Promise<RealtimeOptions> {
    const basic = basicRealtimeOptions('openai')
    try {
      const ids = await conversationModels(apiKey, fetchImpl)
      if (!ids.length) return basic
      const first = this.defaultModel
      return { ...basic, models: [first, ...ids.filter((m) => m !== first)].map((id) => ({ id })), listed: { models: true, voices: false } }
    } catch (e) {
      const problem = (e as { problem?: { kind: string; message: string } }).problem
      console.warn('[realtime] openai options', e instanceof Error ? e.message : e)
      // A key refused or no credit is said where the key is; offline or anything else, just the basic lists.
      return problem && (problem.kind === 'key' || problem.kind === 'credit') ? { ...basic, error: problem.message } : basic
    }
  },

  async mintSession(input: MintSessionInput, fetchImpl: FetchLike = fetch): Promise<RealtimeSessionGrant> {
    const model = input.model.trim() || this.defaultModel
    const res = await fetchImpl(`${OPENAI_API}/realtime/client_secrets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expires_after: { anchor: 'created_at', seconds: SECRET_TTL_SEC }, session: openaiSession(input, model) })
    })
    if (!res.ok) throw new Error(openaiProblem(res.status, await openaiErrorOf(res), model).message)
    const data = (await res.json().catch(() => ({}))) as { value?: string; expires_at?: number }
    if (!data.value) throw new Error(openaiProblem(res.status, undefined, model).message)
    return {
      transport: 'webrtc',
      provider: 'openai',
      endpoint: `${OPENAI_API}/realtime/calls`,
      clientSecret: data.value,
      model,
      voice: input.voice?.trim() || OPENAI_DEFAULT_VOICE,
      expiresAt: typeof data.expires_at === 'number' ? data.expires_at * 1000 : Date.now() + SECRET_TTL_SEC * 1000,
      idleTimeoutSec: input.idleTimeoutSec,
      conversationId: input.conversationId,
      systemPrompt: input.systemPrompt,
      recentTurns: input.recentTurns,
      tools: input.tools
    }
  }
}
