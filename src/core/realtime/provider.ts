import type { RealtimeProviderId, RealtimeSessionGrant, RealtimeToolDecl, RealtimeTurn } from '../../shared/realtime'

export interface MintSessionInput {
  apiKey: string
  model: string
  voice?: string
  idleTimeoutSec: number
  conversationId: string
  systemPrompt: string
  recentTurns: RealtimeTurn[]
  tools: RealtimeToolDecl[]
  compressionTokens: number
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

export interface RealtimeProvider {
  readonly id: RealtimeProviderId
  readonly defaultModel: string
  mintSession(input: MintSessionInput, fetchImpl?: FetchLike): Promise<RealtimeSessionGrant>
}
