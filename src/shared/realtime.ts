// Shared contract for live voice conversations (provider-agnostic across core and renderer).
// API keys never leave the core's encrypted Secrets store; settings carry only configuration and
// boolean presence flags (`realtimeKeys`).

export const REALTIME_PROVIDERS = ['gemini', 'openai'] as const
export type RealtimeProviderId = (typeof REALTIME_PROVIDERS)[number]

export const VOICE_CONTEXT_PRESETS = ['compact', 'balanced', 'extended'] as const
export type VoiceContextPreset = (typeof VOICE_CONTEXT_PRESETS)[number]

export type VoiceAgentDetail = 'compact' | 'full'

export interface VoiceProviderSettings {
  model?: string
  voice?: string
  contextPreset?: VoiceContextPreset
  recentTurns?: number
  maxHistoryChars?: number
  agentDetail?: VoiceAgentDetail
  compressionTokens?: number
}

export interface RealtimeSettings {
  useTuca?: boolean
  enabled?: boolean
  provider?: RealtimeProviderId
  idleTimeoutSec?: number
  providers?: Partial<Record<RealtimeProviderId, VoiceProviderSettings>>
}

export interface ResolvedVoiceContext {
  preset: VoiceContextPreset
  recentTurns: number
  maxHistoryChars: number
  agentDetail: VoiceAgentDetail
  compressionTokens: number
}

export const DEFAULT_REALTIME_PROVIDER: RealtimeProviderId = 'gemini'
export const DEFAULT_IDLE_TIMEOUT_SEC = 60
export const MIN_IDLE_TIMEOUT_SEC = 15
export const MAX_IDLE_TIMEOUT_SEC = 600
export const REALTIME_CONVERSATION_NAME = 'voice-conversation'

// The models the settings offer, per provider: the ones that work for the call here, the recommended first.
// Anything else is typed under "Other model…". The one place to update when a provider ships a new one.
export const VOICE_MODELS: Record<RealtimeProviderId, readonly [string, ...string[]]> = {
  gemini: ['gemini-4-live', 'gemini-live-1'],
  // The cheapest of the current generation first; compact, as every turn is billed on the context.
  openai: ['gpt-realtime-2.1-mini', 'gpt-realtime-2.1']
}

export const REALTIME_PROVIDER_DEFAULTS: Record<
  RealtimeProviderId,
  { defaultModel: string; defaultPreset: VoiceContextPreset; supported: boolean }
> = {
  gemini: {
    defaultModel: VOICE_MODELS.gemini[0],
    defaultPreset: 'compact',
    supported: true
  },
  openai: {
    defaultModel: VOICE_MODELS.openai[0],
    defaultPreset: 'compact',
    supported: true
  }
}

// Defaults this app had before. The settings field showed the default as its value and saved it when left, so
// one of these saved means no choice: it follows the default, as the current default saved does.
export const PAST_DEFAULT_MODELS: Record<RealtimeProviderId, readonly string[]> = {
  gemini: ['gemini-2.5-flash-native-audio-preview-12-2025'],
  openai: ['gpt-realtime-mini']
}

// The model the person picked, or undefined to use the default.
export function chosenModel(provider: RealtimeProviderId, model: string | undefined): string | undefined {
  const m = model?.trim()
  return m && m !== REALTIME_PROVIDER_DEFAULTS[provider].defaultModel && !PAST_DEFAULT_MODELS[provider].includes(m) ? m : undefined
}

// What the settings offer to pick for a provider: the models above and its voices.
// `listed.models`: whether the key's own model list was read to check them; `listed.voices`: whether the voices
// came from the provider with the person's key, or are the basic ones below.
export interface VoiceModelOption {
  id: string
  unavailable?: boolean // the key's model list was read and doesn't have it
}
export interface VoiceOption {
  id: string
  name: string
  style?: string // a word for how it sounds; from the basic list, a key of VOICE_STYLES
  gender?: 'female' | 'male' | 'neutral'
}
export interface RealtimeOptions {
  models: VoiceModelOption[]
  voices: VoiceOption[]
  listed: { models: boolean; voices: boolean }
  error?: string // why the provider couldn't be asked, when the person can act on it (a key refused, no credit)
}

// When the provider can't be asked (no key yet, offline, refused): what its documentation lists. Gemini's
// featured voices, each with its style; it gives no gender for them.
export const VOICE_STYLES = ['bright', 'upbeat', 'informative', 'firm', 'excitable', 'youthful', 'breezy', 'easygoing', 'breathy', 'clear', 'smooth', 'gravelly', 'soft', 'even', 'mature', 'forward', 'friendly', 'casual', 'gentle', 'lively', 'knowledgeable', 'warm'] as const
export type VoiceStyle = (typeof VOICE_STYLES)[number]
const featured = (pairs: [string, VoiceStyle][]): VoiceOption[] => pairs.map(([id, style]) => ({ id, name: id, style }))
export const BASIC_VOICES: Record<RealtimeProviderId, VoiceOption[]> = {
  gemini: featured([
      ['Zephyr', 'bright'], ['Puck', 'upbeat'], ['Charon', 'informative'], ['Kore', 'firm'], ['Fenrir', 'excitable'],
      ['Leda', 'youthful'], ['Orus', 'firm'], ['Aoede', 'breezy'], ['Callirrhoe', 'easygoing'], ['Autonoe', 'bright'],
      ['Enceladus', 'breathy'], ['Iapetus', 'clear'], ['Umbriel', 'easygoing'], ['Algieba', 'smooth'], ['Despina', 'smooth'],
      ['Erinome', 'clear'], ['Algenib', 'gravelly'], ['Rasalgethi', 'informative'], ['Laomedeia', 'upbeat'], ['Achernar', 'soft'],
      ['Alnilam', 'firm'], ['Schedar', 'even'], ['Gacrux', 'mature'], ['Pulcherrima', 'forward'], ['Achird', 'friendly'],
      ['Zubenelgenubi', 'casual'], ['Vindemiatrix', 'gentle'], ['Sadachbia', 'lively'], ['Sadaltager', 'knowledgeable'], ['Sulafat', 'warm']
    ]),
  // OpenAI has no voice list to ask: its documentation's, marin and cedar (the ones it recommends) first.
  openai: ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'].map((id) => ({ id, name: id }))
}
// The voice an OpenAI call speaks with when none is picked (the API's own default is alloy).
export const OPENAI_DEFAULT_VOICE = 'marin'

