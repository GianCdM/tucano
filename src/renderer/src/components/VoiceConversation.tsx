// Live voice conversation UI: reactive audio orb, real-time streaming transcript,
// transcript persistence, async agent tool dispatch, and composer toggle button.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { L, locale } from '../../../shared/lang'
import { DEFAULT_REALTIME_PROVIDER, type RealtimeDispatchedRun } from '../../../shared/realtime'
import { questionsOf } from '../../../shared/questions'
import type { Delegation, Message } from '../../../shared/types'
import { createRealtimeTransport, type RealtimeEvent, type RealtimeState, type RealtimeTransport } from '../realtime'
import { stateCue } from '../realtime/cue'
import { spanOf } from '../routine-runs'
import { getState, isMine, navigate, personName, realtimeCallTool, realtimeFinish, realtimeRecordTurn, realtimeStart, setTab, toast, useStore } from '../store'
import { workNow, workOf } from '../work'
import { callControls, callPhase, clearCall, publishCall, startCall, useCall, type CallPhase, type CallView } from '../voice-call'
import { canRecord } from '../voice'
import { Icon } from './ui'

const newVoiceSessionId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `vs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

export interface TranscriptItem {
  id: number
  role: 'user' | 'assistant'
  text: string
  final: boolean
}

// Gemini streams both sides and finalizes them together at turnComplete, so the person's final line
// arrives while Eco's live line is the last one shown. Update that side's still-open line wherever it
// sits instead of only looking at the last item, or every turn would show up twice.
export function mergeTranscript(
  prev: TranscriptItem[],
  ev: { role: TranscriptItem['role']; text: string; final: boolean },
  nextId: () => number
): TranscriptItem[] {
  for (let i = prev.length - 1; i >= 0; i--) {
    const item = prev[i]!
    if (item.role !== ev.role) continue
    if (item.final) break
    return [...prev.slice(0, i), { ...item, text: ev.text, final: ev.final }, ...prev.slice(i + 1)]
  }
  return [...prev, { id: nextId(), role: ev.role, text: ev.text, final: ev.final }]
}

export interface PendingAgentRun extends RealtimeDispatchedRun {
  dispatchedAt: number
  resumedAt?: number
  delegatedTo?: string
  told?: 'not_started' | 'slow' // the one heads-up already given while waiting
}

// How long a called agent may take to start before Eco says nobody picked the request up, and how long
// it may work before Eco says once that it's still on it. Without them a request no one took waited forever.
export const AGENT_START_MS = 20_000
export const AGENT_SLOW_MS = 120_000

// What Eco is told about a request still waiting, if anything is due now.
export function waitingNote(p: PendingAgentRun, started: boolean, now: number): { told: 'not_started' | 'slow'; note: string } | null {
  const waited = now - p.dispatchedAt
  const who = p.agentName || p.targetName
  if (!started && !p.told && waited >= AGENT_START_MS) {
    return { told: 'not_started', note: `[Agent update] ${who} has not picked up the request in ${p.targetName} yet. Tell the user right away that no one is working on it so far; do not say you are monitoring it.` }
  }
  if (started && p.told !== 'slow' && waited >= AGENT_SLOW_MS) {
    return { told: 'slow', note: `[Agent update] ${who} is still working on the request in ${p.targetName}. Briefly tell the user it is taking a while and that you will tell them when it is done; if they ask what it is doing, check with agent_activity.` }
  }
  return null
}

// Before a handoff, give the agent time to start and let Eco give the 2-minute heads-up.
// A confirmed relay uses the normal silence limit, while its final reply can still arrive in the call.
export const VOICE_REQUEST_IDLE_MS = 180_000
export const idleLimitMs = (baseMs: number, open: boolean): number => (open ? Math.max(baseMs, VOICE_REQUEST_IDLE_MS) : baseMs)

// Where the work a request set off stands (src/shared/work-view.ts, as its card shows it), or nothing
// while no reply of it is here.
export type WorkState = 'working' | 'waiting' | 'done' | 'stopped' | 'failed'
const OVER: readonly (WorkState | undefined)[] = ['done', 'stopped', 'failed']

// One look at the requests a call waits on: what Eco is told now, and which are still waited on. Agents
// answer a channel request in its thread, a DM one right below it; both are in the conversation's messages.
// `notified` keeps the replies already told, so one is said once.
// A request is over when the work it set off is (its job: src/core/jobs.ts), never on how a reply reads: a
// reply that ended while a colleague's part or a command it left running goes on is said as progress, and
// the request is still waited on. `work` says where a job stands; a reply that names no job is the
// request's answer when it ends (as before jobs).
export function checkPending(
  pending: readonly PendingAgentRun[],
  messages: Readonly<Record<string, readonly Message[] | undefined>>,
  agentName: (id: string) => string | undefined,
  now: number,
  notified: Set<string>,
  work: (job: string) => WorkState | undefined = () => undefined,
  delegations: readonly Delegation[] = []
): { remaining: PendingAgentRun[]; notes: string[]; changed: boolean } {
  const remaining: PendingAgentRun[] = []
  const notes: string[] = []
  let changed = false
  for (const p of pending) {
    const theirs = (messages[p.conversationId] ?? []).filter(
      (m) => m.author.kind === 'agent' && (!p.agentId || m.author.id === p.agentId) &&
        (p.relay ? m.run?.job === p.messageId : m.at >= p.dispatchedAt - 2000)
    )
    const ended = theirs.filter((m) => (m.run ? m.run.status !== 'working' : m.text.trim().length > 0))
    const job = theirs.find((m) => m.run?.job)?.run?.job
    const state = job ? work(job) : undefined
    // Work view can mark a delegation done before the Tuca has written its answer.
    const terminal = p.relay
      ? ended.findLast((m) => m.run?.voiceFinal)
      : ended.length > 0 && (job ? OVER.includes(state) : true) ? ended.at(-1) : undefined
    const fresh = ended.filter((m) => !notified.has(m.id))
    const nameOf = (m: Message): string => (m.author.kind === 'agent' && agentName(m.author.id)) || p.agentName || p.targetName
    if (terminal) {
      for (const m of ended) notified.add(m.id)
      changed = true
      notes.push(endNote(terminal, nameOf(terminal), p.targetName, p.relay))
      continue
    }
    let next = p
    if (p.relay && !p.delegatedTo) {
      const handed = delegations.filter((d) => d.from === p.agentId && d.originConversationId === p.conversationId &&
        d.originThreadId === p.messageId && !d.private && d.state !== 'cancelled')
      const names = [...new Set(handed.flatMap((d) => agentName(d.to) ?? []))]
      if (names.length) {
        const delegatedTo = new Intl.ListFormat(locale()).format(names)
        next = { ...next, delegatedTo }
        changed = true
        const resumedAt = p.resumedAt ?? 0
        if (handed.some((d) => d.createdAt >= resumedAt)) {
          const text = L('ui.voiceConversation.relayDelegated', { name: delegatedTo })
          notes.push(L('ui.voiceConversation.readAloud', { line: JSON.stringify({ text }) }))
        }
      }
    }
    for (const m of fresh) {
      notified.add(m.id)
      changed = true
      const st = m.run?.status
      if (st === 'waiting_approval' || st === 'waiting_input' || st === 'failed' || st === 'interrupted' || st === 'limit_reached') notes.push(endNote(m, nameOf(m), p.targetName, p.relay))
      else if (!p.relay && m.text.trim()) notes.push(`[Agent update] ${nameOf(m)} said on the way: ${trimForVoice(m.text, 260)}. The request is not finished yet: say only this much, and do not say it is done.`)
    }
    const due = next.delegatedTo ? null : waitingNote(next, theirs.length > 0, now)
    if (due) {
      changed = true
      notes.push(due.note)
      next = { ...next, told: due.told }
    }
    remaining.push(next)
  }
  return { remaining, notes, changed }
}

// The questions themselves, with their options: they are on the card, not in the reply's text, so the call
// relayed the text and said there was nothing to answer. The message id is what answer_question takes.
export function askedNote(reply: Message, who: string, relay?: true): string {
  const questions = questionsOf(reply.run)
  if (relay && reply.run?.askedTo && reply.run.askedTo !== reply.run.by) return L('ui.voiceConversation.questionForSomeoneElse')
  if (relay) return L('ui.voiceConversation.relayQuestion', {
    question: questions.map((q) => [q.question, ...(q.options?.map((o) => o.label) ?? [])].join(' — ')).join(' / ') || trimForVoice(reply.text, 260)
  })
  if (!questions.length) return `[Agent update] ${who} asked a question: ${trimForVoice(reply.text, 260)}. Briefly relay the question aloud so the user can answer.`
  const each = questions.map((q, i) => {
    const options = q.options?.length ? ` Options: ${q.options.map((o, n) => `${n}) ${o.label}${o.recommended ? ' (recommended)' : ''}`).join('; ')}.` : ' (free answer)'
    return `${questions.length > 1 ? `Question ${i + 1}: ` : ''}${trimForVoice(q.question, 200)}${options}`
  })
  return `[Agent update] ${who} asked (message ${reply.id}): ${each.join(' ')} Relay this aloud so the user can answer; to answer, say back what you will send and use answer_question once they confirm.`
}

function endNote(reply: Message, who: string, where: string, relay?: true): string {
  const status = reply.run?.status ?? 'done'
  if (status === 'waiting_approval') return `[Agent update] ${who} is waiting for user approval in the app UI. Briefly let the user know they need to approve it in Tucano.`
  if (status === 'waiting_input') return askedNote(reply, who, relay)
  if (status === 'failed' || status === 'interrupted' || status === 'limit_reached') return `[Agent update] ${who} ran into an error: ${trimForVoice(reply.run?.error || reply.text, 200)}. Briefly tell the user.`
  if (relay && reply.run?.spoken) return L('ui.voiceConversation.readAloud', { line: JSON.stringify({ text: reply.run.spoken }) })
  return `[Agent update] ${who} finished in ${where}: ${trimForVoice(reply.text)}. Summarize the answer briefly in voice; the full reply is in the chat.`
}

// What the agents on the call's requests are on now, told to Eco quietly as it changes (at most every
// ACTIVITY_EVERY_MS for each request), so a question about it is answered from now and not from what was
// said minutes ago. `lineOf` says it as the work's card does; nothing while there is nothing to say.
export const ACTIVITY_EVERY_MS = 30_000
export function activityNotes(
  pending: readonly PendingAgentRun[],
  lineOf: (p: PendingAgentRun) => string | undefined,
  told: Map<string, { line: string; at: number }>,
  now: number
): string[] {
  const notes: string[] = []
  for (const p of pending) {
    const line = lineOf(p)
    const key = `${p.messageId}:${p.agentId ?? ''}`
    const had = told.get(key)
    if (!line || had?.line === line || (had && now - had.at < ACTIVITY_EVERY_MS)) continue
    told.set(key, { line, at: now })
    notes.push(`[Activity now] ${trimForVoice(line, 200)}. This is what the agent is doing at this moment, for when the user asks; do not reply to this note.`)
  }
  return notes
}

const formatClock = (seconds: number): string => {
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${m}:${s < 10 ? '0' : ''}${s}`
}

