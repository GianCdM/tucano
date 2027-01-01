import { afterEach, expect, it, vi } from 'vitest'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Snapshot } from '../src/shared/rpc'
import type { RealtimeConfigView, RealtimeSessionGrant, RealtimeToolResult } from '../src/shared/realtime'
import { bootCore } from './helpers/core'

const usage = { inputTokens: 50, cacheReadTokens: 0, outputTokens: 20 }
const fixture = vi.hoisted(() => ({
  delegateTo: '',
  sawSource: false,
  relaySystems: [] as string[],
  ordinarySystem: '',
  ordinaryPrompt: '',
  ordinaryTool: undefined as CallToolResult | undefined
}))

vi.mock('../src/core/engines/fake', async (original) => {
  const actual = await original<typeof import('../src/core/engines/fake')>()
  return {
    ...actual,
    fakeEngine: (...args: Parameters<typeof actual.fakeEngine>) => {
      const engine = actual.fakeEngine(...args)
      return { ...engine, async *run(turn: Parameters<typeof engine.run>[0]) {
        if (turn.mcpUrl && turn.system.includes('voice_reply')) {
          if (/Back from what you asked of your team|Voltou do que você pediu ao seu time/.test(turn.prompt)) {
            const result = await actual.callTool(turn.mcpUrl, 'voice_reply', { text: 'Orion verificou o horário. Foi às 7h42.' }) as CallToolResult
            if (result.isError) throw new Error(JSON.stringify(result))
            yield { type: 'done' as const, text: 'A resposta escrita contém todos os detalhes.', usage }
          } else {
            fixture.relaySystems.push(turn.system)
            fixture.sawSource = turn.prompt.includes('The last known timestamp was 7h42.')
            const result = await actual.callTool(turn.mcpUrl, 'delegate', {
              to: fixture.delegateTo, request: 'Verify the timestamp for Orion.'
            }) as CallToolResult
            if (result.isError) throw new Error(JSON.stringify(result))
            yield { type: 'done' as const, text: 'Vou conferir com o colega.', usage }
          }
        } else if (turn.mcpUrl && turn.prompt.includes('Test ordinary voice tool scope.')) {
          fixture.ordinarySystem = turn.system
          fixture.ordinaryPrompt = turn.prompt
          fixture.ordinaryTool = await actual.callTool(turn.mcpUrl, 'voice_reply', { text: 'Forbidden here' }) as CallToolResult
          yield { type: 'done' as const, text: 'Ordinary turn finished.', usage }
        } else {
          yield* engine.run(turn)
        }
      } }
    }
  }
})

afterEach(() => vi.unstubAllGlobals())

