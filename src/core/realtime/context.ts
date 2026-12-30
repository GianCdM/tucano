// Builds the minimal, cache-friendly context sent to a live voice receptionist session.
// Kept strictly bounded by the provider's configured context preset so audio turns stay fast and cheap.
import { L, inLang, type Lang } from '../../shared/lang'
import type { Agent, Message } from '../../shared/types'
import type { RealtimeTurn, VoiceAgentDetail } from '../../shared/realtime'

export interface BuildRealtimeContextInput {
  agents: readonly Agent[]
  messages: readonly Message[]
  language: Lang
  personName?: string
  personAbout?: string
  activePlace?: string
  // The agents are the members of the channel the call is in: said so, since only a named one answers there.
  inChannel?: boolean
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
  const chronological = [...messages]
    .filter(
      (m) =>
        !m.threadId &&
        m.text.trim().length > 0 &&
        (m.author.kind === 'person' || m.author.kind === 'agent' || m.author.kind === 'voice')
    )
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
      L('core.realtime.systemPromptBase'),
      [who, about].filter(Boolean).join(' '),
      where,
      L(input.inChannel ? 'core.realtime.channelAgentsHeader' : 'core.realtime.teamHeader'),
      team
    ]
      .filter(Boolean)
      .join('\n\n')
  })

  const recentTurns = selectRecentTurns(input.messages, input.recentTurns, input.maxHistoryChars)
  return { systemPrompt, recentTurns }
}
