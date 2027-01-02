// What a call does while it waits on a request it sent: silence doesn't end it before the 2-minute
// heads-up can be said, it concludes only when the request's work is over (not on the first reply on the
// way), and Eco hears quietly what the agent is on now, without being cut off mid-sentence.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/src/store', () => ({
  useStore: () => undefined,
  isMine: () => false,
  personName: () => 'User',
  navigate: vi.fn(),
  setTab: vi.fn(),
  realtimeStart: vi.fn(),
  realtimeRecordTurn: vi.fn(),
  realtimeCallTool: vi.fn(),
  toast: vi.fn()
}))
vi.mock('../src/renderer/src/voice', () => ({ canRecord: () => true }))

import { activityNotes, AGENT_SLOW_MS, askedNote, canDeliverVoiceNote, checkPending, hasOpenVoiceRequest, idleLimitMs, NATURAL_PAUSE_MS, REPLY_GRACE_MS, trimForVoice, VOICE_REQUEST_IDLE_MS, type PendingAgentRun } from '../src/renderer/src/components/VoiceConversation'
import type { RealtimeEvent } from '../src/renderer/src/realtime/transport'
import { GeminiWebSocketTransport, setupError } from '../src/renderer/src/realtime/gemini-ws'
import type { Delegation, Message } from '../src/shared/types'
import { setLang } from '../src/shared/lang'

type Inner = {
  ws: { readyState: number; send: (s: string) => void } | null
  closed: boolean
  idleTimeoutMs: number
  resetIdleTimer: () => void
  disconnect: (reason?: string) => void
  onEvent?: (event: RealtimeEvent) => void
  handleServerMessage: (message: unknown) => void
}

function liveTransport(idleMs: number): { t: GeminiWebSocketTransport; inner: Inner; sent: unknown[]; ended: string[] } {
  const t = new GeminiWebSocketTransport()
  const inner = t as unknown as Inner
  const sent: unknown[] = []
  const ended: string[] = []
  inner.ws = { readyState: WebSocket.OPEN, send: (s) => sent.push(JSON.parse(s)) }
  inner.closed = false
  inner.idleTimeoutMs = idleMs
  inner.disconnect = (reason) => {
    inner.closed = true
    ended.push(reason ?? 'user')
  }
  return { t, inner, sent, ended }
}

describe('silence while a request is open', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('waits 3 minutes with a request open, and the usual time without one', () => {
    expect(VOICE_REQUEST_IDLE_MS).toBe(180_000)
    expect(idleLimitMs(60_000, false)).toBe(60_000)
    expect(idleLimitMs(60_000, true)).toBe(180_000)
    // Someone who set a longer silence keeps theirs.
    expect(idleLimitMs(300_000, true)).toBe(300_000)
  })

  // The 2-minute heads-up is due 2 minutes after the request went, and the request goes right after the person spoke.
  it('says the 2-minute heads-up before silence can end the call', () => {
    expect(AGENT_SLOW_MS).toBeLessThan(VOICE_REQUEST_IDLE_MS)
    const { t, inner, ended } = liveTransport(60_000)
    inner.resetIdleTimer() // the person asked for something
    t.setIdleTimeout(idleLimitMs(60_000, true)) // the request went out
    vi.advanceTimersByTime(AGENT_SLOW_MS)
    expect(ended).toEqual([]) // still on when the heads-up is due
    t.injectNote('[Agent update] Nina is still working…') // the heads-up: Eco speaks, the silence starts over
    vi.advanceTimersByTime(VOICE_REQUEST_IDLE_MS - 1)
    expect(ended).toEqual([])
    vi.advanceTimersByTime(1)
    expect(ended).toEqual(['idle'])
  })

  it('counts a new limit from the last thing heard, not from when it changed', () => {
    const { t, inner, ended } = liveTransport(VOICE_REQUEST_IDLE_MS)
    inner.resetIdleTimer()
    vi.advanceTimersByTime(90_000)
    t.setIdleTimeout(60_000) // the request ended 90 s into a silence: 60 s are already up
    vi.advanceTimersByTime(0)
    expect(ended).toEqual(['idle'])
  })

  it('without a request, a call still ends after the usual silence', () => {
    const { inner, ended } = liveTransport(60_000)
    inner.resetIdleTimer()
    vi.advanceTimersByTime(60_000)
    expect(ended).toEqual(['idle'])
  })

  it('a quiet note neither makes Eco speak nor keeps the call on', () => {
    const { t, inner, sent, ended } = liveTransport(60_000)
    inner.resetIdleTimer()
    vi.advanceTimersByTime(50_000)
    t.injectNote('[Activity now] Nina: writing the summary', { quiet: true })
    expect(sent.at(-1)).toEqual({ clientContent: { turns: [{ role: 'user', parts: [{ text: '[Activity now] Nina: writing the summary' }] }], turnComplete: false } })
    vi.advanceTimersByTime(10_000)
    expect(ended).toEqual(['idle'])
  })
})