const trimForVoice = (text: string, max = 380): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`
}

export interface RealtimeSession {
  state: RealtimeState
  reason?: string
  error: string
  muted: boolean
  typing: boolean
  levels: { input: number; output: number }
  items: TranscriptItem[]
  pendingRuns: PendingAgentRun[]
  elapsedSec: number
  sessionConvId?: string
  sessionId: string
  startSession: () => Promise<void>
  hangUp: (reason?: string) => void
  toggleMute: () => void
  setTyping: (on: boolean) => void
  sendText: (text: string) => void
}

// One live session with Eco: the transport, its transcript, the requests it waits on and the call's
// clock. The settings test (a window) and the call bar (VoiceCallHost) both run on it.
export function useRealtimeSession(conversationId: string | undefined): RealtimeSession {
  const agents = useStore((s) => s.agents)
  const messages = useStore((s) => s.messages)
  const delegations = useStore((s) => s.delegations)
  const sounds = useStore((s) => s.settings.sounds !== false)
  const soundsRef = useRef(sounds) // the same switch as the notification sounds
  soundsRef.current = sounds
  const joinedRef = useRef(false) // the line opened: its end gets the leave tone

  const [state, setState] = useState<RealtimeState>('connecting')
  const [reason, setReason] = useState<string | undefined>()
  const [error, setError] = useState('')
  const [muted, setMuted] = useState(false)
  const [typing, setTypingState] = useState(false)
  const [levels, setLevels] = useState({ input: 0, output: 0 })
  const [items, setItems] = useState<TranscriptItem[]>([])
  const [pendingRuns, setPendingRuns] = useState<PendingAgentRun[]>([])
  const [elapsedSec, setElapsedSec] = useState(0)
  const [sessionConvId, setSessionConvId] = useState<string | undefined>(conversationId)
  const [sessionId, setSessionId] = useState('')

  const transportRef = useRef<RealtimeTransport | null>(null)
  const activeConvIdRef = useRef<string | undefined>(undefined)
  const sessionIdRef = useRef<string>(newVoiceSessionId())
  const grantSessionRef = useRef<string | undefined>(undefined)
  const savedUserTurnRef = useRef<Promise<boolean>>(Promise.resolve(true))
  const recording = useRef(new Set<Promise<boolean>>())
  const persistTurn = useCallback((convId: string, role: 'user' | 'assistant', text: string): void => {
    const saved = realtimeRecordTurn(convId, role, text, sessionIdRef.current).then((line) => !!line, () => false)
    const writes = recording.current
    writes.add(saved)
    void saved.then(() => writes.delete(saved))
    if (role === 'user') savedUserTurnRef.current = saved
  }, [])
  const recordEnd = useCallback(() => {
    const convId = activeConvIdRef.current
    const sessionId = grantSessionRef.current
    activeConvIdRef.current = undefined
    grantSessionRef.current = undefined
    if (!convId || !sessionId) return
    // On the web, the last transcript POST can still be in flight when the transport closes.
    void Promise.all(recording.current).then(() => realtimeFinish(convId, sessionId)).catch(() => {})
  }, [])
  const pendingRunsRef = useRef<PendingAgentRun[]>([])
  const notifiedMsgsRef = useRef<Set<string>>(new Set())
  const activityToldRef = useRef(new Map<string, { line: string; at: number }>())
  const baseIdleMsRef = useRef(60_000)
  const endingByAssistantRef = useRef(false)
  const endTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const nextIdRef = useRef(1)
  const mutedRef = useRef(false)

  const clearEndTimer = useCallback(() => {
    if (endTimerRef.current) {
      clearTimeout(endTimerRef.current)
      endTimerRef.current = null
    }
  }, [])

  const finishByAssistant = useCallback(() => {
    clearEndTimer()
    endingByAssistantRef.current = false
    transportRef.current?.disconnect('ended')
  }, [clearEndTimer])

  const handleEvent = useCallback(
    (ev: RealtimeEvent) => {
      if (ev.type === 'state') {
        setState(ev.state)
        if (ev.reason) setReason(ev.reason)
        const cue = stateCue(ev.state, ev.reason, joinedRef.current)
        if (ev.state === 'listening') joinedRef.current = true
        if (ev.state === 'closed') joinedRef.current = false
        if (cue && soundsRef.current) transportRef.current?.cue(cue)
        if (ev.state === 'closed') {
          recordEnd()
          setLevels({ input: 0, output: 0 })
          endingByAssistantRef.current = false
          clearEndTimer()
        } else if (ev.state === 'listening' && endingByAssistantRef.current) {
          // Farewell audio finished playing; close the session cleanly so the mic stops.
          finishByAssistant()
        }
        return
      }
      if (ev.type === 'level') {
        setLevels({ input: ev.input, output: ev.output })
        return
      }
      if (ev.type === 'error') {
        setError(ev.message)
        return
      }
      if (ev.type === 'transcript') {
        const clean = ev.text.trim()
        if (!clean) return
        setItems((prev) => mergeTranscript(prev, { role: ev.role, text: clean, final: ev.final }, () => nextIdRef.current++))
        if (ev.final && activeConvIdRef.current) {
          persistTurn(activeConvIdRef.current, ev.role, clean)
        }
        return
      }
      if (ev.type === 'tool_call') {
        if (ev.name === 'end_conversation') {
          transportRef.current?.sendToolResult(ev.callId, { ok: true, ending: true })
          endingByAssistantRef.current = true
          clearEndTimer()
          endTimerRef.current = setTimeout(() => {
            if (endingByAssistantRef.current) finishByAssistant()
          }, 2800)
          return
        }
        const convId = activeConvIdRef.current
        if (!convId) {
          transportRef.current?.sendToolResult(ev.callId, { error: 'No active conversation.' })
          return
        }
        const transport = transportRef.current
        const sessionId = grantSessionRef.current
        const dispatch = async () => {
          if (ev.name === 'relay_to_tuca' && !await savedUserTurnRef.current) {
            throw new Error(L('ui.voiceConversation.noRelayTranscript'))
          }
          if (transport !== transportRef.current || activeConvIdRef.current !== convId) return undefined
          return realtimeCallTool(convId, ev.name, ev.args, sessionId)
        }
        void dispatch()
          .then((res) => {
            if (!res || transport !== transportRef.current) return
            if (res.dispatched?.length) {
              const at = Date.now()
              pendingRunsRef.current = [...pendingRunsRef.current, ...res.dispatched.map((d) => ({ ...d, dispatchedAt: at }))]
              setPendingRuns(pendingRunsRef.current)
            }
            transport?.sendToolResult(ev.callId, res.ok ? res.output : { error: res.error })
          })
          .catch((err) => {
            transport?.sendToolResult(ev.callId, {
              error: err instanceof Error ? err.message : String(err)
            })
          })
      }
    },
    [clearEndTimer, finishByAssistant, persistTurn, recordEnd]
  )

  const startSession = useCallback(async () => {
    const resumedAt = Date.now()
    clearEndTimer()
    endingByAssistantRef.current = false
    transportRef.current?.disconnect('restart')
    transportRef.current = null
    recordEnd()
    recording.current = new Set()
    sessionIdRef.current = newVoiceSessionId()
    const requested = sessionIdRef.current
    let started = requested
    savedUserTurnRef.current = Promise.resolve(true)
    setSessionId(requested)
    joinedRef.current = false
    pendingRunsRef.current = []
    notifiedMsgsRef.current.clear()
    activityToldRef.current.clear()
    setPendingRuns([])
    setError('')
    setReason(undefined)
    setMuted(false)
    mutedRef.current = false
    setTypingState(false)
    setElapsedSec(0)
    setState('connecting')
    try {
      const grant = await realtimeStart(conversationId)
      if (requested !== sessionIdRef.current) return
      grantSessionRef.current = grant.sessionId
      if (grant.sessionId) {
        started = sessionIdRef.current = grant.sessionId
        setSessionId(grant.sessionId)
      }
      baseIdleMsRef.current = grant.idleTimeoutSec * 1000
      // Requests an earlier call sent that are still open: waited on here too, so their end is told.
      pendingRunsRef.current = (grant.openRequests ?? []).map(({ at, ...run }) => ({ ...run, dispatchedAt: at, resumedAt }))
      setPendingRuns(pendingRunsRef.current)
      activeConvIdRef.current = grant.conversationId
      setSessionConvId(grant.conversationId)
      const transport = createRealtimeTransport(grant)
      transportRef.current = transport
      await transport.connect(grant, (event) => {
        if (transportRef.current === transport) handleEvent(event)
      })
    } catch (err) {
      if (sessionIdRef.current !== started) return
      recordEnd()
      setState('closed')
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [clearEndTimer, conversationId, handleEvent, recordEnd])

  useEffect(() => {
    void startSession()
    return () => {
      clearEndTimer()
      transportRef.current?.disconnect('unmount')
      transportRef.current = null
      sessionIdRef.current = ''
      recordEnd()
    }
  }, [clearEndTimer, startSession, recordEnd])

  // Call duration timer while connected.
  useEffect(() => {
    if (state === 'connecting' || state === 'closed') return
    const timer = setInterval(() => setElapsedSec((s) => s + 1), 1000)
    return () => clearInterval(timer)
  }, [state])

  // Watch store messages for async agent replies dispatched during this voice session.
  useEffect(() => {
    // Wait until Eco can speak again, so a handoff or final reply does not interrupt its audio.
    if (state !== 'listening' || !pendingRunsRef.current.length) return
    const s = getState()
    const nameOf = (id: string): string | undefined => agents.find((a) => a.id === id)?.name
    const step = checkPending(pendingRunsRef.current, messages, nameOf, Date.now(), notifiedMsgsRef.current, (job) => workOf(s, job)?.state, delegations)
    for (const note of step.notes) transportRef.current?.injectNote(note)
    if (step.changed) {
      pendingRunsRef.current = step.remaining
      setPendingRuns(step.remaining)
    }
    const lineOf = (p: PendingAgentRun): string | undefined => {
      const job = (messages[p.conversationId] ?? []).find((m) => m.author.kind === 'agent' && (!p.agentId || m.author.id === p.agentId) && (p.relay ? m.run?.job === p.messageId : m.at >= p.dispatchedAt - 2000) && m.run?.job)?.run?.job
      const w = job ? workOf(s, job) : undefined
      if (w?.state !== 'working') return undefined
      const who = (p.agentId && nameOf(p.agentId)) || p.agentName || p.targetName
      const line = workNow(s, w)
      return line.startsWith(who) ? line : `${who}: ${line}`
    }
    for (const note of activityNotes(pendingRunsRef.current, lineOf, activityToldRef.current, Date.now())) transportRef.current?.injectNote(note, { quiet: true })
  }, [agents, delegations, messages, state, elapsedSec, pendingRuns]) // elapsedSec: re-checks the waits every second

  const waiting = pendingRuns.some((p) => !p.delegatedTo)
  useEffect(() => {
    if (state === 'connecting' || state === 'closed') return
    transportRef.current?.setIdleTimeout(idleLimitMs(baseIdleMsRef.current, waiting))
  }, [state, waiting])

  const hangUp = useCallback(
    (why = 'user') => {
      clearEndTimer()
      endingByAssistantRef.current = false
      if (transportRef.current) transportRef.current.disconnect(why)
      else {
        sessionIdRef.current = ''
        setReason(why)
        setState('closed')
      }
    },
    [clearEndTimer]
  )

  const toggleMute = useCallback((): void => {
    const next = !mutedRef.current
    mutedRef.current = next
    setMuted(next)
    transportRef.current?.setMuted(next)
    // Only the person's own mute sounds; the pause while typing (setTyping) stays silent.
    if (soundsRef.current) transportRef.current?.cue(next ? 'leave' : 'join')
  }, [])

  // While the person types, the mic is paused so Eco doesn't answer the keyboard; it opens again as it was.
  const setTyping = useCallback((on: boolean): void => {
    setTypingState(on)
    transportRef.current?.setMuted(on || mutedRef.current)
  }, [])

  // A typed line goes to Eco as the person's turn and into the call's block like a spoken one.
  const sendText = useCallback((text: string): void => {
    const clean = text.trim()
    if (!clean || !transportRef.current) return
    if (activeConvIdRef.current) persistTurn(activeConvIdRef.current, 'user', clean)
    transportRef.current.injectNote(clean, { userInput: true })
    setItems((prev) => [...prev, { id: nextIdRef.current++, role: 'user', text: clean, final: true }])
  }, [persistTurn])

  return { state, reason, error, muted, typing, levels, items, pendingRuns, elapsedSec, sessionConvId, sessionId, startSession, hangUp, toggleMute, setTyping, sendText }
}

// Where a call talks, as the person reads it: the agent's name in a DM, #name in a channel.
function useContextLabel(conversationId: string | undefined): string {
  const conversations = useStore((s) => s.conversations)
  const agents = useStore((s) => s.agents)
  return useMemo(() => {
    if (!conversationId) return L('ui.voiceConversation.contextDedicated')
    const conv = conversations.find((c) => c.id === conversationId)
    if (!conv) return L('ui.voiceConversation.contextDedicated')
    if (conv.kind === 'dm') {
      const a = agents.find((x) => x.id === conv.name)
      return a ? a.name : conv.label || conv.name
    }
    return `#${conv.name}`
  }, [conversationId, conversations, agents])
}

