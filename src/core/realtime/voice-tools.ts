// Independent voice tool execution for Curió, decoupled from src/core/mcp.ts.
// Calls core primitives directly (db, people, SearchGate, agentActivity, question/result helpers)
// and shapes compact, voice-ready JSON responses bounded for Live API sliding windows.
import { randomUUID } from 'node:crypto'
import { foldText } from '../../shared/fold-text'
import { L } from '../../shared/lang'
import { questionsOf, type Answer, type Decision } from '../../shared/questions'
import { REALTIME_CONVERSATION_NAME, type RealtimeToolResult } from '../../shared/realtime'
import { cardText } from '../../shared/result'
import type { Agent, Approval, Conversation, Inbox, Message, Person } from '../../shared/types'
import { agentActivity } from '../agent-activity'
import type { Db } from '../db'
import { snippetOf, type SearchGate } from '../message-search'
import type { People } from '../people'
import { mentioned } from '../context'

export const VOICE_TOOL_MAX_CHARS = 4_000
export const VOICE_LIST_LIMIT = 30
export const VOICE_STATE_LIST_LIMIT = 30
export const VOICE_STATE_PENDING_LIMIT = 10
export const VOICE_READ_DEFAULT = 8
export const VOICE_READ_MAX = 15
export const VOICE_READ_TEXT_MAX = 450
export const VOICE_THREAD_DEFAULT = 6
export const VOICE_THREAD_MAX = 12
export const VOICE_THREAD_TEXT_MAX = 800
export const VOICE_RESULT_CARD_MAX = 600
export const VOICE_MESSAGE_DEFAULT_CHARS = 1_500
export const VOICE_MESSAGE_MAX_CHARS = 2_500
export const VOICE_SEARCH_DEFAULT = 5
export const VOICE_SEARCH_MAX = 10
export const VOICE_SEARCH_WINDOW_DAYS = 90
export const VOICE_SEARCH_SNIPPET_MAX = 160
export const VOICE_APPROVAL_ARGS_MAX = 250

const THREAD_SHOWN = 2
const LATE_THREADS = 3
const PAGE_SCAN = 60
const SEARCH_SCAN = 200

export interface VoiceToolsDeps {
  db: Db
  people: People
  person: Person
  visibleAgents: readonly Agent[]
  dmFor: (agentId: string) => string
  searchGate: SearchGate
  answerDecision: (messageId: string, index: number, answer: Answer) => unknown
  submitDecisions: (messageId: string) => Promise<unknown>
  cancelQuestion: (messageId: string) => unknown
  sendMessage: (conversationId: string, text: string, messageId: string) => void
  relayToTuca: (args: Record<string, unknown>, resolveConv: (raw: string) => string | undefined) => RealtimeToolResult
  now?: () => number
}