it('waits for the last Gemini transcription fragment before opening a Tuca request', () => {
  const { t, inner } = liveTransport(60_000)
  const events: RealtimeEvent[] = []
  inner.onEvent = (e) => events.push(e)
  inner.handleServerMessage({ serverContent: { inputTranscription: { text: 'O Orion subiu' } } })
  inner.handleServerMessage({ toolCall: { functionCalls: [{ id: 'relay', name: 'relay_to_tuca' }] } })
  expect(events.some((e) => e.type === 'tool_call')).toBe(false)
  inner.handleServerMessage({ serverContent: { turnComplete: true } })
  expect(events.some((e) => e.type === 'tool_call')).toBe(false)
  inner.handleServerMessage({ serverContent: { inputTranscription: { text: ' às 7h42.', finished: true } } })
  expect(events.slice(-2)).toEqual([
    { type: 'transcript', role: 'user', text: 'O Orion subiu às 7h42.', final: true },
    { type: 'tool_call', callId: 'relay', name: 'relay_to_tuca', args: {} }
  ])
  inner.resetIdleTimer()
  // This test's fake disconnect does not clear the transport's idle timer.
  t.setIdleTimeout(0)
})

describe('a request concludes when its work does', () => {
  const p: PendingAgentRun = { messageId: 'req', conversationId: 'dm-nina', targetName: 'Nina', agentId: 'nina', agentName: 'Nina', dispatchedAt: 1_000 }
  const name = (id: string): string | undefined => (id === 'nina' ? 'Nina' : undefined)
  const reply = (id: string, text: string, status: string, at: number): Message => ({ id, conversationId: 'dm-nina', author: { kind: 'agent', id: 'nina' }, text, at, run: { status, job: 'req', replyTo: 'req' } as unknown as Message['run'] })

  it('reads only the reply to the request when the thread has other jobs', () => {
    const request = { ...p, threadId: 'channel-thread' }
    const match = { ...reply('answer', 'The dates match.', 'done', 2_000), threadId: request.threadId }
    const other = { ...reply('other', 'Unrelated.', 'done', 3_000), threadId: request.threadId }
    other.run = { ...other.run!, job: 'other-job', replyTo: 'other-request' }
    const result = checkPending([request], { 'dm-nina': [match, other] }, name, 4_000, new Set(), () => 'done')
    expect(result.notes).toEqual([expect.stringContaining('The dates match.')])
    expect(result.remaining).toEqual([])
  })

  it('reads a finished thread reply even before the work view has caught up', () => {
    const request = { ...p, threadId: 'channel-thread' }
    const final = { ...reply('final', 'The service is active and the logs are clear.', 'done', 2_000), threadId: request.threadId }
    final.run = { ...final.run!, voiceFinal: true }
    const later = { ...reply('other', 'Still checking the second request.', 'done', 3_000), threadId: request.threadId }
    later.run = { ...later.run!, replyTo: 'second-request' }
    const result = checkPending([request], { 'dm-nina': [final, later] }, name, 4_000, new Set(), () => 'working')
    expect(result.notes).toEqual([expect.stringContaining('The service is active and the logs are clear.')])
    expect(result.remaining).toEqual([])
  })

  it('reads the Tuca’s spoken reply only after the associated job ends', () => {
    const progress = reply('progress', 'Working on it.', 'done', 24_000)
    const final = reply('final', 'Long written response; only in chat.', 'done', 26_000)
    final.run = { ...final.run!, replyTo: undefined, spoken: 'Orion sent it at seven forty-two.' }
    const unrelated = reply('unrelated', 'From another job.', 'done', 27_000)
    unrelated.run = { ...unrelated.run!, job: 'another-job', replyTo: 'another-request' }
    const spokenPending = { ...p, relay: true as const }
    const notified = new Set<string>()
    const messages = { 'dm-nina': [progress, final, unrelated] }
    const during = checkPending([spokenPending], messages, name, 28_000, notified, () => 'working')
    expect(during.remaining).toHaveLength(1)
    expect(during.notes.join(' ')).not.toContain('Long written response')
    expect(checkPending(during.remaining, messages, name, 29_000, notified, () => 'done').remaining).toHaveLength(1)
    final.run = { ...final.run!, voiceFinal: true }
    const after = checkPending(during.remaining, messages, name, 30_000, notified, () => 'done')
    expect(after.remaining).toEqual([])
    expect(after.notes).toEqual([expect.stringContaining('Orion sent it at seven forty-two.')])
    expect(after.notes[0]).not.toMatch(/Long written response|another job|summarize the answer/i)
  })

  it('confirms the recorded handoff once and keeps following the relay until the final reply', () => {
    const relay = { ...p, relay: true as const }
    const d: Delegation = {
      id: 'hand', from: 'nina', to: 'edu', conversationId: 'dm-edu', rootId: 'task',
      originConversationId: p.conversationId, originThreadId: p.messageId, originMessageId: 'progress',
      requestedBy: 'person', text: 'Check the build', state: 'open', createdAt: 2_000
    }
    const nameOf = (id: string) => id === 'edu' ? 'Edu' : name(id)
    const notified = new Set<string>()
    const check = (run: PendingAgentRun, delegations: Delegation[], messages: Message[] = []) =>
      checkPending([run], { 'dm-nina': messages }, nameOf, 130_000, notified, () => 'working', delegations)
    setLang('en')
    try {
      const unrelated = { ...d, originThreadId: 'another-request' }
      expect(check(relay, [unrelated]).notes.join()).not.toContain('Edu')
      const during = check(relay, [d])
      expect(during.notes).toEqual([expect.stringContaining('Tuca asked Edu to take care of this.')])
      expect(during.remaining).toEqual([{ ...relay, delegatedTo: 'Edu' }])
      expect(check(during.remaining[0]!, [d]).notes).toEqual([])
      const resumed = check({ ...relay, resumedAt: 3_000 }, [{ ...d, state: 'done' }])
      expect(resumed.notes).toEqual([])
      expect(resumed.remaining[0]?.delegatedTo).toBe('Edu')

      const final = reply('final', 'Full answer', 'done', 131_000)
      final.run = { ...final.run!, voiceFinal: true, spoken: 'The build passed.' }
      const complete = check(during.remaining[0]!, [d], [final])
      expect(complete.notes).toEqual([expect.stringContaining('The build passed.')])
      expect(complete.remaining).toEqual([])
    } finally {
      setLang('pt')
    }
  })

  it('tells a reply on the way as progress and keeps waiting, then tells the end once the work is over', () => {
    const notified = new Set<string>()
    const first = { 'dm-nina': [reply('r1', 'Vou pedir ao Edu os números.', 'done', 30_000)] }
    // Its reply ended, but the work it set off goes on (a colleague's part, a command left running).
    let step = checkPending([p], first, name, 31_000, notified, () => 'working')
    expect(step.notes).toEqual([expect.stringContaining('Nina said on the way: Vou pedir ao Edu os números.')])
    expect(step.notes[0]).toContain('not finished')
    expect(step.remaining).toHaveLength(1)
    // Said once.
    expect(checkPending(step.remaining, first, name, 32_000, notified, () => 'working').notes).toEqual([])
    // The 2-minute heads-up still comes while the work goes on.
    step = checkPending(step.remaining, first, name, 1_000 + AGENT_SLOW_MS, notified, () => 'working')
    expect(step.notes).toEqual([expect.stringContaining('Nina is still working on the request in Nina')])
    // Now it is over: the last reply is the answer.
    const both = { 'dm-nina': [...first['dm-nina'], reply('r2', 'Os números: 42.', 'done', 200_000)] }
    step = checkPending(step.remaining, both, name, 201_000, notified, () => 'done')
    expect(step.notes).toEqual([expect.stringContaining('Nina finished in Nina: Os números: 42.')])
    expect(step.remaining).toEqual([])
  })

  it('a question keeps the request open: after the answer, its end is still told', () => {
    const notified = new Set<string>()
    const asked = { 'dm-nina': [reply('r1', 'Qual mês?', 'waiting_input', 30_000)] }
    let step = checkPending([p], asked, name, 31_000, notified, () => 'waiting')
    expect(step.notes).toEqual([expect.stringContaining('Nina asked a question: Qual mês?')])
    expect(step.remaining).toHaveLength(1)
    const answered = { 'dm-nina': [...asked['dm-nina'], reply('r2', 'Dezembro: 42.', 'done', 90_000)] }
    step = checkPending(step.remaining, answered, name, 91_000, notified, () => 'done')
    expect(step.notes).toEqual([expect.stringContaining('Nina finished in Nina: Dezembro: 42.')])
    expect(step.remaining).toEqual([])
  })

  it('tells a failure as the end', () => {
    const notified = new Set<string>()
    const failed = { 'dm-nina': [{ ...reply('r1', '', 'failed', 30_000), run: { status: 'failed', job: 'req', error: 'Sem acesso.' } as unknown as Message['run'] }] }
    const step = checkPending([p], failed, name, 31_000, notified, () => 'failed')
    expect(step.notes).toEqual([expect.stringContaining('Nina ran into an error: Sem acesso.')])
    expect(step.remaining).toEqual([])
  })

  it('asks the work of the job the reply says, the request itself by default', () => {
    const asked: string[] = []
    const onJob = { 'dm-nina': [{ ...reply('r1', 'ok', 'done', 30_000), run: { status: 'done', job: 'other' } as unknown as Message['run'] }] }
    checkPending([p], onJob, name, 31_000, new Set(), (job) => (asked.push(job), 'working'))
    expect(asked).toEqual(['other'])
  })
})

