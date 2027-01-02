import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { buildRealtimeTools } from '../src/core/realtime'
import { geminiSchema } from '../src/core/realtime/gemini'
import { openaiSchema } from '../src/core/realtime/openai'
import { formatVoiceRelayBrief, MAX_SPOKEN_LENGTH, sanitizeVoiceRelayBrief, voiceReplyTool } from '../src/core/realtime/relay'
import { cleanTextForVoice, runVoiceTool, VOICE_READ_TEXT_MAX, VOICE_THREAD_TEXT_MAX, VOICE_TOOL_MAX_CHARS, type VoiceToolsDeps } from '../src/core/realtime/voice-tools'
import { SearchGate } from '../src/core/message-search'
import { L, setLang } from '../src/shared/lang'
import type { RealtimeConfigView, RealtimeSessionGrant, RealtimeToolResult } from '../src/shared/realtime'
import type { Snapshot } from '../src/shared/rpc'
import { bootCore } from './helpers/core'

const usage = { inputTokens: 40, cacheReadTokens: 0, outputTokens: 20 }
const fixture = vi.hoisted(() => ({
  tucaPrompts: [] as string[],
  askCard: false
}))

vi.mock('../src/core/engines/fake', async (original) => {
  const actual = await original<typeof import('../src/core/engines/fake')>()
  return {
    ...actual,
    fakeEngine: (...args: Parameters<typeof actual.fakeEngine>) => {
      const engine = actual.fakeEngine(...args)
      return {
        ...engine,
        async *run(turn: Parameters<typeof engine.run>[0]) {
          if (!turn.mcpUrl && turn.system.startsWith('Você é a Tuca e vai escolher')) {
            fixture.tucaPrompts.push(turn.prompt)
            const { roster } = JSON.parse(turn.prompt) as { roster: Array<{ handle: string }> }
            yield { type: 'done' as const, text: JSON.stringify({ handle: roster[0]?.handle }), usage }
            return
          }
          if (turn.mcpUrl && fixture.askCard && turn.prompt.includes('TRIGGER_QUESTION_CARD')) {
            fixture.askCard = false
            const r = (await actual.callTool(turn.mcpUrl, 'ask_user', {
              _stage: 'Perguntar ao usuário',
              questions: [
                {
                  question: 'Qual janela prefere?',
                  kind: 'single',
                  options: [
                    { label: '5 minutos' },
                    { label: '8 minutos', recommended: true }
                  ]
                }
              ]
            })) as CallToolResult
            if (r.isError) throw new Error(JSON.stringify(r))
            yield { type: 'done' as const, text: 'Aguardando sua escolha.', usage }
            return
          }
          yield* engine.run(turn)
        }
      }
    }
  }
})

afterEach(() => {
  setLang('pt')
  vi.unstubAllGlobals()
  fixture.tucaPrompts = []
  fixture.askCard = false
})

describe('Curió independent Live API tool schemas', () => {
  it('exposes the 11 uniform tools per mode (12 distinct total) with flat Live-API-safe schemas', () => {
    const withTuca = buildRealtimeTools(true)
    const direct = buildRealtimeTools(false)

    expect(withTuca.map((t) => t.name)).toEqual([
      'relay_to_tuca',
      'cancel_voice_request',
      'list_conversations',
      'get_state',
      'read_conversation',
      'read_message',
      'search_messages',
      'answer_question',
      'agent_activity',
      'get_local_time',
      'end_conversation'
    ])
    expect(direct.map((t) => t.name)).toEqual([
      'send_message',
      'cancel_voice_request',
      'list_conversations',
      'get_state',
      'read_conversation',
      'read_message',
      'search_messages',
      'answer_question',
      'agent_activity',
      'get_local_time',
      'end_conversation'
    ])

    for (const handoff of [withTuca[0]!, direct[0]!]) {
      expect(handoff.parameters['properties']).toMatchObject({ new_thread: { type: 'boolean' } })
    }
    const all = [...withTuca, direct[0]!]
    expect(new Set(all.map((t) => t.name)).size).toBe(12)

    for (const tool of all) {
      // Schemas must be identical after Gemini OpenAPI filtering and OpenAI filtering (no unsupported keys).
      expect(geminiSchema(tool.parameters)).toEqual(tool.parameters)
      expect(openaiSchema(tool.parameters)).toEqual(tool.parameters)
      const json = JSON.stringify(tool.parameters)
      expect(json).not.toMatch(/additionalProperties|anyOf|oneOf|\$schema/)
      // Flat parameters: no nested object properties inside properties or array items.
      const props = (tool.parameters['properties'] ?? {}) as Record<string, Record<string, unknown>>
      for (const prop of Object.values(props)) {
        expect(prop['type']).not.toBe('object')
        if (prop['type'] === 'array') {
          expect((prop['items'] as Record<string, unknown>)?.['type']).not.toBe('object')
        }
      }
    }
  })

  it('localizes all 12 tool descriptions without Portuguese leaks in English', () => {
    setLang('en')
    const ptWord = /\b(não|você|para|conversa|conversas|mensagem|mensagens|resposta|perguntas|aprovação|aprovações|agente|agentes)\b/iu
    for (const tool of [...buildRealtimeTools(true), ...buildRealtimeTools(false)]) {
      expect(tool.description.trim()).not.toBe('')
      expect(tool.description).not.toMatch(ptWord)
      const props = (tool.parameters['properties'] ?? {}) as Record<string, { description?: string }>
      for (const prop of Object.values(props)) {
        if (prop.description) expect(prop.description).not.toMatch(ptWord)
      }
    }
  })
})