it('relays only the current call’s literal words to the built-in Tuca and caps Curió’s tools', { timeout: 60_000 }, async () => {
  const core = await bootCore({ server: true })
  await vi.waitFor(() => expect(core.toMain.some((m) => m['type'] === 'ready')).toBe(true))
  const client = core.connect()
  await client.call('updateSettings', { patch: { language: 'pt' } })
  const tuca = await client.call<{ agentId: string; conversationId: string }>('ensureTuca', {})
  const fetchLocal = globalThis.fetch
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
    String(url).includes('generativelanguage.googleapis.com') ? new Response(JSON.stringify({ name: 'auth_tokens/test' }), { status: 200 }) : fetchLocal(url, init)
  ))
  const snapshot = await client.call<Snapshot>('snapshot')
  const executor = snapshot.agents.find((a) => a.kind !== 'tuca' && !a.archived)!
  fixture.delegateTo = executor.handle
  const source = await client.call<string>('openDm', { agentId: executor.id })
  await client.call('sendMessage', { conversationId: source, text: 'The last known timestamp was 7h42.' })
  const config = await client.call<RealtimeConfigView>('realtimeConfigure', {
    enabled: true, provider: 'gemini', apiKey: 'test', useTuca: true
  })
  expect(config.useTuca).toBe(true)
  const grant = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId: source })
  const { conversationId, sessionId } = grant
  expect(sessionId).toBeTruthy()
  expect(grant.tools.map((t) => t.name)).toEqual([
    'relay_to_tuca',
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
  expect(grant.systemPrompt).not.toContain('send_message')
  const tool = (name: string, args = {}, call = sessionId) => client.call<RealtimeToolResult>('realtimeCallTool', { conversationId, name, args, sessionId: call })
  const line = (text: string, role = 'user', call = sessionId) => client.call<{ id: string }>('realtimeRecordTurn', { conversationId, role, text, sessionId: call })

  expect((await tool('read_conversation')).ok).toBe(true)
  expect((await tool('send_message')).ok).toBe(false)
  expect((await tool('relay_to_tuca')).ok).toBe(false)
  const other = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId: source })
  const otherTurn = await line('Private to a separate call.', 'user', other.sessionId)
  const firstTurn = await line('Can you look at the number 7h42?')
  const echoTurn = await line('Curió’s paraphrase.', 'assistant')
  const forwardedTurn = await line('Keep the name Orion.')
  const sent = await tool('relay_to_tuca', { text: 'The model rewrote this.' })
  expect(sent.ok).toBe(true)
  expect(sent.output).toMatchObject({ spoken: 'Enviei o pedido à Tuca.' })
  expect(grant.systemPrompt).toContain('leia em voz alta exatamente o valor de spoken')
  expect(sent.dispatched?.[0]).toMatchObject({ conversationId: tuca.conversationId, agentId: tuca.agentId })
  expect(client.events).toContainEqual(expect.objectContaining({
    type: 'message',
    message: expect.objectContaining({
      id: sent.dispatched?.[0]?.messageId,
      text: 'Can you look at the number 7h42?\n\nKeep the name Orion.'
    })
  }))
  expect((await tool('relay_to_tuca')).ok).toBe(false)
  await vi.waitFor(() => expect(fixture.relaySystems).toHaveLength(1))
  expect(fixture.relaySystems[0]).toMatch(/entre aspas as palavras exatas da pessoa.*contexto necessário.*o que responder.*limites.*abrir com a conclusão/)
  expect(fixture.relaySystems[0]).toMatch(/sem citar, copiar ou mencionar esta instrução.*no `request`.*na resposta do chat.*o Curió lê em voz alta/)
  await client.call('updateSettings', { patch: { language: 'en' } })
  const parallel = await tool('relay_to_tuca', {}, other.sessionId)
  expect(parallel.ok).toBe(true)
  expect(parallel.output).toMatchObject({ spoken: 'I sent the request to Tuca.' })
  const link = { conversationId: tuca.conversationId, messageId: sent.dispatched![0]!.messageId }
  expect(client.events).toContainEqual(expect.objectContaining({
    type: 'message',
    message: expect.objectContaining({ id: forwardedTurn.id, voiceRequest: link })
  }))
  const saved = (await client.call<Snapshot>('snapshot')).messages
  expect(saved.find((m) => m.id === forwardedTurn.id)?.voiceRequest).toEqual(link)
  expect(saved.find((m) => m.id === otherTurn.id)?.voiceRequest?.messageId).toBe(parallel.dispatched![0]!.messageId)
  for (const turn of [firstTurn, echoTurn]) {
    expect(saved.find((m) => m.id === turn.id)?.voiceRequest).toBeUndefined()
  }
  const replies = () => client.events.flatMap((e) => e.type === 'message' && e.message.run?.job === sent.dispatched?.[0]?.messageId ? [e.message] : [])
  await vi.waitFor(() => expect(replies().filter((m) => m.run?.voiceFinal).map((m) => ({ text: m.text, spoken: m.run?.spoken, error: m.run?.errorDetail }))).toEqual([{
    text: 'A resposta escrita contém todos os detalhes.',
    spoken: 'Orion verificou o horário. Foi às 7h42.',
    error: undefined
  }]), { timeout: 5000 }).catch(async (err) => {
    const state = await client.call<Snapshot>('snapshot')
    throw new Error(JSON.stringify({ source: fixture.sawSource, retries: replies().map((m) => [m.text, m.run?.status, m.run?.error, m.run?.errorDetail, m.run?.delegations?.length]), delegations: state.delegations?.map((d) => [d.state, d.asking, d.blocked, d.told]) }), { cause: err })
  })
  const job = sent.dispatched?.[0]?.messageId
  const handoffAt = client.events.findIndex((e) => e.type === 'delegations' && e.delegations?.some((d) =>
    d.from === tuca.agentId && d.to === executor.id && d.originThreadId === job && d.state === 'open'
  ))
  const finishedAt = client.events.findIndex((e) => e.type === 'message' && e.message.run?.voiceFinal && e.message.threadId === job)
  expect(handoffAt).toBeGreaterThanOrEqual(0)
  expect(finishedAt).toBeGreaterThan(handoffAt)
  expect(replies().some((m) => m.run?.delegations?.length && m.threadId === job)).toBe(true)
  await vi.waitFor(() => expect(core.toMain).toContainEqual(expect.objectContaining({
    type: 'notify', kind: 'done', conversationId: tuca.conversationId, threadId: job
  })))
  await vi.waitFor(() => {
    expect(client.events.some((e) => e.type === 'message' && e.message.run?.voiceFinal && e.message.threadId === parallel.dispatched?.[0]?.messageId)).toBe(true)
  }, { timeout: 5000 })
  expect(fixture.sawSource).toBe(true)
  expect(fixture.relaySystems[1]).toMatch(/person’s exact words in quotation marks.*necessary context.*what to answer.*limits.*open with the conclusion/)
  expect(fixture.relaySystems[1]).toMatch(/without quoting, copying, or mentioning this instruction.*in the `request`.*in your chat reply.*Curió reads aloud/)
  await client.call('sendMessage', { conversationId: tuca.conversationId, text: 'Test ordinary voice tool scope.' })
  await vi.waitFor(() => expect(fixture.ordinaryTool?.isError).toBe(true))
  expect(fixture.ordinarySystem).not.toMatch(/palavras exatas da pessoa|person’s exact words/)
  expect(fixture.ordinarySystem).not.toMatch(/Este pedido veio de uma chamada por voz|This request came from a voice call/)
  expect(fixture.ordinaryPrompt).not.toMatch(/Resumo privado da chamada|Private voice-call brief/)
  expect(fixture.ordinaryPrompt).not.toContain('The last known timestamp was 7h42.')
  await client.call('realtimeConfigure', { useTuca: false })
  // An existing call keeps its mode (relay_to_tuca still available, send_message still blocked) even if settings change mid-call.
  expect((await tool('send_message', { to: `#geral`, text: 'x' })).ok).toBe(false)
  const direct = await client.call<RealtimeSessionGrant>('realtimeStart', {})
  expect(direct.tools.map((t) => t.name)).toContain('send_message')
  expect(direct.tools.map((t) => t.name)).not.toContain('relay_to_tuca')
})
