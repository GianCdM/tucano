import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { setLang } from '../src/shared/lang'

const state = {
  settings: {
    realtime: { enabled: false, provider: 'gemini' as const },
    realtimeKeys: { gemini: false }
  },
  conversations: [{ id: 'c-geral', kind: 'channel' as const, name: 'geral', members: [] }],
  agents: [],
  messages: {} as Record<string, Message[]>
}

vi.mock('../src/renderer/src/store', () => ({
  useStore: (sel: (s: typeof state) => unknown) => sel(state),
  isMine: (_s: unknown, a: { kind: string }) => a.kind === 'person',
  personName: () => 'User',
  navigate: vi.fn(),
  setTab: vi.fn(),
  realtimeStart: vi.fn(),
  realtimeRecordTurn: vi.fn(),
  realtimeCallTool: vi.fn(),
  toast: vi.fn()
}))

vi.mock('../src/renderer/src/voice', () => ({
  canRecord: () => true
}))

import { AGENT_SLOW_MS, AGENT_START_MS, checkPending, InCallMark, mergeTranscript, waitingNote, VoiceCallBar, VoiceCallDock, VoiceConversationButton, VoiceSessionBlock } from '../src/renderer/src/components/VoiceConversation'
import { callPhase, clearCall, publishCall, startCall, type CallView } from '../src/renderer/src/voice-call'
import { shownMessages } from '../src/renderer/src/routine-runs'
import type { Message } from '../src/shared/types'

