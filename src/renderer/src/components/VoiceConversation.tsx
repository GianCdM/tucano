// Live voice conversation UI: microphone controls, real-time streaming transcript,
// transcript persistence, async agent tool dispatch, and composer toggle button.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { L, locale } from '../../../shared/lang'
import { DEFAULT_REALTIME_PROVIDER, type RealtimeDispatchedRun } from '../../../shared/realtime'
import { VOICE_CLOCK_TOOL, voiceLocalTime } from '../../../shared/realtime-clock'
import { questionsOf } from '../../../shared/questions'
import type { Delegation, Message } from '../../../shared/types'
import { createRealtimeTransport, type RealtimeEvent, type RealtimeState, type RealtimeTransport } from '../realtime'
import { stateCue } from '../realtime/cue'
import { smoothVoiceLevel } from '../realtime/level'
import { VoiceTurnOrder } from '../realtime/turn-order'
import { spanOf } from '../routine-runs'
import { getState, isMine, navigate, openThread, personName, realtimeCallTool, realtimeFinish, realtimeRecordTurn, realtimeStart, setTab, toast, useStore } from '../store'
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

// Keep the extended 3-minute silence limit while any request is still open, including delegated relays,
// so the call stays alive to announce the final result without blocking ongoing reading tools.
export const VOICE_REQUEST_IDLE_MS = 180_000
export const hasOpenVoiceRequest = (pending: readonly PendingAgentRun[]): boolean => pending.length > 0
export const idleLimitMs = (baseMs: number, open: boolean): number => (open ? Math.max(baseMs, VOICE_REQUEST_IDLE_MS) : baseMs)

// Wait for a natural pause after the person finishes speaking before injecting a spoken result note,
// so incoming results never cut the person off mid-sentence or collide with an in-flight tool turn.
export const NATURAL_PAUSE_MS = 900
export const REPLY_GRACE_MS = 4_000

export interface NaturalPauseInput {
  state: RealtimeState
  userSpeaking: boolean
  typing: boolean
  inFlightTools: number
  hasLiveInput: boolean
  waitingForReply: boolean
  lastUserSpeechEndedAt: number
  lastFinalUserAt: number
  now: number
}

export function canDeliverVoiceNote(input: NaturalPauseInput): { ready: boolean; waitMs: number } {
  if (input.state !== 'listening') return { ready: false, waitMs: 0 }
  if (input.userSpeaking || input.typing || input.inFlightTools > 0 || input.hasLiveInput) {
    return { ready: false, waitMs: 0 }
  }
  if (input.lastUserSpeechEndedAt > 0) {
    const elapsed = input.now - input.lastUserSpeechEndedAt
    if (elapsed < NATURAL_PAUSE_MS) return { ready: false, waitMs: NATURAL_PAUSE_MS - elapsed }
  }
  if (input.waitingForReply) {
    const elapsed = input.now - input.lastFinalUserAt
    if (elapsed < REPLY_GRACE_MS) return { ready: false, waitMs: REPLY_GRACE_MS - elapsed }
  }
  return { ready: true, waitMs: 0 }
}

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
const matchesVoiceRequest = (request: PendingAgentRun, message: Message): boolean => {
  if (request.threadId) {
    return message.threadId === request.threadId &&
      (message.run?.replyTo ?? message.run?.job) === request.messageId
  }
  return request.relay ? message.run?.job === request.messageId : message.at >= request.dispatchedAt - 2000
}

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
        matchesVoiceRequest(p, m)
    )
    const ended = theirs.filter((m) => (m.run ? m.run.status !== 'working' : m.text.trim().length > 0))
    const job = theirs.find((m) => m.run?.job)?.run?.job
    const state = job ? work(job) : undefined
    // Work view can mark a delegation done before the Tuca has written its answer.
    const final = ended.findLast((m) => m.run?.voiceFinal)
    const terminal = final ?? (!p.relay && (!job || OVER.includes(state)) ? ended.at(-1) : undefined)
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

