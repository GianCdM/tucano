import { L } from '../../shared/lang'
import type { ToolDef } from '../gateway'

export const VOICE_REPLY = 'voice_reply'
export const MAX_SPOKEN_LENGTH = 800

export const voiceReplyTool = (): ToolDef => ({
  name: VOICE_REPLY,
  description: L('core.realtime.tool.voiceReply.description'),
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string', minLength: 1, maxLength: MAX_SPOKEN_LENGTH } },
    required: ['text']
  }
})
