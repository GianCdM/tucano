// Internal tool declarations exposed to the live voice receptionist.
// Reuses Tucano's existing MCP tool naming so behavior stays consistent across surfaces.
import { L } from '../../shared/lang'
import type { RealtimeToolDecl } from '../../shared/realtime'

export const buildRealtimeTools = (): RealtimeToolDecl[] => [
  {
    name: 'send_message',
    description:
      L('core.realtime.tool.sendMessage.description'),
    parameters: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: L('core.realtime.tool.sendMessage.target')
        },
        text: {
          type: 'string',
          description: L('core.realtime.tool.sendMessage.text')
        },
        agents: {
          type: 'array',
          items: { type: 'string' },
          description: L('core.realtime.tool.sendMessage.agents')
        }
      },
      required: ['to', 'text']
    }
  },
  {
    name: 'read_conversation',
    description: L('core.realtime.tool.readConversation.description'),
    parameters: {
      type: 'object',
      properties: {
        conversation: {
          type: 'string',
          description: L('core.realtime.tool.readConversation.conversation')
        },
        limit: {
          type: 'integer',
          description: L('core.realtime.tool.readConversation.limit')
        }
      },
      required: ['conversation']
    }
  },
  {
    name: 'list_conversations',
    description: L('core.realtime.tool.listConversations.description'),
    parameters: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'get_state',
    description: L('core.realtime.tool.getState.description'),
    parameters: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'agent_activity',
    description: L('core.realtime.tool.agentActivity.description'),
    parameters: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          description: L('core.realtime.tool.agentActivity.agent')
        }
      }
    }
  },
  {
    name: 'answer_question',
    description: L('core.realtime.tool.answerQuestion.description'),
    parameters: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: L('core.realtime.tool.answerQuestion.message')
        },
        text: {
          type: 'string',
          description: L('core.realtime.tool.answerQuestion.text')
        }
      },
      required: ['message', 'text']
    }
  },
  {
    name: 'end_conversation',
    description: L('core.realtime.tool.endConversation.description'),
    parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: L('core.realtime.tool.endConversation.reason')
        }
      }
    }
  }
]