export const trimForVoice = (text: string, max = 700): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`
}

export interface RealtimeSession {
  state: RealtimeState
  reason?: string
  error: string
  muted: boolean
  typing: boolean
  userSpeaking: boolean
  levels: { input: number; output: number }
  inputCaption?: CallView['inputCaption']
  outputCaption?: string
  items: TranscriptItem[]
  pendingRuns: PendingAgentRun[]
  elapsedSec: number
  sessionId: string
  hangUp: (reason?: string) => void
  toggleMute: () => void
  setTyping: (on: boolean) => void
  sendText: (text: string) => void
}

// One live session with Eco: the transport, its transcript, the requests it waits on and the call's
// clock. The settings test (a window) and the call bar (VoiceCallHost) both run on it.
export function useRealtimeSession(conversationId: string | undefined, threadId?: string): RealtimeSession {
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
  const [userSpeaking, setUserSpeaking] = useState(false)
  const [levels, setLevels] = useState({ input: 0, output: 0 })
  const lastLevelAt = useRef(0)
  const [inputCaption, setInputCaption] = useState<CallView['inputCaption']>()
  const [outputCaption, setOutputCaption] = useState<string>()
  const speakingRef = useRef(false)
  const [items, setItems] = useState<TranscriptItem[]>([])
  const [pendingRuns, setPendingRuns] = useState<PendingAgentRun[]>([])
  const [inFlightTools, setInFlightTools] = useState(0)
  const [pauseTick, setPauseTick] = useState(0)
  const [elapsedSec, setElapsedSec] = useState(0)
  const [sessionId, setSessionId] = useState('')

  const transportRef = useRef<RealtimeTransport | null>(null)
  const activeConvIdRef = useRef<string | undefined>(undefined)
  const sessionIdRef = useRef<string>(newVoiceSessionId())
  const grantSessionRef = useRef<string | undefined>(undefined)
  const savedUserTurnRef = useRef<Promise<boolean>>(Promise.resolve(true))
  const recording = useRef(new Set<Promise<boolean>>())
  const turnOrder = useRef(new VoiceTurnOrder())
  const micTimesInput = useRef(false)
  const lastUserSpeechEndedAtRef = useRef(0)
  const lastFinalUserAtRef = useRef(0)
  const pauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const persistTurn = useCallback((convId: string, role: 'user' | 'assistant', text: string, at: number): void => {
    const saved = realtimeRecordTurn(convId, role, text, sessionIdRef.current, at).then((line) => !!line, () => false)
    const writes = recording.current
    writes.add(saved)
    void saved.then(() => writes.delete(saved))
    if (role === 'user') savedUserTurnRef.current = saved
  }, [])
  const recordEnd = useCallback(() => {
    turnOrder.current.finishOutput()
    const convId = activeConvIdRef.current
    const sessionId = grantSessionRef.current
    activeConvIdRef.current = undefined
    grantSessionRef.current = undefined
    if (!convId || !sessionId) return
    // On the web, the last transcript POST can still be in flight when the transport closes.
    void Promise.all(recording.current).then(() => realtimeFinish(convId, sessionId)).catch(() => {})
  }, [])
  const pendingRunsRef = useRef<PendingAgentRun[]>([])
  const cancelledTools = useRef(new Set<string>())
  const notifiedMsgsRef = useRef<Set<string>>(new Set())
  const activityToldRef = useRef(new Map<string, { line: string; at: number }>())
  const baseIdleMsRef = useRef(60_000)
  const endingByAssistantRef = useRef(false)
  const endTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const nextIdRef = useRef(1)
  const mutedRef = useRef(false)
  const speechTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const stopSpeech = useCallback(() => {
    const wasSpeaking = speechTimer.current !== null
    if (speechTimer.current !== null) clearTimeout(speechTimer.current)
    speechTimer.current = null
    if (wasSpeaking) lastUserSpeechEndedAtRef.current = Date.now()
    setUserSpeaking(false)
  }, [])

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
        const wasSpeaking = speakingRef.current
        setState(ev.state)
        speakingRef.current = ev.state === 'speaking'
        // Right after Curió finishes a sentence while the person is quiet, a pending result can follow naturally.
        if (wasSpeaking && ev.state === 'listening') lastUserSpeechEndedAtRef.current = 0
        if (ev.reason) setReason(ev.reason)
        const cue = stateCue(ev.state, ev.reason, joinedRef.current)
        if (ev.state === 'listening') joinedRef.current = true
        if (ev.state === 'closed') joinedRef.current = false
        if (cue && soundsRef.current) transportRef.current?.cue(cue)
        if (ev.state === 'closed') {
          recordEnd()
          stopSpeech()
          setLevels({ input: 0, output: 0 })
          endingByAssistantRef.current = false
          clearEndTimer()
        } else if (ev.state === 'listening' && endingByAssistantRef.current) {
          // Farewell audio finished playing; close the session cleanly so the mic stops.
          finishByAssistant()
        }
        return
      }
      if (ev.type === 'speech-start') {
        if (ev.role === 'user') turnOrder.current.beginInput(ev.at, ev.turnId)
        else turnOrder.current.beginOutput(ev.at, ev.turnId)
        return
      }
      if (ev.type === 'interrupted') {
        // Gemini reports barge-in even if it arrives inside the local mic's pause window.
        if (micTimesInput.current) turnOrder.current.beginInput(Date.now())
        setOutputCaption(undefined)
        return
      }
      if (ev.type === 'output-complete') {
        turnOrder.current.finishOutput()
        return
      }
      if (ev.type === 'level') {
        const at = performance.now()
        const elapsed = lastLevelAt.current ? Math.min(1000, at - lastLevelAt.current) : 100
        lastLevelAt.current = at
        setLevels((prev) => {
          const input = smoothVoiceLevel(prev.input, ev.input, elapsed)
          const output = smoothVoiceLevel(prev.output, ev.output, elapsed)
          return input === prev.input && output === prev.output ? prev : { input, output }
        })
        // Both transports report mic RMS × 6. Use a lower threshold once speaking
        // and bridge short gaps so a quiet syllable or a single sample can't flicker.
        if (!mutedRef.current && ev.input >= (speechTimer.current === null ? 0.10 : 0.065)) {
          if (speechTimer.current !== null) clearTimeout(speechTimer.current)
          else {
            setUserSpeaking(true)
            if (micTimesInput.current) turnOrder.current.beginInput(Date.now())
            setInputCaption((caption) => caption?.final ? undefined : caption)
            if (!speakingRef.current) setOutputCaption(undefined)
          }
          speechTimer.current = setTimeout(stopSpeech, 430)
        }
        return
      }
      if (ev.type === 'error') {
        setError(ev.message)
        return
      }
      if (ev.type === 'input-caption') {
        const text = ev.text.trim()
        setInputCaption((prev) => text ? { text, final: false } : prev?.final ? prev : undefined)
        return
      }
      if (ev.type === 'output-caption') {
        setOutputCaption(ev.text.trim())
        return
      }
      if (ev.type === 'transcript') {
        const clean = ev.text.trim()
        if (!clean) return
        if (ev.role === 'assistant') setOutputCaption(clean)
        else if (ev.final) {
          lastFinalUserAtRef.current = Date.now()
          setInputCaption(activeConvIdRef.current ? undefined : { text: clean, final: true })
        }
        setItems((prev) => mergeTranscript(prev, { role: ev.role, text: clean, final: ev.final }, () => nextIdRef.current++))
        const convId = activeConvIdRef.current
        if (ev.final && convId) {
          const now = Date.now()
          if (ev.role === 'user') persistTurn(convId, 'user', clean, turnOrder.current.finishInput(now, ev.turnId))
          else turnOrder.current.finalOutput(now, (at) => persistTurn(convId, 'assistant', clean, at), ev.turnId)
        }
        return
      }
      if (ev.type === 'tool-cancelled') {
        const conversationId = activeConvIdRef.current
        const sessionId = grantSessionRef.current
        if (conversationId && sessionId) {
          cancelledTools.current.add(ev.callId)
          void realtimeCallTool(conversationId, 'cancel_voice_request', { call_id: ev.callId }, sessionId).catch(() => {})
        }
        return
      }
      if (ev.type === 'tool_call') {
        if (ev.name === VOICE_CLOCK_TOOL) {
          transportRef.current?.sendToolResult(ev.callId, voiceLocalTime(Intl.DateTimeFormat().resolvedOptions().timeZone))
          return
        }
        if (ev.name === 'end_conversation') {
          transportRef.current?.sendToolResult(ev.callId, { ok: true, ending: true })
          endingByAssistantRef.current = true
          clearEndTimer()
          endTimerRef.current = setTimeout(() => {
            // A missing farewell must not keep the call open forever, but a
            // long one must finish through the transport's playback state.
            if (endingByAssistantRef.current && !speakingRef.current) finishByAssistant()
          }, 10_000)
          return
        }
        const convId = activeConvIdRef.current
        if (!convId) {
          transportRef.current?.sendToolResult(ev.callId, { error: 'No active conversation.' })
          return
        }
        const transport = transportRef.current
        const sessionId = grantSessionRef.current
        setInFlightTools((n) => n + 1)
        const dispatch = async () => {
          if ((ev.name === 'relay_to_tuca' || ev.name === 'send_message') && !await savedUserTurnRef.current) {
            throw new Error(L('ui.voiceConversation.noRelayTranscript'))
          }
          if (transport !== transportRef.current || activeConvIdRef.current !== convId || cancelledTools.current.has(ev.callId)) return undefined
          return realtimeCallTool(convId, ev.name, ev.args, sessionId, ev.callId)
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
          .finally(() => {
            setInFlightTools((n) => Math.max(0, n - 1))
          })
      }
    },
    [clearEndTimer, finishByAssistant, persistTurn, recordEnd, stopSpeech]
  )

  const startSession = useCallback(async () => {
    const resumedAt = Date.now()
    clearEndTimer()
    endingByAssistantRef.current = false
    transportRef.current?.disconnect('restart')
    transportRef.current = null
    recordEnd()
    recording.current = new Set()
    turnOrder.current = new VoiceTurnOrder()
    sessionIdRef.current = newVoiceSessionId()
    const requested = sessionIdRef.current
    let started = requested
    savedUserTurnRef.current = Promise.resolve(true)
    setSessionId(requested)
    joinedRef.current = false
    pendingRunsRef.current = []
    cancelledTools.current.clear()
    notifiedMsgsRef.current.clear()
    activityToldRef.current.clear()
    lastUserSpeechEndedAtRef.current = 0
    lastFinalUserAtRef.current = 0
    setInFlightTools(0)
    setPendingRuns([])
    setError('')
    setReason(undefined)
    setMuted(false)
    mutedRef.current = false
    setTypingState(false)
    setElapsedSec(0)
    lastLevelAt.current = 0
    setLevels({ input: 0, output: 0 })
    stopSpeech()
    setItems([])
    setInputCaption(undefined)
    setOutputCaption(undefined)
    setState('connecting')
    try {
      const grant = await realtimeStart(conversationId, conversationId === undefined, threadId)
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
      activeConvIdRef.current = grant.conversationId || undefined
      micTimesInput.current = grant.transport === 'websocket'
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
  }, [clearEndTimer, conversationId, handleEvent, recordEnd, stopSpeech, threadId])

  useEffect(() => {
    void startSession()
    return () => {
      clearEndTimer()
      stopSpeech()
      transportRef.current?.disconnect('unmount')
      transportRef.current = null
      sessionIdRef.current = ''
      recordEnd()
    }
  }, [clearEndTimer, startSession, recordEnd, stopSpeech])

  // Call duration timer while connected.
  useEffect(() => {
    if (state === 'connecting' || state === 'closed') return
    const timer = setInterval(() => setElapsedSec((s) => s + 1), 1000)
    return () => clearInterval(timer)
  }, [state])

  // Watch store messages for async agent replies dispatched during this voice session.
  useEffect(() => {
    if (pauseTimerRef.current) {
      clearTimeout(pauseTimerRef.current)
      pauseTimerRef.current = null
    }
    if (state !== 'listening' || !pendingRunsRef.current.length) return
    const now = Date.now()
    const s = getState()
    const nameOf = (id: string): string | undefined => agents.find((a) => a.id === id)?.name
    const last = items.at(-1)
    const hasLiveInput = (!!inputCaption && !inputCaption.final) || (last?.role === 'user' && !last.final)
    const waitingForReply = last?.role === 'user' && last.final
    const pause = canDeliverVoiceNote({
      state,
      userSpeaking,
      typing,
      inFlightTools,
      hasLiveInput,
      waitingForReply,
      lastUserSpeechEndedAt: lastUserSpeechEndedAtRef.current,
      lastFinalUserAt: lastFinalUserAtRef.current,
      now
    })
    if (pause.ready) {
      const step = checkPending(pendingRunsRef.current, messages, nameOf, now, notifiedMsgsRef.current, (job) => workOf(s, job)?.state, delegations)
      if (step.notes.length) transportRef.current?.injectNote(step.notes.join('\n\n'))
      if (step.changed) {
        pendingRunsRef.current = step.remaining
        setPendingRuns(step.remaining)
      }
    } else if (pause.waitMs > 0) {
      pauseTimerRef.current = setTimeout(() => {
        pauseTimerRef.current = null
        setPauseTick((n) => n + 1)
      }, pause.waitMs)
    }
    const lineOf = (p: PendingAgentRun): string | undefined => {
      const job = (messages[p.conversationId] ?? []).find((m) => m.author.kind === 'agent' && (!p.agentId || m.author.id === p.agentId) && matchesVoiceRequest(p, m) && m.run?.job)?.run?.job
      const w = job ? workOf(s, job) : undefined
      if (w?.state !== 'working') return undefined
      const who = (p.agentId && nameOf(p.agentId)) || p.agentName || p.targetName
      const line = workNow(s, w)
      return line.startsWith(who) ? line : `${who}: ${line}`
    }
    for (const note of activityNotes(pendingRunsRef.current, lineOf, activityToldRef.current, now)) transportRef.current?.injectNote(note, { quiet: true })
    return () => {
      if (pauseTimerRef.current) {
        clearTimeout(pauseTimerRef.current)
        pauseTimerRef.current = null
      }
    }
  }, [agents, delegations, messages, state, elapsedSec, pendingRuns, userSpeaking, typing, inFlightTools, inputCaption, items, pauseTick]) // elapsedSec: re-checks the waits every second

  const waiting = hasOpenVoiceRequest(pendingRuns)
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
    if (next) stopSpeech()
    transportRef.current?.setMuted(next)
    // Only the person's own mute sounds; the pause while typing (setTyping) stays silent.
    if (soundsRef.current) transportRef.current?.cue(next ? 'leave' : 'join')
  }, [stopSpeech])

  // While the person types, the mic is paused so Eco doesn't answer the keyboard; it opens again as it was.
  const setTyping = useCallback((on: boolean): void => {
    setTypingState(on)
    if (on) stopSpeech()
    transportRef.current?.setMuted(on || mutedRef.current)
  }, [stopSpeech])

  // A typed line goes to Eco as the person's turn and into the call's block like a spoken one.
  const sendText = useCallback((text: string): void => {
    const clean = text.trim()
    if (!clean || !transportRef.current) return
    if (activeConvIdRef.current) persistTurn(activeConvIdRef.current, 'user', clean, turnOrder.current.typedInput(Date.now()))
    setInputCaption(undefined)
    setOutputCaption(undefined)
    transportRef.current.injectNote(clean, { userInput: true })
    setItems((prev) => [...prev, { id: nextIdRef.current++, role: 'user', text: clean, final: true }])
  }, [persistTurn])

  return { state, reason, error, muted, typing, userSpeaking, levels, inputCaption, outputCaption, items, pendingRuns, elapsedSec, sessionId, hangUp, toggleMute, setTyping, sendText }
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

// The composer's button that starts a call in this conversation. Hidden while a call is on anywhere:
// its own composer is the call's bar then, the others show the strip back to it.
export function VoiceConversationButton({ conversationId, threadId }: { conversationId?: string; threadId?: string }): ReactNode {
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
        startCall(conversationId, threadId)
      }}
    >
      <Icon name="waveform" size={16} />
    </button>
  )
}

// Runs the call, once for the whole app, so it goes on while the person reads other conversations.
export function VoiceCallHost(): ReactNode {
  const key = useCall((c) => c?.key)
  const conversationId = useCall((c) => c?.conversationId)
  const threadId = useCall((c) => c?.threadId)
  if (key === undefined) return null
  return <VoiceCallSession key={key} callKey={key} conversationId={conversationId} threadId={threadId} />
}

function VoiceCallSession({ callKey, conversationId, threadId }: { callKey: number; conversationId?: string; threadId?: string }): ReactNode {
  const s = useRealtimeSession(conversationId, threadId)
  const agents = useStore((st) => st.agents)
  const { state, reason, error, muted, typing, userSpeaking, levels, inputCaption, outputCaption, items, pendingRuns, elapsedSec, sessionId, hangUp, toggleMute, setTyping, sendText } = s

  useEffect(() => {
    const waits = pendingRuns.map((p) => ({
      name: p.delegatedTo || (p.agentId && agents.find((a) => a.id === p.agentId)?.name) || p.agentName || p.targetName,
      since: p.dispatchedAt,
      background: !!p.delegatedTo
    }))
    const level = state === 'speaking' ? levels.output : muted || typing ? 0 : levels.input
    publishCall(
      callKey,
      { level, state, ...(reason ? { reason } : {}), error, muted, typing, userSpeaking, inputCaption, outputCaption, items, waits, elapsedSec, sessionId },
      { end: () => (state === 'closed' ? clearCall() : hangUp('user')), toggleMute, setTyping, sendText }
    )
  }, [agents, callKey, elapsedSec, error, hangUp, inputCaption, outputCaption, items, levels, userSpeaking, muted, pendingRuns, reason, sendText, sessionId, setTyping, state, toggleMute, typing])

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
  if (phase === 'speak') return { pill: L('ui.voiceCall.ecoSpeaking', { name }), live: L('ui.voiceCall.talkOverToInterrupt'), caption: '' }
  if (phase === 'think') return { pill: L('ui.voiceCall.thinking'), live: L('ui.voiceCall.thinkingLive', { name }), caption: '' }
  if (phase === 'type') return { pill: L('ui.voiceConversation.stateListening'), live: '', caption: L('ui.voiceCall.pausedWhileTyping') }
  if (view?.muted) return { pill: L('ui.voiceConversation.stateMuted'), live: L('ui.voiceCall.unmuteToTalk'), caption: L('ui.voiceCall.micMuted') }
  if (phase === 'wait') return { pill: L('ui.voiceCall.waiting'), live: '', caption: '' }
  return { pill: L('ui.voiceConversation.stateListening'), live: L('ui.voiceCall.goAhead', { name }), caption: '' }
}

function VoiceRequestButton({ request }: { request: NonNullable<Message['voiceRequest']> }): ReactNode {
  const go = (): void => {
    const { conversationId, messageId } = request
    const message = getState().messages[conversationId]?.find((m) => m.id === messageId)
    const threadId = request.threadId ?? message?.threadId ?? (message?.voiceRelayBrief?.original ? messageId : undefined)
    navigate({ kind: 'conversation', id: conversationId, message: threadId ?? messageId })
    if (threadId) openThread(threadId, threadId === messageId ? undefined : messageId)
  }
  return (
    <button type="button" className="btn btn--ghost btn--sm" onClick={go}>
      {L('ui.voiceConversation.openVoiceRequest')}
    </button>
  )
}

// The composer of the call's conversation, as the call's controls: what is heard live over the mic,
// silence and keyboard on the left, end on the right, and a glow rising from the bottom of the column.
export function VoiceCallBar({ conversationId }: { conversationId?: string }): ReactNode {
  const view = useCall((c) => c?.conversationId === conversationId ? c?.view : undefined)
  const request = useStore((s) => conversationId && view?.sessionId
    ? s.messages[conversationId]?.findLast((m) => m.voiceSessionId === view.sessionId && m.voiceRequest)?.voiceRequest
    : undefined)
  const where = useContextLabel(conversationId)
  const [draft, setDraft] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const phase = callPhase(view)
  const text = phaseText(phase, view)
  const assistant = L('ui.voiceConversation.assistant')
  const typing = phase === 'type'
  const latestInput = view?.items.findLast((item) => item.role === 'user')
  // Only a preview keeps a final user caption because it has no chat history.
  const hearing = phase === 'speak'
    ? view?.outputCaption && { text: view.outputCaption, final: true }
    : view?.inputCaption ?? (latestInput?.final === false ? latestInput
      // Some models only transcribe after the turn ends: show that the voice is being heard meanwhile.
      : phase === 'talk' ? { text: '', final: false } : undefined)
  const wait = view?.waits.find((p) => !p.background)
  const background = [...new Set(view?.waits.filter((p) => p.background).map((p) => p.name))]
  // The top fade only when the caption really passes three lines: a character count
  // can't know the bar's width, and fading a first line that fits reads as missing text.
  const lines = useRef<HTMLDivElement>(null)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const box = lines.current
    setClipped(!!box?.firstElementChild && (box.firstElementChild as HTMLElement).offsetHeight > box.clientHeight + 1)
  }, [hearing ? hearing.text : undefined])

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
          {conversationId && <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => {
              clearCall()
              setTab('settings', 'geral')
              navigate({ kind: 'settings' })
            }}
          >
            {L('ui.voiceConversation.openSettings')}
          </button>}
          <button type="button" className="btn btn--sm" onClick={() => clearCall()}>
            {L('ui.voiceConversation.close')}
          </button>
        </div>
      </div>
    )
  }

  const visual = view?.muted ? 'is-muted' : ''
  return (
    <>
      <div className={`voice-glow is-${phase} ${visual}`} aria-hidden />
      <div className={`voice-callbar is-${phase}`} style={{ '--level': (view?.level ?? 0).toFixed(3) } as CSSProperties} role="group" aria-label={L('ui.voiceConversation.title')}>
        <div className="voice-callbar__veil" aria-hidden><div /></div>
        <div className="voice-callbar__status">
          <span className="voice-callbar__pill">
            <b aria-hidden />
            {text.pill}
          </span>
          {view && view.state !== 'connecting' && <span className="voice-callbar__time">{formatClock(view.elapsedSec)}</span>}
          <span className="voice-callbar__where">{conversationId ? where : L('ui.voiceConversation.previewLabel')}</span>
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
              placeholder={L('ui.voiceCall.typePlaceholder', { name: assistant })}
              aria-label={L('ui.voiceCall.typePlaceholder', { name: assistant })}
            />
            <button type="submit" className="btn btn--primary btn--sm btn--icon" disabled={!draft.trim()} aria-label={L('ui.voiceCall.send')}>
              <Icon name="send" size={14} />
            </button>
          </form>
        ) : (
          <div className={hearing ? 'voice-callbar__live' : 'voice-callbar__live is-muted'} aria-live="polite">
            {hearing ? (
              <div ref={lines} className={clipped ? 'voice-callbar__lines is-long' : 'voice-callbar__lines'}>
                <div className={!hearing.final ? 'voice-callbar__partial' : undefined}>
                  {hearing.text}
                  {!hearing.final && <span className="voice-transcript__cursor" aria-hidden />}
                </div>
              </div>
            ) : !(phase === 'wait' && wait) && <div>{text.live}</div>}
            {phase === 'wait' && wait && (
              <div>
                <span className="voice-callbar__chip">
                  {L('ui.voiceCall.waitingFor', { name: wait.name })}
                  <small>{formatClock(Math.max(0, Math.floor((Date.now() - wait.since) / 1000)))}</small>
                </span>
                <span className="voice-callbar__sub">{L('ui.voiceCall.keepTalking', { name: assistant })}</span>
              </div>
            )}
          </div>
        )}
        {background.length > 0 && (
          <div className="voice-callbar__sub voice-callbar__background" role="status">
            {L('ui.voiceCall.workInBackground', { name: new Intl.ListFormat(locale()).format(background) })}
          </div>
        )}
        {request && <div className="voice-callbar__background"><VoiceRequestButton request={request} /></div>}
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
            <div className={`voice-callbar__mic is-${phase} ${visual}`} aria-hidden>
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
                {m.voiceRequest && <VoiceRequestButton request={m.voiceRequest} />}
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
