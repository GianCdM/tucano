import { describe, expect, it } from 'vitest'
import { GeminiWebSocketTransport } from '../src/renderer/src/realtime/gemini-ws'

// Muting stops the mic frames, so Gemini's VAD never hears the silence that ends a sentence and holds the
// turn open until the mic comes back. audioStreamEnd tells it the stream stopped, so it answers right away.
interface Inner {
  ws: { readyState: number; send: (s: string) => void } | null
  closed: boolean
  setupDone: boolean
}

function live(): { t: GeminiWebSocketTransport; inner: Inner; sent: unknown[] } {
  const t = new GeminiWebSocketTransport()
  const inner = t as unknown as Inner
  const sent: unknown[] = []
  inner.ws = { readyState: WebSocket.OPEN, send: (s) => sent.push(JSON.parse(s)) }
  inner.closed = false
  inner.setupDone = true
  return { t, inner, sent }
}

describe('muting in the middle of a sentence', () => {
  it('tells Gemini the audio stream ended, once per mute', () => {
    const { t, sent } = live()
    t.setMuted(true)
    expect(sent).toEqual([{ realtimeInput: { audioStreamEnd: true } }])
    t.setMuted(true) // already muted (the typing pause on top of the button): nothing new
    expect(sent).toHaveLength(1)
    t.setMuted(false) // the next audio frame reopens the stream on its own
    expect(sent).toHaveLength(1)
    t.setMuted(true)
    expect(sent).toHaveLength(2)
  })

  it('sends nothing before the session is set up or after the socket closed', () => {
    const early = live()
    early.inner.setupDone = false
    early.t.setMuted(true)
    expect(early.sent).toEqual([])

    const gone = live()
    gone.inner.ws = { readyState: WebSocket.CLOSED, send: () => gone.sent.push('sent') }
    gone.t.setMuted(true)
    expect(gone.sent).toEqual([])
  })
})
