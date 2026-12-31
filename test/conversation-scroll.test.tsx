import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Message } from '../src/shared/types'
import type { State } from '../src/renderer/src/store'

let state: State
vi.mock('../src/renderer/src/store', async (original) => {
  const store = await original<typeof import('../src/renderer/src/store')>()
  return {
    ...store,
    useStore: (select: (s: State) => unknown) => select(state),
    rememberScroll: (key: string, top: number | undefined) => {
      state.scrolls = { ...state.scrolls }
      if (top === undefined) delete state.scrolls[key]
      else state.scrolls[key] = top
    }
  }
})

const observers = new Map<Element, () => void>()
class ResizeObserverStub {
  private watched: Element[] = []
  constructor(private callback: () => void) {}
  observe(el: Element): void {
    observers.set(el, this.callback)
    this.watched.push(el)
  }
  disconnect(): void {
    for (const el of this.watched) observers.delete(el)
  }
}

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
vi.stubGlobal('window', window)
vi.stubGlobal('document', document)
vi.stubGlobal('ResizeObserver', ResizeObserverStub)
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const { createRoot } = await import('react-dom/client')
const { MessageList } = await import('../src/renderer/src/components/Conversation')
const { getState } = await import('../src/renderer/src/store')

let height = 1500
let viewport = 400
const offsets = new WeakMap<HTMLElement, number>()
Object.defineProperties(window.HTMLElement.prototype, {
  scrollTop: {
    get(this: HTMLElement) { return offsets.get(this) ?? 0 },
    set(this: HTMLElement, top: number) { offsets.set(this, Math.max(0, Math.min(top, height - viewport))) }
  },
  scrollHeight: { get: () => height },
  clientHeight: { get: () => viewport }
})

afterEach(() => observers.clear())

it('restores the cached scroll on entry, then follows streaming only at the end', async () => {
  state = { ...getState(), scrolls: { 'c:dm': 240 } }
  const root = createRoot(document.getElementById('root')!)
  const row = (text: string): Message => ({ id: 'reply', conversationId: 'dm', author: { kind: 'system' }, text, at: 1 })
  const render = (messages: Message[]) => act(async () => root.render(<MessageList conversationId="dm" messages={messages} />))
  const list = () => document.querySelector<HTMLDivElement>('.messages')!
  const scrollTo = (top: number) => act(async () => {
    list().scrollTop = top
    list().dispatchEvent(new window.Event('scroll'))
  })
  try {
    await render([row('Starting')])
    expect(list().scrollTop).toBe(240)

    await scrollTo(900)
    await render([row('Thinking')])
    expect(list().scrollTop).toBe(900)

    await scrollTo(1100)
    height = 1700
    await render([row('Streaming')])
    expect(list().scrollTop).toBe(1300)

    viewport = 300
    await act(async () => observers.get(list())?.())
    expect(list().scrollTop).toBe(1400)

    await act(async () => root.render(null))
    await render([row('Finished')])
    expect(list().scrollTop).toBe(1400)
  } finally {
    await act(async () => root.unmount())
  }
})
