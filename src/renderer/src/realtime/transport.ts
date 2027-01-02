// Provider-agnostic client transport for live voice sessions.
// The orb UI, transcript list, and idle timeout talk only to this interface.
import type { RealtimeSessionGrant } from '../../../shared/realtime'
import type { CueKind } from './cue'

export type RealtimeState = 'connecting' | 'listening' | 'speaking' | 'closed'

export type RealtimeEvent =
  | { type: 'state'; state: RealtimeState; reason?: string }
  | { type: 'level'; input: number; output: number }
  | { type: 'transcript'; role: 'user' | 'assistant'; text: string; final: boolean; turnId?: string }
  | { type: 'input-caption' | 'output-caption'; text: string }
  | { type: 'speech-start'; role: 'user' | 'assistant'; at: number; turnId?: string }
  | { type: 'output-complete' }
  | { type: 'interrupted' }
  | { type: 'tool-cancelled'; callId: string }
  | { type: 'tool_call'; callId: string; name: string; args: Record<string, unknown> }
  | { type: 'error'; message: string; fatal: boolean }

export interface RealtimeTransport {
  connect(grant: RealtimeSessionGrant, onEvent: (e: RealtimeEvent) => void): Promise<void>
  setMuted(muted: boolean): void
  sendToolResult(callId: string, result: unknown): void
  injectNote(text: string, opts?: { quiet?: boolean; userInput?: boolean }): void
  setIdleTimeout(ms: number): void
  disconnect(reason?: string): void
  /** Plays a join/leave tone; right after disconnect too (same tick), for the end of the call. */
  cue(kind: CueKind): void
}
