import { afterEach, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { Db } from '../src/core/db'
import type { Snapshot } from '../src/shared/rpc'
import type { RealtimeSessionGrant, RealtimeToolResult } from '../src/shared/realtime'
import { bootCore } from './helpers/core'

const usage = { inputTokens: 50, cacheReadTokens: 0, outputTokens: 20 }
const fixture = vi.hoisted(() => ({ plans: [] as string[], ordinaryTool: undefined as CallToolResult | undefined }))

vi.mock('../src/core/engines/fake', async (original) => {
  const actual = await original<typeof import('../src/core/engines/fake')>()
  return {
    ...actual,
    fakeEngine: (...args: Parameters<typeof actual.fakeEngine>) => {
      const engine = actual.fakeEngine(...args)
      return { ...engine, async *run(turn: Parameters<typeof engine.run>[0]) {
        if (turn.system.startsWith('Você é a Tuca e vai escolher')) {
          expect(turn.mcpUrl).toBeUndefined()
          fixture.plans.push(turn.prompt)
          const { roster } = JSON.parse(turn.prompt) as { roster: Array<{ handle: string }> }
          yield { type: 'done' as const, text: JSON.stringify({ handle: roster[0]?.handle, text: 'Verify the report timestamp.' }), usage }
        } else if (turn.mcpUrl && turn.prompt.includes('Test ordinary voice tool scope.')) {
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

it('posts through Tuca internally, honors an explicit alternative and keeps the DM threads in place', { timeout: 30_000 }, async () => {
  const core = await bootCore({ server: true })
  await vi.waitFor(() => expect(core.toMain.some((m) => m['type'] === 'ready')).toBe(true))
  const client = core.connect()
  await client.call('updateSettings', { patch: { language: 'pt' } })
  const tuca = await client.call<{ conversationId: string }>('ensureTuca', {})
  const fetchLocal = globalThis.fetch
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
    String(url).includes('generativelanguage.googleapis.com') ? new Response(JSON.stringify({ name: 'auth_tokens/test' })) : fetchLocal(url, init)
  ))
  const snapshot = () => client.call<Snapshot>('snapshot')
  const [executor, alternative] = (await snapshot()).agents.filter((a) => a.kind !== 'tuca' && !a.archived)
  expect(executor && alternative).toBeTruthy()
  const conversationId = await client.call<string>('openDm', { agentId: executor!.id })
  await client.call('realtimeConfigure', { enabled: true, provider: 'gemini', apiKey: 'test', useTuca: true })
  const { sessionId, tools } = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId })
  expect(tools.map((t) => t.name)).toContain('relay_to_tuca')
  expect(tools.map((t) => t.name)).not.toContain('send_message')
  const tool = (name: string, args = {}, session = sessionId) =>
    client.call<RealtimeToolResult>('realtimeCallTool', { conversationId, name, args, sessionId: session })
  const line = (text: string, role = 'user', session = sessionId) =>
    client.call<{ id: string }>('realtimeRecordTurn', { conversationId, role, text, sessionId: session })

  expect((await tool('send_message')).ok).toBe(false)
  expect((await tool('relay_to_tuca')).ok).toBe(false)
  const other = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId })
  await line('Private to a separate call.', 'user', other.sessionId)
  await line('Curió’s words.', 'assistant')
  const original = 'Can you look at the report timestamp?'
  const spoken = await line(original)
  const sent = await tool('relay_to_tuca')
  expect(sent.ok).toBe(true)
  const [request] = sent.dispatched ?? []
  expect(request).toMatchObject({ conversationId, agentId: executor!.id, threadId: request?.messageId })
  expect(fixture.plans).toHaveLength(1)
  expect(JSON.parse(fixture.plans[0]!).transcript).toBe(original)
  const root = request!.messageId
  await vi.waitFor(async () => {
    const { messages } = await snapshot()
    expect(messages.find((m) => m.id === root)).toMatchObject({
      conversationId, author: { kind: 'person' }, text: 'Verify the report timestamp.',
      voiceRelayBrief: { original, rewrittenBy: 'tuca' }
    })
    expect(messages.find((m) => m.id === spoken.id)?.voiceRequest).toEqual({ conversationId, messageId: root })
    expect(messages.some((m) => m.threadId === root && m.author.kind === 'agent' && m.author.id === executor!.id && m.run?.status === 'done')).toBe(true)
    expect(messages.some((m) => m.conversationId === tuca.conversationId && m.author.kind === 'person')).toBe(false)
  })
  expect((await tool('read_conversation', { conversation: conversationId, thread: root })).ok).toBe(true)

  const named = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId, threadId: root })
  const exact = `Please ask ${alternative!.name} to check it.`
  await line(exact, 'user', named.sessionId)
  const explicit = await tool('relay_to_tuca', { agent: alternative!.name }, named.sessionId)
  expect(explicit.dispatched?.[0]).toMatchObject({ conversationId, threadId: root, agentId: alternative!.id })
  expect(fixture.plans).toHaveLength(1)
  await vi.waitFor(async () => {
    const { messages } = await snapshot()
    const id = explicit.dispatched![0]!.messageId
    expect(messages.find((m) => m.id === id)).toMatchObject({ threadId: root, text: exact })
    expect(messages.find((m) => m.id === id)?.voiceRelayBrief?.rewrittenBy).toBeUndefined()
    expect(messages.some((m) => m.threadId === root && m.author.kind === 'agent' && m.author.id === alternative!.id && m.run?.replyTo === id)).toBe(true)
  })
  await client.call('sendMessage', { conversationId: tuca.conversationId, text: 'Test ordinary voice tool scope.' })
  await vi.waitFor(() => expect(fixture.ordinaryTool?.isError).toBe(true))

  await client.call('realtimeConfigure', { useTuca: false })
  expect((await tool('send_message', { text: 'Still relay mode' })).ok).toBe(false)
  const direct = async (channel: string, text: string, args = {}) => {
    const { sessionId: directId } = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId: channel })
    await client.call('realtimeRecordTurn', { conversationId: channel, role: 'user', text, sessionId: directId })
    return client.call<RealtimeToolResult>('realtimeCallTool', { conversationId: channel, name: 'send_message', sessionId: directId, args })
  }
  const channel = await client.call<string>('createChannel', { name: 'ops', agentIds: [executor!.id, alternative!.id] })
  const soloMessage = await direct(channel, 'Check the report again.', { agents: [alternative!.handle], text: 'Recheck the report.' })
  expect(soloMessage.dispatched?.[0]).toMatchObject({ conversationId: channel })
  expect(soloMessage.dispatched?.[0]?.agentId).toBeUndefined()
  const soloId = soloMessage.dispatched![0]!.messageId
  await vi.waitFor(async () => {
    expect((await snapshot()).messages.find((m) => m.id === soloId)).toMatchObject({
      text: 'Recheck the report.', voiceRelayBrief: { original: 'Check the report again.', rewrittenBy: 'curio' }
    })
  })
  const db = new Db(join(core.dataDir, 'tucano.db'))
  db.addPerson({ id: 'colleague', name: 'Colleague', role: 'member', about: '' })
  db.close()
  const team = await direct(channel, 'Check the report today.', { agents: [alternative!.handle] })
  expect(team.dispatched?.[0]).toMatchObject({ conversationId: channel, agentId: alternative!.id })
  const priority = await direct(channel, `Ask ${executor!.name} to check the report.`, { agent: executor!.name, agents: [alternative!.handle] })
  expect(priority.dispatched?.[0]).toMatchObject({ conversationId: channel, agentId: executor!.id })
})
