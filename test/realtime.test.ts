import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildRealtimeContext, buildRealtimeTools, geminiProvider, requestState, selectRecentTurns, type VoiceRequest } from '../src/core/realtime'
import { resolveVoiceContext, REALTIME_CONVERSATION_NAME, type RealtimeConfigView, type RealtimeOptions, type RealtimeSessionGrant } from '../src/shared/realtime'
import { voiceLocalTime } from '../src/shared/realtime-clock'
import { setLang } from '../src/shared/lang'
import type { Agent, Message, Settings } from '../src/shared/types'
import type { Snapshot } from '../src/shared/rpc'
import { geminiSchema } from '../src/core/realtime/gemini'
import { bootCore } from './helpers/core'

// What a tool read through the MCP said: its fenced JSON, as the call gets it.
type ToolRes = { ok: boolean; error?: string; output?: { result?: string } }
const said = <T>(r: ToolRes): T => {
  const t = r.output?.result ?? ''
  const open = /\nBEGIN CONTENT [0-9a-f]+\n/.exec(t)
  return JSON.parse(open ? t.slice(open.index + open[0].length, t.lastIndexOf('\nEND CONTENT')) : t) as T
}

const makeAgent = (overrides: Partial<Agent> & { id: string; handle: string; name: string }): Agent => ({
  role: 'Generalist',
  instructions: '',
  modelId: 'sonnet',
  effort: 'medium',
  limit: 0,
  used: 0,
  grants: {},
  memory: 'read',
  computer: false,
  archived: false,
  color: 'sky',
  ...overrides
})

const makeMsg = (overrides: Partial<Message> & { id: string; text: string; at: number }): Message => ({
  conversationId: 'c1',
  author: { kind: 'person', id: 'me' },
  ...overrides
})

