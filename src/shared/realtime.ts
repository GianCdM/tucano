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

export const REALTIME_PROVIDER_DEFAULTS: Record<
  RealtimeProviderId,
  { defaultModel: string; defaultPreset: VoiceContextPreset; supported: boolean }
> = {
  gemini: {
    defaultModel: 'gemini-4-live',
    defaultPreset: 'compact',
    supported: true
  },
  openai: {
    defaultModel: 'gpt-realtime-mini',
    defaultPreset: 'balanced',
    supported: false
  }
}

// Defaults this app had before. The settings field showed the default as its value and saved it when left, so
// one of these saved means no choice: it follows the default, as the current default saved does.
export const PAST_DEFAULT_MODELS: Record<RealtimeProviderId, readonly string[]> = {
  gemini: ['gemini-2.5-flash-native-audio-preview-12-2025'],
  openai: []
}

// The model the person picked, or undefined to use the default.
export function chosenModel(provider: RealtimeProviderId, model: string | undefined): string | undefined {
  const m = model?.trim()
  return m && m !== REALTIME_PROVIDER_DEFAULTS[provider].defaultModel && !PAST_DEFAULT_MODELS[provider].includes(m) ? m : undefined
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
  // Requests sent by voice still open when the call starts: the call waits on them as on its own, so
  // "I'll tell you when it's done" is true after reconnecting too.
  openRequests?: Array<RealtimeDispatchedRun & { at: number }>
}