describe('VoiceConversation UI', () => {
  afterEach(() => {
    setLang('en')
    state.messages = {}
    state.settings = {
      realtime: { enabled: false, provider: 'gemini' },
      realtimeKeys: { gemini: false }
    }
  })

  it('hides the composer button when voice conversation is disabled', () => {
    const html = renderToStaticMarkup(<VoiceConversationButton />)
    expect(html).toBe('')
  })

  it('renders the composer button with waveform icon and localized label when enabled', () => {
    state.settings = {
      realtime: { enabled: true, provider: 'gemini' },
      realtimeKeys: { gemini: true }
    }

    setLang('pt')
    const ptHtml = renderToStaticMarkup(<VoiceConversationButton conversationId="c-geral" />)
    expect(ptHtml).toContain('Conversar por voz')
    expect(ptHtml).toContain('voice-conv-btn')
    expect(ptHtml).toContain('M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4')

    setLang('en')
    const enHtml = renderToStaticMarkup(<VoiceConversationButton conversationId="c-geral" />)
    expect(enHtml).toContain('Talk by voice')
  })

  it('renders the settings test with the same call bar in both languages', () => {
    startCall()
    setLang('pt')
    const ptBar = renderToStaticMarkup(<VoiceCallBar />)
    expect(ptBar).toContain('voice-callbar')
    expect(ptBar).toContain('Teste sem histórico')
    expect(ptBar).toContain('Encerrar conversa por voz')

    setLang('en')
    const enBar = renderToStaticMarkup(<VoiceCallBar />)
    expect(enBar).toContain('Test without chat history')
    expect(enBar).toContain('End voice conversation')
    expect(renderToStaticMarkup(<VoiceCallDock conversationId="c-geral" />)).toBe('')
    clearCall()
  })

  it('folds consecutive voiceSessionId messages without absorbing agent replies and renders VoiceSessionBlock', () => {
    const msgs: Message[] = [
      { id: 'v1', conversationId: 'c-geral', author: { kind: 'person', id: 'p1' }, text: 'Oi Curió', at: 1000, voiceSessionId: 'vs-1' },
      { id: 'v2', conversationId: 'c-geral', author: { kind: 'voice' }, text: 'Olá! Como posso ajudar?', at: 2000, voiceSessionId: 'vs-1' },
      { id: 'a1', conversationId: 'c-geral', author: { kind: 'agent', id: 'ag1' }, text: 'Resultado do agente', at: 3000 }
    ]
    const shown = shownMessages(msgs, [])
    expect(shown).toHaveLength(2)
    expect(shown[0]?.kind).toBe('voice-session')
    expect(shown[1]?.kind).toBe('message')

    setLang('pt')
    const collapsed = renderToStaticMarkup(<VoiceSessionBlock messages={msgs.slice(0, 2)} />)
    expect(collapsed).toContain('Conversa por voz com Curió')
    expect(collapsed).toContain('2 falas')
    expect(collapsed).not.toContain('Olá! Como posso ajudar?')

    const expanded = renderToStaticMarkup(<VoiceSessionBlock messages={msgs.slice(0, 2)} focus="v2" />)
    expect(expanded).toContain('Curió')
    expect(expanded).toContain('voz')
    expect(expanded).toContain('Olá! Como posso ajudar?')

    setLang('en')
    const expandedEn = renderToStaticMarkup(<VoiceSessionBlock messages={msgs.slice(0, 2)} focus="v2" />)
    expect(expandedEn).toContain('Voice conversation with Curió')
    expect(expandedEn).toContain('2 turns')
    expect(expandedEn).toContain('Curió')
  })

  it('keeps one block at the bottom while live and then uses the saved end in the timeline', () => {
    const turn = (id: string, at: number, voiceSessionId: string): Message =>
      ({ id, at, conversationId: 'c-geral', author: { kind: 'voice' }, text: id, voiceSessionId })
    const written = (id: string, at: number): Message =>
      ({ id, at, conversationId: 'c-geral', author: { kind: 'person', id: 'p1' }, text: id })
    const first = turn('first', 1, 'call')
    const during = written('during', 2)
    const last = turn('last', 3, 'call')
    const afterLastTurn = written('after-last-turn', 4)
    const nextCall = turn('next', 6, 'next-call')
    const rows = (input: Message[], active?: string) => shownMessages(input, [], undefined, active).map(
      (row) => row.kind === 'voice-session' ? row.messages.map((m) => m.id) : row.kind === 'message' ? row.message.id : row.key
    )
    expect(rows([first, during, last, afterLastTurn], 'call')).toEqual(['during', 'after-last-turn', ['first', 'last']])
    expect(rows([first, during, { ...last, voiceSessionEndedAt: 5 }, afterLastTurn, nextCall])).toEqual(
      ['during', 'after-last-turn', ['first', 'last'], ['next']]
    )
    expect(rows([first, during, last, afterLastTurn])).toEqual(['during', ['first', 'last'], 'after-last-turn'])
  })

  it('closes the live lines when Gemini finalizes both sides at turnComplete, without duplicating them', () => {
    // Gemini streams the person's words, then Curió's, and only flushes both as final at turnComplete:
    // the person's final arrives while Curió's live line is the last one on screen.
    let items: Parameters<typeof mergeTranscript>[0] = []
    let id = 0
    const ev = (role: 'user' | 'assistant', text: string, final: boolean): void => {
      items = mergeTranscript(items, { role, text, final }, () => id++)
    }
    ev('user', 'Oi Curió,', false)
    ev('user', 'Oi Curió, confere o build', false)
    ev('assistant', 'Pode deixar!', false)
    ev('assistant', 'Pode deixar! Já pedi.', false)
    ev('user', 'Oi Curió, confere o build', true)
    ev('assistant', 'Pode deixar! Já pedi.', true)
    expect(items.map((i) => [i.role, i.text, i.final])).toEqual([
      ['user', 'Oi Curió, confere o build', true],
      ['assistant', 'Pode deixar! Já pedi.', true]
    ])
    // The next turn starts new lines.
    ev('user', 'Valeu', false)
    expect(items).toHaveLength(3)
  })

  // Curió said it was monitoring a request no agent had taken, for minutes: a wait now has its heads-ups.
  it('tells Curió when a called agent has not started, and once when it is slow', () => {
    const p = { messageId: 'm', conversationId: 'c-geral', targetName: '#geral', agentId: 'nina', agentName: 'Nina', dispatchedAt: 0 }
    expect(waitingNote(p, false, AGENT_START_MS - 1)).toBeNull()
    const notStarted = waitingNote(p, false, AGENT_START_MS)
    expect(notStarted?.told).toBe('not_started')
    expect(notStarted?.note).toContain('Nina has not picked up the request in #geral')
    // Said once: the same wait doesn't repeat it.
    expect(waitingNote({ ...p, told: 'not_started' }, false, AGENT_SLOW_MS * 3)).toBeNull()
    // Working: nothing until it's slow, then once.
    expect(waitingNote(p, true, AGENT_SLOW_MS - 1)).toBeNull()
    expect(waitingNote(p, true, AGENT_SLOW_MS)?.told).toBe('slow')
    expect(waitingNote({ ...p, told: 'not_started' }, true, AGENT_SLOW_MS)?.told).toBe('slow')
    expect(waitingNote({ ...p, told: 'slow' }, true, AGENT_SLOW_MS * 3)).toBeNull()
  })

  // The call's own look at what it waits on, as the second-by-second watcher runs it: the heads-ups at
  // 20 s and 2 min, and the reply the agent leaves in the request's thread.
  it('watches a channel request through its thread, with the heads-ups on the way', () => {
    const p = { messageId: 'req', conversationId: 'c-geral', targetName: '#geral', agentId: 'nina', agentName: 'Nina', dispatchedAt: 1_000 }
    const notified = new Set<string>()
    const name = (id: string): string | undefined => (id === 'nina' ? 'Nina' : undefined)
    const at = (ms: number): number => 1_000 + ms
    const nina = (over: Partial<Message>): Message => ({ id: 'r', conversationId: 'c-geral', author: { kind: 'agent', id: 'nina' }, text: '', at: at(25_000), threadId: 'req', ...over })

    let step = checkPending([p], {}, name, at(AGENT_START_MS - 1), notified)
    expect(step).toEqual({ remaining: [p], notes: [], changed: false })
    step = checkPending([p], {}, name, at(AGENT_START_MS), notified)
    expect(step.notes).toEqual([expect.stringContaining('Nina has not picked up the request in #geral yet')])
    const told = step.remaining
    expect(checkPending(told, {}, name, at(AGENT_START_MS + 5_000), notified).notes).toEqual([])

    const working = { 'c-geral': [nina({ run: { status: 'working' } as Message['run'] })] }
    expect(checkPending(told, working, name, at(AGENT_SLOW_MS - 1), notified).notes).toEqual([])
    step = checkPending(told, working, name, at(AGENT_SLOW_MS), notified)
    expect(step.notes).toEqual([expect.stringContaining('Nina is still working on the request in #geral')])
    expect(checkPending(step.remaining, working, name, at(AGENT_SLOW_MS * 2), notified).notes).toEqual([])

    const done = { 'c-geral': [nina({ text: 'Resumo pronto.', run: { status: 'done' } as Message['run'] })] }
    step = checkPending(step.remaining, done, name, at(AGENT_SLOW_MS + 10_000), notified)
    expect(step.notes).toEqual([expect.stringContaining('Nina finished in #geral: Resumo pronto.')])
    expect(step.remaining).toEqual([])
  })

  describe('call bar', () => {
    const view = (over: Partial<CallView> = {}): CallView => ({ state: 'listening', error: '', muted: false, typing: false, userSpeaking: false, level: 0, items: [], waits: [], elapsedSec: 134, sessionId: 'vs-1', ...over })
    const controls = { end: vi.fn(), toggleMute: vi.fn(), setTyping: vi.fn(), sendText: vi.fn() }
    const call = (over: Partial<CallView> = {}): void => void publishCall(startCall('c-geral'), view(over), controls)
    afterEach(() => clearCall())

    it('says what the call is doing from its state and lines', () => {
      expect(callPhase(undefined)).toBe('connecting')
      expect(callPhase(view())).toBe('listen')
      expect(callPhase(view({ userSpeaking: true }))).toBe('talk')
      expect(callPhase(view({ userSpeaking: true, muted: true }))).toBe('listen')
      expect(callPhase(view({ items: [{ id: 1, role: 'user', text: 'Faz um teste', final: false }] }))).toBe('listen')
      expect(callPhase(view({ items: [{ id: 1, role: 'user', text: 'Faz um teste', final: true }] }))).toBe('think')
      expect(callPhase(view({ state: 'speaking' }))).toBe('speak')
      expect(callPhase(view({ waits: [{ name: 'Nina', since: 0 }], items: [{ id: 1, role: 'assistant', text: 'Chamei a Nina', final: true }] }))).toBe('wait')
      expect(callPhase(view({ typing: true }))).toBe('type')
      expect(callPhase(view({ state: 'closed' }))).toBe('closed')
    })

    it('turns the composer into the call controls, with what is heard live and where the call is', () => {
      setLang('pt')
      call({ items: [{ id: 1, role: 'user', text: 'Faz um teste com a Nina', final: false }] })
      const html = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(html).toContain('voice-glow is-listen')
      expect(html).toContain('Ouvindo')
      expect(html).toContain('2:14')
      expect(html).toContain('#geral')
      expect(html).toContain('Faz um teste com a Nina')
      expect(html).toContain('Encerrar')
      expect(html).toContain('Silenciar')
      expect(html).toContain('Digitar')
    })

    it.each<{ phase: string; state: Partial<CallView> }>([
      { phase: 'listen', state: {} },
      { phase: 'think', state: { items: [{ id: 1, role: 'user', text: 'Faz um teste', final: true }] } },
      { phase: 'speak', state: { state: 'speaking' } },
      { phase: 'wait', state: { waits: [{ name: 'Nina', since: 0 }] } }
    ])('leaves the space under the mic empty in the $phase phase', ({ phase, state }) => {
      setLang('pt')
      call(state)
      const html = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(html).toContain(`voice-glow is-${phase}`)
      expect(html).not.toContain('voice-callbar__caption')
    })

    it('keeps the mute and typing captions and the connection hint', () => {
      setLang('pt')
      call({ muted: true })
      const muted = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(muted).toContain('class="voice-callbar__caption">Microfone silenciado</span>')

      call({ muted: true, typing: true })
      const typing = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(typing).toContain('class="voice-callbar__caption">Pausado enquanto você digita</span>')

      call({ state: 'connecting' })
      const connecting = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(connecting).toContain('Abrindo conexão de áudio ao vivo…')
      expect(connecting).not.toContain('voice-callbar__caption')
    })

    it('shows current user hypotheses and the spoken reply while completed user turns leave the bar', () => {
      setLang('pt')
      const line = { id: 1, role: 'user' as const, text: 'Esta é a minha legenda', final: true }
      call({ userSpeaking: true, inputCaption: { text: 'Nova frase parcial', final: false }, items: [line] })
      const partial = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(partial).toContain('Nova frase parcial')
      expect(partial).toContain('voice-callbar__partial')
      expect(partial).not.toContain(line.text)

      call({ state: 'speaking', muted: true, outputCaption: 'Resposta em voz alta', items: [line] })
      const reply = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(reply).toContain('Resposta em voz alta')
      expect(reply).toContain('voice-glow is-speak is-muted')
      expect(reply).not.toContain(line.text)
    })

    it('marks the voice as heard before a late transcript and wraps the caption in its three-line box', () => {
      setLang('pt')
      call({ userSpeaking: true })
      const heard = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(heard).toContain('voice-callbar__partial')
      expect(heard).toContain('voice-transcript__cursor')

      call({ userSpeaking: true, inputCaption: { text: 'Curió, me ouve?', final: false } })
      expect(renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)).toContain('class="voice-callbar__lines"')

      // The fade depends on the measured height, so a render without layout never fades.
      call({ state: 'speaking', outputCaption: 'um, dois, três, '.repeat(10) })
      expect(renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)).toContain('class="voice-callbar__lines"')
    })

    it('shows who it waits on, Curió speaking, and the field with the mic paused while typing', () => {
      setLang('pt')
      call({ waits: [{ name: 'Nina', since: Date.now() - 24_000 }] })
      const waiting = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(waiting).toContain('Aguardando Nina')
      expect(waiting).toContain('0:24')
      expect(waiting).toContain('Pode continuar falando com o Curió enquanto isso')

      call({ state: 'speaking' })
      const speaking = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(speaking).toContain('Curió falando')
      expect(speaking).toContain('voice-glow is-speak')

      call({ typing: true })
      const typing = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(typing).toContain('<input')
      expect(typing).toContain('Escreva ou cole um link pro Curió')
      expect(typing).toContain('Pausado enquanto você digita')
      expect(typing).toContain('voice-callbar__mic is-type')
    })

    it('keeps the delegated work visible while the call listens', () => {
      setLang('pt')
      call({ waits: [{ name: 'Edu', since: Date.now() - 300_000, background: true }] })
      const html = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(html).toContain('voice-glow is-listen')
      expect(html).toContain('Ouvindo')
      expect(html).toContain('Edu · pedido em andamento')
      expect(html).not.toContain('Aguardando')
    })

    it('links to the current call’s request from the bar and saved transcript', () => {
      setLang('pt')
      const turn: Message = {
        id: 'v1', conversationId: 'c-geral', author: { kind: 'person', id: 'p1' },
        text: 'Confira o horário', at: 1, voiceSessionId: 'vs-1',
        voiceRequest: { conversationId: 'c-geral', messageId: 'request-1', threadId: 'root-1' }
      }
      state.messages = { 'c-geral': [turn] }
      call({ sessionId: 'other-call' })
      expect(renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)).not.toContain('Ver pedido na conversa')
      call()
      expect(renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)).toContain('Ver pedido na conversa')
      clearCall()
      expect(renderToStaticMarkup(<VoiceSessionBlock messages={[turn]} focus={turn.id} />)).toContain('Ver pedido na conversa')
      setLang('en')
      expect(renderToStaticMarkup(<VoiceSessionBlock messages={[turn]} focus={turn.id} />)).toContain('View request in conversation')
    })

    it('keeps a failure on the bar with the way to settings', () => {
      setLang('en')
      call({ state: 'closed', error: 'Microphone is not available' })
      const html = renderToStaticMarkup(<VoiceCallBar conversationId="c-geral" />)
      expect(html).toContain('Microphone is not available')
      expect(html).toContain('Open Settings')
      expect(html).not.toContain('voice-glow')
    })

    it('stays in its conversation: a strip back elsewhere, the mark on its row, no second call button', () => {
      setLang('pt')
      state.settings = { realtime: { enabled: true, provider: 'gemini' }, realtimeKeys: { gemini: true } }
      call()
      expect(renderToStaticMarkup(<VoiceCallDock conversationId="c-geral" />)).toBe('')
      const dock = renderToStaticMarkup(<VoiceCallDock conversationId="c-dados" />)
      expect(dock).toContain('Em chamada com Curió')
      expect(dock).toContain('#geral')
      expect(dock).toContain('Voltar')
      expect(renderToStaticMarkup(<InCallMark conversationId="c-geral" />)).toContain('em chamada')
      expect(renderToStaticMarkup(<InCallMark conversationId="c-dados" />)).toBe('')
      expect(renderToStaticMarkup(<VoiceConversationButton conversationId="c-dados" />)).toBe('')
      clearCall()
      expect(renderToStaticMarkup(<VoiceConversationButton conversationId="c-dados" />)).toContain('voice-conv-btn')
    })

    it('marks the block of the call going on as live and open', () => {
      setLang('pt')
      call()
      const turn = (id: string, sid: string): Message => ({ id, conversationId: 'c-geral', author: { kind: 'person', id: 'p1' }, text: `fala ${id}`, at: 1, voiceSessionId: sid }) as Message
      const live = renderToStaticMarkup(<VoiceSessionBlock messages={[turn('a', 'vs-1')]} />)
      expect(live).toContain('ao vivo')
      expect(live).toContain('fala a')
      const old = renderToStaticMarkup(<VoiceSessionBlock messages={[turn('b', 'vs-0')]} />)
      expect(old).not.toContain('ao vivo')
      expect(old).not.toContain('fala b')
    })
  })
})