export function VoiceConversationModal({
  conversationId,
  onClose
}: {
  conversationId?: string
  onClose: () => void
}): ReactNode {
  const session = useRealtimeSession(conversationId)
  const { state, reason, error, muted, levels, items, pendingRuns, elapsedSec, sessionConvId, startSession } = session
  const contextLabel = useContextLabel(conversationId)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [items])

  const { hangUp } = session
  const endCall = useCallback(() => {
    hangUp('user')
    onClose()
  }, [hangUp, onClose])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') endCall()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [endCall])

  const toggleMute = session.toggleMute

  const openChat = (): void => {
    const target = sessionConvId
    endCall()
    if (target) navigate({ kind: 'conversation', id: target })
  }
  const activeLevel = state === 'speaking' ? levels.output : muted ? 0 : levels.input
  const orbScale = state === 'closed' ? 1 : 1 + Math.min(0.32, activeLevel * 0.34)
  const orbRing = state === 'closed' ? 1 : 1.12 + Math.min(0.42, activeLevel * 0.45)
  const orbStyle = {
    '--orb-scale': orbScale.toFixed(3),
    '--orb-ring': orbRing.toFixed(3)
  } as CSSProperties

  const stateLabel =
    state === 'connecting'
      ? L('ui.voiceConversation.stateConnecting')
      : state === 'speaking'
        ? L('ui.voiceConversation.stateSpeaking')
        : state === 'listening'
          ? muted
            ? L('ui.voiceConversation.stateMuted')
            : L('ui.voiceConversation.stateListening')
          : reason === 'idle'
            ? L('ui.voiceConversation.closedBySilence')
            : reason === 'ended'
              ? L('ui.voiceConversation.endedByAssistant')
              : L('ui.voiceConversation.stateClosed')

  const hintText =
    state === 'listening' && !muted
      ? L('ui.voiceConversation.speakNormally')
      : state === 'speaking'
        ? L('ui.voiceConversation.interruptAnytime')
        : state === 'connecting'
          ? L('ui.voiceConversation.connectingHint')
          : state === 'closed'
            ? reason === 'idle'
              ? L('ui.voiceConversation.closedBySilenceHint')
              : L('ui.voiceConversation.endedHint')
            : ''

  return (
    <div
      className="voice-conv-backdrop voice-conv-backdrop--allows-composer-toggle"
      role="dialog"
      aria-modal="true"
      aria-label={L('ui.voiceConversation.title')}
      onClick={(e) => {
        if (e.target === e.currentTarget && state === 'closed') endCall()
      }}
    >
      <div className={`voice-conv-modal is-${state}`}>
        <header className="voice-conv-modal__head">
          <div className="voice-conv-modal__title">
            <div className="voice-conv-modal__heading">
              <strong>{L('ui.voiceConversation.title')}</strong>
              <span className="voice-conv-modal__place">{contextLabel}</span>
            </div>
            <span className={`voice-conv-status is-${state} ${muted && state === 'listening' ? 'is-muted' : ''}`}>
              <span className="voice-conv-status__dot" aria-hidden />
              <span>{stateLabel}</span>
              {state !== 'connecting' && state !== 'closed' && (
                <span className="voice-conv-status__clock">{formatClock(elapsedSec)}</span>
              )}
            </span>
          </div>
          <button type="button" className="icon-btn voice-conv-modal__close" aria-label={L('ui.voiceConversation.close')} onClick={endCall}>
            <Icon name="x" size={16} />
          </button>
        </header>

        <div className="voice-conv-modal__stage">
          <div className={`voice-orb is-${state} ${muted ? 'is-muted' : ''}`} style={orbStyle} aria-hidden>
            <div className="voice-orb__halo" />
            <div className="voice-orb__ring" />
            <div className="voice-orb__core" />
          </div>
          <p className="voice-conv-modal__hint">{hintText}</p>
          {pendingRuns.length > 0 && (
            <div className="voice-conv-pending" aria-live="polite">
              {pendingRuns.map((run) => (
                <span key={run.messageId} className="voice-conv-pending__chip">
                  <span className="voice-conv-pending__pulse" aria-hidden />
                  {run.delegatedTo
                    ? L('ui.voiceCall.workInBackground', { name: run.delegatedTo })
                    : L('ui.voiceConversation.waitingForAgent', { name: run.targetName })}
                </span>
              ))}
            </div>
          )}
        </div>

        {error && (
          <div className="voice-conv-modal__error">
            <p className="field__error">{error}</p>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => {
                endCall()
                setTab('settings', 'geral')
                navigate({ kind: 'settings' })
              }}
            >
              {L('ui.voiceConversation.openSettings')}
            </button>
          </div>
        )}

        <div className="voice-transcript" ref={listRef} aria-live="polite">
          {items.length === 0 ? (
            <p className="voice-transcript__empty">{L('ui.voiceConversation.transcriptEmpty')}</p>
          ) : (
            items.map((item) => (
              <div key={item.id} className={`voice-transcript__item is-${item.role} ${item.final ? 'is-final' : 'is-live'}`}>
                <span className="voice-transcript__who">
                  {item.role === 'user' ? L('ui.voiceConversation.you') : L('ui.voiceConversation.assistant')}
                </span>
                <p>
                  {item.text}
                  {!item.final && <span className="voice-transcript__cursor" aria-hidden />}
                </p>
              </div>
            ))
          )}
        </div>

        <footer className="voice-conv-modal__foot">
          {state !== 'closed' ? (
            <>
              <button
                type="button"
                className={`btn voice-conv-btn-ctrl ${muted ? 'btn--primary' : 'btn--ghost'}`}
                onClick={toggleMute}
                disabled={state === 'connecting'}
              >
                <Icon name={muted ? 'micOff' : 'mic'} size={15} />
                <span>{muted ? L('ui.voiceConversation.unmute') : L('ui.voiceConversation.mute')}</span>
              </button>
              <button type="button" className="btn btn--danger voice-conv-btn-ctrl voice-conv-btn-end" onClick={endCall}>
                <Icon name="stop" size={14} />
                <span>{L('ui.voiceConversation.endCall')}</span>
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn--primary voice-conv-btn-ctrl" onClick={() => void startSession()}>
                <Icon name="waveform" size={15} />
                <span>{L('ui.voiceConversation.reconnect')}</span>
              </button>
              {!conversationId && sessionConvId && (
                <button type="button" className="btn btn--ghost voice-conv-btn-ctrl" onClick={openChat}>
                  <span>{L('ui.voiceConversation.openInChat')}</span>
                </button>
              )}
              <button type="button" className="btn btn--ghost voice-conv-btn-ctrl" onClick={endCall}>
                <span>{L('ui.voiceConversation.close')}</span>
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  )
}

