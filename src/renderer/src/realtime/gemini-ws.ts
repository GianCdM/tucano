// Gemini Live WebSocket transport: 16 kHz mono PCM16 capture, 24 kHz PCM16 queued playback,
// native barge-in interruption, live input/output transcription, and automatic idle disconnect.
import { L } from '../../../shared/lang'
import type { RealtimeSessionGrant } from '../../../shared/realtime'
import type { RealtimeEvent, RealtimeTransport } from './transport'
import { routeThroughWebRtc, type AecLoopback } from './aec-loopback'
import { scheduleCue, type CueKind } from './cue'
import { rmsOf } from './level'

const INPUT_RATE = 16_000
const OUTPUT_RATE = 24_000
const PLAYBACK_METER_MS = 100
const SPEECH_RMS_THRESHOLD = 0.015
const SPEECH_PAUSE_MS = 430
const ECHO_TAIL_MS = 400
const INPUT_TRANSCRIPT_GRACE_MS = 2500
const RELAY_TRANSCRIPT_TIMEOUT_MS = 8_000
const RELAY_TRANSCRIPT_SETTLE_MS = 750

// Average native samples into 16 kHz PCM. Keep a partial sample across callbacks
// so device rates like 44.1 kHz don't lose time at every buffer boundary.
function captureResampler(sampleRate: number): (input: Float32Array) => Float32Array {
  let filled = 0
  let sum = 0
  return (input) => {
    if (sampleRate === INPUT_RATE) return input
    const output = new Float32Array(Math.floor((input.length * INPUT_RATE + filled) / sampleRate))
    let index = 0
    for (const sample of input) {
      let remaining = INPUT_RATE
      while (remaining > 0) {
        const weight = Math.min(remaining, sampleRate - filled)
        filled += weight
        sum += sample * weight
        remaining -= weight
        if (filled === sampleRate) {
          output[index++] = sum / sampleRate
          filled = sum = 0
        }
      }
    }
    return output
  }
}

function floatToPcm16Base64(samples: Float32Array): { b64: string; rms: number } {
  const buf = new ArrayBuffer(samples.length * 2)
  const view = new DataView(buf)
  let sumSq = 0
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!))
    sumSq += s * s
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true)
  }
  const bytes = new Uint8Array(buf)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return { b64: btoa(binary), rms: Math.sqrt(sumSq / (samples.length || 1)) }
}

function pcm16Base64ToFloat(b64: string): Float32Array {
  const binary = atob(b64)
  const len = Math.floor(binary.length / 2)
  const samples = new Float32Array(len)
  for (let i = 0; i < len; i++) {
    const lo = binary.charCodeAt(i * 2)
    const hi = binary.charCodeAt(i * 2 + 1)
    let val = lo | (hi << 8)
    if (val >= 0x8000) val -= 0x10000
    samples[i] = val / 0x8000
  }
  return samples
}

interface GeminiServerMessage {
  setupComplete?: Record<string, unknown>
  serverContent?: {
    interrupted?: boolean
    turnComplete?: boolean
    inputTranscription?: { text?: string; finished?: boolean }
    interimInputTranscription?: { text?: string }
    outputTranscription?: { text?: string; finished?: boolean }
    modelTurn?: {
      parts?: Array<{
        text?: string
        inlineData?: { mimeType?: string; data?: string }
      }>
    }
  }
  toolCall?: {
    functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>
  }
  toolCallCancellation?: { ids?: string[] }
}

