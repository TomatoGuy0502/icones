import { createIndex, serializeIndex } from 'sketch-svg-match'
import { expect, it, vi } from 'vitest'
import { loadSketchIndex, saveSketchIndex } from '../src/store/indexedDB'
import { getCollectionSketchIndex } from '../src/utils/sketch-search'

const { build } = vi.hoisted(() => ({
  build: vi.fn(),
}))

vi.mock('sketch-svg-match/worker', () => ({
  createWorkerIndexer: () => ({ build }),
}))
vi.mock('../src/data', () => ({ collections: [] }))
vi.mock('../src/env', () => ({ staticPath: '' }))
vi.mock('../src/store/localstorage', () => ({}))
vi.mock('../src/utils/icon-render', () => ({
  flushLoadedSubscribers: vi.fn(),
}))
vi.mock('iconify-icon', () => ({
  addCollection: vi.fn(),
}))
vi.mock('../src/store/indexedDB', () => ({
  loadCollection: async () => ({
    data: { icons: {} },
  }),
  loadSketchIndex: vi.fn(async () => null),
  saveSketchIndex: vi.fn(),
}))

function buffer(id: string) {
  return serializeIndex(createIndex([
    {
      id,
      width: 16,
      height: 16,
      body: '<circle cx="8" cy="8" r="6"/>',
    },
  ], { algorithm: 'hybrid' }))
}

it('shares one build and one stored index across concurrent scopes', async () => {
  build.mockResolvedValueOnce(buffer('circle'))
  const [all, bare, again] = await Promise.all([
    getCollectionSketchIndex('demo', 'hybrid', true),
    getCollectionSketchIndex('demo'),
    getCollectionSketchIndex('demo', 'hybrid', true),
  ])
  expect(build).toHaveBeenCalledTimes(1)
  expect(saveSketchIndex).toHaveBeenCalledExactlyOnceWith('v4:demo:hybrid:n', expect.any(ArrayBuffer))
  expect(all).toBe(again)
  expect(all.ids).toEqual(['demo:circle'])
  expect(bare.ids).toEqual(['circle'])
  expect(all.vectors).toBe(bare.vectors)
  expect(all.norms).toBe(bare.norms)
})

it('ignores conflicting v3 indexes, rebuilds once and reuses the v4 index next session', async () => {
  vi.clearAllMocks()
  const store = new Map([
    [
      'v3:old:hybrid:n',
      buffer('stale-bare'),
    ],
    [
      'v3:old:hybrid:p',
      buffer('old:stale-prefixed'),
    ],
  ])
  vi.mocked(loadSketchIndex).mockImplementation(async key => store.get(key) ?? null)
  vi.mocked(saveSketchIndex).mockImplementation(async (key, data) => {
    store.set(key, data)
  })
  build.mockResolvedValueOnce(buffer('current'))

  const bare = await getCollectionSketchIndex('old')
  const all = await getCollectionSketchIndex('old', 'hybrid', true)
  expect(bare.ids).toEqual(['current'])
  expect(all.ids).toEqual(['old:current'])

  // A fresh module has empty memory caches, like a new session
  vi.resetModules()
  const nextSession = await import('../src/utils/sketch-search')
  const reloaded = await nextSession.getCollectionSketchIndex('old', 'hybrid', true)
  expect(reloaded).not.toBe(all)
  expect(reloaded.ids).toEqual(['old:current'])
  expect(build).toHaveBeenCalledTimes(1)
  expect(saveSketchIndex).toHaveBeenCalledExactlyOnceWith('v4:old:hybrid:n', expect.any(ArrayBuffer))
})
