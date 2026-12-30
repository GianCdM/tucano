import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildRealtimeContext, buildRealtimeTools, geminiProvider, selectRecentTurns } from '../src/core/realtime'
import { resolveVoiceContext, REALTIME_CONVERSATION_NAME, type RealtimeConfigView, type RealtimeSessionGrant } from '../src/shared/realtime'
import { setLang } from '../src/shared/lang'
import type { Agent, Message, Settings } from '../src/shared/types'
import type { Snapshot } from '../src/shared/rpc'
import { bootCore } from './helpers/core'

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
    expect(buildRealtimeTools()[0]?.description).toContain('Envia')
    setLang('en')
    expect(buildRealtimeTools()[0]?.description).toContain('Sends')
  })

  it('resolves per-provider context presets and custom overrides', () => {
    const geminiDefault = resolveVoiceContext('gemini')
    expect(geminiDefault.preset).toBe('compact')
    expect(geminiDefault.recentTurns).toBe(6)
    expect(geminiDefault.agentDetail).toBe('compact')

    const openaiDefault = resolveVoiceContext('openai')
    expect(openaiDefault.preset).toBe('balanced')
    expect(openaiDefault.recentTurns).toBe(12)

    const extended = resolveVoiceContext('gemini', { contextPreset: 'extended', recentTurns: 30, compressionTokens: 500 })
    expect(extended.preset).toBe('extended')
    expect(extended.recentTurns).toBe(30)
    expect(extended.agentDetail).toBe('full')
    expect(extended.compressionTokens).toBe(2048) // clamped to minimum
  })

  it('selects recent turns within turn and character limits', () => {
    const msgs: Message[] = [
      makeMsg({ id: 'm1', text: 'first message', at: 100 }),
      makeMsg({ id: 'm2', author: { kind: 'agent', id: 'a1' }, text: 'second reply', at: 200 }),
      makeMsg({ id: 'm3', text: 'thread reply', threadId: 'm1', at: 250 }),
      makeMsg({ id: 'm4', text: 'latest question', at: 300 })
    ]

    const turns = selectRecentTurns(msgs, 2, 1000)
    expect(turns).toHaveLength(2)
    expect(turns[0]).toEqual({ role: 'assistant', text: 'second reply', at: 200 })
    expect(turns[1]).toEqual({ role: 'user', text: 'latest question', at: 300 })

    const tiny = selectRecentTurns(msgs, 10, 20)
    expect(tiny).toHaveLength(1)
    expect(tiny[0]!.text).toBe('latest question')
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
        model: 'gemini-2.5-flash-native-audio-preview-12-2025',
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
      expect(grant.model).toBe('models/gemini-2.5-flash-native-audio-preview-12-2025')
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
    expect(initial.providers.openai.contextPreset).toBe('balanced')

    // Missing key fails cleanly
    await expect(client.call('realtimeStart', {})).rejects.toThrow()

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
    expect(configured.providers.openai.contextPreset).toBe('balanced')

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
    expect(grantWithHistory.systemPrompt).toMatch(/\b(Eco|Echo)\b/)
    expect(grantWithHistory.recentTurns.map((t) => `${t.role}:${t.text}`)).toEqual([
      'user:Oi, tudo bem?',
      'assistant:Tudo ótimo! Em que posso ajudar?'
    ])

    // Channel-scoped voice session: uses the channel's own context and member agents
    const channelId = await client.call<string>('createChannel', { name: 'pesquisa' })
    await client.call('realtimeRecordTurn', {
      conversationId: channelId,
      role: 'user',
      text: 'Contexto do canal pesquisa'
    })
    const channelGrant = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId: channelId })
    expect(channelGrant.conversationId).toBe(channelId)
    expect(channelGrant.systemPrompt).toContain('#pesquisa')
    expect(channelGrant.recentTurns.some((t) => t.text === 'Contexto do canal pesquisa')).toBe(true)

    // Stage 3: internal tools (list_conversations, get_state, read_conversation, send_message)
    const listed = await client.call<{ ok: boolean; output?: { conversations: Array<{ name: string }> } }>('realtimeCallTool', {
      conversationId: grant.conversationId,
      name: 'list_conversations',
      args: {}
    })
    expect(listed.ok).toBe(true)
    expect(listed.output?.conversations.some((c) => c.name === '#pesquisa')).toBe(true)

    const stateRes = await client.call<{ ok: boolean; output?: { channels: Array<{ name: string }> } }>('realtimeCallTool', {
      conversationId: grant.conversationId,
      name: 'get_state',
      args: {}
    })
    expect(stateRes.ok).toBe(true)
    expect(stateRes.output?.channels.some((c) => c.name === '#pesquisa')).toBe(true)

    const readRes = await client.call<{ ok: boolean; output?: { messages: Array<{ text: string }> } }>('realtimeCallTool', {
      conversationId: grant.conversationId,
      name: 'read_conversation',
      args: { conversation: '#pesquisa', limit: 5 }
    })
    expect(readRes.ok).toBe(true)
    expect(readRes.output?.messages.some((m) => m.text === 'Contexto do canal pesquisa')).toBe(true)

    // In a channel only a named agent answers (with more than one person the router stays out), so a
    // request sent there without one was posted and answered by no one, while Eco said it was monitoring.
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

    // Clearing key removes it from Secrets
    const cleared = await client.call<RealtimeConfigView>('realtimeConfigure', {
      provider: 'gemini',
      clearKey: true
    })
    expect(cleared.keys.gemini).toBe(false)
  })
})
