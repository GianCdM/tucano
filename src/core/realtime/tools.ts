// Independent tool declarations for Curió live voice calls (Gemini Live & OpenAI Realtime).
// Every schema uses flat OpenAPI-subset parameters with no nested objects or unsupported keywords,
// so both providers consume the exact same declaration without loss.
import { L } from '../../shared/lang'
import { VOICE_CLOCK_TOOL } from '../../shared/realtime-clock'
import type { RealtimeToolDecl } from '../../shared/realtime'

export function buildRealtimeTools(useTuca = false): RealtimeToolDecl[] {
  const newThread = { type: 'boolean', description: L('core.realtime.tool.handoff.newThread') }
  const handoff: RealtimeToolDecl = useTuca
    ? {
        name: 'relay_to_tuca',
        description: L('core.realtime.tool.relay.description'),
        parameters: {
          type: 'object',
          properties: {
            intent: { type: 'string', description: L('core.realtime.tool.relay.intent') },
            agent: { type: 'string', description: L('core.realtime.tool.handoff.requestedAgent') },
            conversation_id: { type: 'string', description: L('core.realtime.tool.relay.conversationId') },
            thread_id: { type: 'string', description: L('core.realtime.tool.relay.threadId') },
            context: { type: 'string', description: L('core.realtime.tool.relay.context') },
            text: { type: 'string', description: L('core.realtime.tool.sendMessage.text') },
            new_thread: newThread
          }
        }
      }
    : {
        name: 'send_message',
        description: L('core.realtime.tool.sendMessage.description'),
        parameters: {
          type: 'object',
          properties: {
            agent: { type: 'string', description: L('core.realtime.tool.handoff.requestedAgent') },
            text: { type: 'string', description: L('core.realtime.tool.sendMessage.text') },
            agents: { type: 'array', items: { type: 'string' }, description: L('core.realtime.tool.sendMessage.agents') },
            new_thread: newThread
          }
        }
      }

  return [
    handoff,
    {
      name: 'cancel_voice_request',
      description: L('core.realtime.tool.cancelVoiceRequest'),
      parameters: { type: 'object', properties: {} }
    },
    {
      name: 'list_conversations',
      description: L('core.realtime.tool.listConversations.description'),
      parameters: {
        type: 'object',
        properties: {
          filter: {
            type: 'string',
            enum: ['all', 'unread', 'channels', 'dms'],
            description: L('core.realtime.tool.listConversations.filter')
          },
          query: { type: 'string', description: L('core.realtime.tool.listConversations.query') }
        }
      }
    },
    {
      name: 'get_state',
      description: L('core.realtime.tool.getState.description'),
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['pending', 'team', 'all'],
            description: L('core.realtime.tool.getState.scope')
          }
        }
      }
    },
    {
      name: 'read_conversation',
      description: L('core.realtime.tool.readConversation.description'),
      parameters: {
        type: 'object',
        properties: {
          conversation: { type: 'string', description: L('core.realtime.tool.readConversation.conversation') },
          thread: { type: 'string', description: L('core.realtime.tool.readConversation.thread') },
          limit: { type: 'integer', minimum: 1, maximum: 15, description: L('core.realtime.tool.readConversation.limit') },
          before: { type: 'string', description: L('core.realtime.tool.readConversation.before') }
        }
      }
    },
    {
      name: 'read_message',
      description: L('core.realtime.tool.readMessage.description'),
      parameters: {
        type: 'object',
        properties: {
          message_id: { type: 'string', description: L('core.realtime.tool.readMessage.messageId') },
          offset: { type: 'integer', minimum: 0, description: L('core.realtime.tool.readMessage.offset') },
          max_chars: { type: 'integer', minimum: 200, maximum: 2500, description: L('core.realtime.tool.readMessage.maxChars') }
        },
        required: ['message_id']
      }
    },
    {
      name: 'search_messages',
      description: L('core.realtime.tool.searchMessages.description'),
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: L('core.realtime.tool.searchMessages.query') },
          conversation: { type: 'string', description: L('core.realtime.tool.searchMessages.conversation') },
          limit: { type: 'integer', minimum: 1, maximum: 10, description: L('core.realtime.tool.searchMessages.limit') }
        },
        required: ['query']
      }
    },
    {
      name: 'answer_question',
      description: L('core.realtime.tool.answerQuestion.description'),
      parameters: {
        type: 'object',
        properties: {
          message_id: { type: 'string', description: L('core.realtime.tool.answerQuestion.messageId') },
          choice: { type: 'string', description: L('core.realtime.tool.answerQuestion.choice') },
          choices: { type: 'array', items: { type: 'string' }, description: L('core.realtime.tool.answerQuestion.choices') },
          text: { type: 'string', description: L('core.realtime.tool.answerQuestion.text') },
          skip: { type: 'boolean', description: L('core.realtime.tool.answerQuestion.skip') }
        }
      }
    },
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