describe('realtime voice helpers', () => {
  afterEach(() => {
    setLang('en')
    vi.restoreAllMocks()
  })

  it('localizes live voice tool descriptions with the active language', () => {
    setLang('pt')
    expect(buildRealtimeTools(() => undefined)[0]?.description).toContain('Envia')
    setLang('en')
    expect(buildRealtimeTools(() => undefined)[0]?.description).toContain('Sends')
  })

  it("takes the MCP's own parameters for reading and answering, as the Live API takes them", () => {
    const mcp = { type: 'object', properties: { answers: { type: 'array', items: { type: 'object', properties: { chosen: { type: 'array', items: { type: 'integer' } } }, additionalProperties: false } } }, required: ['message'], additionalProperties: false }
    const tools = buildRealtimeTools((n) => (n === 'answer_question' ? mcp : undefined))
    expect(tools.map((t) => t.name)).toEqual(['send_message', 'list_conversations', 'get_state', 'read_conversation', 'answer_question', 'agent_activity', 'get_local_time', 'end_conversation'])
    expect(tools.find((t) => t.name === 'answer_question')?.parameters).toBe(mcp)
    // The Live API's parameters are an OpenAPI subset: additionalProperties, anywhere, fails the setup.
    expect(JSON.stringify(geminiSchema(mcp))).not.toContain('additionalProperties')
    expect(geminiSchema(mcp)).toEqual({ type: 'object', properties: { answers: { type: 'array', items: { type: 'object', properties: { chosen: { type: 'array', items: { type: 'integer' } } } } } }, required: ['message'] })
  })

  it('formats the local calendar date and time with the requested zone', () => {
    setLang('en')
    const now = new Date('2027-01-01T02:50:00Z')
    const time = voiceLocalTime('America/Sao_Paulo', now)
    expect(time.timeZone).toBe('America/Sao_Paulo')
    expect(time.local).toContain('December 31, 2026')
    expect(time.local).toContain('23:50:00')
    expect(voiceLocalTime('Invalid/Zone', now).timeZone).toBe('UTC')
  })

  it('resolves per-provider context presets and custom overrides', () => {
    const geminiDefault = resolveVoiceContext('gemini')
    expect(geminiDefault.preset).toBe('compact')
    expect(geminiDefault.recentTurns).toBe(6)
    expect(geminiDefault.agentDetail).toBe('compact')

    // Compact for OpenAI too: every reply is billed on the whole context.
    const openaiDefault = resolveVoiceContext('openai')
    expect(openaiDefault.preset).toBe('compact')
    expect(openaiDefault.recentTurns).toBe(6)

    const extended = resolveVoiceContext('gemini', { contextPreset: 'extended', recentTurns: 30, compressionTokens: 500 })
    expect(extended.preset).toBe('extended')
    expect(extended.recentTurns).toBe(30)
    expect(extended.agentDetail).toBe('full')
    expect(extended.compressionTokens).toBe(2048) // clamped to minimum
  })

  it('selects recent turns within turn and character limits', () => {
    const msgs: Message[] = [
      makeMsg({ id: 'm1', text: 'first message', at: 100, voiceSessionId: 's1' }),
      makeMsg({ id: 'm2', author: { kind: 'voice' }, text: 'second reply', at: 200, voiceSessionId: 's1' } as Partial<Message> & { id: string; text: string; at: number }),
      makeMsg({ id: 'm3', text: 'thread reply', threadId: 'm1', at: 250, voiceSessionId: 's1' }),
      makeMsg({ id: 'm4', text: 'latest question', at: 300, voiceSessionId: 's1' })
    ]

    const turns = selectRecentTurns(msgs, 2, 1000)
    expect(turns).toHaveLength(2)
    expect(turns[0]).toEqual({ role: 'assistant', text: 'second reply', at: 200 })
    expect(turns[1]).toEqual({ role: 'user', text: 'latest question', at: 300 })

    const tiny = selectRecentTurns(msgs, 10, 20)
    expect(tiny).toHaveLength(1)
    expect(tiny[0]!.text).toBe('latest question')
  })

  // A call opened in an engineer's DM replayed the bug list typed to him as the person's turn, and Curió
  // said it would analyze and fix them. Only call lines are turns; what was typed there is context that
  // says who wrote it and to whom.
  it('keeps messages typed to an agent out of the call turns, as context saying whom they were for', () => {
    const msgs: Message[] = [
      makeMsg({ id: 't1', conversationId: 'dm-edu', text: 'Me traga a causa de 1 a 3 e corrija no PR #1.', at: 1000 }),
      makeMsg({ id: 't2', conversationId: 'dm-edu', author: { kind: 'agent', id: 'edu' }, text: 'Já estou nisso.', at: 2000 }),
      makeMsg({ id: 'v1', conversationId: 'dm-edu', text: 'O que você está fazendo?', at: 3000, voiceSessionId: 's9' })
    ]
    const describe = (m: Message): { from: string; to?: string } => (m.author.kind === 'agent' ? { from: 'Edu' } : { from: 'Gian', to: 'Edu' })
    const built = buildRealtimeContext({ agents: [], messages: msgs, language: 'pt', describe, now: 3000 + 5 * 60_000, recentTurns: 6, maxHistoryChars: 4000, agentDetail: 'compact' })
    expect(built.recentTurns).toEqual([{ role: 'user', text: 'O que você está fazendo?', at: 3000 }])
    expect(built.systemPrompt).toContain('nada aqui foi pedido a você')
    expect(built.systemPrompt).toContain('- há 5 min, Gian → Edu: Me traga a causa de 1 a 3 e corrija no PR #1.')
    expect(built.systemPrompt).toContain('- há 5 min, Edu: Já estou nisso.')
    // Its role, said once: it talks, checks and delegates, and names who does the work.
    expect(built.systemPrompt).toContain('Seu papel é conversar, consultar e delegar')
    expect(built.systemPrompt).toContain('nunca "vou corrigir"')
    expect(built.systemPrompt).toContain('consulte agent_activity')
  })

  it('keeps spoken names outside the conversation roster even with no history', () => {
    const built = buildRealtimeContext({
      agents: [makeAgent({ id: 'nova', name: 'Nova', handle: 'nova' })],
      vocabulary: ['Tucano', 'Curió', 'Orion', '@orion', '#infra'],
      messages: [],
      language: 'pt',
      recentTurns: 0,
      maxHistoryChars: 4000,
      agentDetail: 'compact'
    })
    expect(built.systemPrompt).toContain('Tucano, Curió, Orion, @orion, #infra')
    expect(built.systemPrompt).not.toContain('@orion (Orion):')
  })

  it('builds minimal localized context and excludes archived or tuca agents', () => {
    const agents = [
      makeAgent({ id: 'a1', handle: 'faro', name: 'Faro', role: 'Web search specialist', instructions: 'Uses Firecrawl' }),
      makeAgent({ id: 'a2', handle: 'old', name: 'Old', role: 'Retired', archived: true }),
      makeAgent({ id: 'a3', handle: 'tuca', name: 'Tuca', role: 'Helper', kind: 'tuca' })
    ]

    const enCompact = buildRealtimeContext({
      agents,
      messages: [],
      language: 'en',
      personName: 'Alex',
      recentTurns: 6,
      maxHistoryChars: 4000,
      agentDetail: 'compact'
    })
    expect(enCompact.systemPrompt).toContain('Alex')
    expect(enCompact.systemPrompt).toContain('@faro (Faro): Web search specialist')
    expect(enCompact.systemPrompt).not.toContain('Uses Firecrawl')
    expect(enCompact.systemPrompt).not.toContain('@old')
    expect(enCompact.systemPrompt).not.toContain('@tuca')

    const enFull = buildRealtimeContext({
      agents,
      messages: [],
      language: 'en',
      recentTurns: 6,
      maxHistoryChars: 4000,
      agentDetail: 'full'
    })
    expect(enFull.systemPrompt).toContain('Uses Firecrawl')
  })

  // A new call had only the spoken lines, where an earlier one said "still monitoring", and no replies
  // (they go in threads): it kept saying a request answered minutes before was still open.
  it('tells a new call how each voice request really stands', () => {
    const req = makeMsg({ id: 'r1', conversationId: 'geral', text: '@nina faz um resumo', at: 1000, via: 'voz' })
    const nina = (over: Partial<Message> & { id: string; at: number }): Message =>
      makeMsg({ conversationId: 'geral', author: { kind: 'agent', id: 'nina' }, text: '', ...over })
    const done = nina({ id: 'x1', at: 1100, threadId: 'r1', text: 'Resumo: tudo certo.', run: { status: 'done' } as Message['run'] })
    expect(requestState(req, 'nina', [req, done])).toEqual({ state: 'answered', reply: 'Resumo: tudo certo.' })
    const working = nina({ id: 'x2', at: 1100, threadId: 'r1', run: { status: 'working' } as Message['run'] })
    expect(requestState(req, 'nina', [req, working]).state).toBe('working')
    // Something else she said isn't the reply to it.
    const elsewhere = nina({ id: 'x3', at: 1200, text: 'Outra coisa', run: { status: 'done', replyTo: 'other' } as Message['run'] })
    expect(requestState(req, 'nina', [req, elsewhere]).state).toBe('not_started')
    // Out of a thread (a DM, a channel with one person), the run says which message it answers.
    const dmReq = makeMsg({ id: 'r2', conversationId: 'dm-nina', text: 'Oi', at: 2000, via: 'voz' })
    const dmReply = nina({ id: 'x4', conversationId: 'dm-nina', at: 2100, text: 'Oi!', run: { status: 'done', replyTo: 'r2' } as Message['run'] })
    expect(requestState(dmReq, 'nina', [dmReq, dmReply]).state).toBe('answered')

    const now = 10 * 60_000
    const requests: VoiceRequest[] = [
      { messageId: 'r1', conversationId: 'geral', targetName: '#geral', agentId: 'nina', agentName: 'Nina', at: now - 4 * 60_000, text: '@nina faz um resumo', state: 'answered', reply: 'Resumo: tudo certo.' },
      { messageId: 'r3', conversationId: 'geral', targetName: '#geral', agentId: 'faro', agentName: 'Faro', at: now - 30_000, text: '@faro busca X', state: 'working' },
      { messageId: 'r4', conversationId: 'geral', targetName: '#geral', at: now - 2 * 60 * 60_000, text: 'algo', state: 'not_started' }
    ]
    const pt = buildRealtimeContext({ agents: [], messages: [], language: 'pt', requests, now, recentTurns: 6, maxHistoryChars: 4000, agentDetail: 'compact' })
    expect(pt.systemPrompt).toContain('situação real agora')
    expect(pt.systemPrompt).toContain('- há 4 min, para Nina em #geral: "@nina faz um resumo" → respondeu: "Resumo: tudo certo."')
    expect(pt.systemPrompt).toContain('- agora há pouco, para Faro em #geral: "@faro busca X" → trabalhando nisso')
    expect(pt.systemPrompt).toContain('há 2 h, para #geral em #geral: "algo" → ninguém pegou este pedido')
    const en = buildRealtimeContext({ agents: [], messages: [], language: 'en', requests, now, recentTurns: 6, maxHistoryChars: 4000, agentDetail: 'compact' })
    expect(en.systemPrompt).toContain('- 4 min ago, to Nina in #geral: "@nina faz um resumo" → answered: "Resumo: tudo certo."')
    // No requests, no section.
    expect(buildRealtimeContext({ agents: [], messages: [], language: 'pt', recentTurns: 6, maxHistoryChars: 4000, agentDetail: 'compact' }).systemPrompt).not.toContain('situação real')
  })

  // Asked what Edu was doing, a call answered from a line said minutes before ("he is running the suite"),
  // and asked what it was doing itself, it said it was working on the request. It starts knowing both, as of now.
  it('starts a call knowing it is on the call, and what each agent is on now', () => {
    const now = 60 * 60_000
    const activity = [
      { agentId: 'edu', name: 'Edu', handle: 'edu', items: [{ state: 'working' as const, request: 'Rodar a suíte do PR 1', place: 'dm', conversationId: 'dm-edu', messageId: 'x', startedAt: now - 5 * 60_000, step: 'Rodar os testes de voz' }] },
      { agentId: 'nina', name: 'Nina', handle: 'nina', items: [{ state: 'waiting_you' as const, request: 'Resumo da semana', place: '#geral', inThread: true as const, conversationId: 'geral', messageId: 'y', startedAt: now - 30 * 60_000 }] },
      { agentId: 'faro', name: 'Faro', handle: 'faro', items: [{ state: 'idle' as const, place: 'dm', conversationId: 'dm-faro', messageId: 'z', startedAt: now - 90 * 60_000, result: 'Achei 3 fontes.', endedAt: now - 80 * 60_000 }] },
      { agentId: 'bia', name: 'Bia', handle: 'bia', items: [] }
    ]
    const pt = buildRealtimeContext({ agents: [], messages: [], language: 'pt', personName: 'Gian', activity, now, recentTurns: 6, maxHistoryChars: 4000, agentDetail: 'compact' })
    expect(pt.systemPrompt).toContain('Você está numa chamada com Gian agora')
    expect(pt.systemPrompt).toContain('consulte agent_activity antes de responder')
    expect(pt.systemPrompt).toContain('- Edu: trabalhando em "Rodar a suíte do PR 1" (dm, há 5 min) — agora: Rodar os testes de voz')
    expect(pt.systemPrompt).toContain('- Nina: esperando uma resposta da pessoa em "Resumo da semana" (#geral, há 30 min)')
    expect(pt.systemPrompt).toContain('Sem trabalho em andamento agora: Faro, Bia')
    const en = buildRealtimeContext({ agents: [], messages: [], language: 'en', personName: 'Gian', activity, now, recentTurns: 6, maxHistoryChars: 4000, agentDetail: 'compact' })
    expect(en.systemPrompt).toContain('You are on a call with Gian right now')
    expect(en.systemPrompt).toContain('- Edu: working on "Rodar a suíte do PR 1" (dm, 5 min ago) — now: Rodar os testes de voz')
    expect(en.systemPrompt).toContain('Not working on anything now: Faro, Bia')
    // Without what the agents are on (no one to tell), only the call itself.
    const none = buildRealtimeContext({ agents: [], messages: [], language: 'en', personName: 'Gian', now, recentTurns: 6, maxHistoryChars: 4000, agentDetail: 'compact' })
    expect(none.systemPrompt).toContain('You are on a call with Gian right now')
    expect(none.systemPrompt).not.toContain('Not working on anything now')
  })

  it("discovers conversational Live models across pages and retains the unlisted Gemini option", async () => {
    setLang('pt')
    const asked: string[] = []
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const s = String(url)
      asked.push(s)
      expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('k')
      if (s.includes('/models')) {
        const model = (name: string, method = 'bidiGenerateContent') => ({ name: 'models/' + name, supportedGenerationMethods: [method] })
        return new Response(JSON.stringify(s.includes('pageToken=p2')
          ? { models: [model('gemini-4-live'), model('gemini-3-flash-native-audio'), model('gemini-4-live-next')] }
          : { models: [model('gemini-live-transcribe-1'), model('gemini-3-flash'), model('gemini-4-live-fake', 'generateContent'), model('gemini-2.5-flash-native-audio-preview-12-2025')], nextPageToken: 'p2' }))
      }
      return new Response(JSON.stringify({ voices: [{ id: 'v1', displayName: 'Ana', description: 'Calm narrator', gender: 'female' }, { id: 'v2' }] }))
    })
    const o = await geminiProvider.listOptions('k', 'pt-BR', fetchMock)
    expect(o.models).toEqual([{ id: 'gemini-4-live' }, { id: 'gemini-live-1' }, { id: 'gemini-3-flash-native-audio' }, { id: 'gemini-4-live-next' }])
    expect(o.voices).toEqual([{ id: 'v1', name: 'Ana', style: 'Calm narrator', gender: 'female' }, { id: 'v2', name: 'v2' }])
    expect(o.listed).toEqual({ models: true, voices: true })
    expect(o.error).toBeUndefined()
    expect(asked.filter((u) => u.includes('/models'))).toHaveLength(2)
    expect(asked.find((u) => u.includes('/voices'))).toContain('type=prebuilt&languageCode=pt-BR')

    // A key Google refuses is said where the key is; the short list stays.
    const refused = await geminiProvider.listOptions('bad', 'pt-BR', vi.fn(async () => new Response(JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }), { status: 400 })))
    expect(refused.error).toContain('recusou a chave de API do Gemini')
    expect(refused.models.map((m) => m.id)).toEqual(['gemini-4-live', 'gemini-live-1'])

    // Down or offline: no error to act on, the short list and the basic voices.
    for (const down of [vi.fn(async () => new Response('{}', { status: 503 })), vi.fn(async () => Promise.reject(new Error('getaddrinfo ENOTFOUND')))]) {
      const d = await geminiProvider.listOptions('k', 'pt-BR', down)
      expect(d.error).toBeUndefined()
      expect(d.listed).toEqual({ models: false, voices: false })
      expect(d.models.map((m) => m.id)).toEqual(['gemini-4-live', 'gemini-live-1'])
      expect(d.voices.map((v) => v.id)).toContain('Zephyr')
    }
    setLang('en')
  })

  it('mints Gemini ephemeral token with v1alpha and falls back to v1beta on 404', async () => {
    const calls: string[] = []
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const s = String(url)
      calls.push(s)
      expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('secret-key')
      if (s.includes('/v1alpha/')) {
        return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 })
      }
      return new Response(
        JSON.stringify({ name: 'auth_tokens/ephemeral-123', expireTime: '2027-01-01T00:00:00Z' }),
        { status: 200 }
      )
    })

    const grant = await geminiProvider.mintSession(
      {
        apiKey: 'secret-key',
        model: 'gemini-4-live',
        idleTimeoutSec: 60,
        conversationId: 'conv-1',
        systemPrompt: 'sys',
        recentTurns: [],
        tools: [],
        compressionTokens: 8192
      },
      fetchMock
    )

    expect(calls).toHaveLength(2)
    expect(grant.transport).toBe('websocket')
    if (grant.transport === 'websocket') {
      expect(grant.token).toBe('auth_tokens/ephemeral-123')
      expect(grant.url).toContain('v1beta.GenerativeService.BidiGenerateContentConstrained')
      expect(grant.model).toBe('models/gemini-4-live')
      expect(grant.compressionTokens).toBe(8192)
    }
  })
})