describe('a call that does not open', () => {
  it('says a refused model plainly, with the field that changes it', () => {
    const google = 'models/gemini-9-live is not found for API version v1alpha, or is not supported for bidiGenerateContent.'
    const said = setupError(google, 'models/gemini-9-live')
    expect(said).toContain('gemini-9-live')
    expect(said).toMatch(/Avançado › Modelo|Advanced › Model/)
    expect(said).toContain(google)
    expect(setupError('Quota exceeded', 'models/gemini-4-live')).toBe('Quota exceeded') // anything else as Google says it
    expect(setupError('', 'models/gemini-4-live')).toMatch(/Conexão de voz encerrada|Voice connection closed/)
  })
})

describe('a question asked on a request', () => {
  it('is told with its questions and options, and the message to answer, not the text of the reply', () => {
    const reply = { id: 'r9', conversationId: 'c1', author: { kind: 'agent', id: 'n' }, text: 'Antes de seguir, duas perguntas.', at: 1, run: { status: 'waiting_input', steps: [], questions: [
      { question: 'Qual tempo?', kind: 'single', options: [{ label: '5 min' }, { label: '8 min', recommended: true }] },
      { question: 'Algum detalhe?', kind: 'text' }
    ] } } as Message
    const note = askedNote(reply, 'Edu')
    expect(note).toContain('message r9')
    expect(note).toContain('Question 1: Qual tempo? Options: 0) 5 min; 1) 8 min (recommended).')
    expect(note).toContain('Question 2: Algum detalhe? (free answer)')
    expect(note).not.toContain('duas perguntas')
    expect(note).toContain('once they confirm')
  })
})

