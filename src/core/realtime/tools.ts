// The tools of a live voice call. Reading and answering are the MCP's own (core/mcp.ts), called as the person
// in their short form for a call: the call takes their parameters as they are, its own words for what each is
// for. What only a call has stays here: sending without waiting (the screen follows the request), what an agent
// is on now, and hanging up.
import { L } from '../../shared/lang'
import { VOICE_CLOCK_TOOL } from '../../shared/realtime-clock'
import type { RealtimeToolDecl } from '../../shared/realtime'

export const VOICE_MCP_TOOLS = ['list_conversations', 'get_state', 'read_conversation', 'answer_question'] as const
type VoiceMcpTool = (typeof VOICE_MCP_TOOLS)[number]

const VOICE_WORDS: Record<VoiceMcpTool, string> = {
  list_conversations: 'core.realtime.tool.listConversations.description',
  get_state: 'core.realtime.tool.getState.description',
  read_conversation: 'core.realtime.tool.readConversation.description',
  answer_question: 'core.realtime.tool.answerQuestion.description'
}

// `mcpSchema`: the MCP tool's input schema by name (McpDoor.toolsFor). Each provider's adapter turns it
// into what its API takes (core/realtime/gemini.ts).
export function buildRealtimeTools(mcpSchema: (name: string) => Record<string, unknown> | undefined, useTuca = false): RealtimeToolDecl[] {
  const handoff: RealtimeToolDecl = useTuca ? {
    name: 'relay_to_tuca',
    description: L('core.realtime.tool.relay.description'),
    parameters: {
      type: 'object',
      properties: { answer: { type: 'boolean', description: L('core.realtime.tool.relay.answer') } }
    }
  } : {
    name: 'send_message',
    description: L('core.realtime.tool.sendMessage.description'),
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: L('core.realtime.tool.sendMessage.target') },
        text: { type: 'string', description: L('core.realtime.tool.sendMessage.text') },
        agents: { type: 'array', items: { type: 'string' }, description: L('core.realtime.tool.sendMessage.agents') }
      },
      required: ['to', 'text']
    }
  }
  const reading = useTuca ? [] : VOICE_MCP_TOOLS.map((name) => ({
    name,
    description: L(VOICE_WORDS[name]),
    parameters: mcpSchema(name) ?? { type: 'object', properties: {} }
  }))
  return [
    handoff,
    ...reading,
    {
      name: 'agent_activity',
      description: L('core.realtime.tool.agentActivity.description'),
      parameters: {
        type: 'object',
        properties: { agent: { type: 'string', description: L('core.realtime.tool.agentActivity.agent') } }
      }
    },
    localVoiceTimeTool(),
    endVoiceConversationTool()
  ]
}

export function localVoiceTimeTool(): RealtimeToolDecl {
  return {
    name: VOICE_CLOCK_TOOL,
    description: L('core.realtime.tool.localTime.description'),
    parameters: { type: 'object', properties: {} }
  }
}

export function endVoiceConversationTool(): RealtimeToolDecl {
  return {
    name: 'end_conversation',
    description: L('core.realtime.tool.endConversation.description'),
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string', description: L('core.realtime.tool.endConversation.reason') } }
    }
  }
}