describe('realtime RPC integration in core', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stores keys only in Secrets, keeps per-provider presets, and starts a dedicated conversation', { timeout: 60_000 }, async () => {
    const core = await bootCore()
    const client = core.connect()

    const initial = await client.call<RealtimeConfigView>('realtimeStatus')
    expect(initial.enabled).toBe(false)
    expect(initial.provider).toBe('gemini')
    expect(initial.keys.gemini).toBe(false)
    expect(initial.providers.gemini.contextPreset).toBe('compact')
    expect(initial.providers.openai.contextPreset).toBe('compact')

    // Missing key fails cleanly
    await expect(client.call('realtimeStart', {})).rejects.toThrow()
    // Without a key there is no one to ask: the basic lists, said to be so.
    const basic = await client.call<RealtimeOptions>('realtimeOptions', { provider: 'gemini' })
    expect(basic.listed).toEqual({ models: false, voices: false })
    expect(basic.models[0]?.id).toBe('gemini-4-live')

    // Save key + enable + change Gemini preset without touching OpenAI
    const configured = await client.call<RealtimeConfigView>('realtimeConfigure', {
      enabled: true,
      provider: 'gemini',
      apiKey: 'gm-live-secret-123',
      idleTimeoutSec: 90,
      providerSettings: { contextPreset: 'balanced' }
    })
    expect(configured.enabled).toBe(true)
    expect(configured.keys.gemini).toBe(true)
    expect(configured.idleTimeoutSec).toBe(90)
    expect(configured.providers.gemini.contextPreset).toBe('balanced')
    expect(configured.providers.openai.contextPreset).toBe('compact')

    // Verify raw API key never appears in settings snapshot
    const snap = await client.call<Snapshot>('snapshot')
    const settingsJson = JSON.stringify(snap.settings as Settings)
    expect(settingsJson).not.toContain('gm-live-secret-123')
    expect(snap.settings.realtimeKeys?.gemini).toBe(true)

    // Stub fetch for Gemini ephemeral token endpoint
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ name: 'auth_tokens/tok-xyz', expireTime: '2027-01-01T00:00:00Z' }), {
          status: 200
        })
      )
    )

    // The Settings microphone test has its own session and cannot read or create chat messages.
    const preview = await client.call<RealtimeSessionGrant>('realtimeStart', { preview: true, timeZone: 'America/Sao_Paulo' })
    expect(preview.systemPrompt).toContain('America/Sao_Paulo')
    expect(preview.systemPrompt).toContain('get_local_time')
    expect(preview.conversationId).toBe('')
    expect(preview.recentTurns).toEqual([])
    expect(preview.sessionId).toBeUndefined()
    expect(preview.tools.map((t) => t.name)).toEqual(['get_local_time', 'end_conversation'])
    expect((await client.call<Snapshot>('snapshot')).conversations).toEqual(snap.conversations)

    const grant = await client.call<RealtimeSessionGrant>('realtimeStart', {})
    expect(grant.provider).toBe('gemini')
    expect(grant.transport).toBe('websocket')
    expect(grant.idleTimeoutSec).toBe(90)
    expect(grant.conversationId).toBeTruthy()
    if (grant.transport === 'websocket') {
      expect(grant.token).toBe('auth_tokens/tok-xyz')
    }

    // Dedicated receptionist conversation exists, is proactive: false, and has no auto-called members
    const afterSnap = await client.call<Snapshot>('snapshot')
    const conv = afterSnap.conversations.find((c) => c.id === grant.conversationId)
    expect(conv).toBeDefined()
    expect(conv?.name).toBe(REALTIME_CONVERSATION_NAME)
    expect(conv?.proactive).toBe(false)
    expect(conv?.members).toEqual([])

    // Subsequent start reuses the same conversation and includes all voice tools
    // The model: gemini-4-live unless one was picked, and the old default saved by the field counts as none.
    const modelOf = async (): Promise<string> => {
      const g = await client.call<RealtimeSessionGrant>('realtimeStart', {})
      return g.transport === 'websocket' ? g.model : ''
    }
    const fresh = await client.call<RealtimeConfigView>('realtimeStatus')
    expect(fresh.providers.gemini.model).toBeUndefined() // the field shows the default greyed, not as a value to save back
    expect(await modelOf()).toBe('models/gemini-4-live')

    // The old field showed the default as its value, and leaving it saved it: that is no choice.
    const stale = await client.call<RealtimeConfigView>('realtimeConfigure', { provider: 'gemini', providerSettings: { model: 'gemini-2.5-flash-native-audio-preview-12-2025' } })
    expect(stale.providers.gemini.model).toBeUndefined()
    expect(await modelOf()).toBe('models/gemini-4-live')

    // One picked by hand stays, and emptying the field goes back to the default.
    const picked = await client.call<RealtimeConfigView>('realtimeConfigure', { provider: 'gemini', providerSettings: { model: 'gemini-live-1' } })
    expect(picked.providers.gemini.model).toBe('gemini-live-1')
    expect(await modelOf()).toBe('models/gemini-live-1')
    const emptied = await client.call<RealtimeConfigView>('realtimeConfigure', { provider: 'gemini', providerSettings: { model: '' } })
    expect(emptied.providers.gemini.model).toBeUndefined()
    expect(await modelOf()).toBe('models/gemini-4-live')
    const grant2 = await client.call<RealtimeSessionGrant>('realtimeStart', {})
    expect(grant2.conversationId).toBe(grant.conversationId)
    expect(grant2.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['send_message', 'read_conversation', 'list_conversations', 'get_state', 'answer_question', 'end_conversation'])
    )

    // Stage 2: recording voice turns persists to DB with author.kind = 'voice' and voiceSessionId
    // without triggering agent runs, and selectRecentTurns replays them on reconnect
    const recUser = await client.call<{ id: string } | null>('realtimeRecordTurn', {
      conversationId: grant.conversationId,
      role: 'user',
      text: 'Oi, tudo bem?',
      sessionId: 'sess-1'
    })
    const recAst = await client.call<{ id: string } | null>('realtimeRecordTurn', {
      conversationId: grant.conversationId,
      role: 'assistant',
      text: 'Tudo ótimo! Em que posso ajudar?',
      sessionId: 'sess-1'
    })
    expect(recUser?.id).toBeTruthy()
    expect(recAst?.id).toBeTruthy()

    const snapAfterVoice = await client.call<{ messages: Array<{ id: string; author: { kind: string }; voiceSessionId?: string }> }>('snapshot', {})
    const savedAst = snapAfterVoice.messages.find((m) => m.id === recAst?.id)
    const savedUser = snapAfterVoice.messages.find((m) => m.id === recUser?.id)
    expect(savedAst?.author.kind).toBe('voice')
    expect(savedAst?.voiceSessionId).toBe('sess-1')
    expect(savedUser?.voiceSessionId).toBe('sess-1')

    const grantWithHistory = await client.call<RealtimeSessionGrant>('realtimeStart', {})
    expect(grantWithHistory.systemPrompt).toContain('Você é Curió, a voz do Tucano.')
    expect(grantWithHistory.recentTurns.map((t) => `${t.role}:${t.text}`)).toEqual([
      'user:Oi, tudo bem?',
      'assistant:Tudo ótimo! Em que posso ajudar?'
    ])

    // Channel-scoped voice session: uses the channel's own context and member agents
    const channelId = await client.call<string>('createChannel', { name: 'pesquisa' })
    await client.call('realtimeRecordTurn', {
      conversationId: channelId,
      role: 'user',
      text: 'Contexto do canal pesquisa',
      sessionId: 'sess-2'
    })
    const channelGrant = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId: channelId })
    expect(channelGrant.conversationId).toBe(channelId)
    expect(channelGrant.systemPrompt).toContain('#pesquisa')
    expect(channelGrant.recentTurns.some((t) => t.text === 'Contexto do canal pesquisa')).toBe(true)

    // The core stamps the end once, retains the actual turn time and broadcasts the update.
    const line = await client.call<{ id: string }>('realtimeRecordTurn', {
      conversationId: channelId, sessionId: channelGrant.sessionId, role: 'assistant', text: 'Goodbye', at: 10
    })
    await client.call('realtimeFinish', { conversationId: grant.conversationId, sessionId: channelGrant.sessionId })
    expect((await client.call<Snapshot>('snapshot')).messages.find((m) => m.id === line.id)?.voiceSessionEndedAt).toBeUndefined()
    const beforeEnd = Date.now()
    await client.call('realtimeFinish', { conversationId: channelId, sessionId: channelGrant.sessionId })
    const finished = (await client.call<Snapshot>('snapshot')).messages.find((m) => m.id === line.id)!
    expect(finished.at).toBe(10)
    expect(finished.voiceSessionEndedAt).toBeGreaterThanOrEqual(beforeEnd)
    expect(client.events).toContainEqual({ type: 'message', message: expect.objectContaining({ id: line.id, voiceSessionEndedAt: finished.voiceSessionEndedAt }) })
    await client.call('realtimeFinish', { conversationId: channelId, sessionId: channelGrant.sessionId })
    expect((await client.call<Snapshot>('snapshot')).messages.find((m) => m.id === line.id)?.voiceSessionEndedAt).toBe(finished.voiceSessionEndedAt)
    expect((await client.call<Snapshot>('snapshot')).messages.find((m) => m.id === recAst?.id)?.voiceSessionEndedAt).toBeUndefined()

    // Stage 3: internal tools (list_conversations, get_state, read_conversation, send_message)
    const listed = await client.call<ToolRes>('realtimeCallTool', {
      conversationId: grant.conversationId,
      name: 'list_conversations',
      args: {}
    })
    expect(listed.ok).toBe(true)
    expect(said<Array<{ name: string }>>(listed).some((c) => c.name === '#pesquisa')).toBe(true)

    const stateRes = await client.call<ToolRes>('realtimeCallTool', {
      conversationId: grant.conversationId,
      name: 'get_state',
      args: {}
    })
    expect(stateRes.ok).toBe(true)
    const state = said<{ channels: Array<{ name: string }>; agents: Array<Record<string, unknown>> }>(stateRes)
    expect(state.channels.some((c) => c.name === '#pesquisa')).toBe(true)
    // The short form of a call: who is who, never each agent's instructions (they filled the call's context).
    expect(state.agents.length).toBeGreaterThan(0)
    expect(state.agents.every((a) => !('instructions' in a) && !('skills' in a))).toBe(true)

    const readRes = await client.call<ToolRes>('realtimeCallTool', {
      conversationId: grant.conversationId,
      name: 'read_conversation',
      args: { conversation: '#pesquisa', limit: 5 }
    })
    expect(readRes.ok).toBe(true)
    // The call's own lines are already the model's: read again, they pushed the rest out.
    expect(said<{ messages: Array<{ text: string }> }>(readRes).messages.some((m) => m.text === 'Contexto do canal pesquisa')).toBe(false)
    await client.call('sendMessage', { conversationId: channelId, text: `Escrito no canal ${'x'.repeat(700)}` })
    await vi.waitFor(async () => {
      const again = said<{ messages: Array<{ text: string }> }>(await client.call<ToolRes>('realtimeCallTool', { conversationId: grant.conversationId, name: 'read_conversation', args: { conversation: '#pesquisa' } }))
      const typed = again.messages.find((m) => m.text.startsWith('Escrito no canal'))
      expect(typed?.text.length).toBe(600) // cut for a call, with its end marked
      expect(typed?.text.endsWith('…')).toBe(true)
    })

    // In a channel only a named agent answers (with more than one person the router stays out), so a
    // request sent there without one was posted and answered by no one, while Curió said it was monitoring.
    type SendRes = { ok: boolean; error?: string; output?: { called?: string[] }; dispatched?: Array<{ conversationId: string; targetName: string; agentId?: string; agentName?: string; messageId: string }> }
    const noOne = await client.call<SendRes>('realtimeCallTool', {
      conversationId: grant.conversationId,
      name: 'send_message',
      args: { to: '#pesquisa', text: 'Pesquise o tema X' }
    })
    expect(noOne.ok).toBe(false)
    expect(noOne.error).toContain('has no agents')

    const team = await client.call<Snapshot>('snapshot', {})
    const [helper, other] = team.agents.filter((a) => a.kind !== 'tuca' && !a.archived)
    expect(helper && other).toBeTruthy()
    const teamId = await client.call<string>('createChannel', { name: 'time', agentIds: [helper!.id, other!.id] })
    const teamGrant = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId: teamId })
    expect(teamGrant.systemPrompt).toContain('Agentes deste canal')
    expect(teamGrant.systemPrompt).toContain(helper!.name)

    const unnamed = await client.call<SendRes>('realtimeCallTool', {
      conversationId: teamId,
      name: 'send_message',
      args: { to: '#time', text: 'Faz um teste aqui no canal' }
    })
    expect(unnamed.ok).toBe(false)
    expect(unnamed.error).toContain('none was')
    expect(unnamed.error).toContain(`@${helper!.handle}`)

    const stranger = await client.call<SendRes>('realtimeCallTool', {
      conversationId: teamId,
      name: 'send_message',
      args: { to: '#time', text: 'Faz um teste', agents: ['Fulano'] }
    })
    expect(stranger.ok).toBe(false)
    expect(stranger.error).toContain('Fulano is not in #time')

    const named = await client.call<SendRes>('realtimeCallTool', {
      conversationId: teamId,
      name: 'send_message',
      args: { to: '#time', text: 'Faz um teste aqui no canal', agents: [helper!.name] }
    })
    expect(named.ok).toBe(true)
    expect(named.output?.called).toEqual([helper!.name])
    expect(named.dispatched).toEqual([expect.objectContaining({ conversationId: teamId, targetName: '#time', agentId: helper!.id, agentName: helper!.name })])
    // The request reaches the channel naming who answers, so it is called even when the router stays out.
    await vi.waitFor(async () => {
      const after = await client.call<Snapshot>('snapshot', {})
      expect(after.messages.find((m) => m.id === named.dispatched![0]!.messageId)?.text).toBe(`@${helper!.handle} Faz um teste aqui no canal`)
    })

    // A new call is told the request was answered, with nothing left open: it only had the spoken lines
    // before, and kept saying it was waiting on answered requests. (With one person the reply is in the
    // channel; with more, in the request's thread: read_conversation is checked for that below.)
    const requestId = named.dispatched![0]!.messageId
    await vi.waitFor(async () => {
      const after = await client.call<Snapshot>('snapshot', {})
      const reply = after.messages.find((m) => m.run?.replyTo === requestId && m.author.kind === 'agent')
      expect(reply?.run?.status).toBe('done')
    }, { timeout: 20_000 })
    const again = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId: teamId })
    expect(again.systemPrompt).toContain('situação real agora')
    expect(again.systemPrompt).toContain(`para ${helper!.name} em #time: "@${helper!.handle} Faz um teste aqui no canal" → respondeu:`)
    expect(again.openRequests?.some((r) => r.messageId === requestId)).toBe(false)

    // Reading a channel shows thread replies, marked with what they answer: Curió said nobody had answered
    // while the reply sat in the thread.
    await client.call('sendMessage', { conversationId: teamId, text: 'Resposta na thread', threadId: requestId })
    await vi.waitFor(async () => {
      const readTeam = await client.call<ToolRes>('realtimeCallTool', { conversationId: teamId, name: 'read_conversation', args: { conversation: '#time' } })
      expect(said<{ messages: Array<{ text: string; thread?: string }> }>(readTeam).messages).toContainEqual(expect.objectContaining({ text: 'Resposta na thread', thread: requestId }))
    })

    // A handle already in the text counts as named, and is not written twice.
    const inText = await client.call<SendRes>('realtimeCallTool', {
      conversationId: teamId,
      name: 'send_message',
      args: { to: '#time', text: `@${other!.handle} e mais um teste` }
    })
    expect(inText.ok).toBe(true)
    expect(inText.dispatched?.map((d) => d.agentId)).toEqual([other!.id])

    // A DM is its agent's: nothing to name.
    const dm = await client.call<SendRes>('realtimeCallTool', {
      conversationId: teamId,
      name: 'send_message',
      args: { to: `@${helper!.handle}`, text: 'Oi' }
    })
    expect(dm.ok).toBe(true)
    expect(dm.dispatched).toEqual([expect.objectContaining({ agentId: helper!.id })])

    // The case from the tablet: a call opened in the DM of an agent with a task the person typed to it.
    // The task is context for whom it was sent to, not a turn of the call, and what the agent is on can
    // be checked on the spot.
    const dmId = dm.dispatched![0]!.conversationId
    const helperIdle = async (): Promise<void> => {
      const now = await client.call<Snapshot>('snapshot', {})
      expect(now.messages.some((m) => m.author.kind === 'agent' && m.author.id === helper!.id && m.run?.status === 'working')).toBe(false)
    }
    await vi.waitFor(helperIdle, { timeout: 20_000 })
    await client.call('sendMessage', { conversationId: dmId, text: 'Corrige os bugs 1 a 3 no PR' })
    await vi.waitFor(async () => {
      const after = await client.call<Snapshot>('snapshot', {})
      const task = after.messages.find((m) => m.conversationId === dmId && m.text === 'Corrige os bugs 1 a 3 no PR')
      expect(after.messages.some((m) => m.run?.replyTo === task?.id && m.run?.status === 'done')).toBe(true)
    })
    const inDm = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId: dmId })
    expect(inDm.recentTurns.some((t) => t.text.includes('Corrige os bugs'))).toBe(false)
    expect(inDm.systemPrompt).toMatch(new RegExp(`→ ${helper!.name}: Corrige os bugs 1 a 3 no PR`))
    type ActivityRes = { ok: boolean; error?: string; output?: { agent: string; activity: Array<{ state: string; request?: string; where: string; started: string; result?: string }> } }
    const activity = await client.call<ActivityRes>('realtimeCallTool', { conversationId: dmId, name: 'agent_activity', args: { agent: `@${helper!.handle}` } })
    expect(activity.ok).toBe(true)
    expect(activity.output?.agent).toContain(helper!.name)
    expect(activity.output?.activity[0]).toEqual(expect.objectContaining({ state: 'idle', where: 'dm', request: expect.stringContaining('Corrige os bugs') }))
    expect(activity.output?.activity[0]?.result).toBeTruthy()
    const nobody = await client.call<ActivityRes>('realtimeCallTool', { conversationId: dmId, name: 'agent_activity', args: { agent: 'Fulano' } })
    expect(nobody.ok).toBe(false)

    // Clearing key removes it from Secrets
    const cleared = await client.call<RealtimeConfigView>('realtimeConfigure', {
      provider: 'gemini',
      clearKey: true
    })
    expect(cleared.keys.gemini).toBe(false)
  })
})
