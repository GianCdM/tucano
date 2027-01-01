// Core entry point for provider-agnostic live voice conversations.
import { L } from '../../shared/lang'
import {
  DEFAULT_REALTIME_PROVIDER,
  REALTIME_PROVIDERS,
  REALTIME_PROVIDER_DEFAULTS,
  VOICE_CONTEXT_PRESETS,
  chosenModel,
  resolveIdleTimeoutSec,
  type RealtimeConfigView,
  type RealtimeProviderId,
  type RealtimeSettings,
  type VoiceProviderSettings
} from '../../shared/realtime'
import { geminiProvider } from './gemini'
import { openaiProvider } from './openai'
import type { RealtimeProvider } from './provider'

export { buildRealtimeContext, requestState, selectRecentTurns, type VoiceRequest } from './context'
export { geminiProvider } from './gemini'
export { openaiProvider } from './openai'
export { formatVoiceRelayBrief, sanitizeVoiceRelayBrief } from './relay'
export { buildRealtimeTools, endVoiceConversationTool, localVoiceTimeTool } from './tools'
export { cleanTextForVoice, runVoiceTool, type VoiceToolsDeps } from './voice-tools'
export type { FetchLike, MintSessionInput, RealtimeProvider } from './provider'

const PROVIDERS: Partial<Record<RealtimeProviderId, RealtimeProvider>> = {
  gemini: geminiProvider,
  openai: openaiProvider
}

export const realtimeSecret = (provider: RealtimeProviderId): string => `realtime:${provider}:apiKey`

export const isRealtimeProvider = (value: unknown): value is RealtimeProviderId =>
  typeof value === 'string' && (REALTIME_PROVIDERS as readonly string[]).includes(value)

export function getRealtimeProvider(id: RealtimeProviderId): RealtimeProvider {
  const provider = PROVIDERS[id]
  if (!provider) throw new Error(L('core.realtime.providerNotSupportedYet', { provider: id }))
  return provider
}

const cleanInt = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : undefined

export function sanitizeProviderSettings(raw?: VoiceProviderSettings): VoiceProviderSettings {
  if (!raw || typeof raw !== 'object') return {}
  const out: VoiceProviderSettings = {}
  const model = typeof raw.model === 'string' ? raw.model.trim().slice(0, 120) : ''
  if (model) out.model = model
  const voice = typeof raw.voice === 'string' ? raw.voice.trim().slice(0, 60) : ''
  if (voice) out.voice = voice
  if (raw.contextPreset && VOICE_CONTEXT_PRESETS.includes(raw.contextPreset)) out.contextPreset = raw.contextPreset
  const recentTurns = cleanInt(raw.recentTurns, 0, 100)
  if (recentTurns !== undefined) out.recentTurns = recentTurns
  const maxHistoryChars = cleanInt(raw.maxHistoryChars, 500, 100_000)
  if (maxHistoryChars !== undefined) out.maxHistoryChars = maxHistoryChars
  if (raw.agentDetail === 'compact' || raw.agentDetail === 'full') out.agentDetail = raw.agentDetail
  const compressionTokens = cleanInt(raw.compressionTokens, 2_048, 128_000)
  if (compressionTokens !== undefined) out.compressionTokens = compressionTokens
  return out
}

// A provider's settings as the screen shows them. The model only when picked: shown as the field's value, the
// default was saved back as a choice and stayed when the default changed.
const shown = (provider: RealtimeProviderId, raw: VoiceProviderSettings | undefined): VoiceProviderSettings => {
  const { model, ...rest } = sanitizeProviderSettings(raw)
  const picked = chosenModel(provider, model)
  return { contextPreset: REALTIME_PROVIDER_DEFAULTS[provider].defaultPreset, ...rest, ...(picked ? { model: picked } : {}) }
}

export function buildRealtimeConfigView(
  settings: RealtimeSettings | undefined,
  keys: Record<RealtimeProviderId, boolean>,
  conversationId?: string
): RealtimeConfigView {
  const provider: RealtimeProviderId =
    settings?.provider && isRealtimeProvider(settings.provider) ? settings.provider : DEFAULT_REALTIME_PROVIDER
  const providers = {
    gemini: shown('gemini', settings?.providers?.gemini),
    openai: shown('openai', settings?.providers?.openai)
  }
  return {
    useTuca: settings?.useTuca === true,
    enabled: !!settings?.enabled,
    provider,
    idleTimeoutSec: resolveIdleTimeoutSec(settings?.idleTimeoutSec),
    providers,
    keys,
    ...(conversationId ? { conversationId } : {})
  }
}
