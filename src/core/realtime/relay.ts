import { L } from '../../shared/lang'
import type { Agent, VoiceRelayBrief } from '../../shared/types'
import type { Engine } from '../engines/types'
import type { ToolDef } from '../gateway'

export async function planVoiceRequest(
  engine: Engine, model: string, cwd: string, agents: readonly Agent[], original: string, brief: VoiceRelayBrief | undefined, signal: AbortSignal
): Promise<{ agent: Agent; text?: string } | undefined> {
  const roster = agents.map(({ handle, name, role }) => ({ handle, name, role }))
  const prompt = JSON.stringify({ roster, transcript: original, brief })
  let text = ''
  for await (const event of engine.run({
    model, cwd, effort: 'low', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    system: L('core.realtime.internalTuca'), prompt
  })) {
    if (event.type === 'text') text += event.delta
    if (event.type === 'error' || event.type === 'stopped') return
    if (event.type !== 'done') continue
    text = event.text || text
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    try {
      const data = JSON.parse(text.slice(start, end + 1)) as { handle?: unknown; text?: unknown } | null
      const handle = typeof data?.handle === 'string' ? data.handle.replace(/^@/, '').toLowerCase() : ''
      const agent = agents.find((a) => a.handle.toLowerCase() === handle)
      if (agent) return { agent, ...(typeof data?.text === 'string' ? { text: data.text.trim().slice(0, 20_000) } : {}) }
    } catch {
      return
    }
  }
}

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
