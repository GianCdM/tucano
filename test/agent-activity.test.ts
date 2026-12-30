// What an agent is doing, as the voice call checks it (agent_activity): read off its replies the person
// may see, with the step's name and a result's first line only.
import { describe, expect, it } from 'vitest'
import { agentActivity, type ActivityInput } from '../src/core/agent-activity'
import type { Agent, Conversation, Message, Run, Step } from '../src/shared/types'

const agent = (id: string, name: string): Agent => ({ id, handle: id, name, role: '', instructions: '', modelId: 'sonnet', effort: 'medium', limit: 0, used: 0, grants: {}, memory: 'read', computer: false, archived: false, color: 'sky' })
const step = (over: Partial<Step>): Step => ({ id: Math.random().toString(36), label: 'Rodou', status: 'done', ...over }) as Step
const reply = (id: string, agentId: string, conversationId: string, run: Partial<Run>, over: Partial<Message> = {}): Message => ({
  id, conversationId, author: { kind: 'agent', id: agentId }, text: '', at: 1000, run: { status: 'done', steps: [], ...run } as Run, ...over
})

const convs: Record<string, Conversation> = {
  geral: { id: 'geral', kind: 'channel', name: 'geral', members: ['edu', 'nina'] } as unknown as Conversation,
  'dm-edu': { id: 'dm-edu', kind: 'dm', name: 'edu', members: [] } as unknown as Conversation,
  secreto: { id: 'secreto', kind: 'channel', name: 'secreto', members: ['nina'] } as unknown as Conversation
}
const asks: Record<string, Message> = {
  'ask-1': { id: 'ask-1', conversationId: 'dm-edu', author: { kind: 'person', id: 'me' }, text: 'Corrige os bugs 1 a 3 do Eco no PR #1, por favor', at: 900, title: 'Bugs do Eco no PR #1' },
  'ask-2': { id: 'ask-2', conversationId: 'geral', author: { kind: 'person', id: 'me' }, text: '@nina faz um resumo do canal', at: 500 }
}
const input = (messages: Message[]): ActivityInput => ({
  agents: [agent('edu', 'Edu'), agent('nina', 'Nina')],
  messages,
  conversation: (id) => convs[id],
  message: (id) => asks[id],
  canSee: (id) => id !== 'secreto'
})

describe('agentActivity', () => {
  it('says what an agent is on now: state, request, where, since when and the step, without commands', () => {
    const working = reply('r1', 'edu', 'dm-edu', {
      status: 'working',
      replyTo: 'ask-1',
      startedAt: 950,
      steps: [step({ stage: 'Investigar as causas', input: 'grep -rn secret src/' }), step({ stage: 'Rodar os testes de voz', status: 'running', tool: 'bash', input: 'npx vitest run' })]
    })
    const [edu] = agentActivity(input([working]), ['edu'])
    expect(edu).toEqual({
      agentId: 'edu', name: 'Edu', handle: 'edu',
      items: [{ state: 'working', request: 'Bugs do Eco no PR #1', place: 'dm', conversationId: 'dm-edu', messageId: 'r1', startedAt: 950, step: 'Rodar os testes de voz' }]
    })
    expect(JSON.stringify(edu)).not.toContain('vitest')
  })

  it('tells the waits on the person apart, and the last result once it stopped', () => {
    const approval = reply('r2', 'edu', 'dm-edu', { status: 'waiting_approval', replyTo: 'ask-1' })
    expect(agentActivity(input([approval]), ['edu'])[0]!.items[0]!.state).toBe('waiting_approval')
    const question = reply('r3', 'edu', 'dm-edu', { status: 'waiting_input', replyTo: 'ask-1' })
    expect(agentActivity(input([question]), ['edu'])[0]!.items[0]!.state).toBe('waiting_you')

    const done = reply('r4', 'nina', 'geral', { status: 'done', endedAt: 1500 }, { threadId: 'ask-2', text: 'Resumo: dois testes passaram.\nDetalhes longos aqui.' })
    const failed = reply('r5', 'edu', 'dm-edu', { status: 'failed', endedAt: 1600, error: 'O Claude Code saiu sem responder.' }, { text: '' })
    const [edu, nina] = agentActivity(input([done, failed]))
    expect(nina!.items).toEqual([{ state: 'idle', request: 'Faz um resumo do canal', place: '#geral', inThread: true, conversationId: 'geral', messageId: 'r4', startedAt: 1000, result: 'Resumo: dois testes passaram.', endedAt: 1500 }])
    expect(edu!.items[0]).toEqual(expect.objectContaining({ state: 'failed', result: 'O Claude Code saiu sem responder.', endedAt: 1600 }))
  })

  it('shows open work before the last finished, and nothing from where the person cannot look', () => {
    const old = reply('r6', 'nina', 'geral', { status: 'done', endedAt: 800 }, { text: 'Feito.' })
    const now = reply('r7', 'nina', 'geral', { status: 'working', startedAt: 2000 }, { at: 2000 })
    expect(agentActivity(input([old, now]), ['nina'])[0]!.items.map((i) => i.messageId)).toEqual(['r7'])

    const hidden = reply('r8', 'nina', 'secreto', { status: 'working' }, { text: 'Plano secreto' })
    expect(agentActivity(input([hidden]), ['nina'])[0]!.items).toEqual([])
    // Nothing seen: an empty list, for "I don't know".
    expect(agentActivity(input([]), ['edu'])[0]!.items).toEqual([])
  })
})
