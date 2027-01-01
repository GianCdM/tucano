// Eco's lines were saved with words glued together ("nocanal", "Gian!Tudo"): Gemini Live streams the
// transcription in pieces whose spacing belongs to the piece (a piece may end in a space, or cut a word
// in half), and trimming the running text after each piece dropped a trailing space before the next
// piece arrived. The pieces below are split where the glued words showed up in a real call.
import { describe, expect, it } from 'vitest'
import { GeminiWebSocketTransport } from '../src/renderer/src/realtime/gemini-ws'
import type { RealtimeEvent } from '../src/renderer/src/realtime/transport'

type Piece = { text: string; finished?: boolean }

function transcribe(role: 'input' | 'output', pieces: Piece[]): string[] {
  const t = new GeminiWebSocketTransport() as unknown as {
    onEvent: (e: RealtimeEvent) => void
    idleTimeoutMs: number
    handleServerMessage: (msg: unknown) => void
  }
  const seen: string[] = []
  t.idleTimeoutMs = 0
  t.onEvent = (e) => {
    if (e.type === 'transcript') seen.push(e.text)
  }
  const key = role === 'input' ? 'inputTranscription' : 'outputTranscription'
  for (const p of pieces) t.handleServerMessage({ serverContent: { [key]: p } })
  return seen
}

describe('joining Gemini transcription pieces', () => {
  it('publishes revisable captions without adding them to the final transcript', () => {
    const t = new GeminiWebSocketTransport() as unknown as {
      onEvent: (e: RealtimeEvent) => void
      idleTimeoutMs: number
      handleServerMessage: (msg: unknown) => void
    }
    const seen: RealtimeEvent[] = []
    t.idleTimeoutMs = 0
    t.onEvent = (event) => seen.push(event)
    const send = (serverContent: unknown): void => t.handleServerMessage({ serverContent })
    send({ interimInputTranscription: { text: 'Oi' } })
    send({ interimInputTranscription: { text: 'Oi Corió', finished: true } })
    send({ inputTranscription: { text: 'Oi Curió', finished: true } })
    expect(seen.slice(0, 2)).toEqual([
      { type: 'input-caption', text: 'Oi' },
      { type: 'input-caption', text: 'Oi Corió' }
    ])
    expect(seen.filter((event) => event.type === 'transcript')).toEqual([
      { type: 'transcript', role: 'user', text: 'Oi Curió', final: true }
    ])
  })

  it('keeps the space a piece ends with', () => {
    const seen = transcribe('output', [
      { text: 'Olá, Gian! ' },
      { text: 'Tudo bem? Em que' },
      { text: ' posso ajudar hoje?', finished: true }
    ])
    expect(seen.at(-1)).toBe('Olá, Gian! Tudo bem? Em que posso ajudar hoje?')
  })

  it('keeps it for every line of the call', () => {
    const lines: Piece[][] = [
      [{ text: 'Estamos conversando no ' }, { text: 'canal geral.', finished: true }],
      [{ text: 'Exatamente. Você ' }, { text: 'pode me pedir qualquer tarefa.', finished: true }],
      [{ text: 'Pedindo para a Nina ' }, { text: 'entrar no teste.', finished: true }]
    ]
    expect(lines.map((l) => transcribe('output', l).at(-1))).toEqual([
      'Estamos conversando no canal geral.',
      'Exatamente. Você pode me pedir qualquer tarefa.',
      'Pedindo para a Nina entrar no teste.'
    ])
  })

  it('never adds a space where a piece cuts a word in half', () => {
    const seen = transcribe('output', [{ text: 'Exa' }, { text: 'tamente', finished: true }])
    expect(seen.at(-1)).toBe('Exatamente')
  })

  it('does the same for what the person says', () => {
    const seen = transcribe('input', [{ text: 'Faz um teste com a Nina ' }, { text: 'no canal geral.', finished: true }])
    expect(seen.at(-1)).toBe('Faz um teste com a Nina no canal geral.')
  })
})