describe('voice text cleaning and relay brief sanitization', () => {
  it('strips markdown noise and long URLs for spoken output', () => {
    const raw = '## Resumo\nVeja [o PR aqui](https://github.com/eduwxyz/tucano/pull/1234567890/files) e **tudo** certo em https://example.com/very/long/path/that/should/not/be/read/aloud/by/voice.'
    const clean = cleanTextForVoice(raw)
    expect(clean).toContain('Resumo')
    expect(clean).toContain('o PR aqui')
    expect(clean).toContain('tudo certo')
    expect(clean).not.toContain('https://github.com/eduwxyz')
    expect(clean).not.toContain('https://example.com/very/long')
    expect(clean).not.toContain('**')
  })

  it('sanitizes the fixed relay form and rejects pasted content in ID fields', () => {
    const brief = sanitizeVoiceRelayBrief(
      {
        intent: '  Implementar   as novas ferramentas\ncom calma  ',
        conversation_id: 'conv-1',
        thread_id: 'this is pasted message prose with spaces that must be rejected',
        context: '  Curió leu a tabela do Edu.  '
      },
      (raw) => (raw === 'conv-1' ? 'conv-1' : undefined)
    )
    expect(brief).toEqual({
      intent: 'Implementar as novas ferramentas com calma',
      conversationId: 'conv-1',
      context: 'Curió leu a tabela do Edu.'
    })

    const validIds = sanitizeVoiceRelayBrief(
      { intent: 'Check PR', conversation_id: '#admin', thread_id: 'msg_123-abc', context: 'Discussed option 2.' },
      (raw) => (raw === '#admin' ? 'c-admin' : undefined)
    )
    expect(validIds).toEqual({
      intent: 'Check PR',
      conversationId: 'c-admin',
      threadId: 'msg_123-abc',
      context: 'Discussed option 2.'
    })

    setLang('en')
    const formatted = formatVoiceRelayBrief(validIds!, '#admin')
    expect(formatted).toContain('Check PR')
    expect(formatted).toContain('c-admin')
    expect(formatted).toContain('#admin')
    expect(formatted).toContain('msg_123-abc')
    expect(formatted).toContain('Discussed option 2.')
  })
})

