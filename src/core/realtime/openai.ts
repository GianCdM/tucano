// OpenAI Realtime over WebRTC. The core mints a short-lived client secret with the whole session in it
// (instructions, tools, voice, transcription, turn detection), so the API key never reaches the window and the
// window only opens the call: it posts its SDP offer to /v1/realtime/calls with that secret.
// https://developers.openai.com/api/docs/guides/realtime-webrtc
import { L } from '../../shared/lang'
import { openaiErrorOf, openaiProblem } from '../../shared/openai-realtime'
import { basicRealtimeOptions, PAST_DEFAULT_MODELS, OPENAI_DEFAULT_VOICE, REALTIME_PROVIDER_DEFAULTS, VOICE_MODELS, type RealtimeOptions, type RealtimeSessionGrant, type RealtimeToolDecl, type RealtimeTurn } from '../../shared/realtime'
import type { FetchLike, MintSessionInput, RealtimeProvider } from './provider'

const OPENAI_API = 'https://api.openai.com/v1'
// Only to open the call: the session it opens runs on past it.
const SECRET_TTL_SEC = 120
const LIST_TIMEOUT_MS = 8_000
// What the person says, written down for the transcript. Billed apart from the call, by the minute heard.
const TRANSCRIBE_MODEL = 'gpt-transcribe'
// Of the context past the instructions, the share kept when it's cut to fit compressionTokens.
const RETENTION_RATIO = 0.7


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
  // Names that are valid in Tucano can contain punctuation the transcription API rejects.
  const keywords = [...new Set((input.vocabulary ?? []).map((word) => word.replace(/[<>\s]+/g, ' ').trim()).filter(Boolean))]
  const tools = input.tools.map((t: RealtimeToolDecl) => ({ type: 'function', name: t.name, description: t.description, parameters: openaiSchema(t.parameters) }))
  return {
    type: 'realtime',
    model,
    instructions: withEarlierTurns(input.systemPrompt, input.recentTurns),
    audio: {
      input: {
        transcription: {
          model: TRANSCRIBE_MODEL,
          ...(input.language ? { languages: [input.language] } : {}),
          ...(keywords.length ? { keywords } : {})
        },
        // Give a speaker time to finish when a pause sounds like the end of a complete sentence.
        turn_detection: { type: 'semantic_vad', eagerness: 'low', create_response: true, interrupt_response: true },
        noise_reduction: { type: 'far_field' }
      },
      output: { voice: input.voice?.trim() || OPENAI_DEFAULT_VOICE }
    },
    tools,
    tool_choice: 'auto',
    // Every reply is billed on the whole context: past compressionTokens, the oldest part goes.
    truncation: { type: 'retention_ratio', retention_ratio: RETENTION_RATIO, token_limits: { post_instructions: input.compressionTokens } }
  }
}

// The catalog has no modality field. GPT-Live uses /v1/live/sessions, a different protocol from this adapter.
const isConversationModel = (id: string): boolean =>
  !PAST_DEFAULT_MODELS.openai.includes(id) &&
  /^(?:gpt-realtime(?:-|$)|gpt-4o(?:-mini)?-realtime-preview(?:-|$))/.test(id) &&
  !/(?:^|-)(?:asr|whisper|transcrib[a-z]*|translat[a-z]*|tts)(?:-|$)/.test(id)

async function conversationModels(apiKey: string, fetchImpl: FetchLike): Promise<string[]> {
  const ids = new Set<string>()
  const signal = AbortSignal.timeout(LIST_TIMEOUT_MS)
  const cursors = new Set<string>()
  let after: string | undefined
  do {
    const url = new URL(OPENAI_API + '/models')
    if (after) url.searchParams.set('after', after)
    const res = await fetchImpl(String(url), { headers: { Authorization: 'Bearer ' + apiKey }, signal })
    if (!res.ok) throw Object.assign(new Error('models ' + res.status), { problem: openaiProblem(res.status, await openaiErrorOf(res), '') })
    const data = (await res.json()) as { data?: { id?: string }[]; has_more?: boolean; last_id?: string }
    for (const { id } of data.data ?? []) if (typeof id === 'string' && isConversationModel(id)) ids.add(id)
    after = data.has_more ? data.last_id : undefined
    if (!after || cursors.has(after)) break
    cursors.add(after)
  } while (true)
  return [...ids].sort()
}

export const openaiProvider: RealtimeProvider = {
  id: 'openai',
  defaultModel: REALTIME_PROVIDER_DEFAULTS.openai.defaultModel,

  async listOptions(apiKey: string, _language: string, fetchImpl: FetchLike = fetch): Promise<RealtimeOptions> {
    const basic = basicRealtimeOptions('openai')
    try {
      const found = await conversationModels(apiKey, fetchImpl)
      if (!found.length) return basic
      const [defaultModel, ...preferred] = VOICE_MODELS.openai
      const models = [...new Set([defaultModel, ...preferred.filter((id) => found.includes(id)), ...found])]
        .map((id) => found.includes(id) ? { id } : { id, unavailable: true })
      return { ...basic, models, listed: { models: true, voices: false } }
    } catch (e) {
      const problem = (e as { problem?: { kind: string; message: string } }).problem
      console.warn('[realtime] openai options', e instanceof Error ? e.message : e)
      // A key refused or no credit is said where the key is; offline or anything else, the models unchecked.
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
