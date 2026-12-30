// Live voice conversation UI: reactive audio orb, real-time streaming transcript,
// transcript persistence, async agent tool dispatch, and composer toggle button.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { L, locale } from '../../../shared/lang'
import { DEFAULT_REALTIME_PROVIDER, type RealtimeDispatchedRun } from '../../../shared/realtime'
import type { Message } from '../../../shared/types'
import { createRealtimeTransport, type RealtimeEvent, type RealtimeState, type RealtimeTransport } from '../realtime'
import { spanOf } from '../routine-runs'
import { isMine, navigate, personName, realtimeCallTool, realtimeRecordTurn, realtimeStart, setTab, useStore } from '../store'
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

// One look at the requests a call waits on: what Eco is told now, and which are still waited on. Agents
// answer a channel request in its thread, a DM one right below it; both are in the conversation's messages.
// `notified` keeps the replies already told, so one is said once.
export function checkPending(
  pending: readonly PendingAgentRun[],
  messages: Readonly<Record<string, readonly Message[] | undefined>>,
  agentName: (id: string) => string | undefined,
  now: number,
  notified: Set<string>
): { remaining: PendingAgentRun[]; notes: string[]; changed: boolean } {
  const remaining: PendingAgentRun[] = []
  const notes: string[] = []
  let changed = false
  for (const p of pending) {
    const theirs = (messages[p.conversationId] ?? []).filter(
      (m) => m.author.kind === 'agent' && (!p.agentId || m.author.id === p.agentId) && m.at >= p.dispatchedAt - 2000
    )
    const reply = theirs.find((m) => !notified.has(m.id) && (m.run ? m.run.status !== 'working' : m.text.trim().length > 0))
    if (!reply) {
      const due = waitingNote(p, theirs.length > 0, now)
      if (due) {
        changed = true
        notes.push(due.note)
        remaining.push({ ...p, told: due.told })
      } else remaining.push(p)
      continue
    }
    changed = true
    notified.add(reply.id)
    const who = (reply.author.kind === 'agent' && agentName(reply.author.id)) || p.agentName || p.targetName
    const status = reply.run?.status ?? 'done'
    if (status === 'waiting_approval') {
      notes.push(`[Agent update] ${who} is waiting for user approval in the app UI. Briefly let the user know they need to approve it in Tucano.`)
    } else if (status === 'waiting_input') {
      notes.push(`[Agent update] ${who} asked a question: ${trimForVoice(reply.text, 260)}. Briefly relay the question aloud so the user can answer.`)
    } else if (status === 'failed' || status === 'interrupted' || status === 'limit_reached') {
      notes.push(`[Agent update] ${who} ran into an error: ${trimForVoice(reply.run?.error || reply.text, 200)}. Briefly tell the user.`)
    } else {
      notes.push(`[Agent update] ${who} finished in ${p.targetName}: ${trimForVoice(reply.text)}. Summarize the answer briefly in voice; the full reply is in the chat.`)
    }
  }
  return { remaining, notes, changed }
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

export function VoiceConversationModal({
  conversationId,
  onClose
}: {
  conversationId?: string
  onClose: () => void
}): ReactNode {
  const conversations = useStore((s) => s.conversations)
  const agents = useStore((s) => s.agents)
  const messages = useStore((s) => s.messages)

  const [state, setState] = useState<RealtimeState>('connecting')
  const [reason, setReason] = useState<string | undefined>()
  const [error, setError] = useState('')
  const [muted, setMuted] = useState(false)
  const [levels, setLevels] = useState({ input: 0, output: 0 })
  const [items, setItems] = useState<TranscriptItem[]>([])
  const [pendingRuns, setPendingRuns] = useState<PendingAgentRun[]>([])
  const [elapsedSec, setElapsedSec] = useState(0)
  const [sessionConvId, setSessionConvId] = useState<string | undefined>(conversationId)

  const transportRef = useRef<RealtimeTransport | null>(null)
  const activeConvIdRef = useRef<string | undefined>(conversationId)
  const sessionIdRef = useRef<string>(newVoiceSessionId())
  const pendingRunsRef = useRef<PendingAgentRun[]>([])
  const notifiedMsgsRef = useRef<Set<string>>(new Set())
  const endingByAssistantRef = useRef(false)
  const endTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const nextIdRef = useRef(1)
  const listRef = useRef<HTMLDivElement>(null)

  const contextLabel = useMemo(() => {
    if (!conversationId) return L('ui.voiceConversation.contextDedicated')
    const conv = conversations.find((c) => c.id === conversationId)
    if (!conv) return L('ui.voiceConversation.contextDedicated')
    if (conv.kind === 'dm') {
      const a = agents.find((x) => x.id === conv.name)
      return a ? a.name : conv.label || conv.name
    }
    return `#${conv.name}`
  }, [conversationId, conversations, agents])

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
        if (ev.state === 'closed') {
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
          void realtimeRecordTurn(activeConvIdRef.current, ev.role, clean, sessionIdRef.current).catch(() => {})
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
        void realtimeCallTool(convId, ev.name, ev.args)
          .then((res) => {
            if (res.dispatched?.length) {
              const at = Date.now()
              pendingRunsRef.current = [...pendingRunsRef.current, ...res.dispatched.map((d) => ({ ...d, dispatchedAt: at }))]
              setPendingRuns(pendingRunsRef.current)
            }
            transportRef.current?.sendToolResult(ev.callId, res.ok ? res.output : { error: res.error })
          })
          .catch((err) => {
            transportRef.current?.sendToolResult(ev.callId, {
              error: err instanceof Error ? err.message : String(err)
            })
          })
      }
    },
    [clearEndTimer, finishByAssistant]
  )

  const startSession = useCallback(async () => {
    clearEndTimer()
    endingByAssistantRef.current = false
    sessionIdRef.current = newVoiceSessionId()
    transportRef.current?.disconnect('restart')
    transportRef.current = null
    pendingRunsRef.current = []
    notifiedMsgsRef.current.clear()
    setPendingRuns([])
    setError('')
    setReason(undefined)
    setMuted(false)
    setElapsedSec(0)
    setState('connecting')
    try {
      const grant = await realtimeStart(conversationId)
      // Requests an earlier call sent that are still open: waited on here too, so their end is told.
      pendingRunsRef.current = (grant.openRequests ?? []).map(({ at, ...run }) => ({ ...run, dispatchedAt: at }))
      setPendingRuns(pendingRunsRef.current)
      activeConvIdRef.current = grant.conversationId
      setSessionConvId(grant.conversationId)
      const transport = createRealtimeTransport(grant)
      transportRef.current = transport
      await transport.connect(grant, handleEvent)
    } catch (err) {
      setState('closed')
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [clearEndTimer, conversationId, handleEvent])

  useEffect(() => {
    void startSession()
    return () => {
      clearEndTimer()
      transportRef.current?.disconnect('unmount')
      transportRef.current = null
    }
  }, [clearEndTimer, startSession])

  // Call duration timer while connected.
  useEffect(() => {
    if (state === 'connecting' || state === 'closed') return
    const timer = setInterval(() => setElapsedSec((s) => s + 1), 1000)
    return () => clearInterval(timer)
  }, [state])

  // Watch store messages for async agent replies dispatched during this voice session.
  useEffect(() => {
    if (state === 'closed' || pendingRunsRef.current.length === 0) return
    const step = checkPending(pendingRunsRef.current, messages, (id) => agents.find((a) => a.id === id)?.name, Date.now(), notifiedMsgsRef.current)
    for (const note of step.notes) transportRef.current?.injectNote(note)
    if (step.changed) {
      pendingRunsRef.current = step.remaining
      setPendingRuns(step.remaining)
    }
  }, [agents, messages, state, elapsedSec]) // elapsedSec: re-checks the waits every second of the call

  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [items])

  const endCall = useCallback(() => {
    clearEndTimer()
    endingByAssistantRef.current = false
    transportRef.current?.disconnect('user')
    onClose()
  }, [clearEndTimer, onClose])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') endCall()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [endCall])

  const toggleMute = (): void => {
    const next = !muted
    setMuted(next)
    transportRef.current?.setMuted(next)
  }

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
                  {L('ui.voiceConversation.waitingForAgent', { name: run.targetName })}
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

export function VoiceConversationButton({ conversationId }: { conversationId?: string }): ReactNode {
  const enabled = useStore((s) => !!s.settings.realtime?.enabled)
  const provider = useStore((s) => s.settings.realtime?.provider ?? DEFAULT_REALTIME_PROVIDER)
  const hasKey = useStore((s) => !!s.settings.realtimeKeys?.[provider])
  const [open, setOpen] = useState(false)

  if (!canRecord() || !enabled) return null

  return (
    <>
      <button
        type="button"
        className={`icon-btn voice-conv-btn ${hasKey ? '' : 'is-off'} ${open ? 'is-active' : ''}`}
        aria-label={open ? L('ui.voiceConversation.endVoiceCall') : L('ui.voiceConversation.talkByVoice')}
        aria-pressed={open}
        title={
          open
            ? L('ui.voiceConversation.endVoiceCall')
            : hasKey
              ? L('ui.voiceConversation.talkByVoice')
              : L('ui.voiceConversation.configureApiKeyFirst')
        }
        onClick={() => {
          if (!hasKey) {
            setTab('settings', 'geral')
            navigate({ kind: 'settings' })
            return
          }
          setOpen((v) => !v)
        }}
      >
        <Icon name="waveform" size={16} />
      </button>
      {open && createPortal(<VoiceConversationModal conversationId={conversationId} onClose={() => setOpen(false)} />, document.body)}
    </>
  )
}

const shortTime = (at: number): string =>
  new Date(at).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })

// Collapsible card in a conversation timeline grouping consecutive turns from one live voice session.
// Collapsed by default so voice chatter never buries agent replies, expandable in one click to review.
export function VoiceSessionBlock({
  messages,
  focus
}: {
  messages: Message[]
  focus?: string
}): ReactNode {
  const [open, setOpen] = useState(() => !!focus)
  const storeState = useStore((s) => s)
  const firstId = messages[0]?.id ?? ''
  const span = spanOf(messages.map((m) => m.at))
  const countLabel =
    messages.length === 1
      ? L('ui.voiceConversation.sessionTurnsOne')
      : L('ui.voiceConversation.sessionTurnsMany', { count: messages.length })

  useEffect(() => {
    if (focus) setOpen(true)
  }, [focus])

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
    <div className={`voice-session ${open ? 'is-open' : ''}`} data-id={firstId}>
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
          {span} · {countLabel}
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
