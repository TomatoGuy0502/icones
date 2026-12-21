import type { CollectionMeta } from '../src/data'
import { afterEach, expect, it, vi } from 'vitest'
import { effectScope, nextTick, shallowReactive, shallowRef } from 'vue'
import { useSearch } from '../src/hooks/search'
import { predictWords } from '../src/utils/predict'
import { rankIconsDetailed } from '../src/utils/rank'

const route = shallowReactive({ query: {} as Record<string, string> })

vi.mock('../src/data', () => ({
  specialTabs: ['all', 'favorited', 'recent'],
}))
vi.mock('../src/utils/predict', () => ({
  predictWords: vi.fn(async () => []),
}))
vi.mock('../src/utils/rank', { spy: true })
vi.mock('vue-router', () => ({
  useRoute: () => route,
  useRouter: () => ({}),
}))

let scope: ReturnType<typeof effectScope>

function setup() {
  vi.useFakeTimers()
  scope = effectScope()
  route.query = {}
  const collection = shallowRef<CollectionMeta>({
    id: 'all',
    name: 'All',
    icons: ['mdi:home', 'mdi:house', 'mdi:star'],
    categories: {
      Places: ['mdi:house'],
    },
  })
  return scope.run(() => useSearch(collection))!
}

afterEach(() => {
  scope.stop()
  vi.useRealTimers()
  vi.clearAllMocks()
})

it('ranks once per keystroke and only predicts the final query', async () => {
  const { icons } = setup()
  for (const s of ['h', 'ho', 'hom', 'home']) {
    route.query = { s }
    await nextTick()
  }
  expect(icons.value).toEqual(['mdi:home'])
  expect(predictWords).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(200)
  expect(predictWords).toHaveBeenCalledTimes(1)
  expect(rankIconsDetailed).toHaveBeenCalledTimes(4)

  route.query = { s: 'home', icon: 'mdi:home' }
  await vi.advanceTimersByTimeAsync(250)
  expect(rankIconsDetailed).toHaveBeenCalledTimes(4)
  expect(predictWords).toHaveBeenCalledTimes(1)
})

it('applies filters immediately and cancels pending work on a new query', async () => {
  const { icons } = setup()
  route.query = { s: 'ho' }
  await nextTick()
  route.query = { s: 'ho', category: 'Places' }
  await nextTick()
  expect(icons.value).toEqual(['mdi:house'])
  const signal = vi.mocked(predictWords).mock.calls[0][1]
  route.query = { s: 'star', category: 'Places' }
  await nextTick()
  expect(signal.aborted).toBe(true)
  route.query = {}
  await vi.advanceTimersByTimeAsync(250)
  expect(predictWords).toHaveBeenCalledTimes(1)
})

it('applies a scope change immediately when the query changes with it', async () => {
  const { icons } = setup()
  route.query = { s: 'home' }
  await vi.runAllTimersAsync()
  expect(icons.value).toEqual(['mdi:home'])
  route.query = { s: 'mdi hou', category: 'Places' }
  await vi.advanceTimersByTimeAsync(50)
  expect(icons.value).toEqual(['mdi:house'])
})

it('narrows literal matches and restores the full source on deletion or scope changes', async () => {
  const { icons, iconSource } = setup()
  const read = vi.fn(() => 'mdi:star')
  Object.defineProperty(iconSource.value, 2, { get: read, configurable: true })
  route.query = { s: 'ho' }
  await nextTick()
  expect(read).toHaveBeenCalledTimes(1)
  route.query = { s: 'hom' }
  await nextTick()
  expect(read).toHaveBeenCalledTimes(1)
  expect(icons.value).toEqual(['mdi:home'])

  route.query = { s: 'ho', category: 'Places' }
  await nextTick()
  expect(icons.value).toEqual(['mdi:house'])
  route.query = { s: 'hom' }
  await nextTick()
  expect(icons.value).toEqual(['mdi:home'])
  route.query = { s: 'ho' }
  await nextTick()
  expect(icons.value).toContain('mdi:house')
})

