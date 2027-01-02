import { afterEach, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { Db } from '../src/core/db'
import type { Snapshot } from '../src/shared/rpc'
import type { RealtimeSessionGrant, RealtimeToolResult } from '../src/shared/realtime'
import { bootCore } from './helpers/core'

const usage = { inputTokens: 50, cacheReadTokens: 0, outputTokens: 20 }
const fixture = vi.hoisted(() => ({ plans: [] as string[], planning: undefined as { started: () => void; release: Promise<void> } | undefined, ordinaryTool: undefined as CallToolResult | undefined }))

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
          if (fixture.planning) {
            fixture.planning.started()
            await fixture.planning.release
            turn.signal?.throwIfAborted()
          }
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
  const tool = (name: string, args = {}, session = sessionId, callId?: string) =>
    client.call<RealtimeToolResult>('realtimeCallTool', { conversationId, name, args, sessionId: session, callId })
  const line = (text: string, role = 'user', session = sessionId) =>
    client.call<{ id: string }>('realtimeRecordTurn', { conversationId, role, text, sessionId: session })

  expect((await tool('send_message')).ok).toBe(false)
  expect((await tool('relay_to_tuca')).ok).toBe(false)
  const other = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId })
  await line('Private to a separate call.', 'user', other.sessionId)
  await line('Curió’s words.', 'assistant')
  await line('Unrelated audio from a previous turn.')
  const original = 'Can you look at the report timestamp?'
  const spoken = await line(original)
  const sent = await tool('relay_to_tuca')
  expect(sent.ok).toBe(true)
  const [request] = sent.dispatched ?? []
  expect(request).toMatchObject({ conversationId, agentId: executor!.id, threadId: request?.messageId })
  expect(fixture.plans).toHaveLength(1)
  expect(JSON.parse(fixture.plans[0]!).transcript).toBe(original)
  const root = request!.messageId
  const followUp = await line('Check the timezone too.')
  const follow = await tool('relay_to_tuca', { agent: executor!.name })
  expect(follow.dispatched?.[0]).toMatchObject({ conversationId, threadId: root, agentId: executor!.id })
  const followId = follow.dispatched![0]!.messageId
  await vi.waitFor(async () => {
    const { messages } = await snapshot()
    expect(messages.find((m) => m.id === root)).toMatchObject({
      conversationId, author: { kind: 'person' }, text: `@${executor!.handle}\n\nVerify the report timestamp.`,
      voiceRelayBrief: { original, rewrittenBy: 'tuca' }
    })
    expect(messages.find((m) => m.id === spoken.id)?.voiceRequest).toEqual({ conversationId, messageId: root, threadId: root })
    expect(messages.some((m) => m.threadId === root && m.author.kind === 'agent' && m.author.id === executor!.id && m.run?.replyTo === root && m.run?.status === 'done' && m.run?.voiceFinal === true)).toBe(true)
    expect(messages.some((m) => m.conversationId === tuca.conversationId && m.author.kind === 'person')).toBe(false)
    expect(messages.find((m) => m.id === followId)).toMatchObject({ threadId: root })
    expect(messages.find((m) => m.id === followUp.id)?.voiceRequest).toEqual({ conversationId, messageId: followId, threadId: root })
    expect(messages.some((m) => m.threadId === root && m.author.kind === 'agent' && m.run?.replyTo === followId)).toBe(true)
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
    expect(messages.find((m) => m.id === id)).toMatchObject({ threadId: root, text: `@${alternative!.handle}\n\n${exact}` })
    expect(messages.find((m) => m.id === id)?.voiceRelayBrief?.rewrittenBy).toBeUndefined()
    expect(messages.some((m) => m.threadId === root && m.author.kind === 'agent' && m.author.id === alternative!.id && m.run?.replyTo === id)).toBe(true)
  })
  await client.call('sendMessage', { conversationId: tuca.conversationId, text: 'Test ordinary voice tool scope.' })
  await vi.waitFor(() => expect(fixture.ordinaryTool?.isError).toBe(true))

  expect(await tool('cancel_voice_request', {}, named.sessionId)).toMatchObject({ ok: true, output: { status: 'already_dispatched' } })

  for (const cancel of [
    () => line('Cancela.'),
    () => tool('cancel_voice_request', {}),
    () => tool('cancel_voice_request', { call_id: 'in-flight' })
  ]) {
    let planningStarted!: () => void
    let releasePlanning!: () => void
    const started = new Promise<void>((resolve) => { planningStarted = resolve })
    const release = new Promise<void>((resolve) => { releasePlanning = resolve })
    fixture.planning = { started: planningStarted, release }
    await line('Check the confidential totals.')
    const pending = tool('relay_to_tuca', {}, sessionId, 'in-flight')
    await Promise.race([started, pending])
    try {
      await cancel()
      expect(await tool('cancel_voice_request')).toMatchObject({ ok: true, output: { status: 'cancelled' } })
    } finally {
      fixture.planning = undefined
      releasePlanning()
    }
    expect(await pending).toMatchObject({ ok: true, output: { status: 'cancelled' } })
    expect((await snapshot()).messages.some((m) => m.voiceRelayBrief?.original?.includes('confidential totals'))).toBe(false)
    expect((await tool('relay_to_tuca')).ok).toBe(false)
  }

  await client.call('realtimeConfigure', { useTuca: false })
  expect((await tool('send_message', { text: 'Still relay mode' })).ok).toBe(false)
  const direct = async (channel: string, text: string, args = {}, session?: string) => {
    const directId = session ?? (await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId: channel })).sessionId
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
  const { sessionId: channelCall } = await client.call<RealtimeSessionGrant>('realtimeStart', { conversationId: channel })
  const team = await direct(channel, 'Check the report today.', { agents: [alternative!.handle] }, channelCall)
  const teamRoot = team.dispatched?.[0]?.messageId
  expect(team.dispatched?.[0]).toMatchObject({ conversationId: channel, agentId: alternative!.id, threadId: teamRoot })
  const priority = await direct(channel, `Ask ${executor!.name} to check the report.`, { agent: executor!.name, agents: [alternative!.handle] }, channelCall)
  expect(priority.dispatched?.[0]).toMatchObject({ conversationId: channel, agentId: executor!.id, threadId: teamRoot })
  expect((await direct(channel, 'Put the budget in a new thread.', { agent: 'missing-agent', new_thread: true }, channelCall)).ok).toBe(false)
  const retry = await client.call<RealtimeToolResult>('realtimeCallTool', {
    conversationId: channel, name: 'send_message', sessionId: channelCall, args: { agent: executor!.handle }
  })
  expect(retry.dispatched?.[0]?.threadId).toBe(teamRoot)

  const fresh = await direct(channel, 'Put the budget in a new thread.', { agent: executor!.handle, new_thread: true }, channelCall)
  const freshRoot = fresh.dispatched?.[0]?.messageId
  expect(freshRoot).toBeTruthy()
  expect(freshRoot).not.toBe(teamRoot)
  expect(fresh.dispatched?.[0]?.threadId).toBe(freshRoot)
  const alreadyMentioned = `@${executor!.handle} Add the totals too.`
  const continued = await direct(channel, alreadyMentioned, {}, channelCall)
  const continuedId = continued.dispatched?.[0]?.messageId
  expect(continued.dispatched?.[0]).toMatchObject({ threadId: freshRoot, agentId: executor!.id })
  const { messages } = await snapshot()
  expect(messages.find((m) => m.id === teamRoot)?.text).toBe(`@${alternative!.handle}\n\nCheck the report today.`)
  expect(messages.find((m) => m.id === freshRoot)?.threadId).toBeUndefined()
  expect(messages.find((m) => m.id === continuedId)).toMatchObject({ text: alreadyMentioned, threadId: freshRoot })
})