// The composer's button that starts a call in this conversation. Hidden while a call is on anywhere:
// its own composer is the call's bar then, the others show the strip back to it.
export function VoiceConversationButton({ conversationId }: { conversationId?: string }): ReactNode {
  const enabled = useStore((s) => !!s.settings.realtime?.enabled)
  const provider = useStore((s) => s.settings.realtime?.provider ?? DEFAULT_REALTIME_PROVIDER)
  const hasKey = useStore((s) => !!s.settings.realtimeKeys?.[provider])
  const inCall = useCall((c) => !!c)

  if (!canRecord() || !enabled || inCall || !conversationId) return null

  return (
    <button
      type="button"
      className={`icon-btn voice-conv-btn ${hasKey ? '' : 'is-off'}`}
      aria-label={L('ui.voiceConversation.talkByVoice')}
      title={hasKey ? L('ui.voiceConversation.talkByVoice') : L('ui.voiceConversation.configureApiKeyFirst')}
      onClick={() => {
        if (!hasKey) {
          setTab('settings', 'geral')
          navigate({ kind: 'settings' })
          return
        }
        startCall(conversationId)
      }}
    >
      <Icon name="waveform" size={16} />
    </button>
  )
}

// Runs the call, once for the whole app, so it goes on while the person reads other conversations.
export function VoiceCallHost(): ReactNode {
  const call = useCall((c) => (c ? `${c.key} ${c.conversationId}` : ''))
  if (!call) return null
  const [key, conversationId] = call.split(' ') as [string, string]
  return <VoiceCallSession key={key} callKey={Number(key)} conversationId={conversationId} />
}

