// The OpenAI call in the window, over a simulated WebRTC connection: it opens with the client secret, turns the
// data channel's events into the same ones the Gemini call gives (so the screen, the tools, the waits and the
// tones work the same), and says the errors a person can act on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLang } from '../src/shared/lang'
import type { RealtimeSessionGrant } from '../src/shared/realtime'
import { OpenAIWebRtcTransport, type WebRtcDeps } from '../src/renderer/src/realtime/openai-webrtc'
import type { RealtimeEvent } from '../src/renderer/src/realtime/transport'

const grant: RealtimeSessionGrant = {
  transport: 'webrtc',
  provider: 'openai',
  endpoint: 'https://api.openai.com/v1/realtime/calls',
  clientSecret: 'ek_test',
  model: 'gpt-realtime-2.1-mini',
  voice: 'marin',
  expiresAt: 0,
  idleTimeoutSec: 60,
  conversationId: 'c1',
  systemPrompt: 'sys',
  recentTurns: [],
  tools: []
}

class FakeChannel {
  readyState = 'connecting'
  sent: Record<string, any>[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onclose: (() => void) | null = null
  send(s: string) {
    this.sent.push(JSON.parse(s))
  }
  close() {
    this.readyState = 'closed'
    this.onclose?.()
  }
  open() {
    this.readyState = 'open'
    this.onopen?.()
  }
  server(ev: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(ev) })
  }
}

class FakePeer {
  channel = new FakeChannel()
  tracks: unknown[] = []
  remote: { type: string; sdp: string } | undefined
  connectionState = 'new'
  closed = false
  ontrack: ((e: { streams: unknown[] }) => void) | null = null
  onconnectionstatechange: (() => void) | null = null
  addTrack(t: unknown) {
    this.tracks.push(t)
  }
  createDataChannel(name: string) {
    expect(name).toBe('oai-events')
    return this.channel
  }
  async createOffer() {
    return { type: 'offer', sdp: 'v=0 offer' }
  }
  async setLocalDescription() {}
  async setRemoteDescription(d: { type: string; sdp: string }) {
    this.remote = d
  }
  close() {
    this.closed = true
  }
  state(s: string) {
    this.connectionState = s
    this.onconnectionstatechange?.()
  }
}

class FakeCtx {
  state = 'running'
  currentTime = 1
  destination = {}
  closed = false
  createAnalyser() {
    return { fftSize: 1024, getFloatTimeDomainData: (b: Float32Array) => b.fill(0) }
  }
  createMediaStreamSource() {
    return { connect: () => {} }
  }
  createOscillator() {
    return { type: '', frequency: { setValueAtTime: () => {} }, connect: () => {}, start: () => {}, stop: () => {} }
  }
  createGain() {
    return { gain: { setValueAtTime: () => {}, linearRampToValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: () => {} }
  }
  resume() {
    return Promise.resolve()
  }
  close() {
    this.closed = true
    return Promise.resolve()
  }
}

function setup(answer: () => Response = () => new Response('v=0 answer', { status: 201 })) {
  const peer = new FakePeer()
  const ctx = new FakeCtx()
  const track = { enabled: true, stopped: false, stop() { this.stopped = true } }
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(async () => ({ getAudioTracks: () => [track], getTracks: () => [track] })) } })
  const posted: { url: string; init?: RequestInit }[] = []
  const audio = { srcObject: null as unknown, play: vi.fn(async () => {}) }
  const deps: Partial<WebRtcDeps> = {
    fetch: vi.fn(async (url: string, init?: RequestInit) => {
      posted.push({ url, init })
      return answer()
    }),
    peer: () => peer as unknown as RTCPeerConnection,
    audio: () => audio as unknown as HTMLAudioElement,
    audioContext: () => ctx as unknown as AudioContext
  }
  const t = new OpenAIWebRtcTransport(deps)
  const events: RealtimeEvent[] = []
  return { t, peer, ctx, track, posted, events, audio, ch: peer.channel }
}