describe('Curió independent tools integration in core', () => {
  it('runs all reading, search, question, and hybrid relay tools with useTuca=true and respects voice budgets', { timeout: 60_000 }, async () => {
    const core = await bootCore({ server: true })
    await vi.waitFor(() => expect(core.toMain.some((m) => m['type'] === 'ready')).toBe(true))
    const client = core.connect()
    await client.call('updateSettings', { patch: { language: 'pt' } })
    const tuca = await client.call<{ agentId: string; conversationId: string }>('ensureTuca', {})

    const fetchLocal = globalThis.fetch
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
        String(url).includes('generativelanguage.googleapis.com')
          ? new Response(JSON.stringify({ name: 'auth_tokens/test' }), { status: 200 })
          : fetchLocal(url, init)
      )
    )

    const snap = await client.call<Snapshot>('snapshot')
    const agent = snap.agents.find((a) => a.kind !== 'tuca' && !a.archived)!
    const chId = await client.call<string>('createChannel', { name: 'ops', agentIds: [agent.id] })

    // Populate channel with a long message, a searchable message, and a thread with replies.
    const longBody = `Relatório completo do deploy: ${'alpha '.repeat(220)}FIM_DO_RELATORIO`
    await client.call('sendMessage', { conversationId: chId, text: longBody })
    await client.call('sendMessage', { conversationId: chId, text: 'Palavra única OrionDelta99 no canal ops.' })

    let longMsgId = ''
    let searchMsgId = ''
    await vi.waitFor(async () => {
      const s = await client.call<Snapshot>('snapshot')
      const longMsg = s.messages.find((m) => m.conversationId === chId && m.text.startsWith('Relatório completo'))
      const searchMsg = s.messages.find((m) => m.conversationId === chId && m.text.includes('OrionDelta99'))
      expect(longMsg && searchMsg).toBeTruthy()
      longMsgId = longMsg!.id
      searchMsgId = searchMsg!.id
    })

    // Add thread replies under longMsgId.
    const threadLongReply = `Detalhe da thread: ${'beta '.repeat(220)}FIM_THREAD`
    await client.call('sendMessage', { conversationId: chId, text: threadLongReply, threadId: longMsgId })
    await client.call('sendMessage', { conversationId: chId, text: 'Segunda resposta da thread sobre OrionDelta99.', threadId: longMsgId })

    // Trigger a pending question card in agent DM.
    const dmId = await client.call<string>('openDm', { agentId: agent.id })
    fixture.askCard = true
    await client.call('sendMessage', { conversationId: dmId, text: 'TRIGGER_QUESTION_CARD' })
    let questionMsgId = ''
    await vi.waitFor(async () => {
      const s = await client.call<Snapshot>('snapshot')
      const q = s.messages.find((m) => m.conversationId === dmId && m.run?.status === 'waiting_input')
      expect(q).toBeTruthy()
      questionMsgId = q!.id
    }, { timeout: 15_000 })

    // Configure voice with useTuca: true and start a call in #ops.
    const cfg = await client.call<RealtimeConfigView>('realtimeConfigure', {
      enabled: true,
      provider: 'gemini',
      apiKey: 'test-key',
      useTuca: true
    })
    expect(cfg.useTuca).toBe(true)

    const grant = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId: chId, threadId: longMsgId })
    expect(grant.tools.map((t) => t.name)).toEqual([
      'relay_to_tuca',
      'cancel_voice_request',
      'list_conversations',
      'get_state',
      'read_conversation',
      'read_message',
      'search_messages',
      'answer_question',
      'agent_activity',
      'get_local_time',
      'end_conversation'
    ])

    const call = (name: string, args: Record<string, unknown> = {}) =>
      client.call<RealtimeToolResult>('realtimeCallTool', {
        conversationId: chId,
        name,
        args,
        sessionId: grant.sessionId
      })

    expect(grant.systemPrompt).toContain(L('core.realtime.handoffPriority'))

    // send_message stays blocked when useTuca is enabled.
    expect((await call('send_message', { to: '#ops', text: 'nope', agents: [agent.name] })).ok).toBe(false)

    // 1. list_conversations (returns direct structured object, no double-JSON result string).
    const listed = await call('list_conversations', { filter: 'channels', query: 'ops' })
    expect(listed.ok).toBe(true)
    const listOut = listed.output as { conversations: Array<{ id: string; kind: string; name: string }>; total: number }
    expect(listOut.conversations).toEqual([expect.objectContaining({ id: chId, kind: 'channel', name: '#ops' })])
    expect(JSON.stringify(listOut).length).toBeLessThanOrEqual(VOICE_TOOL_MAX_CHARS)

    // 2. get_state with default scope='pending' returns pending questions & counts without dumping team.
    const pendingState = await call('get_state', {})
    expect(pendingState.ok).toBe(true)
    const pendingOut = pendingState.output as {
      counts: { agents: number; channels: number; pending_questions: number; pending_approvals: number }
      pending_questions: Array<{ message_id: string; questions: Array<{ options?: Array<{ label: string }> }> }>
      agents?: unknown
    }
    expect(pendingOut.agents).toBeUndefined()
    expect(pendingOut.counts.pending_questions).toBeGreaterThanOrEqual(1)
    expect(pendingOut.pending_questions).toContainEqual(expect.objectContaining({ message_id: questionMsgId }))

    const teamState = await call('get_state', { scope: 'team' })
    expect(teamState.ok).toBe(true)
    const teamOut = teamState.output as { agents: Array<{ handle: string }>; channels: Array<{ name: string }> }
    expect(teamOut.channels.some((c) => c.name === '#ops')).toBe(true)
    expect(teamOut.agents.every((a) => !('instructions' in a) && !('skills' in a))).toBe(true)

    // 3. read_conversation defaults to current call conversation, cuts channel messages to 450 chars.
    const readDefault = await call('read_conversation', {})
    expect(readDefault.ok).toBe(true)
    const readOut = readDefault.output as {
      conversation: string
      messages: Array<{ id: string; text: string; truncated?: boolean; full_length?: number }>
    }
    expect(readOut.conversation).toBe('#ops')
    const truncatedLong = readOut.messages.find((m) => m.id === longMsgId)
    expect(truncatedLong).toBeTruthy()
    expect(truncatedLong!.text.length).toBeLessThanOrEqual(VOICE_READ_TEXT_MAX)
    expect(truncatedLong!.text.length).toBeGreaterThan(VOICE_READ_TEXT_MAX - 10)
    expect(truncatedLong!.text.endsWith('…')).toBe(true)
    expect(truncatedLong!.truncated).toBe(true)
    expect(truncatedLong!.full_length).toBeGreaterThan(VOICE_READ_TEXT_MAX)
    expect(JSON.stringify(readOut).length).toBeLessThanOrEqual(VOICE_TOOL_MAX_CHARS)

    // 3b. read_conversation on a specific thread cuts messages to 800 chars.
    const readThread = await call('read_conversation', { thread: longMsgId })
    expect(readThread.ok).toBe(true)
    const threadOut = readThread.output as {
      thread: string
      messages: Array<{ id: string; text: string; truncated?: boolean }>
    }
    expect(threadOut.thread).toBe(longMsgId)
    const longReplyView = threadOut.messages.find((m) => m.text.startsWith('Detalhe da thread:'))
    expect(longReplyView).toBeTruthy()
    expect(longReplyView!.text.length).toBeLessThanOrEqual(VOICE_THREAD_TEXT_MAX)
    expect(longReplyView!.text.length).toBeGreaterThan(VOICE_THREAD_TEXT_MAX - 10)
    expect(longReplyView!.text.endsWith('…')).toBe(true)
    expect(longReplyView!.truncated).toBe(true)

    // 4. read_message slices a long message by ID with offset & max_chars until the end.
    const page1 = await call('read_message', { message_id: longMsgId, offset: 0, max_chars: 700 })
    expect(page1.ok).toBe(true)
    const p1 = page1.output as { id: string; text: string; has_more: boolean; next_offset?: number; full_length: number }
    expect(p1.id).toBe(longMsgId)
    expect(p1.text.length).toBe(700)
    expect(p1.has_more).toBe(true)
    expect(p1.next_offset).toBe(700)

    const page2 = await call('read_message', { message_id: longMsgId, offset: p1.next_offset, max_chars: 2000 })
    expect(page2.ok).toBe(true)
    const p2 = page2.output as { text: string; has_more: boolean }
    expect(p2.text).toContain('FIM_DO_RELATORIO')
    expect(p2.has_more).toBe(false)

    // Recent call captions must not hide a matching thread reply behind the voice search budget.
    const voiceNoise = await client.call<string>('createChannel', { name: 'calls', agentIds: [] })
    for (let i = 0; i < 205; i++) {
      await client.call('realtimeRecordTurn', { conversationId: voiceNoise, role: 'user', text: 'OrionDelta99', sessionId: 'older-call' })
    }
    await client.call('realtimeRecordTurn', {
      conversationId: chId,
      role: 'user',
      text: 'Fala sobre OrionDelta99 na chamada.',
      sessionId: grant.sessionId
    })
    const searched = await call('search_messages', { query: 'OrionDelta99' })
    expect(searched.ok).toBe(true)
    const searchOut = searched.output as { hits: Array<{ message_id: string; thread_id?: string; snippet: string; conversation: string }> }
    expect(searchOut.hits).toHaveLength(2)
    expect(searchOut.hits).toContainEqual(expect.objectContaining({ message_id: searchMsgId, conversation: '#ops' }))
    expect(searchOut.hits).toContainEqual(expect.objectContaining({ thread_id: longMsgId, conversation: '#ops' }))
    expect(searchOut.hits[0]!.snippet.length).toBeLessThanOrEqual(160)

    // 6. answer_question accepts flat parameters (omitted message_id when only 1 pending, spoken option label).
    const answered = await call('answer_question', { choice: '8 minutos' })
    expect(answered.ok).toBe(true)
    expect(answered.output).toMatchObject({ message_id: questionMsgId, answered: true })
    await vi.waitFor(async () => {
      const s = await client.call<Snapshot>('snapshot')
      const q = s.messages.find((m) => m.id === questionMsgId)
      expect(q?.run?.answers).toEqual([{ chosen: [1] }])
    }, { timeout: 15_000 })

    // 7. The Tuca call receives private context, and the visible request stays in the channel thread.
    const relayed = await call('relay_to_tuca', {
      intent: 'Investigar o alerta OrionDelta99',
      conversation_id: '#ops',
      thread_id: longMsgId,
      context: 'Curió leu o relatório em #ops e o usuário pediu ação.'
    })
    expect(relayed.ok).toBe(true)
    const relayMsgId = relayed.dispatched![0]!.messageId
    await vi.waitFor(() => expect(fixture.tucaPrompts.length).toBeGreaterThanOrEqual(1), { timeout: 15_000 })

    const afterRelay = await client.call<Snapshot>('snapshot')
    const posted = afterRelay.messages.find((m) => m.id === relayMsgId)
    expect(posted).toMatchObject({
      conversationId: chId, threadId: longMsgId,
      text: `@${agent.handle}\n\nFala sobre OrionDelta99 na chamada.`,
      voiceRelayBrief: { original: 'Fala sobre OrionDelta99 na chamada.' }
    })
    expect(afterRelay.messages.some((m) => m.conversationId === tuca.conversationId && m.author.kind === 'person')).toBe(false)

    // Tuca's prompt receives the hidden fixed form (intent, conversation ID, thread ID, call context).
    expect(fixture.tucaPrompts[0]).toContain('Investigar o alerta OrionDelta99')
    expect(fixture.tucaPrompts[0]).toContain(chId)
    expect(fixture.tucaPrompts[0]).toContain(longMsgId)
    expect(fixture.tucaPrompts[0]).toContain('Curió leu o relatório em #ops')

    // 8. agent_activity unfiltered lists busy and not_working concisely.
    const actAll = await call('agent_activity', {})
    expect(actAll.ok).toBe(true)
    const actOut = actAll.output as { busy: unknown[]; not_working: string[] }
    expect(Array.isArray(actOut.busy)).toBe(true)
    expect(Array.isArray(actOut.not_working)).toBe(true)

    // 9. read_conversation pagination via opaque older_before cursor fetches remaining messages.
    const pOne = await call('read_conversation', { conversation: '#ops', limit: 1 })
    expect(pOne.ok).toBe(true)
    const pOneOut = pOne.output as { messages: Array<{ id: string }>; older_before?: string }
    expect(pOneOut.messages).toHaveLength(1)
    expect(pOneOut.older_before).toMatch(/^t:\d+$/)
    const pTwo = await call('read_conversation', { conversation: '#ops', limit: 2, before: pOneOut.older_before })
    expect(pTwo.ok).toBe(true)
    const pTwoOut = pTwo.output as { messages: Array<{ id: string }> }
    expect(pTwoOut.messages.some((m) => m.id !== pOneOut.messages[0]?.id)).toBe(true)
  })
})