function VoiceCallSession({ callKey, conversationId }: { callKey: number; conversationId: string }): ReactNode {
  const s = useRealtimeSession(conversationId)
  const agents = useStore((st) => st.agents)
  const { state, reason, error, muted, typing, levels, items, pendingRuns, elapsedSec, sessionId, hangUp, toggleMute, setTyping, sendText } = s

  useEffect(() => {
    const level = state === 'speaking' ? levels.output : muted || typing ? 0 : levels.input
    const waits = pendingRuns.map((p) => ({
      name: p.delegatedTo || (p.agentId && agents.find((a) => a.id === p.agentId)?.name) || p.agentName || p.targetName,
      since: p.dispatchedAt,
      background: !!p.delegatedTo
    }))
    publishCall(
      callKey,
      { state, ...(reason ? { reason } : {}), error, muted, typing, level, items, waits, elapsedSec, sessionId },
      { end: () => (state === 'closed' ? clearCall() : hangUp('user')), toggleMute, setTyping, sendText }
    )
  }, [agents, callKey, elapsedSec, error, hangUp, items, levels, muted, pendingRuns, reason, sendText, sessionId, setTyping, state, toggleMute, typing])

  // Over without a problem (hung up, Eco said goodbye, silence): the composer comes back, with a line
  // saying how long it was. A failure stays on the bar, with what went wrong and a way to settings.
  const elapsedRef = useRef(0)
  elapsedRef.current = elapsedSec
  const waitsRef = useRef(false)
  waitsRef.current = pendingRuns.length > 0
  useEffect(() => {
    if (state !== 'closed' || error) return
    const time = formatClock(elapsedRef.current)
    // Ended on silence with a request still open: its result comes as the app's notification.
    toast(reason === 'idle' ? L(waitsRef.current ? 'ui.voiceCall.endedBySilenceWaiting' : 'ui.voiceCall.endedBySilence', { time }) : L('ui.voiceCall.ended', { time }))
    clearCall()
  }, [error, reason, state])
  return null
}

