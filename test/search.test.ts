import type { CollectionMeta } from '../src/data'
import { afterEach, expect, it, vi } from 'vitest'
import { effectScope, nextTick, shallowReactive, shallowRef } from 'vue'
import { useSearch } from '../src/hooks/search'
import { predictWords } from '../src/utils/predict'
import { scoreText } from '../src/utils/rank'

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
  vi.unstubAllGlobals()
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
  await vi.advanceTimersByTimeAsync(0)
  expect(predictWords).toHaveBeenCalledTimes(1)
  expect(scoreText).toHaveBeenCalledTimes(4)

  route.query = { s: 'home', icon: 'mdi:home' }
  await vi.advanceTimersByTimeAsync(250)
  expect(scoreText).toHaveBeenCalledTimes(4)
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

it('drops the prediction index when the search scope changes', async () => {
  const { icons, collection } = setup()
  collection.value = {
    ...collection.value!,
    icons: [
      'mdi:star',
      ...Array.from({ length: 32768 }, (_, i) => `mdi:item-${i}`),
    ],
  }
  const predictions = [
    {
      from: 'ho',
      word: 'star',
      kind: 'related' as const,
      score: 1,
    },
  ]
  vi.mocked(predictWords).mockResolvedValueOnce(predictions).mockResolvedValueOnce(predictions)
  route.query = { s: 'ho' }
  await nextTick()
  await vi.runAllTimersAsync()
  expect(icons.value).toEqual(['mdi:star'])

  route.query = { s: 'ho', category: 'Places' }
  await nextTick()
  await vi.runAllTimersAsync()
  expect(icons.value).toEqual(['mdi:house'])
})

it('queues predictions after a frame and cancels stale frames without a second debounce', async () => {
  setup()
  let paint!: FrameRequestCallback
  const cancel = vi.fn()
  vi.stubGlobal('document', { hidden: false })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    paint = callback
    return 42
  })
  vi.stubGlobal('cancelAnimationFrame', cancel)

  route.query = { s: 'ho' }
  await nextTick()
  route.query = { s: 'home' }
  await nextTick()
  expect(cancel).toHaveBeenCalledWith(42)
  expect(scoreText).toHaveBeenCalledTimes(2)
  expect(predictWords).not.toHaveBeenCalled()
  paint(16)
  expect(predictWords).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(0)
  expect(predictWords).toHaveBeenCalledExactlyOnceWith('home', expect.any(AbortSignal))
})

it('keeps hidden text matches available to sketch filters and combined scoring', async () => {
  const { icons, collection, sketchMatches, sketchFilterIds, searchScores } = setup()
  const id = 'mdi:home'
  collection.value = {
    id: 'all',
    name: 'All',
    icons: [id, 'mdi:star'],
  }
  route.query = { s: 'om' }
  await nextTick()
  expect(icons.value).toEqual([])
  expect(sketchFilterIds.value).toEqual(new Set([id]))
  sketchMatches.value = {
    matches: [
      { id, score: 1 },
      { id: 'mdi:star', score: 1 },
    ],
  }
  expect(icons.value).toEqual([id])
  expect(searchScores.value?.get(id)).toMatchObject({
    textScore: 0.285,
    sketchScore: 1,
    score: (1 + 0.285) / 2,
    matchedTerms: ['om'],
  })
})
