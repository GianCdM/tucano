// Builds the minimal, cache-friendly context sent to a live voice receptionist session.
// Kept strictly bounded by the provider's configured context preset so audio turns stay fast and cheap.
import { L, inLang, type Lang } from '../../shared/lang'
import type { Agent, Message } from '../../shared/types'
import type { RealtimeDispatchedRun, RealtimeTurn, VoiceAgentDetail } from '../../shared/realtime'
import type { AgentActivity } from '../agent-activity'

export interface BuildRealtimeContextInput {
  agents: readonly Agent[]
  messages: readonly Message[]
  language: Lang
  useTuca?: boolean
  vocabulary?: readonly string[]
  personName?: string
  personAbout?: string
  activePlace?: string
  // The agents are the members of the channel the call is in: said so, since only a named one answers there.
  inChannel?: boolean
  requireMention?: boolean
  // The requests sent by voice lately and how each stands now (voiceRequests).
  requests?: readonly VoiceRequest[]
  // What the agents of this place and of the open requests are on as the call starts (agentActivity).
  activity?: readonly AgentActivity[]
  // Says who wrote each message typed in this place and to whom (placeHistory). Unset: none shown.
  describe?: DescribeMessage
  now?: number
  recentTurns: number
  maxHistoryChars: number
  agentDetail: VoiceAgentDetail
}

