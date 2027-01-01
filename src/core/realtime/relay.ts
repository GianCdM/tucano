import { L } from '../../shared/lang'
import type { VoiceRelayBrief } from '../../shared/types'
import type { ToolDef } from '../gateway'

export const VOICE_REPLY = 'voice_reply'
export const MAX_SPOKEN_LENGTH = 1200

const MAX_INTENT_CHARS = 160
const MAX_CONTEXT_CHARS = 400
const MAX_ID_CHARS = 80
const SAFE_ID = /^[a-zA-Z0-9:_-]{1,80}$/

const oneLine = (raw: unknown, max: number): string | undefined => {
  if (typeof raw !== 'string') return undefined
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`
}

const cleanId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_ID_CHARS || !SAFE_ID.test(trimmed)) return undefined
  return trimmed
}

export const voiceReplyTool = (): ToolDef => ({
  name: VOICE_REPLY,
  description: L('core.realtime.tool.voiceReply.description'),
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string', minLength: 1, maxLength: MAX_SPOKEN_LENGTH } },
    required: ['text']
  }
})

// Sanitizes the fixed relay form passed by Curió alongside the literal transcript:
// one-line intent, validated conversation/thread IDs only (never pasted prose), and brief call context.
export function sanitizeVoiceRelayBrief(
  args: Record<string, unknown>,
  resolveConversationId?: (raw: string) => string | undefined
): VoiceRelayBrief | undefined {
  const intent = oneLine(args['intent'], MAX_INTENT_CHARS)
  const rawConv = typeof args['conversation_id'] === 'string' ? args['conversation_id'].trim() : ''
  const resolvedConv = rawConv && resolveConversationId ? resolveConversationId(rawConv) : undefined
  const conversationId = cleanId(resolvedConv ?? rawConv)
  const threadId = cleanId(args['thread_id'])
  const context = oneLine(args['context'], MAX_CONTEXT_CHARS)
  if (!intent && !conversationId && !threadId && !context) return undefined
  return {
    ...(intent ? { intent } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(context ? { context } : {})
  }
}

// Formats the hidden structured relay brief for Tuca's prompt (never displayed in the chat transcript).
export function formatVoiceRelayBrief(brief: VoiceRelayBrief | undefined, conversationLabel?: string): string {
  if (!brief) return ''
  const lines: string[] = []
  if (brief.intent) lines.push(L('core.realtime.relayBriefIntent', { intent: brief.intent }))
  if (brief.conversationId) {
    const place = conversationLabel ? `${conversationLabel} (${brief.conversationId})` : brief.conversationId
    lines.push(L('core.realtime.relayBriefConversation', { conversation: place }))
  }
  if (brief.threadId) lines.push(L('core.realtime.relayBriefThread', { threadId: brief.threadId }))
  if (brief.context) lines.push(L('core.realtime.relayBriefContext', { context: brief.context }))
  if (!lines.length) return ''
  return [L('core.realtime.relayBriefHeader'), ...lines].join('\n')
}
