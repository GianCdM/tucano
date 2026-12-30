// Live voice conversation UI: animated audio orb, live transcript, mute/end controls, and composer button.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { L } from '../../../shared/lang'
import { DEFAULT_REALTIME_PROVIDER } from '../../../shared/realtime'
import { createRealtimeTransport, type RealtimeEvent, type RealtimeState, type RealtimeTransport } from '../realtime'
import { navigate, realtimeStart, setTab, useStore } from '../store'
import { canRecord } from '../voice'
import { Icon } from './ui'

interface TranscriptItem {
  id: number
  role: 'user' | 'assistant'
  text: string
  final: boolean
}

export function VoiceConversationModal({ onClose }: { onClose: () => void }): ReactNode {
  const [state, setState] = useState<RealtimeState>('connecting')
  const [reason, setReason] = useState<string | undefined>()
  const [error, setError] = useState('')
  const [muted, setMuted] = useState(false)
  const [levels, setLevels] = useState({ input: 0, output: 0 })
  const [items, setItems] = useState<TranscriptItem[]>([])
  const transportRef = useRef<RealtimeTransport | null>(null)
  const nextIdRef = useRef(1)
  const listRef = useRef<HTMLDivElement>(null)

  const handleEvent = useCallback((ev: RealtimeEvent) => {
    if (ev.type === 'state') {
      setState(ev.state)
      if (ev.reason) setReason(ev.reason)
      if (ev.state === 'closed') setLevels({ input: 0, output: 0 })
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
      setItems((prev) => {
        const last = prev[prev.length - 1]
        if (last && last.role === ev.role && !last.final) {
          return [...prev.slice(0, -1), { ...last, text: ev.text, final: ev.final }]
        }
        return [...prev, { id: nextIdRef.current++, role: ev.role, text: ev.text, final: ev.final }]
      })
    }
  }, [])

  const startSession = useCallback(async () => {
    transportRef.current?.disconnect('restart')
    transportRef.current = null
    setError('')
    setReason(undefined)
    setMuted(false)
    setState('connecting')
    try {
      const grant = await realtimeStart()
      const transport = createRealtimeTransport(grant)
      transportRef.current = transport
      await transport.connect(grant, handleEvent)
    } catch (err) {
      setState('closed')
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [handleEvent])

  useEffect(() => {
    void startSession()
    return () => {
      transportRef.current?.disconnect('unmount')
      transportRef.current = null
    }
  }, [startSession])

  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [items])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        transportRef.current?.disconnect('user')
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const toggleMute = (): void => {
    const next = !muted
    setMuted(next)
    transportRef.current?.setMuted(next)
  }

  const endCall = (): void => {
    transportRef.current?.disconnect('user')
    onClose()
  }

  const activeLevel = state === 'speaking' ? levels.output : muted ? 0 : levels.input
  const orbStyle = { '--orb-scale': (1 + Math.min(0.35, activeLevel * 0.35)).toFixed(3) } as CSSProperties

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
            : L('ui.voiceConversation.stateClosed')

  return (
    <div className="modal-backdrop voice-conv-backdrop" role="dialog" aria-modal="true" aria-label={L('ui.voiceConversation.title')}>
      <div className="voice-conv-modal">
        <header className="voice-conv-modal__head">
          <div className="voice-conv-modal__title">
            <strong>{L('ui.voiceConversation.title')}</strong>
            <span className={`voice-conv-status is-${state}`}>{stateLabel}</span>
          </div>
          <button type="button" className="icon-btn" aria-label={L('ui.voiceConversation.close')} onClick={endCall}>
            <Icon name="x" size={15} />
          </button>
        </header>

        <div className="voice-conv-modal__stage">
          <div className={`voice-orb is-${state} ${muted ? 'is-muted' : ''}`} style={orbStyle} aria-hidden>
            <div className="voice-orb__ring" />
            <div className="voice-orb__core" />
          </div>
          <p className="voice-conv-modal__hint muted small">
            {state === 'listening' && !muted
              ? L('ui.voiceConversation.speakNormally')
              : state === 'speaking'
                ? L('ui.voiceConversation.interruptAnytime')
                : state === 'connecting'
                  ? L('ui.voiceConversation.connectingHint')
                  : reason === 'idle'
                    ? L('ui.voiceConversation.closedBySilenceHint')
                    : ''}
          </p>
        </div>

        {error && (
          <div className="voice-conv-modal__error">
            <p className="field__error">{error}</p>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => {
                onClose()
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
            <p className="voice-transcript__empty muted small">{L('ui.voiceConversation.transcriptEmpty')}</p>
          ) : (
            items.map((item) => (
              <div key={item.id} className={`voice-transcript__item is-${item.role} ${item.final ? 'is-final' : 'is-live'}`}>
                <span className="voice-transcript__who">
                  {item.role === 'user' ? L('ui.voiceConversation.you') : L('ui.voiceConversation.assistant')}
                </span>
                <p>{item.text}</p>
              </div>
            ))
          )}
        </div>

        <footer className="voice-conv-modal__foot">
          {state !== 'closed' ? (
            <>
              <button
                type="button"
                className={`btn btn--sm ${muted ? 'btn--primary' : 'btn--ghost'}`}
                onClick={toggleMute}
                disabled={state === 'connecting'}
              >
                <Icon name="mic" size={14} /> {muted ? L('ui.voiceConversation.unmute') : L('ui.voiceConversation.mute')}
              </button>
              <button type="button" className="btn btn--danger btn--sm" onClick={endCall}>
                {L('ui.voiceConversation.end')}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn--primary btn--sm" onClick={() => void startSession()}>
                {L('ui.voiceConversation.reconnect')}
              </button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={endCall}>
                {L('ui.voiceConversation.close')}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  )
}

export function VoiceConversationButton(): ReactNode {
  const enabled = useStore((s) => !!s.settings.realtime?.enabled)
  const provider = useStore((s) => s.settings.realtime?.provider ?? DEFAULT_REALTIME_PROVIDER)
  const hasKey = useStore((s) => !!s.settings.realtimeKeys?.[provider])
  const [open, setOpen] = useState(false)

  if (!canRecord() || !enabled) return null

  return (
    <>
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
          setOpen(true)
        }}
      >
        <Icon name="phone" size={15} />
      </button>
      {open && createPortal(<VoiceConversationModal onClose={() => setOpen(false)} />, document.body)}
    </>
  )
}