export interface BuiltRealtimeContext {
  systemPrompt: string
  recentTurns: RealtimeTurn[]
}

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`
}

function formatAgents(agents: readonly Agent[], detail: VoiceAgentDetail): string {
  const active = agents.filter((a) => !a.archived && a.kind !== 'tuca')
  if (active.length === 0) return L('core.realtime.noAgentsAvailable')
  return active
    .map((a) => {
      const role = a.role?.trim() ? oneLine(a.role, detail === 'full' ? 160 : 80) : ''
      const base = role ? `- @${a.handle} (${a.name}): ${role}` : `- @${a.handle} (${a.name})`
      if (detail === 'full' && a.instructions?.trim()) {
        return `${base} — ${oneLine(a.instructions, 120)}`
      }
      return base
    })
    .join('\n')
}

export function selectRecentTurns(
  messages: readonly Message[],
  maxTurns: number,
  maxChars: number
): RealtimeTurn[] {
  if (maxTurns <= 0 || maxChars <= 0) return []
  // Only the lines of voice calls are turns: they are the only ones said to Eco. A message typed to an
  // agent, replayed as the person's turn, was taken as a request to Eco (it said it would fix a list of
  // bugs sent to an engineer), and an agent's reply, as Eco's own words. Those go in placeHistory.
  const chronological = [...messages]
    .filter((m) => !m.threadId && m.text.trim().length > 0 && isCallLine(m))
    .sort((a, b) => a.at - b.at)

  const picked: RealtimeTurn[] = []
  let chars = 0
  for (let i = chronological.length - 1; i >= 0 && picked.length < maxTurns; i--) {
    const m = chronological[i]!
    const text = m.text.trim()
    if (chars + text.length > maxChars) {
      if (picked.length === 0 && maxChars > 20) {
        picked.push({
          role: m.author.kind === 'person' ? 'user' : 'assistant',
          text: `${text.slice(0, maxChars - 1).trimEnd()}…`,
          at: m.at
        })
      }
      break
    }
    chars += text.length
    picked.push({
      role: m.author.kind === 'person' ? 'user' : 'assistant',
      text,
      at: m.at
    })
  }
  picked.reverse()
  return picked
}

const isCallLine = (m: Message): boolean => m.author.kind === 'voice' || (m.author.kind === 'person' && !!m.voiceSessionId)

// The speaker and recipient of a message in the conversation history.
export type DescribeMessage = (m: Message) => { from: string; to?: string }

// What was written in this place outside the calls, newest last, each line saying who wrote it and to
// whom: context, never a request to Eco.
export function placeHistory(
  messages: readonly Message[],
  describe: DescribeMessage,
  maxLines: number,
  maxChars: number,
  now: number
): string {
  if (maxLines <= 0 || maxChars <= 0) return ''
  const written = [...messages]
    .filter((m) => !m.threadId && m.text.trim().length > 0 && !isCallLine(m) && (m.author.kind === 'person' || m.author.kind === 'agent'))
    .sort((a, b) => a.at - b.at)
  const lines: string[] = []
  let chars = 0
  for (let i = written.length - 1; i >= 0 && lines.length < maxLines; i--) {
    const m = written[i]!
    const { from, to } = describe(m)
    const line = `- ${agoText(now - m.at)}, ${to ? `${from} → ${to}` : from}: ${oneLine(m.text, 300)}`
    if (chars + line.length > maxChars && lines.length) break
    chars += line.length
    lines.push(line)
  }
  if (!lines.length) return ''
  return [L('core.realtime.placeHistoryHeader'), ...lines.reverse()].join('\n')
}

export function buildRealtimeContext(input: BuildRealtimeContextInput): BuiltRealtimeContext {
  const systemPrompt = inLang(input.language, () => {
    const team = formatAgents(input.agents, input.agentDetail)
    const who = input.personName?.trim()
      ? L('core.realtime.talkingToPerson', { name: input.personName.trim() })
      : ''
    const about = input.personAbout?.trim()
      ? L('core.realtime.personAbout', { about: oneLine(input.personAbout, 160) })
      : ''
    const where = input.activePlace?.trim()
      ? L('core.realtime.activePlace', { place: oneLine(input.activePlace, 160) })
      : ''
    return [
      L(input.useTuca ? 'core.realtime.relayPrompt' : 'core.realtime.systemPromptBase'),
      L('core.realtime.handoffPriority'),
      L('core.realtime.tool.handoff.newThread'),
      [who, about].filter(Boolean).join(' '),
      where,
      !input.useTuca && input.requireMention ? L('core.realtime.requireMention') : '',
      input.vocabulary?.length ? L('core.realtime.vocabulary', { terms: input.vocabulary.join(', ') }) : '',
      input.useTuca ? '' : L(input.inChannel ? 'core.realtime.channelAgentsHeader' : 'core.realtime.teamHeader'),
      input.useTuca ? '' : team,
      !input.useTuca && input.describe ? placeHistory(input.messages, input.describe, input.recentTurns, Math.floor(input.maxHistoryChars / 2), input.now ?? Date.now()) : '',
      formatRequests(input.requests ?? [], input.now ?? Date.now()),
      input.personName?.trim() ? L('core.realtime.onCall', { name: input.personName.trim() }) : L('core.realtime.onCallSomeone'),
      formatActivity(input.activity ?? [], input.now ?? Date.now())
    ]
      .filter(Boolean)
      .join('\n\n')
  })

  const recentTurns = selectRecentTurns(input.messages, input.recentTurns, input.maxHistoryChars)
  return { systemPrompt, recentTurns }
}

export type VoiceRequestState = 'answered' | 'working' | 'needs_you' | 'failed' | 'not_started'

export interface VoiceRequest extends RealtimeDispatchedRun {
  at: number
  text: string
  state: VoiceRequestState
  reply?: string
}

// How a request stands now, from the reply its agent gave to it (in a channel's thread or right in the
// conversation, a run says which message it answers). A new call only had the spoken lines, where earlier
// ones said "still monitoring", and no thread replies: it kept saying answered requests were open.
export function requestState(
  request: Message,
  agentId: string | undefined,
  messages: readonly Message[]
): { state: VoiceRequestState; reply?: string } {
  const reply = messages.findLast((m) =>
    m.author.kind === 'agent' && (!agentId || m.author.id === agentId) &&
    ((m.run?.replyTo ?? m.run?.job) === request.id || (!request.voiceRelayBrief?.original && m.threadId === request.id))
  )
  if (!reply) return { state: 'not_started' }
  const status = reply.run?.status ?? 'done'
  if (status === 'working' || status === 'paused') return { state: 'working' }
  if (status === 'waiting_input' || status === 'waiting_approval') return { state: 'needs_you', reply: reply.text }
  if (status !== 'done') return { state: 'failed', reply: reply.run?.error || reply.text }
  if (request.voiceRelayFrom && !reply.run?.voiceFinal) return { state: 'working' }
  const text = request.voiceRelayFrom ? reply.run?.spoken || reply.text : reply.text
  return text.trim() ? { state: 'answered', reply: text } : { state: 'not_started' }
}

const agoText = (ms: number): string => {
  const min = Math.floor(ms / 60_000)
  if (min < 1) return L('core.realtime.request.justNow')
  if (min < 60) return L('core.realtime.request.minAgo', { n: min })
  return L('core.realtime.request.hoursAgo', { n: Math.floor(min / 60) })
}

function formatRequests(requests: readonly VoiceRequest[], now: number): string {
  if (!requests.length) return ''
  const lines = requests.map((r) => {
    const state =
      r.state === 'answered'
        ? L('core.realtime.request.answered', { reply: oneLine(r.reply ?? '', 220) })
        : r.state === 'needs_you'
          ? L('core.realtime.request.needsYou', { reply: oneLine(r.reply ?? '', 160) })
          : r.state === 'failed'
            ? L('core.realtime.request.failed', { reply: oneLine(r.reply ?? '', 160) })
            : L(r.state === 'working' ? 'core.realtime.request.working' : 'core.realtime.request.notStarted')
    return L('core.realtime.request.line', {
      ago: agoText(now - r.at),
      who: r.agentName || r.targetName,
      where: r.targetName,
      text: oneLine(r.text, 120),
      state
    })
  })
  return [L('core.realtime.requestsHeader'), ...lines].join('\n')
}

// What each agent is on as the call starts, newer than any line said before in the conversation: asked what
// one was doing, a call answered from what was said minutes earlier. The busy ones a line each, the rest by name.
function formatActivity(activity: readonly AgentActivity[], now: number): string {
  if (!activity.length) return ''
  const lines: string[] = []
  const free: string[] = []
  for (const a of activity) {
    const open = a.items.filter((i) => i.state === 'working' || i.state === 'waiting_you' || i.state === 'waiting_approval')
    if (!open.length) free.push(a.name)
    for (const i of open) {
      const request = i.request ? `"${oneLine(i.request, 100)}"` : L('core.realtime.activity.aRequest')
      const doing = L(i.state === 'working' ? 'core.realtime.activity.working' : i.state === 'waiting_you' ? 'core.realtime.activity.waitingYou' : 'core.realtime.activity.waitingApproval', { request })
      const step = i.step ? L('core.realtime.activity.step', { step: oneLine(i.step, 100) }) : ''
      lines.push(`${L('core.realtime.activity.line', { name: a.name, doing, where: i.place, ago: agoText(now - i.startedAt) })}${step}`)
    }
  }
  if (free.length) lines.push(L('core.realtime.activity.free', { names: free.join(', ') }))
  return [L('core.realtime.activityHeader'), ...lines].join('\n')
}