// Where the call's state is said in the bar: the pill, the quiet line over the mic (when no words are
// heard) and the mic's caption.
function phaseText(phase: CallPhase, view: CallView | undefined): { pill: string; live: string; caption: string } {
  const name = L('ui.voiceConversation.assistant')
  if (phase === 'connecting') return { pill: L('ui.voiceConversation.stateConnecting'), live: L('ui.voiceConversation.connectingHint'), caption: '' }
  if (phase === 'closed') return { pill: L('ui.voiceConversation.stateClosed'), live: '', caption: '' }
  if (phase === 'speak') return { pill: L('ui.voiceCall.ecoSpeaking', { name }), live: L('ui.voiceCall.talkOverToInterrupt'), caption: L('ui.voiceCall.hearingYouToo') }
  if (phase === 'think') return { pill: L('ui.voiceCall.thinking'), live: L('ui.voiceCall.thinkingLive', { name }), caption: L('ui.voiceCall.canInterrupt') }
  if (phase === 'type') return { pill: L('ui.voiceConversation.stateListening'), live: '', caption: L('ui.voiceCall.pausedWhileTyping') }
  if (view?.muted) return { pill: L('ui.voiceConversation.stateMuted'), live: L('ui.voiceCall.unmuteToTalk'), caption: L('ui.voiceCall.micMuted') }
  if (phase === 'wait') return { pill: L('ui.voiceCall.waiting'), live: '', caption: L('ui.voiceConversation.stateListening') }
  return { pill: L('ui.voiceConversation.stateListening'), live: L('ui.voiceCall.goAhead', { name }), caption: L('ui.voiceCall.speakWhenever') }
}