async function open(s: ReturnType<typeof setup>) {
  const connecting = s.t.connect(grant, (e) => s.events.push(e))
  await vi.waitFor(() => expect(s.peer.remote).toBeDefined())
  s.ch.open()
  await connecting
}

const states = (events: RealtimeEvent[]) => events.flatMap((e) => (e.type === 'state' ? [e.reason ? `${e.state}:${e.reason}` : e.state] : []))

describe('OpenAI call over WebRTC', () => {
  beforeEach(() => setLang('pt'))
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('opens with the client secret, the mic as a WebRTC track and the events channel', async () => {
    const s = setup()
    await open(s)
    expect(s.posted).toHaveLength(1)
    expect(s.posted[0]!.url).toBe('https://api.openai.com/v1/realtime/calls')
    expect(s.posted[0]!.init?.body).toBe('v=0 offer')
    expect(s.posted[0]!.init?.headers).toEqual({ Authorization: 'Bearer ek_test', 'Content-Type': 'application/sdp' })
    expect(s.peer.remote).toEqual({ type: 'answer', sdp: 'v=0 answer' })
    expect(s.peer.tracks).toEqual([s.track])
    expect(states(s.events)).toEqual(['connecting', 'listening'])
    s.t.disconnect()
  })

  it('plays the incoming WebRTC track directly with echo cancellation and an open mic for barge-in', async () => {
    const s = setup()
    await open(s)
    const remote = { id: 'provider-playback' }
    s.peer.ontrack?.({ streams: [remote] })
    s.ch.server({ type: 'output_audio_buffer.started', response_id: 'a1' })

    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({
      audio: expect.objectContaining({ echoCancellation: true })
    })
    expect(s.audio.srcObject).toBe(remote)
    expect(s.audio.play).toHaveBeenCalledOnce()
    expect(s.track.enabled).toBe(true)
    s.ch.server({ type: 'input_audio_buffer.speech_started', item_id: 'u1' })
    expect(s.events).not.toContainEqual({ type: 'interrupted' })
    expect(states(s.events).at(-1)).toBe('speaking')
    s.ch.server({ type: 'output_audio_buffer.cleared', response_id: 'a1' })
    expect(s.events).toContainEqual({ type: 'interrupted' })
    s.t.disconnect()
  })

  it('says a refused key, no credit and an unavailable model when opening', async () => {
    const tryOpen = async (status: number, error: unknown) => {
      const s = setup(() => new Response(JSON.stringify({ error }), { status }))
      await expect(s.t.connect(grant, () => {})).rejects.toThrow()
      expect(s.track.stopped).toBe(true) // nothing left open
      expect(s.peer.closed).toBe(true)
      return s.t.connect(grant, () => {}).catch((e: Error) => e.message)
    }
    expect(await tryOpen(401, { code: 'invalid_api_key', message: 'Incorrect API key' })).toContain('recusou a chave')
    expect(await tryOpen(429, { code: 'insufficient_quota', type: 'insufficient_quota', message: 'quota' })).toContain('sem crédito')
    expect(await tryOpen(400, { code: 'model_not_found', message: 'The model does not exist' })).toContain('gpt-realtime-2.1-mini não está disponível')
  })

  it('streams both sides of the transcript and finalizes each', async () => {
    const s = setup()
    await open(s)
    s.ch.server({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'u1', delta: 'Qual é ' })
    s.ch.server({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'u1', delta: 'o status?' })
    s.ch.server({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'Qual é o status?' })
    s.ch.server({ type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'Tudo ' })
    s.ch.server({ type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'Tudo certo.' })
    const lines = s.events.flatMap((e) => (e.type === 'transcript' ? [`${e.role}:${e.text}:${e.final}`] : []))
    expect(lines).toEqual(['user:Qual é :false', 'user:Qual é o status?:false', 'user:Qual é o status?:true', 'assistant:Tudo :false', 'assistant:Tudo certo.:true'])
    s.t.disconnect()
  })

  it("keeps the person's line before Eco's reply, though its transcript comes after the reply starts", async () => {
    vi.useFakeTimers()
    const s = setup()
    const connecting = s.t.connect(grant, (e) => s.events.push(e))
    await vi.waitFor(() => expect(s.peer.remote).toBeDefined())
    s.ch.open()
    await connecting
    const lines = () => s.events.flatMap((e) => (e.type === 'transcript' && e.final ? [`${e.role}:${e.text}`] : []))
    s.ch.server({ type: 'input_audio_buffer.committed', item_id: 'u1' })
    s.ch.server({ type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'Claro, ' })
    s.ch.server({ type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'Claro, já peço.' })
    expect(s.events).toContainEqual({ type: 'output-caption', text: 'Claro, ' })
    expect(lines()).toEqual([])
    s.ch.server({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'Pede pro Edu.' })
    expect(lines()).toEqual(['user:Pede pro Edu.', 'assistant:Claro, já peço.'])
    // A transcript that never comes holds Eco's line only for a moment.
    s.ch.server({ type: 'input_audio_buffer.committed', item_id: 'u2' })
    s.ch.server({ type: 'response.output_audio_transcript.done', item_id: 'a2', transcript: 'Pode falar.' })
    expect(lines()).toHaveLength(2)
    vi.advanceTimersByTime(2_000)
    expect(lines().at(-1)).toBe('assistant:Pode falar.')
    s.t.disconnect()
  })

  it('waits for the final transcript before forwarding a tool call to Tuca', async () => {
    const s = setup()
    await open(s)
    s.ch.server({ type: 'input_audio_buffer.committed', item_id: 'u1' })
    s.ch.server({ type: 'response.function_call_arguments.done', call_id: 'relay', name: 'relay_to_tuca' })
    expect(s.events.some((e) => e.type === 'tool_call')).toBe(false)
    s.ch.server({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'O Orion subiu às 7h42.' })
    expect(s.events.slice(-2)).toEqual([
      { type: 'transcript', role: 'user', text: 'O Orion subiu às 7h42.', final: true, turnId: 'u1' },
      { type: 'tool_call', callId: 'relay', name: 'relay_to_tuca', args: {} }
    ])
    s.t.disconnect()
  })

  it('rejects a pending relay when the transcript fails', async () => {
    const s = setup()
    await open(s)
    s.ch.server({ type: 'input_audio_buffer.committed', item_id: 'u1' })
    s.ch.server({ type: 'response.function_call_arguments.done', call_id: 'relay', name: 'relay_to_tuca' })
    s.ch.server({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'u1' })
    expect(s.events.some((e) => e.type === 'tool_call')).toBe(false)
    expect(s.ch.sent).toContainEqual(expect.objectContaining({
      item: expect.objectContaining({ type: 'function_call_output', call_id: 'relay', output: expect.stringContaining('error') })
    }))
    s.t.disconnect()
  })

  it('drops a pending Tuca handoff when the call hangs up', async () => {
    const s = setup()
    await open(s)
    s.ch.server({ type: 'input_audio_buffer.committed', item_id: 'u1' })
    s.ch.server({ type: 'response.function_call_arguments.done', call_id: 'relay', name: 'relay_to_tuca' })
    s.t.disconnect()
    expect(s.events.some((e) => e.type === 'tool_call')).toBe(false)
  })

  it('keeps a long count playing through transcript completion, generation completion and idle expiry', async () => {
    vi.useFakeTimers()
    const s = setup()
    await open(s)
    try {
      const remote = { id: 'count-playback' }
      s.peer.ontrack?.({ streams: [remote] })
      s.t.setIdleTimeout(250)
      s.ch.server({ type: 'output_audio_buffer.started', response_id: 'current' })
      s.ch.server({ type: 'response.output_audio_transcript.done', item_id: 'count', response_id: 'current', transcript: '1, 2, 3, … 20.' })
      s.ch.server({ type: 'response.done', response: { status: 'completed' } })
      s.ch.server({ type: 'output_audio_buffer.stopped', response_id: 'previous' })
      vi.advanceTimersByTime(10_000)
      expect(states(s.events)).toEqual(['connecting', 'listening', 'speaking'])
      expect(s.audio.srcObject).toBe(remote)

      s.ch.server({ type: 'output_audio_buffer.stopped', response_id: 'current' })
      expect(states(s.events).at(-1)).toBe('listening')
      vi.advanceTimersByTime(250)
      expect(states(s.events).at(-1)).toBe('closed:idle')
    } finally {
      s.t.disconnect()
    }
  })

  it('speaks, is interrupted, and listens again, as the screen shows it', async () => {
    const s = setup()
    await open(s)
    s.ch.server({ type: 'output_audio_buffer.started', response_id: 'r1' })
    s.ch.server({ type: 'input_audio_buffer.speech_started', item_id: 'u2' })
    s.ch.server({ type: 'output_audio_buffer.cleared', response_id: 'r1' })
    expect(s.events.some((e) => e.type === 'interrupted')).toBe(true)
    s.ch.server({ type: 'output_audio_buffer.started', response_id: 'r2' })
    s.ch.server({ type: 'output_audio_buffer.stopped', response_id: 'r2' })
    expect(states(s.events)).toEqual(['connecting', 'listening', 'speaking', 'listening', 'speaking', 'listening'])
    s.t.disconnect()
  })

  it('runs tools: the result goes back and one reply is asked once every call of the turn has its result', async () => {
    const s = setup()
    await open(s)
    s.ch.server({ type: 'response.created' })
    s.ch.server({ type: 'response.function_call_arguments.done', call_id: 'c1', name: 'get_state', arguments: '{}' })
    s.ch.server({ type: 'response.function_call_arguments.done', call_id: 'c2', name: 'read_conversation', arguments: '{"conversation":"#time"}' })
    s.ch.server({ type: 'response.done', response: { status: 'completed' } })
    const calls = s.events.flatMap((e) => (e.type === 'tool_call' ? [e] : []))
    expect(calls.map((c) => [c.callId, c.name, c.args])).toEqual([['c1', 'get_state', {}], ['c2', 'read_conversation', { conversation: '#time' }]])

    s.t.sendToolResult('c1', { ok: 1 })
    expect(s.ch.sent).toEqual([{ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'c1', output: '{"ok":1}' } }])
    s.t.sendToolResult('c2', { messages: [] })
    expect(s.ch.sent.map((e) => e.type)).toEqual(['conversation.item.create', 'conversation.item.create', 'response.create'])
    s.t.disconnect()
  })

  it('adds a quiet note without a reply, and waits for the reply going on before asking for one', async () => {
    const s = setup()
    await open(s)
    s.t.injectNote('[Activity now] Edu is testing', { quiet: true })
    expect(s.ch.sent).toEqual([{ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '[Activity now] Edu is testing' }] } }])
    s.ch.server({ type: 'response.created' })
    s.t.injectNote('[Agent update] Edu finished')
    expect(s.ch.sent.map((e) => e.type)).toEqual(['conversation.item.create', 'conversation.item.create'])
    s.ch.server({ type: 'response.done', response: { status: 'completed' } })
    expect(s.ch.sent.at(-1)).toEqual({ type: 'response.create' })
    s.t.disconnect()
  })

  it('mutes by silencing the track (the server hears the sentence end), and holds the mic off during a tone', async () => {
    vi.useFakeTimers()
    const s = setup()
    const connecting = s.t.connect(grant, (e) => s.events.push(e))
    await vi.waitFor(() => expect(s.peer.remote).toBeDefined())
    s.ch.open()
    await connecting
    s.t.setMuted(true)
    expect(s.track.enabled).toBe(false)
    s.t.setMuted(false)
    expect(s.track.enabled).toBe(true)
    s.t.cue('join')
    expect(s.track.enabled).toBe(false) // a tone the echo canceller doesn't see isn't sent as speech
    vi.advanceTimersByTime(500)
    expect(s.track.enabled).toBe(true)
    s.t.setMuted(true)
    s.t.cue('leave')
    vi.advanceTimersByTime(500)
    expect(s.track.enabled).toBe(false) // muted stays muted after the tone
    s.t.disconnect()
  })

  it('ends on silence, and the end tone plays on the call context before it closes', async () => {
    vi.useFakeTimers()
    const s = setup()
    const connecting = s.t.connect({ ...grant, idleTimeoutSec: 15 }, (e) => {
      s.events.push(e)
      if (e.type === 'state' && e.state === 'closed') s.t.cue('leave') // as the hook does, same tick
    })
    await vi.waitFor(() => expect(s.peer.remote).toBeDefined())
    s.ch.open()
    await connecting
    vi.advanceTimersByTime(15_000)
    expect(states(s.events).at(-1)).toBe('closed:idle')
    expect(s.track.stopped).toBe(true) // the mic and the connection stop at once
    expect(s.peer.closed).toBe(true)
    vi.advanceTimersByTime(50)
    expect(s.ctx.closed).toBe(false) // the tone is still playing
    vi.advanceTimersByTime(450)
    expect(s.ctx.closed).toBe(true)
  })

  it('ends the call on a dropped connection that does not come back, and on running out of credit', async () => {
    vi.useFakeTimers()
    const s = setup()
    const connecting = s.t.connect(grant, (e) => s.events.push(e))
    await vi.waitFor(() => expect(s.peer.remote).toBeDefined())
    s.ch.open()
    await connecting
    s.peer.state('disconnected')
    vi.advanceTimersByTime(3_000)
    s.peer.state('connected') // came back: the call goes on
    vi.advanceTimersByTime(10_000)
    expect(states(s.events).at(-1)).toBe('listening')
    s.peer.state('disconnected')
    vi.advanceTimersByTime(8_000)
    expect(states(s.events).at(-1)).toBe('closed:error')
    expect(s.events.find((e) => e.type === 'error')).toMatchObject({ fatal: true })

    vi.useRealTimers()
    const c = setup()
    await open(c)
    c.ch.server({ type: 'response.done', response: { status: 'failed', status_details: { error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'quota' } } } })
    expect(c.events.find((e) => e.type === 'error')).toMatchObject({ fatal: true, message: expect.stringContaining('sem crédito') })
    expect(states(c.events).at(-1)).toBe('closed:error')
    // An error the session survives (a reply asked while one was going) doesn't end the call.
    const d = setup()
    await open(d)
    d.ch.server({ type: 'error', error: { type: 'invalid_request_error', code: 'conversation_already_has_active_response', message: 'busy' } })
    expect(states(d.events).at(-1)).toBe('listening')
    d.t.disconnect()
  })

  it('keeps function_call_output on barge-in without speaking over the user, and ignores duplicate call IDs', async () => {
    const s = setup()
    await open(s)
    s.ch.server({ type: 'response.function_call_arguments.done', call_id: 'c1', name: 'read_conversation', arguments: '{}' })
    // Duplicate call_id from a realtime model is ignored.
    s.ch.server({ type: 'response.function_call_arguments.done', call_id: 'c1', name: 'read_conversation', arguments: '{}' })
    expect(s.events.filter((e) => e.type === 'tool_call')).toHaveLength(1)

    // User starts speaking while the tool is still running (barge-in).
    s.ch.server({ type: 'input_audio_buffer.speech_started', item_id: 'u-barge' })
    s.t.sendToolResult('c1', { messages: [] })
    // Output is still posted so call_id isn't left open, but response.create is suppressed during speech.
    expect(s.ch.sent).toEqual([
      { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'c1', output: '{"messages":[]}' } }
    ])
    s.t.disconnect()
  })
})