// Why a call didn't open, as the person can act on it. A model that doesn't exist or isn't open to this key is
// refused at setup with Google's words ("models/x is not found for API version v1alpha, or is not supported
// for bidiGenerateContent"): said plainly, with the field that changes it, and Google's words after.
export function setupError(reason: string, model: string): string {
  if (!reason) return L('ui.voiceConversation.connectionClosed')
  if (/\bmodels?\b/i.test(reason) && /not found|not supported|unsupported|permission|access|denied/i.test(reason))
    return L('ui.voiceConversation.modelUnavailable', { model: model.replace(/^models\//, ''), detail: reason })
  return reason
}

export class GeminiWebSocketTransport implements RealtimeTransport {
  private ws: WebSocket | null = null
  private stream: MediaStream | null = null
  private inCtx: AudioContext | null = null
  private outCtx: AudioContext | null = null
  private outBus: GainNode | null = null
  private outMeter: AnalyserNode | null = null
  private meterTimer: ReturnType<typeof setInterval> | undefined
  private inputLevel = 0
  private loopback: AecLoopback | null = null
  private outputTimer: ReturnType<typeof setTimeout> | null = null
  private processor: ScriptProcessorNode | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private activeSources = new Set<AudioBufferSourceNode>()
  private nextPlayTime = 0
  private outputStarted = false
  private lastMicSpeechAt = -Infinity
  private lastPlaybackAt = -Infinity
  private playbackRms = 0
  private discardOutput = false
  private muted = false
  private closed = false
  private setupDone = false
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimeoutMs = 60_000
  private lastHeardAt = 0 // the last thing said either way: the silence counts from it
  private onEvent: ((e: RealtimeEvent) => void) | null = null
  private lastInputText = ''
  private inputFinal = false
  private waitingRelay: Array<Extract<RealtimeEvent, { type: 'tool_call' }>> = []
  private relayTimer: ReturnType<typeof setTimeout> | undefined
  private relaySettleTimer: ReturnType<typeof setTimeout> | undefined
  private cancelledCalls = new Set<string>()
  private callNames = new Map<string, string>()
  private callBatches: Array<{ ids: Set<string>; responses: Array<{ id: string; name?: string; response: { output: unknown } }> }> = []
  private lastOutputText = ''

  async connect(grant: RealtimeSessionGrant, onEvent: (e: RealtimeEvent) => void): Promise<void> {
    if (grant.transport !== 'websocket' || grant.provider !== 'gemini') {
      throw new Error(L('ui.voiceConversation.unsupportedTransport'))
    }
    this.closed = false
    this.setupDone = false
    this.onEvent = onEvent
    this.idleTimeoutMs = grant.idleTimeoutSec * 1000
    this.lastInputText = ''
    this.inputFinal = false
    this.lastMicSpeechAt = this.lastPlaybackAt = -Infinity
    this.playbackRms = 0
    this.lastOutputText = ''
    this.cancelledCalls.clear()
    this.callNames.clear()
    this.callBatches = []
    this.inputLevel = 0
    onEvent({ type: 'state', state: 'connecting' })

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(L('ui.voiceConversation.microphoneUnavailable'))
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    })
    // A user may end the call while the browser is asking for microphone access.
    if (this.closed) {
      stream.getTracks().forEach((track) => track.stop())
      return
    }
    this.stream = stream
    // Negotiate output in parallel with the socket, before the mic and join tone go live.
    const outputReady = this.prepareOutput()

    const wsUrl = `${grant.url}?access_token=${encodeURIComponent(grant.token)}`
    const ws = new WebSocket(wsUrl)
    this.ws = ws

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const fail = (message: string): void => {
        if (settled) return
        settled = true
        reject(new Error(message))
      }

      ws.onopen = () => {
        const setup: Record<string, unknown> = {
          model: grant.model,
          generationConfig: {
            responseModalities: ['AUDIO'],
            ...(grant.voice
              ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: grant.voice } } } }
              : {})
          },
          systemInstruction: { parts: [{ text: grant.systemPrompt }] },
          inputAudioTranscription: grant.language ? { languageCodes: [grant.language] } : {},
          outputAudioTranscription: {},
          contextWindowCompression: {
            slidingWindow: { targetTokens: String(grant.compressionTokens) }
          }
        }
        if (grant.tools.length > 0) {
          setup.tools = [{ functionDeclarations: grant.tools }]
        }
        ws.send(JSON.stringify({ setup }))
      }

      ws.onmessage = async (event) => {
        if (this.closed) return
        const text = typeof event.data === 'string' ? event.data : await (event.data as Blob).text()
        let msg: GeminiServerMessage
        try {
          msg = JSON.parse(text) as GeminiServerMessage
        } catch {
          return
        }

        if (msg.setupComplete && !this.setupDone) {
          await outputReady
          if (this.closed || settled) return
          this.setupDone = true
          if (grant.recentTurns.length > 0) {
            ws.send(
              JSON.stringify({
                clientContent: {
                  turns: grant.recentTurns.map((t) => ({
                    role: t.role === 'user' ? 'user' : 'model',
                    parts: [{ text: t.text }]
                  })),
                  turnComplete: false
                }
              })
            )
          }
          this.startAudioCapture()
          this.resetIdleTimer()
          this.onEvent?.({ type: 'state', state: 'listening' })
          if (!settled) {
            settled = true
            resolve()
          }
          return
        }

        if (this.setupDone) this.handleServerMessage(msg)
      }

      ws.onerror = () => {
        if (!settled) {
          // The close right after says why (a model refused): it goes first when there is one.
          setTimeout(() => fail(L('ui.voiceConversation.connectionFailed')), 50)
        } else if (!this.closed) {
          this.onEvent?.({ type: 'error', message: L('ui.voiceConversation.connectionLost'), fatal: true })
          this.disconnect('error')
        }
      }

      ws.onclose = (ev) => {
        if (!settled) {
          fail(setupError(ev.reason, grant.model))
          return
        }
        if (!this.closed) {
          this.cleanup()
          this.onEvent?.({ type: 'state', state: 'closed', reason: ev.reason || 'closed' })
        }
      }
    })
  }

  private startAudioCapture(): void {
    if (!this.stream || this.closed) return
    const ctx = new AudioContext()
    const resample = captureResampler(ctx.sampleRate)
    this.inCtx = ctx
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
    const source = ctx.createMediaStreamSource(this.stream)
    this.source = source
    // ScriptProcessor avoids loading a separate worklet file under the app's restricted CSP.
    const processor = ctx.createScriptProcessor(4096, 1, 1)
    this.processor = processor

    processor.onaudioprocess = (e) => {
      if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN || !this.setupDone) return
      if (this.muted) return
      const data = e.inputBuffer.getChannelData(0)
      const samples = resample(data)
      const { b64, rms } = floatToPcm16Base64(samples)
      const now = Date.now()
      const playing = rmsOf(this.outMeter)
      if (playing >= SPEECH_RMS_THRESHOLD) {
        this.playbackRms = playing
        this.lastPlaybackAt = now
      }
      // The browser's canceller may leave a delayed playback signal on a Bluetooth speaker.
      // Use the actual output level, including its tail, before treating leakage as barge-in.
      const echo = now - this.lastPlaybackAt < ECHO_TAIL_MS && rms < this.playbackRms * 0.65
      const heard = !echo && rms >= SPEECH_RMS_THRESHOLD
      if (heard) {
        if (now - this.lastMicSpeechAt >= SPEECH_PAUSE_MS && !this.lastInputText) this.inputFinal = false
        this.lastMicSpeechAt = now
        this.resetIdleTimer()
        if (this.outputStarted || this.activeSources.size) {
          this.discardOutput = this.outputStarted
          this.outputStarted = false
          this.flushPlayback()
          this.onEvent?.({ type: 'interrupted' })
          this.playbackEnded()
        }
      }
      this.inputLevel = heard ? Math.min(1, rms * 6) : 0
      this.emitLevels()
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              data: heard || (!echo && now - this.lastMicSpeechAt < SPEECH_PAUSE_MS)
                ? b64
                : btoa('\0'.repeat(samples.length * 2)),
              mimeType: `audio/pcm;rate=${INPUT_RATE}`
            }
          }
        })
      )
    }

    source.connect(processor)
    processor.connect(ctx.destination)
  }

  private handleServerMessage(msg: GeminiServerMessage): void {
    const content = msg.serverContent
    if (content) {
      if (content.interrupted) {
        this.outputStarted = false
        this.discardOutput = false
        this.flushPlayback()
        this.onEvent?.({ type: 'interrupted' })
        this.playbackEnded()
      }

      // Interim updates can revise a hypothesis. Keep them out of the final
      // transcript accumulator and the relay's transcript-settling logic.
      const heardInput = !this.inCtx || !!this.lastInputText || Date.now() - this.lastMicSpeechAt < INPUT_TRANSCRIPT_GRACE_MS
      if (heardInput && content.interimInputTranscription?.text !== undefined) {
        this.resetIdleTimer()
        this.onEvent?.({ type: 'input-caption', text: content.interimInputTranscription.text })
      }

      if (heardInput && content.inputTranscription) {
        this.resetIdleTimer()
        // Pieces carry their own spacing (one may end in a space, another cut a word in half): kept raw,
        // trimmed only where the line is shown and saved.
        this.lastInputText += content.inputTranscription.text ?? ''
        if (content.inputTranscription.finished) this.finishInput()
        else {
          this.onEvent?.({ type: 'transcript', role: 'user', text: this.lastInputText, final: false })
          this.waitForInputToSettle()
        }
      }

      if (content.outputTranscription?.text) {
        this.resetIdleTimer()
        this.lastOutputText += content.outputTranscription.text
        this.onEvent?.({
          type: 'transcript',
          role: 'assistant',
          text: this.lastOutputText,
          final: !!content.outputTranscription.finished
        })
        if (content.outputTranscription.finished) this.lastOutputText = ''
      }

      const parts = content.modelTurn?.parts ?? []
      for (const part of parts) {
        if (part.inlineData?.data && part.inlineData.mimeType?.startsWith('audio/pcm')) {
          this.resetIdleTimer()
          if (Date.now() - this.lastMicSpeechAt < 250) this.discardOutput = true
          if (!this.discardOutput) this.enqueuePcm(part.inlineData.data)
        }
      }

      if (content.turnComplete) {
        const hadAudio = this.outputStarted
        this.outputStarted = false
        this.discardOutput = false
        this.onEvent?.({ type: 'input-caption', text: '' })
        // Gemini's model turn and its input transcription are independent streams.
        if (!this.waitingRelay.length) {
          this.finishInput()
          this.inputFinal = false
        }
        if (this.lastOutputText.trim()) {
          this.onEvent?.({ type: 'transcript', role: 'assistant', text: this.lastOutputText, final: true })
          this.lastOutputText = ''
        }
        this.onEvent?.({ type: 'output-complete' })
        if (hadAudio && this.activeSources.size === 0) this.playbackEnded()
      }
    }

    if (msg.toolCall?.functionCalls) {
      this.resetIdleTimer()
      const valid = msg.toolCall.functionCalls.filter((fc): fc is { id: string; name: string; args?: Record<string, unknown> } => !!fc.id && !!fc.name)
      if (valid.length > 1) {
        this.callBatches.push({ ids: new Set(valid.map((fc) => fc.id)), responses: [] })
      }
      for (const fc of valid) {
        this.callNames.set(fc.id, fc.name)
        const call = { type: 'tool_call' as const, callId: fc.id, name: fc.name, args: fc.args ?? {} }
        if (fc.name !== 'relay_to_tuca' && fc.name !== 'send_message') this.onEvent?.(call)
        else if (this.inputFinal && !this.lastInputText) {
          this.inputFinal = false
          this.onEvent?.(call)
        } else {
          this.inputFinal = false
          this.waitingRelay.push(call)
          this.relayTimer ??= setTimeout(() => this.releaseRelay(), RELAY_TRANSCRIPT_TIMEOUT_MS)
          this.waitForInputToSettle()
        }
      }
    }
    if (msg.toolCallCancellation?.ids?.length) {
      const cancelled = new Set(msg.toolCallCancellation.ids)
      for (const id of cancelled) {
        const name = this.callNames.get(id)
        this.cancelledCalls.add(id)
        this.callNames.delete(id)
        if (name === 'send_message' || name === 'relay_to_tuca') this.onEvent?.({ type: 'tool-cancelled', callId: id })
      }
      this.waitingRelay = this.waitingRelay.filter((call) => !cancelled.has(call.callId))
      if (!this.waitingRelay.length && (this.relayTimer || this.relaySettleTimer)) this.releaseRelay()
      for (let i = this.callBatches.length - 1; i >= 0; i--) {
        const batch = this.callBatches[i]!
        for (const id of cancelled) batch.ids.delete(id)
        batch.responses = batch.responses.filter((r) => !cancelled.has(r.id))
        if (batch.ids.size === 0) {
          this.callBatches.splice(i, 1)
        } else if (batch.responses.length >= batch.ids.size) {
          this.callBatches.splice(i, 1)
          this.flushToolResponses(batch.responses)
        }
      }
    }
  }

  private finishInput(): void {
    const text = this.lastInputText
    this.lastInputText = ''
    if (!text.trim()) return
    this.inputFinal = true
    this.lastMicSpeechAt = -Infinity
    this.onEvent?.({ type: 'transcript', role: 'user', text, final: true })
    if (this.waitingRelay.length) this.releaseRelay()
  }

  // Some Live models do not send a finished flag. After a handoff request, allow delayed input
  // fragments to settle before forwarding. Every new fragment restarts the window.
  private waitForInputToSettle(): void {
    if (!this.waitingRelay.length || !this.lastInputText.trim()) return
    if (this.relaySettleTimer) clearTimeout(this.relaySettleTimer)
    this.relaySettleTimer = setTimeout(() => this.finishInput(), RELAY_TRANSCRIPT_SETTLE_MS)
  }

  private releaseRelay(): void {
    if (this.relayTimer) clearTimeout(this.relayTimer)
    if (this.relaySettleTimer) clearTimeout(this.relaySettleTimer)
    this.relayTimer = this.relaySettleTimer = undefined
    for (const call of this.waitingRelay.splice(0)) {
      if (this.inputFinal) this.onEvent?.(call)
      else this.sendToolResult(call.callId, { error: L('ui.voiceConversation.noRelayTranscript') })
    }
    this.inputFinal = false
  }

  private emitLevels(): void {
    const input = this.muted ? 0 : this.inputLevel
    // Sample the audio being played. Queued chunks may be seconds ahead of the listener.
    const output = this.activeSources.size ? Math.min(1, rmsOf(this.outMeter) * 5) : 0
    this.onEvent?.({ type: 'level', input, output })
  }

  private clearPlaybackMeter(): void {
    if (this.meterTimer === undefined) return
    clearInterval(this.meterTimer)
    this.meterTimer = undefined
  }

  private enqueuePcm(b64: string): void {
    const ctx = this.outCtx
    const bus = this.outBus
    if (this.closed || !ctx || !bus) return
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {})

    const samples = pcm16Base64ToFloat(b64)
    // Web Audio resamples these 24 kHz buffers to the output device's rate.
    const buffer = ctx.createBuffer(1, samples.length, OUTPUT_RATE)
    buffer.getChannelData(0).set(samples)

    const src = ctx.createBufferSource()
    src.buffer = buffer
    src.connect(bus)

    const now = ctx.currentTime
    const startAt = Math.max(now + 0.02, this.nextPlayTime)
    this.nextPlayTime = startAt + buffer.duration
    this.activeSources.add(src)
    if (!this.outputStarted) {
      this.outputStarted = true
      this.onEvent?.({ type: 'speech-start', role: 'assistant', at: Date.now() + (startAt - now) * 1000 })
    }
    this.onEvent?.({ type: 'state', state: 'speaking' })
    this.meterTimer ??= setInterval(() => this.emitLevels(), PLAYBACK_METER_MS)

    src.onended = () => {
      if (!this.activeSources.delete(src) || this.activeSources.size > 0) return
      this.clearPlaybackMeter()
      this.emitLevels()
      // More chunks can arrive after a gap. Stay in the spoken turn until both
      // the provider and the local audio queue have finished.
      if (!this.outputStarted) this.playbackEnded()
    }
    src.start(startAt)
  }

  private playbackEnded(): void {
    this.resetIdleTimer()
    this.onEvent?.({ type: 'state', state: 'listening' })
  }

  // Keep Web Audio at the device's rate and route the playback bus through a WebRTC track.
  private prepareOutput(): Promise<void> {
    const ctx = new AudioContext()
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
    const bus = ctx.createGain()
    bus.connect(ctx.destination)
    this.outMeter = ctx.createAnalyser()
    this.outMeter.fftSize = 1024
    bus.connect(this.outMeter)
    this.outCtx = ctx
    this.outBus = bus
    return routeThroughWebRtc(ctx, bus).then((loop) => {
      if (this.closed || this.outCtx !== ctx) {
        loop?.close()
        return
      }
      this.loopback = loop
      if (!loop) console.warn('[voice] Gemini audio is playing directly: local WebRTC loopback unavailable')
    })
  }

  private flushPlayback(): void {
    this.clearPlaybackMeter()
    for (const src of this.activeSources) {
      try {
        src.stop()
      } catch {
        // already stopped
      }
    }
    this.activeSources.clear()
    this.nextPlayTime = 0
  }

  private resetIdleTimer(): void {
    this.lastHeardAt = Date.now()
    this.armIdleTimer(this.idleTimeoutMs)
  }

  private armIdleTimer(ms: number): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (this.closed || this.idleTimeoutMs <= 0) return
    this.idleTimer = setTimeout(() => {
      if (!this.closed && !this.outputStarted && this.activeSources.size === 0) this.disconnect('idle')
    }, ms)
  }

  // A request open waits longer in silence than a call with nothing going on. The new limit counts from the
  // last thing heard: a request that ended 90 s into a silence doesn't buy the call another minute.
  setIdleTimeout(ms: number): void {
    if (ms === this.idleTimeoutMs) return
    this.idleTimeoutMs = ms
    if (!this.idleTimer) return
    this.armIdleTimer(Math.max(0, this.lastHeardAt + ms - Date.now()))
  }

  setMuted(muted: boolean): void {
    const wasMuted = this.muted
    this.muted = muted
    // Muted, the mic sends no frames, so the VAD never hears the silence that ends a sentence and holds the
    // turn until unmute. audioStreamEnd closes it now; the next frame after unmute reopens the stream.
    if (muted && !wasMuted && this.setupDone && !this.closed && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))
    }
    if (muted) {
      this.inputLevel = 0
      this.emitLevels()
    }
  }

  private flushToolResponses(functionResponses: Array<{ id: string; name?: string; response: { output: unknown } }>): void {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN || !functionResponses.length) return
    this.resetIdleTimer()
    this.ws.send(JSON.stringify({ toolResponse: { functionResponses } }))
  }

  sendToolResult(callId: string, result: unknown): void {
    if (this.cancelledCalls.delete(callId)) return
    const name = this.callNames.get(callId)
    this.callNames.delete(callId)
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return
    const entry = { id: callId, ...(name ? { name } : {}), response: { output: result } }
    const batchIdx = this.callBatches.findIndex((b) => b.ids.has(callId))
    if (batchIdx >= 0) {
      const batch = this.callBatches[batchIdx]!
      batch.responses.push(entry)
      if (batch.responses.length >= batch.ids.size) {
        this.callBatches.splice(batchIdx, 1)
        this.flushToolResponses(batch.responses)
      }
      return
    }
    this.flushToolResponses([entry])
  }

  // quiet: added to what Eco knows without a turn of its own (turnComplete false, as the history sent at the
  // start), so it says nothing; and it isn't anyone speaking, so the silence goes on counting.
  injectNote(text: string, opts?: { quiet?: boolean; userInput?: boolean }): void {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return
    if (opts?.userInput) this.inputFinal = true
    if (!opts?.quiet) this.resetIdleTimer()
    this.ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: 'user', parts: [{ text }] }],
          turnComplete: !opts?.quiet
        }
      })
    )
  }

  cue(kind: CueKind): void {
    // On the voice's bus: during the call the echo canceller sees it, so the open mic doesn't send it; after
    // the call, the output is still up for a moment (see releaseOutput) and already running.
    if (!this.outCtx || !this.outBus) return
    if (this.outCtx.state === 'suspended') void this.outCtx.resume()
    const end = scheduleCue(this.outCtx, this.outBus, kind)
    if (this.closed) this.releaseOutput(Math.max(0, end - this.outCtx.currentTime) * 1000 + 100)
  }

  // The output outlives the call by a tick, so the end tone the 'closed' event asks for plays on a context
  // that is already running. A fresh one, made as the mic shuts down, may start too late to be heard (iOS).
  // The mic and the socket are already stopped; only playback lingers, for as long as the tone lasts.
  private releaseOutput(afterMs: number): void {
    if (this.outputTimer) clearTimeout(this.outputTimer)
    const ctx = this.outCtx
    const loop = this.loopback
    if (!ctx) return
    this.outputTimer = setTimeout(() => {
      this.outputTimer = null
      loop?.close()
      void ctx.close()
      if (this.outCtx === ctx) {
        this.outCtx = null
        this.outBus = null
        this.outMeter = null
        this.loopback = null
      }
    }, afterMs)
  }

  disconnect(reason = 'user'): void {
    this.waitingRelay = []
    this.releaseRelay()
    if (this.closed) return
    this.cleanup()
    this.onEvent?.({ type: 'state', state: 'closed', reason })
  }

  private cleanup(): void {
    this.closed = true
    this.cancelledCalls.clear()
    this.callNames.clear()
    this.callBatches = []
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    this.flushPlayback()
    try {
      this.processor?.disconnect()
      this.source?.disconnect()
    } catch {
      // ignore
    }
    this.processor = null
    this.source = null
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    if (this.inCtx) {
      void this.inCtx.close()
      this.inCtx = null
    }
    this.releaseOutput(0)
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // ignore
      }
      this.ws = null
    }
  }
}