describe('what Eco hears of the work going on', () => {
  const p: PendingAgentRun = { messageId: 'req', conversationId: 'dm-nina', targetName: 'Nina', agentId: 'nina', agentName: 'Nina', dispatchedAt: 0 }

  it('tells a change once, no more than every 30 s, and nothing while it stays the same', () => {
    const told = new Map<string, { line: string; at: number }>()
    let line: string | undefined = 'Nina: Ler a planilha'
    const now = (ms: number): string[] => activityNotes([p], () => line, told, ms)
    expect(now(5_000)).toEqual([expect.stringContaining('Nina: Ler a planilha')])
    expect(now(6_000)).toEqual([])
    line = 'Nina: Escrever o resumo'
    expect(now(20_000)).toEqual([]) // too soon after the last one
    expect(now(35_000)).toEqual([expect.stringContaining('Nina: Escrever o resumo')])
    expect(now(80_000)).toEqual([])
    line = undefined // nothing to tell (not started, or over)
    expect(now(200_000)).toEqual([])
  })

  it('says it is the state now and that it is not to be answered aloud', () => {
    const [note] = activityNotes([p], () => 'Nina: Ler a planilha', new Map(), 0)
    expect(note).toMatch(/^\[Activity now\]/)
    expect(note).toContain('do not reply')
  })
})

