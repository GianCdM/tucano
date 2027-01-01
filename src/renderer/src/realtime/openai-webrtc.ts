// OpenAI Realtime over WebRTC: the mic goes up as a WebRTC track and the voice comes back as one, so the
// browser's own echo canceller sees both (no loopback, unlike Gemini's WebSocket audio). Events (transcripts,
// tool calls, turn changes) go over the "oai-events" data channel. The session was set up in the core with the
// client secret (core/realtime/openai.ts); here the call only opens, talks and closes.
// https://developers.openai.com/api/docs/guides/realtime-webrtc
import { L } from '../../../shared/lang'
import { openaiErrorOf, openaiProblem, type OpenAiErrorBody } from '../../../shared/openai-realtime'
import type { RealtimeSessionGrant } from '../../../shared/realtime'
import { scheduleCue, type CueKind } from './cue'
import { rmsOf } from './level'
import type { RealtimeEvent, RealtimeTransport } from './transport'

type WebRtcGrant = Extract<RealtimeSessionGrant, { transport: 'webrtc' }>

const SPEECH_RMS_THRESHOLD = 0.015
const LEVEL_EVERY_MS = 100
const OPEN_TIMEOUT_MS = 15_000
// A dropped network may come back on its own (Wi-Fi to cellular); past this, the call is over.
const DISCONNECTED_MS = 8_000
// The person's line is transcribed apart from the reply and often lands after Eco starts: Eco's line waits
// for it, up to this long, so the screen and the saved call keep who spoke first.
const HOLD_REPLY_MS = 2_000
const HOLD_RELAY_MS = 8_000

export interface WebRtcDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>
  peer: () => RTCPeerConnection
  audio: () => HTMLAudioElement
  audioContext: () => AudioContext
}

const browserDeps = (): WebRtcDeps => ({
  fetch: (input, init) => fetch(input, init),
  peer: () => new RTCPeerConnection(),
  audio: () => {
    const el = document.createElement('audio')
    el.autoplay = true
    return el
  },
  audioContext: () => new AudioContext()
})

interface ServerEvent {
  type?: string
  item_id?: string
  response_id?: string
  delta?: string
  transcript?: string
  call_id?: string
  name?: string
  arguments?: string
  error?: OpenAiErrorBody
  response?: { status?: string; status_details?: { error?: OpenAiErrorBody } }
}

// The SDP exchange is its own step, so a provider that does it in the core (GPT-Live's /v1/live/sessions takes
// the API key) can swap it without touching the rest of the call.
export async function realtimeAnswer(grant: WebRtcGrant, offer: string, doFetch: WebRtcDeps['fetch']): Promise<string> {
  const res = await doFetch(grant.endpoint, {
    method: 'POST',
    body: offer,
    headers: { Authorization: `Bearer ${grant.clientSecret}`, 'Content-Type': 'application/sdp' }
  })
  if (!res.ok) throw new Error(openaiProblem(res.status, await openaiErrorOf(res), grant.model).message)
  return res.text()
}

export class OpenAIWebRtcTransport implements RealtimeTransport {
  private readonly deps: WebRtcDeps
  private pc: RTCPeerConnection | null = null
  private dc: RTCDataChannel | null = null
  private stream: MediaStream | null = null
  private audioEl: HTMLAudioElement | null = null
  private ctx: AudioContext | null = null
  private inMeter: AnalyserNode | null = null
  private outMeter: AnalyserNode | null = null
  private levelTimer: ReturnType<typeof setInterval> | null = null
  private outputTimer: ReturnType<typeof setTimeout> | null = null
  private gateTimer: ReturnType<typeof setTimeout> | null = null
  private dropTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimeoutMs = 60_000
  private lastHeardAt = 0
  private model = ''
  private muted = false
  private gated = false // the mic held off while a tone plays (see cue)
  private closed = false
  private opened = false
  private speaking = false
  private playbackResponseId: string | undefined
  private responding = false // a response is being generated: a new response.create would be refused
  private responseWanted = false
  private userSpeaking = false
  private callGen = 0
  private callGens = new Map<string, number>()
  private openCalls = new Set<string>()
  private heard = new Map<string, string>() // the person's line so far, by item
  private said = new Map<string, string>() // Eco's line so far, by item
  private unheard = new Set<string>() // the person's items still being transcribed
  private held: RealtimeEvent[] = [] // Eco's lines and Tuca handoffs waiting for transcriptions
  private transcriptFailed = false
  private holdTimer: ReturnType<typeof setTimeout> | null = null
  private onEvent: ((e: RealtimeEvent) => void) | null = null

