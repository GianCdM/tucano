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
  messages: []
}

vi.mock('../src/renderer/src/store', () => ({
  useStore: (sel: (s: typeof state) => unknown) => sel(state),
  isMine: (_s: unknown, a: { kind: string }) => a.kind === 'person',
  personName: () => 'User',
  navigate: vi.fn(),
  setTab: vi.fn(),
  realtimeStart: vi.fn(),
  realtimeRecordTurn: vi.fn(),
  realtimeCallTool: vi.fn()
}))

vi.mock('../src/renderer/src/voice', () => ({
  canRecord: () => true
}))

import { AGENT_SLOW_MS, AGENT_START_MS, checkPending, mergeTranscript, waitingNote, VoiceConversationButton, VoiceConversationModal, VoiceSessionBlock } from '../src/renderer/src/components/VoiceConversation'
import { shownMessages } from '../src/renderer/src/routine-runs'
import type { Message } from '../src/shared/types'

describe('VoiceConversation UI', () => {
  afterEach(() => {
    setLang('en')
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

  it('renders the voice modal with fixed backdrop, animated orb, transcript, end call button, and channel label', () => {
    setLang('pt')
    const ptModal = renderToStaticMarkup(<VoiceConversationModal conversationId="c-geral" onClose={() => {}} />)
    expect(ptModal).toContain('voice-conv-backdrop')
    expect(ptModal).toContain('voice-conv-backdrop--allows-composer-toggle')
    expect(ptModal).toContain('Conversa por voz')
    expect(ptModal).toContain('#geral')
    expect(ptModal).toContain('voice-orb__halo')
    expect(ptModal).toContain('voice-orb__ring')
    expect(ptModal).toContain('voice-orb__core')
    expect(ptModal).toContain('voice-transcript')
    expect(ptModal).toContain('Encerrar chamada')

    setLang('en')
    const enModal = renderToStaticMarkup(<VoiceConversationModal onClose={() => {}} />)
    expect(enModal).toContain('Voice conversation')
    expect(enModal).toContain('Dedicated chat')
    expect(enModal).toContain('End call')
  })

  it('folds consecutive voiceSessionId messages without absorbing agent replies and renders VoiceSessionBlock', () => {
    const msgs: Message[] = [
      { id: 'v1', conversationId: 'c-geral', author: { kind: 'person', id: 'p1' }, text: 'Oi Eco', at: 1000, voiceSessionId: 'vs-1' },
      { id: 'v2', conversationId: 'c-geral', author: { kind: 'voice' }, text: 'Olá! Como posso ajudar?', at: 2000, voiceSessionId: 'vs-1' },
      { id: 'a1', conversationId: 'c-geral', author: { kind: 'agent', id: 'ag1' }, text: 'Resultado do agente', at: 3000 }
    ]
    const shown = shownMessages(msgs, [])
    expect(shown).toHaveLength(2)
    expect(shown[0]?.kind).toBe('voice-session')
    expect(shown[1]?.kind).toBe('message')

    setLang('pt')
    const collapsed = renderToStaticMarkup(<VoiceSessionBlock messages={msgs.slice(0, 2)} />)
    expect(collapsed).toContain('Conversa por voz com Eco')
    expect(collapsed).toContain('2 falas')
    expect(collapsed).not.toContain('Olá! Como posso ajudar?')

    const expanded = renderToStaticMarkup(<VoiceSessionBlock messages={msgs.slice(0, 2)} focus="v2" />)
    expect(expanded).toContain('Eco')
    expect(expanded).toContain('voz')
    expect(expanded).toContain('Olá! Como posso ajudar?')

    setLang('en')
    const expandedEn = renderToStaticMarkup(<VoiceSessionBlock messages={msgs.slice(0, 2)} focus="v2" />)
    expect(expandedEn).toContain('Voice conversation with Echo')
    expect(expandedEn).toContain('2 turns')
    expect(expandedEn).toContain('Echo')
  })

  it('closes the live lines when Gemini finalizes both sides at turnComplete, without duplicating them', () => {
    // Gemini streams the person's words, then Eco's, and only flushes both as final at turnComplete:
    // the person's final arrives while Eco's live line is the last one on screen.
    let items: Parameters<typeof mergeTranscript>[0] = []
    let id = 0
    const ev = (role: 'user' | 'assistant', text: string, final: boolean): void => {
      items = mergeTranscript(items, { role, text, final }, () => id++)
    }
    ev('user', 'Oi Eco,', false)
    ev('user', 'Oi Eco, confere o build', false)
    ev('assistant', 'Pode deixar!', false)
    ev('assistant', 'Pode deixar! Já pedi.', false)
    ev('user', 'Oi Eco, confere o build', true)
    ev('assistant', 'Pode deixar! Já pedi.', true)
    expect(items.map((i) => [i.role, i.text, i.final])).toEqual([
      ['user', 'Oi Eco, confere o build', true],
      ['assistant', 'Pode deixar! Já pedi.', true]
    ])
    // The next turn starts new lines.
    ev('user', 'Valeu', false)
    expect(items).toHaveLength(3)
  })

  // Eco said it was monitoring a request no agent had taken, for minutes: a wait now has its heads-ups.
  it('tells Eco when a called agent has not started, and once when it is slow', () => {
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
})
