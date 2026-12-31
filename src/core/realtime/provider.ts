import type { RealtimeOptions, RealtimeProviderId, RealtimeSessionGrant, RealtimeToolDecl, RealtimeTurn } from '../../shared/realtime'

export interface MintSessionInput {
  apiKey: string
  model: string
  voice?: string
  idleTimeoutSec: number
  conversationId: string
  systemPrompt: string
  recentTurns: RealtimeTurn[]
  tools: RealtimeToolDecl[]
  vocabulary?: readonly string[]
  compressionTokens: number
  language?: string // the app's (ISO 639-1), for the transcript of what the person says
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

export interface RealtimeProvider {
  readonly id: RealtimeProviderId
  readonly defaultModel: string
  mintSession(input: MintSessionInput, fetchImpl?: FetchLike): Promise<RealtimeSessionGrant>
  // The models and voices to pick in the settings, asked of the provider with the person's key, for a call in
  // `language` (BCP-47). Each list it can't get comes back as the basic one (shared/realtime.ts).
  listOptions(apiKey: string, language: string, fetchImpl?: FetchLike): Promise<RealtimeOptions>
}