// The options before (or without) asking the provider: the models unchecked, the basic voices.
export function basicRealtimeOptions(provider: RealtimeProviderId): RealtimeOptions {
  return { models: VOICE_MODELS[provider].map((id) => ({ id })), voices: BASIC_VOICES[provider], listed: { models: false, voices: false } }
}

// The models checked against the ids the key lists: the same models, each one it lacks marked.
export function checkedVoiceModels(provider: RealtimeProviderId, keyLists: readonly string[]): VoiceModelOption[] {
  return VOICE_MODELS[provider].map((id) => (keyLists.includes(id) ? { id } : { id, unavailable: true }))
}

export const VOICE_CONTEXT_PRESET_DEFAULTS: Record<VoiceContextPreset, Omit<ResolvedVoiceContext, 'preset'>> = {
  compact: { recentTurns: 6, maxHistoryChars: 4_000, agentDetail: 'compact', compressionTokens: 8_192 },
  balanced: { recentTurns: 12, maxHistoryChars: 10_000, agentDetail: 'compact', compressionTokens: 16_384 },
  extended: { recentTurns: 24, maxHistoryChars: 20_000, agentDetail: 'full', compressionTokens: 32_768 }
}

const clampInt = (value: number | undefined, fallback: number, min: number, max: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback

export function resolveVoiceContext(provider: RealtimeProviderId, raw?: VoiceProviderSettings): ResolvedVoiceContext {
  const preset: VoiceContextPreset =
    raw?.contextPreset && VOICE_CONTEXT_PRESETS.includes(raw.contextPreset)
      ? raw.contextPreset
      : REALTIME_PROVIDER_DEFAULTS[provider].defaultPreset
  const base = VOICE_CONTEXT_PRESET_DEFAULTS[preset]
  return {
    preset,
    recentTurns: clampInt(raw?.recentTurns, base.recentTurns, 0, 100),
    maxHistoryChars: clampInt(raw?.maxHistoryChars, base.maxHistoryChars, 500, 100_000),
    agentDetail: raw?.agentDetail === 'full' || raw?.agentDetail === 'compact' ? raw.agentDetail : base.agentDetail,
    compressionTokens: clampInt(raw?.compressionTokens, base.compressionTokens, 2_048, 128_000)
  }
}

export function resolveIdleTimeoutSec(value?: number): number {
  return clampInt(value, DEFAULT_IDLE_TIMEOUT_SEC, MIN_IDLE_TIMEOUT_SEC, MAX_IDLE_TIMEOUT_SEC)
}

export interface RealtimeConfigView {
  useTuca: boolean
  enabled: boolean
  provider: RealtimeProviderId
  idleTimeoutSec: number
  providers: Record<RealtimeProviderId, VoiceProviderSettings>
  keys: Record<RealtimeProviderId, boolean>
  conversationId?: string
}

export interface RealtimeTurn {
  role: 'user' | 'assistant'
  text: string
  at: number
}

export interface RealtimeToolDecl {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface RealtimeDispatchedRun {
  relay?: true
  messageId: string
  conversationId: string
  targetName: string
  agentId?: string
  agentName?: string
}

export interface RealtimeToolResult {
  ok: boolean
  output?: unknown
  error?: string
  dispatched?: RealtimeDispatchedRun[] // one per agent called
}

export type RealtimeSessionGrant = (
  | {
      transport: 'websocket'
      provider: 'gemini'
      url: string
      token: string
      model: string
      voice?: string
      expiresAt: number
      idleTimeoutSec: number
      conversationId: string
      systemPrompt: string
      recentTurns: RealtimeTurn[]
      tools: RealtimeToolDecl[]
      compressionTokens: number
    }
  | {
      transport: 'webrtc'
      provider: 'openai'
      endpoint: string
      clientSecret: string
      model: string
      voice?: string
      expiresAt: number
      idleTimeoutSec: number
      conversationId: string
      systemPrompt: string
      recentTurns: RealtimeTurn[]
      tools: RealtimeToolDecl[]
    }
) & {
  sessionId?: string
  // Requests sent by voice still open when the call starts: the call waits on them as on its own, so
  // "I'll tell you when it's done" is true after reconnecting too.
  openRequests?: Array<RealtimeDispatchedRun & { at: number }>
}