  constructor(deps?: Partial<WebRtcDeps>) {
    this.deps = { ...browserDeps(), ...deps }
  }

  async connect(grant: RealtimeSessionGrant, onEvent: (e: RealtimeEvent) => void): Promise<void> {
    if (grant.transport !== 'webrtc' || grant.provider !== 'openai') throw new Error(L('ui.voiceConversation.unsupportedTransport'))
    this.closed = false
    this.opened = false
    this.onEvent = onEvent
    this.model = grant.model
    this.idleTimeoutMs = grant.idleTimeoutSec * 1000
    onEvent({ type: 'state', state: 'connecting' })

    if (!navigator.mediaDevices?.getUserMedia) throw new Error(L('ui.voiceConversation.microphoneUnavailable'))
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    })
    // A user may end the call while the browser is asking for microphone access.
    if (this.closed) {
      stream.getTracks().forEach((track) => track.stop())
      return
    }
    this.stream = stream
    // For the levels the orb shows and for the tones; started now, from the person's click.
    const ctx = this.deps.audioContext()
    this.ctx = ctx
    if (ctx.state === 'suspended') void ctx.resume()
    this.inMeter = this.meter(ctx, stream)

    const pc = this.deps.peer()
    this.pc = pc
    const audioEl = this.deps.audio()
    this.audioEl = audioEl
    pc.ontrack = (e) => {
      const remote = e.streams[0]
      if (!remote || this.closed) return
      audioEl.srcObject = remote
      void audioEl.play?.()?.catch(() => {})
      if (this.ctx) this.outMeter = this.meter(this.ctx, remote)
    }
    for (const track of stream.getAudioTracks()) pc.addTrack(track, stream)
    const dc = pc.createDataChannel('oai-events')
    this.dc = dc

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const fail = (message: string): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(new Error(message))
        }
        const timer = setTimeout(() => fail(L('ui.voiceConversation.connectionFailed')), OPEN_TIMEOUT_MS)
        dc.onopen = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        dc.onmessage = (e) => this.handle(e.data)
        dc.onclose = () => {
          if (!settled) fail(L('ui.voiceConversation.connectionFailed'))
          else if (!this.closed) {
            this.releaseHeld()
            this.cleanup()
            this.onEvent?.({ type: 'state', state: 'closed', reason: 'closed' })
          }
        }
        pc.onconnectionstatechange = () => {
          const st = pc.connectionState
          if (st === 'failed') {
            if (!settled) fail(L('ui.voiceConversation.connectionFailed'))
            else this.lost()
          } else if (st === 'disconnected' && settled && !this.dropTimer) {
            this.dropTimer = setTimeout(() => {
              this.dropTimer = null
              if (pc.connectionState !== 'connected') this.lost()
            }, DISCONNECTED_MS)
          } else if (st === 'connected' && this.dropTimer) {
            clearTimeout(this.dropTimer)
            this.dropTimer = null
          }
        }
        void (async () => {
          const offer = await pc.createOffer()
          await pc.setLocalDescription(offer)
          const answer = await realtimeAnswer(grant, offer.sdp ?? '', this.deps.fetch)
          if (settled) return
          await pc.setRemoteDescription({ type: 'answer', sdp: answer })
        })().catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)))
      })
    } catch (err) {
      this.cleanup()
      throw err
    }

    if (this.closed) return
    this.opened = true
    this.levelTimer = setInterval(() => this.emitLevels(), LEVEL_EVERY_MS)
    this.resetIdleTimer()
    this.onEvent?.({ type: 'state', state: 'listening' })
  }

  private meter(ctx: AudioContext, stream: MediaStream): AnalyserNode | null {
    try {
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 1024
      ctx.createMediaStreamSource(stream).connect(analyser)
      return analyser
    } catch {
      return null // the levels are for the orb only; the call goes on without them
    }
  }

  private emitLevels(): void {
    if (this.closed) return
    const input = this.muted ? 0 : rmsOf(this.inMeter)
    if (input >= SPEECH_RMS_THRESHOLD) {
      this.resetIdleTimer()
      if (this.speaking && this.audioEl) this.audioEl.muted = true
    }
    const output = this.speaking ? Math.min(1, rmsOf(this.outMeter) * 5) : 0
    this.onEvent?.({ type: 'level', input: Math.min(1, input * 6), output })
  }

  private send(event: Record<string, unknown>): void {
    if (this.closed || this.dc?.readyState !== 'open') return
    this.dc.send(JSON.stringify(event))
  }

  private handle(data: unknown): void {
    if (this.closed || typeof data !== 'string') return
    let ev: ServerEvent
    try {
      ev = JSON.parse(data) as ServerEvent
    } catch {
      return
    }
    switch (ev.type) {
      case 'input_audio_buffer.speech_started':
        this.userSpeaking = true
        if (this.audioEl) this.audioEl.muted = true
        this.callGen++
        this.resetIdleTimer()
        this.onEvent?.({ type: 'speech-start', role: 'user', at: Date.now(), turnId: ev.item_id })
        return
      case 'input_audio_buffer.speech_stopped':
        this.userSpeaking = false
        this.resetIdleTimer()
        return
      case 'input_audio_buffer.committed':
        this.userSpeaking = false
        if (ev.item_id) {
          this.onEvent?.({ type: 'speech-start', role: 'user', at: Date.now(), turnId: ev.item_id })
          if (!this.unheard.size) this.transcriptFailed = false
          this.unheard.add(ev.item_id)
        }
        return
      case 'output_audio_buffer.started':
        this.resetIdleTimer()
        this.speaking = true
        this.playbackResponseId = ev.response_id
        if (this.audioEl) this.audioEl.muted = this.userSpeaking
        this.onEvent?.({ type: 'speech-start', role: 'assistant', at: Date.now(), turnId: ev.response_id })
        this.onEvent?.({ type: 'state', state: 'speaking' })
        return
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        if (!this.speaking || (ev.response_id && this.playbackResponseId && ev.response_id !== this.playbackResponseId)) return
        this.speaking = false
        this.playbackResponseId = undefined
        this.resetIdleTimer()
        // A speech detection event can arrive before playback is actually cleared.
        if (ev.type === 'output_audio_buffer.cleared') this.onEvent?.({ type: 'interrupted' })
        this.onEvent?.({ type: 'level', input: 0, output: 0 })
        this.onEvent?.({ type: 'state', state: 'listening' })
        return
      case 'conversation.item.input_audio_transcription.delta':
        this.line('user', this.heard, ev.item_id, ev.delta)
        return
      case 'conversation.item.input_audio_transcription.completed':
        this.finish('user', this.heard, ev.item_id, ev.transcript)
        return
      case 'conversation.item.input_audio_transcription.failed':
        this.transcriptFailed = true
        this.heard.delete(ev.item_id ?? '')
        this.unheard.delete(ev.item_id ?? '')
        if (!this.unheard.size) this.releaseHeld()
        return
      case 'response.output_audio_transcript.delta':
        this.line('assistant', this.said, ev.item_id, ev.delta)
        return
      case 'response.output_audio_transcript.done':
        this.finish('assistant', this.said, ev.item_id, ev.transcript, ev.response_id)
        return
      case 'response.created':
        this.responding = true
        return
      case 'response.done': {
        this.responding = false
        const failed = ev.response?.status === 'failed' ? ev.response.status_details?.error : undefined
        if (failed && this.fatal(failed)) return
        if (this.responseWanted && this.openCalls.size === 0) {
          this.responseWanted = false
          this.send({ type: 'response.create' })
        }
        return
      }
      case 'response.function_call_arguments.done': {
        this.resetIdleTimer()
        if (!ev.call_id || !ev.name) return
        if (this.openCalls.has(ev.call_id)) return
        let args: Record<string, unknown> = {}
        try {
          const parsed: unknown = JSON.parse(ev.arguments || '{}')
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>
        } catch {
          // a call with arguments that don't parse runs with none; the tool says what's missing
        }
        this.openCalls.add(ev.call_id)
        this.callGens.set(ev.call_id, this.callGen)
        const call: RealtimeEvent = { type: 'tool_call', callId: ev.call_id, name: ev.name, args }
        if ((ev.name === 'relay_to_tuca' || ev.name === 'send_message') && this.unheard.size > 0) this.hold(call, HOLD_RELAY_MS)
        else this.deliver(call)
        return
      }
      case 'error':
        if (ev.error?.code === 'conversation_already_has_active_response') {
          this.responseWanted = true // asked while one was still going: asked again when it ends
          return
        }
        if (ev.error && this.fatal(ev.error)) return
        console.warn('[voice] openai', ev.error?.code ?? '', ev.error?.message ?? '')
        return
    }
  }

  // A key refused, no credit or a model unavailable ends the call, said so; anything else the session survives.
  private fatal(err: OpenAiErrorBody): boolean {
    const problem = openaiProblem(undefined, err, this.model)
    if (problem.kind === 'other') return false
    this.onEvent?.({ type: 'error', message: problem.message, fatal: true })
    this.disconnect('error')
    return true
  }

  private line(role: 'user' | 'assistant', lines: Map<string, string>, item: string | undefined, delta: string | undefined): void {
    if (!delta) return
    this.resetIdleTimer()
    const key = item ?? ''
    const text = (lines.get(key) ?? '') + delta
    lines.set(key, text)
    this.emitLine({ type: 'transcript', role, text, final: false })
  }

  private finish(role: 'user' | 'assistant', lines: Map<string, string>, item: string | undefined, transcript: string | undefined, responseId?: string): void {
    const key = item ?? ''
    const text = transcript ?? lines.get(key) ?? ''
    lines.delete(key)
    const turnId = role === 'user' ? item : responseId
    if (text.trim()) this.emitLine({ type: 'transcript', role, text, final: true, ...(turnId ? { turnId } : {}) })
    else if (role === 'user') this.transcriptFailed = true
    if (role === 'user' && this.unheard.delete(key) && this.unheard.size === 0) this.releaseHeld()
  }

  private emitLine(e: Extract<RealtimeEvent, { type: 'transcript' }>): void {
    if (e.role === 'user' || this.unheard.size === 0) {
      this.onEvent?.(e)
      return
    }
    // The history still waits for the input transcript. Playback can already
    // be audible, so send the reply to the bar on a separate path.
    this.onEvent?.({ type: 'output-caption', text: e.text })
    this.hold(e, HOLD_REPLY_MS)
  }

  private hold(event: RealtimeEvent, delay: number): void {
    this.held.push(event)
    if (this.holdTimer && delay === HOLD_REPLY_MS) return
    if (this.holdTimer) clearTimeout(this.holdTimer)
    this.holdTimer = setTimeout(() => {
      this.transcriptFailed = true
      this.unheard.clear()
      this.releaseHeld()
    }, delay)
  }

  private deliver(event: RealtimeEvent): void {
    if (event.type === 'tool_call' && (event.name === 'relay_to_tuca' || event.name === 'send_message')) {
      if (this.closed) return
      if (this.transcriptFailed) {
        this.sendToolResult(event.callId, { error: L('ui.voiceConversation.noRelayTranscript') })
        return
      }
    }
    this.onEvent?.(event)
  }

  private releaseHeld(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer)
    this.holdTimer = null
    const held = this.held
    this.held = []
    for (const e of held) this.deliver(e)
  }

  private lost(): void {
    if (this.closed) return
    this.onEvent?.({ type: 'error', message: L('ui.voiceConversation.connectionLost'), fatal: true })
    this.disconnect('error')
  }

  // A reply after a tool result or a note: once every call of the turn has its result, and never on top of
  // one still going (it would be refused).
  private requestResponse(): void {
    if (this.userSpeaking || this.openCalls.size > 0) return
    if (this.responding) {
      this.responseWanted = true
      return
    }
    this.send({ type: 'response.create' })
  }

  private resetIdleTimer(): void {
    this.lastHeardAt = Date.now()
    this.armIdleTimer(this.idleTimeoutMs)
  }

  private armIdleTimer(ms: number): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (this.closed || !this.opened || this.idleTimeoutMs <= 0) return
    this.idleTimer = setTimeout(() => {
      if (!this.closed && !this.speaking) this.disconnect('idle')
    }, ms)
  }

  setIdleTimeout(ms: number): void {
    if (ms === this.idleTimeoutMs) return
    this.idleTimeoutMs = ms
    if (!this.idleTimer) return
    this.armIdleTimer(Math.max(0, this.lastHeardAt + ms - Date.now()))
  }

  private applyMic(): void {
    // A disabled track sends silence: the server's turn detection hears the sentence end, no message needed.
    for (const t of this.stream?.getAudioTracks() ?? []) t.enabled = !this.muted && !this.gated
  }

  setMuted(muted: boolean): void {
    this.muted = muted
    this.applyMic()
    if (muted) this.emitLevels()
  }

  sendToolResult(callId: string, result: unknown): void {
    if (this.closed) return
    this.resetIdleTimer()
    this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: JSON.stringify(result ?? null) } })
    this.openCalls.delete(callId)
    const gen = this.callGens.get(callId)
    this.callGens.delete(callId)
    if (this.userSpeaking || (gen !== undefined && gen !== this.callGen)) return
    this.requestResponse()
  }

  // quiet: added to what Eco knows with no reply asked for, so it says nothing, and the silence goes on counting.
  injectNote(text: string, opts?: { quiet?: boolean; userInput?: boolean }): void {
    if (this.closed) return
    if (opts?.userInput && !this.unheard.size) this.transcriptFailed = false
    this.send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
    if (opts?.quiet) return
    this.resetIdleTimer()
    this.requestResponse()
  }

  // Tones play in the page, outside WebRTC, where Chromium's echo canceller doesn't see them: the mic is held
  // off while one plays, so the model doesn't take it for speech (and answer it). After the call, the context
  // stays up for as long as the tone lasts, as in the Gemini transport.
  cue(kind: CueKind): void {
    const ctx = this.ctx
    if (!ctx) return
    if (ctx.state === 'suspended') void ctx.resume()
    const end = scheduleCue(ctx, ctx.destination, kind)
    const ms = Math.max(0, end - ctx.currentTime) * 1000 + 100
    if (this.closed) {
      this.releaseOutput(ms)
      return
    }
    this.gated = true
    this.applyMic()
    if (this.gateTimer) clearTimeout(this.gateTimer)
    this.gateTimer = setTimeout(() => {
      this.gateTimer = null
      this.gated = false
      this.applyMic()
    }, ms)
  }

  private releaseOutput(afterMs: number): void {
    if (this.outputTimer) clearTimeout(this.outputTimer)
    const ctx = this.ctx
    if (!ctx) return
    this.outputTimer = setTimeout(() => {
      this.outputTimer = null
      void ctx.close()
      if (this.ctx === ctx) {
        this.ctx = null
        this.inMeter = null
        this.outMeter = null
      }
    }, afterMs)
  }

  disconnect(reason = 'user'): void {
    if (this.closed) return
    this.held = this.held.filter((event) => event.type !== 'tool_call')
    this.releaseHeld() // Keep Eco's last lines without forwarding a request after hang-up.
    this.cleanup()
    this.onEvent?.({ type: 'state', state: 'closed', reason })
  }

  // The mic and the connection stop now; only the page's audio context lingers, for the end tone.
  private cleanup(): void {
    this.closed = true
    for (const t of [this.idleTimer, this.gateTimer, this.dropTimer, this.holdTimer]) if (t) clearTimeout(t)
    this.idleTimer = this.gateTimer = this.dropTimer = this.holdTimer = null
    this.held = []
    this.unheard.clear()
    if (this.levelTimer) clearInterval(this.levelTimer)
    this.levelTimer = null
    this.speaking = false
    this.userSpeaking = false
    this.callGens.clear()
    this.openCalls.clear()
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    try {
      this.dc?.close()
      this.pc?.close()
    } catch {
      // already closed
    }
    this.dc = null
    this.pc = null
    if (this.audioEl) this.audioEl.srcObject = null
    this.audioEl = null
    this.releaseOutput(0)
  }
}
