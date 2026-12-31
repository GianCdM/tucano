// What an agent is doing right now, or last did, as someone who may see it: for the voice call's
// agent_activity tool, and ready for an MCP tool. Read off the replies the screens already show (the
// board, a request's chip), with the same words for the step; nothing is kept for it, and nothing from a
// conversation the person can't see. Only the step's name and a result's first line go out: no reasoning,
// no command output.
import { doingNow } from '../shared/step-view'
import { clip, firstLine, shortTitle } from '../shared/titles'
import type { Agent, Conversation, Message, RunStatus } from '../shared/types'

export type ActivityState = 'working' | 'waiting_approval' | 'waiting_you' | 'idle' | 'failed'

export interface ActivityItem {
  state: ActivityState
  request?: string // what was asked, in a few words
  place: string // '#geral', 'dm'
  inThread?: true
  conversationId: string
  messageId: string // the reply
  startedAt: number
  step?: string // the stage it's in, in the agent's words ("Rodar os testes de voz")
  result?: string // ended: the first line of what it said, or of the error
  endedAt?: number
}

export interface AgentActivity {
  agentId: string
  name: string
  handle: string
  items: ActivityItem[] // open work, newest first; with none, the last thing it finished. Empty: nothing seen
}

export interface ActivityInput {
  agents: readonly Agent[] // the ones the person sees
  messages: readonly Message[]
  conversation: (id: string) => Conversation | undefined
  message: (id: string) => Message | undefined
  canSee: (conversationId: string) => boolean
}

const OPEN: Partial<Record<RunStatus, ActivityState>> = { working: 'working', waiting_approval: 'waiting_approval', waiting_input: 'waiting_you' }
const FAILED: readonly RunStatus[] = ['failed', 'interrupted', 'limit_reached']
const MAX_OPEN = 3

// The stage the steps say they're in (what the work card titles), else what the running step does, in the
// agent's words. A command's own text is left out: it isn't something to say aloud.
function stepOf(m: Message): string | undefined {
  const steps = m.run?.steps ?? []
  const stage = [...steps].reverse().find((s) => s.stage?.trim())?.stage
  return clip((stage ?? doingNow(steps)?.step.what ?? '').trim(), 100) || undefined
}

function itemOf(m: Message, input: ActivityInput): ActivityItem {
  const run = m.run!
  const conv = input.conversation(m.conversationId)
  const asked = run.replyTo ? input.message(run.replyTo) : m.threadId ? input.message(m.threadId) : undefined
  const open = OPEN[run.status]
  const state: ActivityState = open ?? (FAILED.includes(run.status) ? 'failed' : 'idle')
  const ended = !open
  const said = state === 'failed' ? run.error || m.text : m.text
  const step = ended ? undefined : stepOf(m)
  return {
    state,
    ...(asked ? { request: asked.title || shortTitle(firstLine(asked.text)) } : {}),
    place: conv?.kind === 'channel' ? `#${conv.name}` : 'dm',
    ...(m.threadId ? { inThread: true as const } : {}),
    conversationId: m.conversationId,
    messageId: m.id,
    startedAt: run.startedAt ?? m.at,
    ...(step ? { step } : {}),
    ...(ended && said.trim() ? { result: clip(firstLine(said), 200) } : {}),
    ...(ended && run.endedAt ? { endedAt: run.endedAt } : {})
  }
}

export function agentActivity(input: ActivityInput, agentIds?: readonly string[]): AgentActivity[] {
  const wanted = agentIds ? input.agents.filter((a) => agentIds.includes(a.id)) : input.agents
  const replies = new Map<string, Message[]>(wanted.map((a) => [a.id, []]))
  for (const m of input.messages) {
    if (m.author.kind !== 'agent' || !m.run || !replies.has(m.author.id) || !input.canSee(m.conversationId)) continue
    replies.get(m.author.id)!.push(m)
  }
  return wanted.map((a) => {
    const mine = replies.get(a.id)!.sort((x, y) => (y.run!.startedAt ?? y.at) - (x.run!.startedAt ?? x.at))
    const open = mine.filter((m) => OPEN[m.run!.status]).slice(0, MAX_OPEN)
    const last = open.length ? [] : mine.filter((m) => !OPEN[m.run!.status]).sort((x, y) => (y.run!.endedAt ?? y.at) - (x.run!.endedAt ?? x.at)).slice(0, 1)
    return { agentId: a.id, name: a.name, handle: a.handle, items: [...open, ...last].map((m) => itemOf(m, input)) }
  })
}