function TucaRequestButton({ request }: { request: NonNullable<Message['voiceRequest']> }): ReactNode {
  return (
    <button
      type="button"
      className="btn btn--ghost btn--sm"
      onClick={() => navigate({ kind: 'conversation', id: request.conversationId, message: request.messageId })}
    >
      {L('ui.voiceConversation.openTucaRequest')}
    </button>
  )
}

// The composer of the call's conversation, as the call's controls: what is heard live over the mic,
// silence and keyboard on the left, end on the right, and a glow rising from the bottom of the column.
export function VoiceCallBar({ conversationId }: { conversationId: string }): ReactNode {
  const view = useCall((c) => c?.view)
  const request = useStore((s) => view?.sessionId
    ? s.messages[conversationId]?.findLast((m) => m.voiceSessionId === view.sessionId && m.voiceRequest)?.voiceRequest
    : undefined)
  const where = useContextLabel(conversationId)
  const [draft, setDraft] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const phase = callPhase(view)
  const text = phaseText(phase, view)
  const eco = L('ui.voiceConversation.assistant')
  const typing = phase === 'type'
  const live = view?.items.at(-1)
  const hearing = live && live.role === 'user' && !live.final ? live.text : ''
  const wait = view?.waits.find((p) => !p.background)
  const background = [...new Set(view?.waits.filter((p) => p.background).map((p) => p.name))]

  useEffect(() => {
    if (typing) field.current?.focus()
  }, [typing])

  const send = (): void => {
    if (!draft.trim()) return
    callControls()?.sendText(draft)
    setDraft('')
    callControls()?.setTyping(false)
  }

  if (view?.state === 'closed' && view.error) {
    return (
      <div className="voice-callbar is-closed" role="group" aria-label={L('ui.voiceConversation.title')}>
        <p className="voice-callbar__error field__error">{view.error}</p>
        <div className="voice-callbar__fail">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => {
              clearCall()
              setTab('settings', 'geral')
              navigate({ kind: 'settings' })
            }}
          >
            {L('ui.voiceConversation.openSettings')}
          </button>
          <button type="button" className="btn btn--sm" onClick={() => clearCall()}>
            {L('ui.voiceConversation.close')}
          </button>
        </div>
      </div>
    )
  }

  const level = view?.level ?? 0
  return (
    <>
      <div className={`voice-glow is-${phase}`} style={{ '--level': level.toFixed(2) } as CSSProperties} aria-hidden />
      <div className={`voice-callbar is-${phase}`} role="group" aria-label={L('ui.voiceConversation.title')}>
        <div className="voice-callbar__status">
          <span className="voice-callbar__pill">
            <b aria-hidden />
            {text.pill}
          </span>
          {view && view.state !== 'connecting' && <span className="voice-callbar__time">{formatClock(view.elapsedSec)}</span>}
          <span className="voice-callbar__where">{where}</span>
        </div>
        {typing ? (
          <form
            className="voice-callbar__type"
            onSubmit={(e) => {
              e.preventDefault()
              send()
            }}
          >
            <input
              ref={field}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') callControls()?.setTyping(false)
              }}
              placeholder={L('ui.voiceCall.typePlaceholder', { name: eco })}
              aria-label={L('ui.voiceCall.typePlaceholder', { name: eco })}
            />
            <button type="submit" className="btn btn--primary btn--sm btn--icon" disabled={!draft.trim()} aria-label={L('ui.voiceCall.send')}>
              <Icon name="send" size={14} />
            </button>
          </form>
        ) : (
          <div className={`voice-callbar__live ${hearing || (phase === 'wait' && wait) ? '' : 'is-muted'}`} aria-live="polite">
            {phase === 'wait' && wait && !hearing ? (
              <div>
                <span className="voice-callbar__chip">
                  {L('ui.voiceCall.waitingFor', { name: wait.name })}
                  <small>{formatClock(Math.max(0, Math.floor((Date.now() - wait.since) / 1000)))}</small>
                </span>
                <span className="voice-callbar__sub">{L('ui.voiceCall.keepTalking', { name: eco })}</span>
              </div>
            ) : hearing ? (
              <div>
                {hearing}
                <span className="voice-transcript__cursor" aria-hidden />
              </div>
            ) : (
              <div>{text.live}</div>
            )}
          </div>
        )}
        {background.length > 0 && (
          <div className="voice-callbar__sub voice-callbar__background" role="status">
            {L('ui.voiceCall.workInBackground', { name: new Intl.ListFormat(locale()).format(background) })}
          </div>
        )}
        {request && <div className="voice-callbar__background"><TucaRequestButton request={request} /></div>}
        <div className="voice-callbar__ctrls">
          <div className="voice-callbar__left">
            <button
              type="button"
              className={`voice-callbar__btn ${view?.muted ? 'is-on' : ''}`}
              aria-pressed={!!view?.muted}
              aria-label={view?.muted ? L('ui.voiceConversation.unmute') : L('ui.voiceConversation.mute')}
              title={view?.muted ? L('ui.voiceConversation.unmute') : L('ui.voiceConversation.mute')}
              disabled={!view || view.state === 'connecting'}
              onClick={() => callControls()?.toggleMute()}
            >
              <Icon name="micOff" size={18} />
            </button>
            <button
              type="button"
              className={`voice-callbar__btn ${typing ? 'is-on' : ''}`}
              aria-pressed={typing}
              aria-label={L('ui.voiceCall.type')}
              title={L('ui.voiceCall.type')}
              disabled={!view || view.state === 'connecting'}
              onClick={() => callControls()?.setTyping(!typing)}
            >
              <Icon name="keyboard" size={18} />
            </button>
          </div>
          <div className="voice-callbar__mic-wrap">
            <div className={`voice-callbar__mic is-${phase} ${view?.muted ? 'is-muted' : ''}`} aria-hidden>
              <Icon name={view?.muted ? 'micOff' : 'mic'} size={26} />
            </div>
            {text.caption && <span className="voice-callbar__caption">{text.caption}</span>}
          </div>
          <div className="voice-callbar__right">
            <button type="button" className="voice-callbar__btn voice-callbar__end" onClick={() => callControls()?.end()} aria-label={L('ui.voiceConversation.endVoiceCall')}>
              <Icon name="x" size={18} />
              <span>{L('ui.voiceCall.end')}</span>
            </button>
          </div>
        </div>
      </div>
    </>
  )
}

