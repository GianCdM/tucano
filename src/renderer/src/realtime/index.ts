import { L } from '../../../shared/lang'
import type { RealtimeSessionGrant } from '../../../shared/realtime'
import { GeminiWebSocketTransport } from './gemini-ws'
import { OpenAIWebRtcTransport } from './openai-webrtc'
import type { RealtimeTransport } from './transport'

export type { RealtimeEvent, RealtimeState, RealtimeTransport } from './transport'

export function createRealtimeTransport(grant: RealtimeSessionGrant): RealtimeTransport {
  if (grant.transport === 'websocket' && grant.provider === 'gemini') {
    return new GeminiWebSocketTransport()
  }
  if (grant.transport === 'webrtc' && grant.provider === 'openai') return new OpenAIWebRtcTransport()
  throw new Error(L('ui.voiceConversation.unsupportedTransport'))
}