describe('voice tool edge cases (SearchGate, skip, multi-question, approvals stay in app)', () => {
  it('returns a calm busy error when SearchGate holds search_messages back', async () => {
    let now = 10_000
    const gate = new SearchGate(500, () => now)
    gate.run('p1', () => []) // primes the per-person gap
    now = 10_100 // within 500 ms gap -> throws 'busy'
    const deps = {
      db: {
        conversations: () => [{ id: 'c1', kind: 'channel', name: 'ops', members: [], archived: false }],
        conversation: () => ({ id: 'c1', kind: 'channel', name: 'ops', members: [], archived: false }),
        searchMessages: () => []
      },
      people: { conversationError: () => undefined, pageFor: (_p: unknown, m: unknown) => m, inbox: () => ({ questions: [], approvals: [] }) },
      person: { id: 'p1', name: 'Gian', role: 'owner' },
      visibleAgents: [],
      dmFor: () => 'dm1',
      searchGate: gate,
      answerDecision: vi.fn(),
      submitDecisions: vi.fn(async () => {}),
      cancelQuestion: vi.fn(),
      now: () => now
    } as unknown as VoiceToolsDeps

    const res = await runVoiceTool({ conversationId: 'c1', name: 'search_messages', args: { query: 'deploy' } }, deps)
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/ocupada|busy/i)
  })

  it('supports skip and multi-question flat choices in answer_question while keeping approvals read-only', async () => {
    const answerDecision = vi.fn()
    const submitDecisions = vi.fn(async () => {})
    const cancelQuestion = vi.fn()
    const multiMsg = {
      id: 'q-multi',
      conversationId: 'c1',
      author: { kind: 'agent', id: 'a1' },
      text: 'Two questions',
      at: 1000,
      run: {
        status: 'waiting_input',
        steps: [],
        questions: [
          { question: 'Ambiente?', kind: 'single', options: [{ label: 'Beta' }, { label: 'Prod' }] },
          { question: 'Observação?', kind: 'text' }
        ]
      }
    }
    const deps = {
      db: {
        conversations: () => [{ id: 'c1', kind: 'channel', name: 'ops', members: ['a1'], archived: false }],
        conversation: () => ({ id: 'c1', kind: 'channel', name: 'ops', members: ['a1'], archived: false }),
        message: (id: string) => (id === 'q-multi' ? multiMsg : undefined),
        question: (id: string) => (id === 'q-multi' ? { id: 'q-multi', conversationId: 'c1', agentId: 'a1', state: 'open', text: 'Two questions', createdAt: 1000 } : undefined),
        agent: () => ({ id: 'a1', name: 'Edu', handle: 'edu' }),
        person: () => ({ id: 'p1', name: 'Gian' })
      },
      people: {
        conversationError: () => undefined,
        canAnswer: () => true,
        inbox: () => ({
          questions: [{ id: 'q-multi', conversationId: 'c1', agentId: 'a1', state: 'open', text: 'Two questions', createdAt: 1000 }],
          approvals: [{ id: 'ap1', agentId: 'a1', conversationId: 'c1', messageId: 'm-ap', connectorName: 'GitHub', tool: 'push', args: { big: 'x'.repeat(500) }, why: 'Publish', highRisk: true, createdAt: 1000 }]
        })
      },
      person: { id: 'p1', name: 'Gian', role: 'owner' },
      visibleAgents: [{ id: 'a1', name: 'Edu', handle: 'edu', role: 'AI Engineer', archived: false }],
      dmFor: () => 'dm1',
      searchGate: new SearchGate(0),
      answerDecision,
      submitDecisions,
      cancelQuestion,
      now: () => 5000
    } as unknown as VoiceToolsDeps

    // Approval args are capped to 250 chars and marked approve_in_app.
    const st = await runVoiceTool({ conversationId: 'c1', name: 'get_state', args: { scope: 'pending' } }, deps)
    expect(st.ok).toBe(true)
    const ap = (st.output as { pending_approvals: Array<{ args: string; approve_in_app: boolean }> }).pending_approvals[0]!
    expect(ap.args.length).toBeLessThanOrEqual(250)
    expect(ap.approve_in_app).toBe(true)

    // Multi-question card answered via flat choices array.
    const ans = await runVoiceTool(
      { conversationId: 'c1', name: 'answer_question', args: { message_id: 'q-multi', choices: ['Beta', 'Sem pressa'] } },
      deps
    )
    expect(ans).toEqual({ ok: true, output: { message_id: 'q-multi', answered: true } })
    expect(answerDecision).toHaveBeenNthCalledWith(1, 'q-multi', 0, { chosen: [0] })
    expect(answerDecision).toHaveBeenNthCalledWith(2, 'q-multi', 1, { text: 'Sem pressa' })
    expect(submitDecisions).toHaveBeenCalledWith('q-multi')

    // Skipping dismisses the card without submitting.
    const skipped = await runVoiceTool({ conversationId: 'c1', name: 'answer_question', args: { message_id: 'q-multi', skip: true } }, deps)
    expect(skipped).toEqual({ ok: true, output: { message_id: 'q-multi', skipped: true } })
    expect(cancelQuestion).toHaveBeenCalledWith('q-multi')
  })

  it('uses conversational rhythm prompts in pt/en and allows 1200-char voice_reply', () => {
    expect(MAX_SPOKEN_LENGTH).toBe(1200)
    expect((voiceReplyTool().inputSchema.properties as { text: { maxLength: number } }).text.maxLength).toBe(1200)
    for (const lang of ['pt', 'en'] as const) {
      setLang(lang)
      for (const key of [
        'core.realtime.relayPrompt',
        'core.realtime.systemPromptBase',
        'core.realtime.tucaRole',
        'core.realtime.previewPrompt'
      ] as const) {
        const text = L(key)
        expect(text).not.toMatch(/frases curtas|short sentences|Keep conversation brief/i)
        expect(text).toMatch(/ritmo natural|tom natural|natural conversational rhythm/i)
      }
    }
    setLang('pt')
  })
})