it('searches predictions outside the previous literal matches', async () => {
  const { icons } = setup()
  vi.mocked(predictWords).mockResolvedValueOnce([
    {
      from: 'ho',
      word: 'star',
      kind: 'related',
      score: 1,
    },
  ])
  route.query = { s: 'ho' }
  await vi.advanceTimersByTimeAsync(200)
  expect(icons.value).toContain('mdi:star')
  route.query = { s: 'home' }
  await nextTick()
  expect(icons.value).toEqual(['mdi:home'])
})

it('finds predictions for multi-word queries among the icons that contain the predicted word', async () => {
  const { icons, collection } = setup()
  collection.value = {
    ...collection.value!,
    icons: [
      ...Array.from<string>({ length: 32768 }).fill('mdi:other'),
      'mdi:home-star',
      'mdi:star-house',
      'mdi:house',
      'mdi:star',
    ],
  }
  vi.mocked(predictWords).mockResolvedValueOnce([
    {
      from: 'home',
      word: 'house',
      kind: 'related',
      score: 1,
    },
  ])
  route.query = { s: 'home star' }
  await nextTick()
  await vi.runAllTimersAsync()
  expect(icons.value).toEqual(['mdi:home-star', 'mdi:star-house'])
})

it('preserves fuzzy match order across large scopes and leaves operators to fzf', async () => {
  const { collection, sketchFilterIds } = setup()
  const sample = [
    'mdi:arrow-left',
    'mdi:left-arrow',
    'mdi:arw-lft',
    'mdi:Arrow-Left',
    'mdi:arrow',
  ]
  const large = [
    ...Array.from<string>({ length: 65536 }).fill('mdi:star'),
    ...sample,
  ]

  async function matches(icons: string[], s: string) {
    collection.value = { id: 'all', name: 'All', icons }
    route.query = { s }
    await nextTick()
    await vi.runAllTimersAsync()
    return [...sketchFilterIds.value!]
  }

  const expected = await matches(sample, 'arw lft')
  expect(expected).toHaveLength(4)
  expect(await matches(large, 'arw lft')).toEqual(expected)
  expect(await matches(large, 'arrow !left')).toEqual(['mdi:arrow'])
})

it('cancels a large fuzzy scan between batches when the query changes', async () => {
  const { collection, icons } = setup()
  collection.value = {
    id: 'all',
    name: 'All',
    icons: [
      ...Array.from<string>({ length: 65536 }).fill('mdi:star'),
      'mdi:arrow-left',
      'mdi:home',
    ],
  }
  route.query = { s: 'arrow left' }
  await nextTick()
  route.query = { s: 'home' }
  await nextTick()
  await vi.runAllTimersAsync()
  expect(icons.value).toEqual(['mdi:home'])
  expect(predictWords).toHaveBeenCalledExactlyOnceWith('home', expect.any(AbortSignal))
})

it('stops scheduling fzf batches when a prefiltered search is cleared', async () => {
  const { collection } = setup()
  // Finish prefiltering synchronously, but leave multiple fzf batches pending.
  collection.value = {
    id: 'all',
    name: 'All',
    icons: Array.from<string>({ length: 32768 }).fill('mdi:arrow-left'),
  }
  route.query = { s: 'arrow left' }
  await nextTick()
  expect(vi.getTimerCount()).toBe(1)

  route.query = {}
  await nextTick()
  await vi.advanceTimersToNextTimerAsync()
  expect(vi.getTimerCount()).toBe(0)
  expect(predictWords).not.toHaveBeenCalled()
})

it('cancels shared fzf batches when switching from operators to prefiltering', async () => {
  const { collection, icons } = setup()
  collection.value = {
    id: 'all',
    name: 'All',
    icons: [
      ...Array.from<string>({ length: 32768 }).fill('mdi:arrow-up'),
      'mdi:arrow-right',
    ],
  }
  route.query = { s: 'arrow !left' }
  await nextTick()
  expect(vi.getTimerCount()).toBe(1)

  route.query = { s: 'arrow right' }
  await nextTick()
  await vi.advanceTimersToNextTimerAsync()
  // Only the replacement query's debounce should remain.
  expect(vi.getTimerCount()).toBe(1)
  await vi.runAllTimersAsync()
  expect(icons.value).toEqual(['mdi:arrow-right'])
  expect(predictWords).toHaveBeenCalledExactlyOnceWith('arrow right', expect.any(AbortSignal))
})
