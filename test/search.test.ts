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
  route.query = { s: 'star' }
  await nextTick()
  expect(signal.aborted).toBe(true)
  route.query = {}
  await vi.advanceTimersByTimeAsync(250)
  expect(predictWords).toHaveBeenCalledTimes(1)
})