const norm = (v: string): string => v.trim().toLowerCase().replace(/^[@#]/, '')

const clip = (text: string, max: number): string => {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`
}

const clampInt = (raw: unknown, fallback: number, min: number, max: number): number => {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.min(max, Math.max(min, Math.round(raw)))
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    return Math.min(max, Math.max(min, Number.parseInt(raw.trim(), 10)))
  }
  return fallback
}

// Removes Markdown noise and long URLs that Live audio models try to spell aloud, while keeping words intact.
export function cleanTextForVoice(text: string): string {
  return text
    .replace(/```[\w-]*\n?/g, ' ')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1')
    .replace(/https?:\/\/\S{40,}/g, '[link]')
    .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/gm, ' ')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/(\*\*|__|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const agoLabel = (ms: number): string => {
  const min = Math.max(0, Math.floor(ms / 60_000))
  if (min < 1) return L('core.realtime.request.justNow')
  if (min < 60) return L('core.realtime.request.minAgo', { n: min })
  const hours = Math.floor(min / 60)
  if (hours < 48) return L('core.realtime.request.hoursAgo', { n: hours })
  return L('core.realtime.request.daysAgo', { n: Math.floor(hours / 24) })
}

const parseBeforeCursor = (raw: unknown): number | undefined => {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.floor(raw)
  if (typeof raw !== 'string') return undefined
  const s = raw.trim().replace(/^t:/, '')
  if (!/^\d+$/.test(s)) return undefined
  const n = Number(s)
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined
}

const serializeSize = (value: unknown): number => JSON.stringify(value).length

const compactApprovalArgs = (args: Record<string, unknown>): string => {
  try {
    return clip(JSON.stringify(args), VOICE_APPROVAL_ARGS_MAX)
  } catch {
    return '{}'
  }
}

export async function runVoiceTool(
  input: { conversationId: string; name: string; args: Record<string, unknown>; useTuca: boolean },
  deps: VoiceToolsDeps
): Promise<RealtimeToolResult> {
  const { db, people, person, visibleAgents } = deps
  const { conversationId, name, args, useTuca } = input
  const now = deps.now?.() ?? Date.now()
  const visibleConvs = db
    .conversations(person.id)
    .filter((c) => !c.archived && !people.conversationError(person, c.id))
  const activeAgentById = new Map(visibleAgents.map((a) => [a.id, a]))

  const placeLabel = (c: Conversation | undefined): string => {
    if (!c) return ''
    if (c.kind === 'channel') return `#${c.name}`
    const a = activeAgentById.get(c.name) ?? db.agent(c.name)
    return a ? a.name : c.label || c.name
  }

  const placeById = (id: string): string => placeLabel(db.conversation(id, person.id))

  const authorOf = (m: Message): string => {
    if (m.author.kind === 'person') return db.person(m.author.id)?.name ?? L('core.realtime.turnPerson')
    if (m.author.kind === 'agent') {
      if (people.agentHidden(person, m.author.id)) return 'Agent'
      return activeAgentById.get(m.author.id)?.name ?? db.agent(m.author.id)?.name ?? 'Agent'
    }
    if (m.author.kind === 'routine') return m.routine?.name || db.routine(m.author.id)?.name || L('core.messageSearch.routine')
    if (m.author.kind === 'voice') return L('core.realtime.voiceName')
    return 'Tucano'
  }

  const resolveTarget = (
    raw: string,
    allowCreateDm = true
  ): { conversationId: string; targetName: string; agentId?: string } | null => {
    const trimmed = raw.trim()
    const q = norm(trimmed)
    if (!q) return null
    if (q === REALTIME_CONVERSATION_NAME || trimmed === conversationId) {
      const current = db.conversation(conversationId, person.id)
      return { conversationId, targetName: placeLabel(current) || L('core.realtime.conversationTitle') }
    }
    const byId = visibleConvs.find((c) => c.id === trimmed)
    if (byId) {
      const dmAgent = byId.kind === 'dm' ? activeAgentById.get(byId.name) : undefined
      return {
        conversationId: byId.id,
        targetName: placeLabel(byId),
        ...(dmAgent ? { agentId: dmAgent.id } : {})
      }
    }
    const byChan = visibleConvs.find((c) => c.kind === 'channel' && norm(c.name) === q)
    if (byChan) return { conversationId: byChan.id, targetName: `#${byChan.name}` }
    const byAgent = visibleAgents.find((a) => a.id === trimmed || norm(a.handle) === q || norm(a.name) === q)
    if (byAgent) {
      const existingDm = visibleConvs.find((c) => c.kind === 'dm' && c.name === byAgent.id)
      if (!existingDm && !allowCreateDm) return null
      const dmId = existingDm?.id ?? deps.dmFor(byAgent.id)
      return { conversationId: dmId, targetName: byAgent.name, agentId: byAgent.id }
    }
    return null
  }

  const formatDecisions = (decisions: readonly Decision[]) =>
    decisions.map((q, index) => ({
      index,
      question: clip(cleanTextForVoice(q.question), 200),
      kind: q.kind,
      ...(q.options?.length
        ? {
            options: q.options.map((o, i) => ({
              index: i,
              label: clip(o.label, 80),
              ...(o.recommended ? { recommended: true } : {})
            }))
          }
        : {})
    }))

  const formatApproval = (a: Approval) => ({
    id: a.id,
    agent: activeAgentById.get(a.agentId)?.name ?? db.agent(a.agentId)?.name ?? 'Agent',
    tool: `${a.connectorName} · ${a.tool}`,
    args: compactApprovalArgs(a.args),
    ...(a.why ? { why: clip(cleanTextForVoice(a.why), 120) } : {}),
    where: placeById(a.conversationId),
    high_risk: a.highRisk,
    ...(a.requestedBy ? { requested_by: db.person(a.requestedBy)?.name } : {}),
    approve_in_app: true as const
  })

  const inbox = (): Inbox => people.inbox(person, now)

  const formatMessage = (m: Message, textLimit: number, pendingApprovals: readonly Approval[], extra: Record<string, unknown> = {}) => {
    const clean = cleanTextForVoice(m.text)
    const truncated = clean.length > textLimit
    const questions = m.run?.status === 'waiting_input' ? questionsOf(m.run) : []
    const ap = m.run?.approvalId ? pendingApprovals.find((a) => a.id === m.run!.approvalId) : undefined
    return {
      id: m.id,
      author: authorOf(m),
      ago: agoLabel(now - m.at),
      ...(m.threadId ? { thread: m.threadId } : {}),
      text: truncated ? clip(clean, textLimit) : clean,
      ...(truncated ? { truncated: true, full_length: clean.length } : {}),
      ...(m.run?.result ? { result_card: clip(cleanTextForVoice(cardText(m.run.result)), VOICE_RESULT_CARD_MAX) } : {}),
      ...(m.run && m.run.status !== 'done' ? { status: m.run.status } : {}),
      ...(questions.length ? { questions: formatDecisions(questions) } : {}),
      ...(ap ? { approval: formatApproval(ap) } : {}),
      ...(m.run?.error ? { error: clip(cleanTextForVoice(m.run.error), 200) } : {}),
      ...extra
    }
  }

  // ---------- handoff tools (mode-specific) ----------
  if (name === 'relay_to_tuca') {
    if (!useTuca) return { ok: false, error: L('core.realtime.toolUnavailable') }
    return deps.relayToTuca(args, (raw) => resolveTarget(raw, false)?.conversationId)
  }

  if (name === 'send_message') {
    if (useTuca) return { ok: false, error: L('core.realtime.toolUnavailable') }
    const to = typeof args['to'] === 'string' ? args['to'] : ''
    let text = typeof args['text'] === 'string' ? args['text'].trim() : ''
    if (!text) return { ok: false, error: 'Message text is required.' }
    const target = resolveTarget(to, true)
    if (!target) return { ok: false, error: `Agent or channel not found: ${to}` }
    const targetConv = db.conversation(target.conversationId, person.id)
    if (db.conversationOwner(target.conversationId)?.archived) {
      return { ok: false, error: 'Target conversation is archived.' }
    }
    let called: Agent[] = target.agentId ? visibleAgents.filter((a) => a.id === target.agentId) : []
    if (!target.agentId && targetConv?.kind === 'channel') {
      const members = visibleAgents.filter((a) => targetConv.members.includes(a.id))
      const roster = members.map((a) => `${a.name} (@${a.handle})`).join(', ')
      if (!members.length) return { ok: false, error: `No message sent: ${target.targetName} has no agents to answer it.` }
      const asked = Array.isArray(args['agents']) ? args['agents'].filter((v): v is string => typeof v === 'string' && !!v.trim()) : []
      const unknown = asked.filter((raw) => !members.some((a) => a.id === raw.trim() || norm(a.handle) === norm(raw) || norm(a.name) === norm(raw)))
      if (unknown.length) {
        return { ok: false, error: `No message sent: ${unknown.join(', ')} is not in ${target.targetName}. Its agents: ${roster}.` }
      }
      called = members.filter((a) => asked.some((raw) => a.id === raw.trim() || norm(a.handle) === norm(raw) || norm(a.name) === norm(raw)))
      for (const a of mentioned(text, members)) if (!called.includes(a)) called.push(a)
      if (!called.length) {
        return {
          ok: false,
          error: `No message sent: in ${target.targetName} an agent answers only when named, and none was. Its agents: ${roster}. Use the one the person named; otherwise pick by subject or ask the person, then call send_message again with agents.`
        }
      }
      const missing = called.filter((a) => !mentioned(text, [a]).length)
      if (missing.length) text = `${missing.map((a) => `@${a.handle}`).join(' ')} ${text}`
    }
    const messageId = randomUUID()
    deps.sendMessage(target.conversationId, text, messageId)
    const dispatched = called.length
      ? called.map((a) => ({ messageId, conversationId: target.conversationId, targetName: target.targetName, agentId: a.id, agentName: a.name }))
      : [{ messageId, conversationId: target.conversationId, targetName: target.targetName }]
    return {
      ok: true,
      output: {
        status: 'dispatched',
        message_id: messageId,
        conversation_id: target.conversationId,
        target: target.targetName,
        ...(called.length ? { called: called.map((a) => a.name) } : {})
      },
      dispatched
    }
  }

  // ---------- list_conversations ----------
  if (name === 'list_conversations') {
    const filterRaw = typeof args['filter'] === 'string' ? args['filter'].trim().toLowerCase() : 'all'
    const filter = filterRaw === 'unread' || filterRaw === 'channels' || filterRaw === 'dms' ? filterRaw : 'all'
    const query = typeof args['query'] === 'string' ? foldText(args['query'].trim()) : ''

    const base = visibleConvs
      .filter((c) => !c.pair && c.name !== REALTIME_CONVERSATION_NAME && (c.kind === 'channel' || activeAgentById.has(c.name)))
      .map((c) => ({
        id: c.id,
        kind: c.kind,
        name: placeLabel(c),
        unread: c.unread ?? 0,
        lastAt: c.lastAt ?? 0
      }))
      .filter((c) => {
        if (filter === 'unread' && c.unread <= 0) return false
        if (filter === 'channels' && c.kind !== 'channel') return false
        if (filter === 'dms' && c.kind !== 'dm') return false
        if (query && !foldText(c.name).includes(query)) return false
        return true
      })
      .sort((a, b) => (b.unread > 0 ? 1 : 0) - (a.unread > 0 ? 1 : 0) || b.lastAt - a.lastAt || a.name.localeCompare(b.name))

    const shown: Array<{ id: string; kind: string; name: string; unread?: number }> = []
    for (const c of base.slice(0, VOICE_LIST_LIMIT)) {
      const entry = { id: c.id, kind: c.kind, name: c.name, ...(c.unread ? { unread: c.unread } : {}) }
      const candidate = { conversations: [...shown, entry], total: base.length }
      if (shown.length > 0 && serializeSize(candidate) > 1_500) break
      shown.push(entry)
    }
    return {
      ok: true,
      output: {
        conversations: shown,
        total: base.length,
        ...(shown.length < base.length ? { truncated: true } : {})
      }
    }
  }

  // ---------- get_state ----------
  if (name === 'get_state') {
    const scopeRaw = typeof args['scope'] === 'string' ? args['scope'].trim().toLowerCase() : 'pending'
    const scope = scopeRaw === 'team' || scopeRaw === 'all' ? scopeRaw : 'pending'
    const { questions, approvals } = inbox()
    const visibleChannels = visibleConvs.filter((c) => c.kind === 'channel' && c.name !== REALTIME_CONVERSATION_NAME)

    const out: Record<string, unknown> = {
      counts: {
        agents: visibleAgents.length,
        channels: visibleChannels.length,
        pending_questions: questions.length,
        pending_approvals: approvals.length
      }
    }

    if (scope === 'pending' || scope === 'all') {
      const pendingQuestions = questions.slice(0, VOICE_STATE_PENDING_LIMIT).map((q) => {
        const msg = db.message(q.id)
        const decisions = q.decisions?.length ? q.decisions : questionsOf(msg?.run)
        return {
          message_id: q.id,
          agent: activeAgentById.get(q.agentId)?.name ?? db.agent(q.agentId)?.name ?? 'Agent',
          where: q.conversationId ? placeById(q.conversationId) : '',
          ago: agoLabel(now - q.createdAt),
          questions: decisions.length ? formatDecisions(decisions) : [{ index: 0, question: clip(cleanTextForVoice(q.text), 200), kind: 'text' }],
          ...(msg?.run?.answers?.length ? { answers: msg.run.answers } : {})
        }
      })
      const pendingApprovals = approvals.slice(0, VOICE_STATE_PENDING_LIMIT).map(formatApproval)
      out['pending_questions'] = pendingQuestions
      out['pending_approvals'] = pendingApprovals
    }

    if (scope === 'team' || scope === 'all') {
      out['agents'] = visibleAgents.slice(0, VOICE_STATE_LIST_LIMIT).map((a) => ({
        id: a.id,
        name: a.name,
        handle: `@${a.handle}`,
        role: a.role?.trim() ? clip(cleanTextForVoice(a.role), 80) : ''
      }))
      out['channels'] = visibleChannels.slice(0, VOICE_STATE_LIST_LIMIT).map((c) => ({
        id: c.id,
        name: `#${c.name}`,
        ...(c.topic?.trim() ? { topic: clip(cleanTextForVoice(c.topic), 80) } : {}),
        members: c.members.flatMap((id) => {
          const a = activeAgentById.get(id)
          return a ? [a.name] : []
        })
      }))
    }

    // Ensure hard cap under VOICE_TOOL_MAX_CHARS even on very large teams.
    const capArray = (key: string): void => {
      const arr = out[key]
      if (!Array.isArray(arr)) return
      while (arr.length > 1 && serializeSize(out) > VOICE_TOOL_MAX_CHARS) {
        arr.pop()
        out['truncated'] = true
      }
    }
    capArray('channels')
    capArray('agents')
    capArray('pending_approvals')
    capArray('pending_questions')
    return { ok: true, output: out }
  }

  // ---------- read_conversation ----------
  if (name === 'read_conversation') {
    const rawConv = typeof args['conversation'] === 'string' && args['conversation'].trim() ? args['conversation'].trim() : conversationId
    const target = resolveTarget(rawConv, true)
    if (!target) return { ok: false, error: `Conversation not found: ${rawConv}` }
    const convErr = people.conversationError(person, target.conversationId)
    if (convErr) return { ok: false, error: convErr }

    const kept = (m: Message): boolean => !m.id.startsWith('heritage:') && !m.voiceSessionId
    const pendingApprovals = inbox().approvals
    const threadId = typeof args['thread'] === 'string' && args['thread'].trim() ? args['thread'].trim() : undefined
    const beforeTs = parseBeforeCursor(args['before'])

    if (threadId) {
      const limit = clampInt(args['limit'], VOICE_THREAD_DEFAULT, 1, VOICE_THREAD_MAX)
      const root = db.message(threadId)
      if (!root || root.conversationId !== target.conversationId || root.threadId) {
        return { ok: false, error: `No thread ${threadId} in ${target.targetName}.` }
      }
      const allThread = people.pageFor(person, [root, ...db.recentMessages(target.conversationId, 100_000, threadId)]).filter(kept)
      const shownRoot = allThread.find((m) => m.id === root.id)
      if (!shownRoot) return { ok: false, error: `No thread ${threadId} in ${target.targetName}.` }
      const replies = allThread.filter((m) => m.id !== root.id && (beforeTs === undefined || m.at < beforeTs))
      const slice = replies.slice(Math.max(0, replies.length - Math.max(0, limit - 1)))
      const formatted = [shownRoot, ...slice].map((m) => formatMessage(m, VOICE_THREAD_TEXT_MAX, pendingApprovals))
      let olderBefore = replies.length > slice.length && slice[0] ? `t:${slice[0].at}` : undefined

      while (formatted.length > 2 && serializeSize({ conversation: target.targetName, conversation_id: target.conversationId, thread: threadId, messages: formatted, ...(olderBefore ? { older_before: olderBefore } : {}) }) > VOICE_TOOL_MAX_CHARS) {
        // Keep root (index 0) and drop oldest reply (index 1).
        const dropped = slice.shift()
        formatted.splice(1, 1)
        if (slice[0]) olderBefore = `t:${slice[0].at}`
        else if (dropped) olderBefore = `t:${dropped.at}`
      }
      return {
        ok: true,
        output: {
          conversation: target.targetName,
          conversation_id: target.conversationId,
          thread: threadId,
          messages: formatted,
          ...(olderBefore ? { older_before: olderBefore } : {})
        }
      }
    }

    const limit = clampInt(args['limit'], VOICE_READ_DEFAULT, 1, VOICE_READ_MAX)
    const rawPage = db.messagesBefore(target.conversationId, beforeTs ?? now + 1, PAGE_SCAN)
    const page = people.pageFor(person, rawPage.messages).filter(kept)
    const units = page.filter((m) => !m.threadId).map((root) => ({ root, replies: [] as Message[], late: false }))
    const byRoot = new Map(units.map((u) => [u.root.id, u]))
    for (const m of page) if (m.threadId) byRoot.get(m.threadId)?.replies.push(m)

    if (beforeTs === undefined && units.length) {
      const late = [...new Set(db.messagesAfter(target.conversationId, units[0]!.root.at).flatMap((m) => (m.threadId && !byRoot.has(m.threadId) ? [m.threadId] : [])))].slice(-LATE_THREADS)
      for (const rootId of late) {
        const root = db.message(rootId)
        if (!root || root.conversationId !== target.conversationId || root.threadId) continue
        const threadMsgs = people.pageFor(person, [root, ...db.recentMessages(target.conversationId, 100_000, rootId)]).filter(kept)
        const visibleRoot = threadMsgs.find((m) => m.id === root.id)
        if (visibleRoot) units.push({ root: visibleRoot, replies: threadMsgs.filter((m) => m.id !== root.id), late: true })
      }
    }

    const saidAt = (m: Message): number => m.run?.endedAt ?? m.at
    const lastAt = (u: (typeof units)[number]): number => Math.max(saidAt(u.root), ...u.replies.map(saidAt))
    const picked: { unit: (typeof units)[number]; shown: Message[] }[] = []
    let room = limit
    for (const unit of [...units].sort((x, y) => lastAt(y) - lastAt(x))) {
      const want = Math.min(THREAD_SHOWN, unit.replies.length)
      if (room < 1 || (picked.length && 1 + want > room)) break
      const take = Math.min(want, room - 1)
      picked.push({ unit, shown: take ? unit.replies.slice(unit.replies.length - take) : [] })
      room -= 1 + take
    }
    picked.reverse()

    const renderPicked = (items: typeof picked) =>
      items.flatMap(({ unit, shown }) => [
        formatMessage(unit.root, VOICE_READ_TEXT_MAX, pendingApprovals, unit.replies.length > shown.length ? { thread_replies: unit.replies.length } : {}),
        ...shown.map((m) => formatMessage(m, VOICE_READ_TEXT_MAX, pendingApprovals))
      ])

    const calcOlder = (items: typeof picked): string | undefined => {
      const left = units.filter((u) => !u.late && !items.some((p) => p.unit === u))
      const shownRoots = items.filter((p) => !p.unit.late).map((p) => p.unit.root.at)
      const ts = left.length ? Math.max(...left.map((u) => u.root.at)) + 1 : shownRoots.length && rawPage.since > 0 ? Math.min(...shownRoots) : undefined
      return ts !== undefined ? `t:${ts}` : undefined
    }

    let messages = renderPicked(picked)
    let olderBefore = calcOlder(picked)
    while (picked.length > 1 && serializeSize({ conversation: target.targetName, conversation_id: target.conversationId, messages, ...(olderBefore ? { older_before: olderBefore } : {}) }) > VOICE_TOOL_MAX_CHARS) {
      picked.shift()
      messages = renderPicked(picked)
      olderBefore = calcOlder(picked)
    }

    return {
      ok: true,
      output: {
        conversation: target.targetName,
        conversation_id: target.conversationId,
        messages,
        ...(olderBefore ? { older_before: olderBefore } : {})
      }
    }
  }

  // ---------- read_message ----------
  if (name === 'read_message') {
    const messageId = typeof args['message_id'] === 'string' ? args['message_id'].trim() : ''
    if (!messageId) return { ok: false, error: 'message_id is required.' }
    const msg = db.message(messageId)
    if (!msg || msg.id.startsWith('heritage:')) return { ok: false, error: `Message not found: ${messageId}` }
    const convErr = people.conversationError(person, msg.conversationId)
    if (convErr) return { ok: false, error: convErr }
    const visible = people.pageFor(person, [msg]).find((m) => m.id === msg.id)
    if (!visible) return { ok: false, error: `Message not found: ${messageId}` }

    const offset = clampInt(args['offset'], 0, 0, 1_000_000)
    const maxChars = clampInt(args['max_chars'], VOICE_MESSAGE_DEFAULT_CHARS, 200, VOICE_MESSAGE_MAX_CHARS)
    const fullText = visible.text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
    const slice = fullText.slice(offset, offset + maxChars)
    const nextOffset = offset + slice.length
    const hasMore = nextOffset < fullText.length
    const questions = visible.run?.status === 'waiting_input' ? questionsOf(visible.run) : []
    const ap = visible.run?.approvalId ? inbox().approvals.find((a) => a.id === visible.run!.approvalId) : undefined

    return {
      ok: true,
      output: {
        id: visible.id,
        conversation: placeById(visible.conversationId),
        conversation_id: visible.conversationId,
        ...(visible.threadId ? { thread: visible.threadId } : {}),
        author: authorOf(visible),
        ago: agoLabel(now - visible.at),
        offset,
        text: slice,
        full_length: fullText.length,
        has_more: hasMore,
        ...(hasMore ? { next_offset: nextOffset } : {}),
        ...(visible.run?.result ? { result_card: clip(cleanTextForVoice(cardText(visible.run.result)), VOICE_RESULT_CARD_MAX) } : {}),
        ...(visible.run && visible.run.status !== 'done' ? { status: visible.run.status } : {}),
        ...(questions.length ? { questions: formatDecisions(questions) } : {}),
        ...(ap ? { approval: formatApproval(ap) } : {}),
        ...(visible.run?.error ? { error: clip(cleanTextForVoice(visible.run.error), 200) } : {})
      }
    }
  }

  // ---------- search_messages ----------
  if (name === 'search_messages') {
    const query = typeof args['query'] === 'string' ? args['query'].trim().slice(0, 200) : ''
    if (query.length < 2) return { ok: false, error: 'Search query must have at least 2 characters.' }
    const limit = clampInt(args['limit'], VOICE_SEARCH_DEFAULT, 1, VOICE_SEARCH_MAX)

    let convIds: string[]
    const rawConv = typeof args['conversation'] === 'string' ? args['conversation'].trim() : ''
    if (rawConv) {
      const target = resolveTarget(rawConv, false)
      if (!target) return { ok: false, error: `Conversation not found: ${rawConv}` }
      convIds = [target.conversationId]
    } else {
      convIds = visibleConvs.map((c) => c.id)
    }

    let found: Message[]
    try {
      found = deps.searchGate.run(person.id, () =>
        db.searchMessages(query, convIds, SEARCH_SCAN, now - VOICE_SEARCH_WINDOW_DAYS * 86_400_000)
      )
    } catch (err) {
      if (err instanceof Error && err.message === 'busy') {
        return { ok: false, error: L('core.realtime.searchBusy') }
      }
      throw err
    }

    const groups = new Map<string, Message[]>()
    for (const m of found) {
      if (m.voiceSessionId || m.id.startsWith('heritage:')) continue
      groups.set(m.conversationId, [...(groups.get(m.conversationId) ?? []), m])
    }
    const visible = [...groups.values()]
      .flatMap((list) => people.pageFor(person, list).filter((m) => !m.id.startsWith('heritage:') && !m.voiceSessionId))
      .sort((a, b) => b.at - a.at)

    const hits: Array<Record<string, unknown>> = []
    for (const m of visible.slice(0, limit)) {
      const clean = cleanTextForVoice(m.text)
      const snippet = clip(snippetOf(clean, query, 55, 100), VOICE_SEARCH_SNIPPET_MAX)
      const hit = {
        message_id: m.id,
        ...(m.threadId ? { thread_id: m.threadId } : {}),
        conversation: placeById(m.conversationId),
        conversation_id: m.conversationId,
        author: authorOf(m),
        ago: agoLabel(now - m.at),
        snippet
      }
      if (hits.length > 0 && serializeSize({ query, hits: [...hits, hit], total_shown: hits.length + 1 }) > 2_500) break
      hits.push(hit)
    }
    return {
      ok: true,
      output: {
        query,
        hits,
        total_shown: hits.length
      }
    }
  }

  // ---------- answer_question ----------
  if (name === 'answer_question') {
    const open = inbox().questions.filter((q) => {
      const full = db.question(q.id)
      return q.confirm !== 'pending' && !!q.conversationId && !people.conversationError(person, q.conversationId) && (!full || people.canAnswer(person, full, now))
    })
    let messageId = typeof args['message_id'] === 'string' ? args['message_id'].trim() : ''
    if (!messageId) {
      if (open.length === 0) return { ok: false, error: 'There is no pending question to answer.' }
      if (open.length > 1) {
        const list = open.slice(0, 5).map((q) => `${q.id} (${q.conversationId ? placeById(q.conversationId) : ''}: ${clip(cleanTextForVoice(q.text), 50)})`).join('; ')
        return { ok: false, error: `Multiple pending questions found; pass message_id: ${list}` }
      }
      messageId = open[0]!.id
    }

    const qRecord = db.question(messageId)
    if (qRecord && !people.canAnswer(person, qRecord, now)) {
      return { ok: false, error: 'You cannot answer this question right now.' }
    }
    const asked = db.message(messageId)
    if (!asked) return { ok: false, error: 'No pending question with that message_id.' }
    const convErr = people.conversationError(person, asked.conversationId)
    if (convErr) return { ok: false, error: convErr }

    if (args['skip'] === true) {
      deps.cancelQuestion(messageId)
      return { ok: true, output: { message_id: messageId, skipped: true } }
    }

    const questions = questionsOf(asked.run)
    if (asked.author.kind !== 'agent' || asked.run?.status !== 'waiting_input' || !questions.length) {
      return { ok: false, error: 'No pending question with that message_id.' }
    }

    const resolveOptionIndex = (q: Decision, raw: string): { index?: number; invalidNumeric?: boolean } => {
      const options = q.options ?? []
      const trimmed = raw.trim()
      if (/^\d+$/.test(trimmed)) {
        const idx = Number.parseInt(trimmed, 10)
        return idx >= 0 && idx < options.length ? { index: idx } : { invalidNumeric: true }
      }
      const folded = foldText(trimmed)
      const exact = options.findIndex((o) => foldText(o.label) === folded)
      if (exact >= 0) return { index: exact }
      const partial = options.flatMap((o, i) => (foldText(o.label).includes(folded) ? [i] : []))
      if (partial.length === 1) return { index: partial[0] }
      return {}
    }

    const choiceStr = typeof args['choice'] === 'string' ? args['choice'].trim() : ''
    const choicesArr = Array.isArray(args['choices'])
      ? args['choices'].filter((v): v is string => typeof v === 'string' && !!v.trim()).map((v) => v.trim())
      : []
    const freeText = typeof args['text'] === 'string' ? args['text'].trim() : ''

    const normalized: Answer[] = []
    if (questions.length === 1) {
      const q = questions[0]!
      if (q.kind === 'text') {
        const answerText = freeText || choiceStr || choicesArr[0] || ''
        if (!answerText) return { ok: false, error: 'Provide text to answer this free-text question.' }
        normalized.push({ text: answerText })
      } else if (q.kind === 'single') {
        const rawChoice = choiceStr || (choicesArr.length === 1 ? choicesArr[0]! : '')
        if (!rawChoice && !freeText) return { ok: false, error: 'Provide choice (option number or label) or text.' }
        if (rawChoice) {
          const hit = resolveOptionIndex(q, rawChoice)
          if (hit.invalidNumeric) {
            const labels = (q.options ?? []).map((o, i) => `${i}: ${o.label}`).join(', ')
            return { ok: false, error: `Invalid option "${rawChoice}". Valid options: ${labels}.` }
          }
          if (hit.index !== undefined) {
            normalized.push({ chosen: [hit.index], ...(freeText ? { other: freeText } : {}) })
          } else {
            normalized.push({ other: freeText ? `${rawChoice} — ${freeText}` : rawChoice })
          }
        } else {
          normalized.push({ other: freeText })
        }
      } else {
        // multiple choice
        const rawChoices = choicesArr.length ? choicesArr : choiceStr ? [choiceStr] : []
        const chosen: number[] = []
        const others: string[] = []
        for (const item of rawChoices) {
          const hit = resolveOptionIndex(q, item)
          if (hit.invalidNumeric) {
            const labels = (q.options ?? []).map((o, i) => `${i}: ${o.label}`).join(', ')
            return { ok: false, error: `Invalid option "${item}". Valid options: ${labels}.` }
          }
          if (hit.index !== undefined) {
            if (!chosen.includes(hit.index)) chosen.push(hit.index)
          } else {
            others.push(item)
          }
        }
        if (freeText) others.push(freeText)
        if (!chosen.length && !others.length) return { ok: false, error: 'Provide choices or text to answer.' }
        normalized.push({ ...(chosen.length ? { chosen } : {}), ...(others.length ? { other: others.join('; ') } : {}) })
      }
    } else {
      if (choicesArr.length !== questions.length) {
        return { ok: false, error: `This card has ${questions.length} questions: pass one answer per question in choices.` }
      }
      for (const [i, q] of questions.entries()) {
        const val = choicesArr[i]!
        if (q.kind === 'text') {
          normalized.push({ text: val })
        } else if (q.kind === 'single') {
          const hit = resolveOptionIndex(q, val)
          if (hit.invalidNumeric) {
            const labels = (q.options ?? []).map((o, idx) => `${idx}: ${o.label}`).join(', ')
            return { ok: false, error: `Question ${i + 1}: invalid option "${val}". Valid options: ${labels}.` }
          }
          normalized.push(hit.index !== undefined ? { chosen: [hit.index] } : { other: val })
        } else {
          const parts = val.split(',').map((s) => s.trim()).filter(Boolean)
          const chosen: number[] = []
          const others: string[] = []
          for (const part of parts) {
            const hit = resolveOptionIndex(q, part)
            if (hit.invalidNumeric) {
              const labels = (q.options ?? []).map((o, idx) => `${idx}: ${o.label}`).join(', ')
              return { ok: false, error: `Question ${i + 1}: invalid option "${part}". Valid options: ${labels}.` }
            }
            if (hit.index !== undefined) {
              if (!chosen.includes(hit.index)) chosen.push(hit.index)
            } else {
              others.push(part)
            }
          }
          normalized.push({ ...(chosen.length ? { chosen } : {}), ...(others.length ? { other: others.join('; ') } : {}) })
        }
      }
    }

    for (const [index, answer] of normalized.entries()) deps.answerDecision(messageId, index, answer)
    await deps.submitDecisions(messageId)
    return { ok: true, output: { message_id: messageId, answered: true } }
  }

  // ---------- agent_activity ----------
  if (name === 'agent_activity') {
    const ref = typeof args['agent'] === 'string' ? args['agent'].trim() : ''
    const one = ref ? visibleAgents.find((a) => a.id === ref || norm(a.handle) === norm(ref) || norm(a.name) === norm(ref)) : undefined
    if (ref && !one) return { ok: false, error: `No agent ${ref} that this person can see.` }

    const raw = agentActivity(
      {
        agents: visibleAgents,
        messages: db.messages(),
        conversation: (id) => db.conversation(id, person.id),
        message: (id) => db.message(id),
        canSee: (id) => !people.conversationError(person, id)
      },
      one ? [one.id] : undefined
    )

    const formatItems = (items: (typeof raw)[number]['items'], maxItems: number) =>
      items.slice(0, maxItems).map((i) => ({
        state: i.state,
        ...(i.request ? { request: clip(cleanTextForVoice(i.request), 100) } : {}),
        where: i.inThread ? `${i.place} (thread)` : i.place,
        started: agoLabel(now - i.startedAt),
        ...(i.step ? { step: clip(cleanTextForVoice(i.step), 100) } : {}),
        ...(i.result ? { result: clip(cleanTextForVoice(i.result), 160) } : {}),
        ...(i.endedAt ? { ended: agoLabel(now - i.endedAt) } : {})
      }))

    if (one) {
      const a = raw[0]!
      const items = formatItems(a.items, 3)
      return {
        ok: true,
        output: {
          agent: `${a.name} (@${a.handle})`,
          activity: items,
          ...(items.length ? {} : { note: 'Nothing seen for this agent: say you do not know.' })
        }
      }
    }

    const busy = raw
      .filter((a) => a.items.some((i) => i.state !== 'idle' && i.state !== 'failed'))
      .map((a) => ({
        agent: `${a.name} (@${a.handle})`,
        activity: formatItems(
          a.items.filter((i) => i.state !== 'idle' && i.state !== 'failed'),
          2
        )
      }))
    const busySet = new Set(busy.map((b) => b.agent))
    const notWorking = raw.map((a) => `${a.name} (@${a.handle})`).filter((label) => !busySet.has(label))
    return {
      ok: true,
      output: {
        busy,
        not_working: notWorking
      }
    }
  }

  return { ok: false, error: `Unknown tool: ${name}` }
}