// Over the composer of any other conversation while the call goes on: where it is, and back, silence, end.
export function VoiceCallDock({ conversationId }: { conversationId: string }): ReactNode {
  const callIn = useCall((c) => c?.conversationId)
  const muted = useCall((c) => !!c?.view?.muted)
  const elapsed = useCall((c) => c?.view?.elapsedSec ?? 0)
  const where = useContextLabel(callIn)
  if (!callIn || callIn === conversationId) return null
  return (
    <div className="voice-dock" role="group" aria-label={L('ui.voiceCall.inCallWith', { name: L('ui.voiceConversation.assistant') })}>
      <span className="voice-dock__dot" aria-hidden />
      <span className="voice-dock__what">
        <b>{L('ui.voiceCall.inCallWith', { name: L('ui.voiceConversation.assistant') })}</b> · {where} <small>{formatClock(elapsed)}</small>
      </span>
      <span className="voice-dock__space" />
      <button type="button" className="voice-callbar__btn" onClick={() => navigate({ kind: 'conversation', id: callIn })}>
        <Icon name="back" size={16} />
        <span>{L('ui.voiceCall.back')}</span>
      </button>
      <button
        type="button"
        className={`voice-callbar__btn ${muted ? 'is-on' : ''}`}
        aria-pressed={muted}
        aria-label={muted ? L('ui.voiceConversation.unmute') : L('ui.voiceConversation.mute')}
        title={muted ? L('ui.voiceConversation.unmute') : L('ui.voiceConversation.mute')}
        onClick={() => callControls()?.toggleMute()}
      >
        <Icon name="micOff" size={16} />
      </button>
      <button type="button" className="voice-callbar__btn voice-callbar__end" aria-label={L('ui.voiceConversation.endVoiceCall')} title={L('ui.voiceCall.end')} onClick={() => callControls()?.end()}>
        <Icon name="x" size={16} />
      </button>
    </div>
  )
}

// "in a call" on the sidebar row of the conversation the call belongs to.
export function InCallMark({ conversationId }: { conversationId?: string }): ReactNode {
  const here = useCall((c) => !!conversationId && c?.conversationId === conversationId)
  if (!here) return null
  return (
    <span className="nav-item__call">
      <b aria-hidden />
      {L('ui.voiceCall.inCall')}
    </span>
  )
}

const shortTime = (at: number): string =>
  new Date(at).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })

// Collapsible card for one voice session in the conversation timeline.
// Collapsed by default so voice chatter never buries agent replies, expandable in one click to review.
export function VoiceSessionBlock({
  messages,
  focus
}: {
  messages: Message[]
  focus?: string
}): ReactNode {
  // The block of the call going on now: marked live and open, so its lines show as they are said.
  const live = useCall((c) => !!c?.view?.sessionId && c.view.state !== 'closed' && c.view.sessionId === messages[0]?.voiceSessionId)
  const [open, setOpen] = useState(() => !!focus || live)
  const storeState = useStore((s) => s)
  const firstId = messages[0]?.id ?? ''
  const last = messages.at(-1)
  const span = last ? spanOf([messages[0]!.at, last.voiceSessionEndedAt ?? last.at]) : ''
  const countLabel =
    messages.length === 1
      ? L('ui.voiceConversation.sessionTurnsOne')
      : L('ui.voiceConversation.sessionTurnsMany', { count: messages.length })

  useEffect(() => {
    if (focus || live) setOpen(true)
  }, [focus, live])

  const speakerOf = (m: Message): { name: string; isVoice: boolean } => {
    if (m.author.kind === 'voice') return { name: L('ui.voiceConversation.assistant'), isVoice: true }
    if (m.author.kind === 'person') {
      return {
        name: isMine(storeState, m.author) ? L('ui.voiceConversation.you') : personName(storeState, m.author.id),
        isVoice: false
      }
    }
    return { name: L('ui.voiceConversation.assistant'), isVoice: true }
  }

  return (
    <div className={`voice-session ${open ? 'is-open' : ''} ${live ? 'is-live' : ''}`} data-id={firstId}>
      <button
        type="button"
        className="voice-session__head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="voice-session__icon" aria-hidden>
          <Icon name="waveform" size={14} />
        </span>
        <span className="voice-session__title">{L('ui.voiceConversation.sessionTitle')}</span>
        <span className="voice-session__meta">
          {live && <span className="voice-session__live" aria-hidden />}
          {live ? L('ui.voiceCall.live') : span} · {countLabel}
        </span>
        <span className="voice-session__chev" aria-hidden>
          <Icon name="down" size={14} />
        </span>
      </button>
      {open && (
        <div className="voice-session__body">
          {messages.map((m) => {
            const who = speakerOf(m)
            return (
              <div
                key={m.id}
                data-id={m.id}
                className={`voice-session__turn ${who.isVoice ? 'is-voice' : 'is-user'} ${focus === m.id ? 'is-flash' : ''}`}
              >
                <div className="voice-session__turn-head">
                  <span className="voice-session__who">{who.name}</span>
                  {who.isVoice && <span className="voice-session__badge">{L('ui.voiceConversation.voiceBadge')}</span>}
                  <span className="voice-session__time">{shortTime(m.at)}</span>
                </div>
                <p className="voice-session__text">{m.text}</p>
                {m.voiceRequest && <TucaRequestButton request={m.voiceRequest} />}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// Fallback row for a standalone voice message without a voiceSessionId.
export function VoiceMessageRow({ message }: { message: Message }): ReactNode {
  return (
    <div className="voice-msg" data-id={message.id}>
      <span className="voice-session__icon" aria-hidden>
        <Icon name="waveform" size={14} />
      </span>
      <div className="voice-msg__body">
        <div className="voice-session__turn-head">
          <span className="voice-session__who">{L('ui.voiceConversation.assistant')}</span>
          <span className="voice-session__badge">{L('ui.voiceConversation.voiceBadge')}</span>
          <span className="voice-session__time">{shortTime(message.at)}</span>
        </div>
        <p className="voice-session__text">{message.text}</p>
      </div>
    </div>
  )
}