describe('delegated waits and natural pause delivery', () => {
  it('keeps the 3-minute silence limit while any request is open, including delegated relays', () => {
    const delegated: PendingAgentRun = {
      messageId: 'req',
      conversationId: 'dm-tuca',
      targetName: 'Tuca',
      agentId: 'tuca',
      agentName: 'Tuca',
      relay: true,
      delegatedTo: 'Edu',
      dispatchedAt: 1_000
    }
    expect(hasOpenVoiceRequest([])).toBe(false)
    expect(hasOpenVoiceRequest([delegated])).toBe(true)
    expect(idleLimitMs(60_000, hasOpenVoiceRequest([delegated]))).toBe(VOICE_REQUEST_IDLE_MS)
  })

  it('waits for a natural pause before delivering spoken results so it never cuts the user mid-sentence', () => {
    const base = {
      state: 'listening' as const,
      userSpeaking: false,
      typing: false,
      inFlightTools: 0,
      hasLiveInput: false,
      waitingForReply: false,
      lastUserSpeechEndedAt: 0,
      lastFinalUserAt: 0,
      now: 10_000
    }
    expect(canDeliverVoiceNote(base)).toEqual({ ready: true, waitMs: 0 })
    expect(canDeliverVoiceNote({ ...base, state: 'speaking' }).ready).toBe(false)
    expect(canDeliverVoiceNote({ ...base, userSpeaking: true }).ready).toBe(false)
    expect(canDeliverVoiceNote({ ...base, typing: true }).ready).toBe(false)
    expect(canDeliverVoiceNote({ ...base, inFlightTools: 1 }).ready).toBe(false)
    expect(canDeliverVoiceNote({ ...base, hasLiveInput: true }).ready).toBe(false)

    // Right after user speech stops (brief breath), wait for NATURAL_PAUSE_MS.
    const breath = canDeliverVoiceNote({ ...base, lastUserSpeechEndedAt: 9_600, now: 10_000 })
    expect(breath.ready).toBe(false)
    expect(breath.waitMs).toBe(NATURAL_PAUSE_MS - 400)
    expect(canDeliverVoiceNote({ ...base, lastUserSpeechEndedAt: 9_000, now: 10_000 })).toEqual({ ready: true, waitMs: 0 })

    // If user just finished a sentence and Curió is about to reply, hold briefly until reply starts or grace elapses.
    const grace = canDeliverVoiceNote({ ...base, waitingForReply: true, lastFinalUserAt: 8_500, now: 10_000 })
    expect(grace.ready).toBe(false)
    expect(grace.waitMs).toBe(REPLY_GRACE_MS - 1_500)
    expect(canDeliverVoiceNote({ ...base, waitingForReply: true, lastFinalUserAt: 5_000, now: 10_000 })).toEqual({ ready: true, waitMs: 0 })
  })

  it('drops cancelled Gemini tool calls and batches parallel calls with function names', () => {
    const { t, inner, sent } = liveTransport(60_000)
    const events: RealtimeEvent[] = []
    inner.onEvent = (e) => events.push(e)

    // Two parallel calls arrive in one toolCall message.
    inner.handleServerMessage({
      toolCall: {
        functionCalls: [
          { id: 'c1', name: 'get_state', args: {} },
          { id: 'c2', name: 'agent_activity', args: {} }
        ]
      }
    })
    expect(events.filter((e) => e.type === 'tool_call')).toHaveLength(2)

    // First resolves: waits for second in the batch.
    t.sendToolResult('c1', { counts: { pending_questions: 0 } })
    expect(sent).toHaveLength(0)

    // Second resolves: sends ONE batched toolResponse including function names.
    t.sendToolResult('c2', { busy: [] })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toEqual({
      toolResponse: {
        functionResponses: [
          { id: 'c1', name: 'get_state', response: { output: { counts: { pending_questions: 0 } } } },
          { id: 'c2', name: 'agent_activity', response: { output: { busy: [] } } }
        ]
      }
    })

    // Cancelled tool call on barge-in must not send a stale toolResponse later.
    inner.handleServerMessage({ toolCall: { functionCalls: [{ id: 'c3', name: 'read_conversation', args: {} }] } })
    inner.handleServerMessage({ toolCallCancellation: { ids: ['c3'] } })
    t.sendToolResult('c3', { messages: [] })
    expect(sent).toHaveLength(1)
    t.setIdleTimeout(0)
  })

  it('allows up to 700 chars by default in trimForVoice before truncating', () => {
    const within = 'a'.repeat(700)
    expect(trimForVoice(within)).toBe(within)
    const over = 'b'.repeat(750)
    const trimmed = trimForVoice(over)
    expect(trimmed).toHaveLength(700)
    expect(trimmed.endsWith('…')).toBe(true)
  })
})
