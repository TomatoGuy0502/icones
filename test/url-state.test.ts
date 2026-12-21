import type { CollectionMeta } from '../src/data'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, effectScope, nextTick, shallowRef } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { firstQueryValue } from '../src/utils/query'

function stubBrowserGlobals() {
  const storage = new Map<string, string>()
  const localStorage = {
    get length() { return storage.size },
    clear: () => storage.clear(),
    getItem: (key: string) => storage.get(key) ?? null,
    key: (index: number) => Array.from(storage.keys())[index] ?? null,
    removeItem: (key: string) => storage.delete(key),
    setItem: (key: string, value: string) => storage.set(key, String(value)),
  }
  vi.stubGlobal('Storage', class {})
  vi.stubGlobal('localStorage', localStorage)
  vi.stubGlobal('location', {
    protocol: 'https:',
    origin: 'https://icones.js.org',
    href: 'https://icones.js.org/',
  })
  vi.stubGlobal('window', {
    localStorage,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    matchMedia: vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  })
  vi.stubGlobal('document', {
    documentElement: {
      classList: {
        toggle: vi.fn(),
      },
      setAttribute: vi.fn(),
    },
  })
}

function createTestRouter() {
  const Empty = {
    render: () => null,
  }
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Empty },
      { path: '/collection/:id', component: Empty },
    ],
  })
}

describe('url query state and WebMCP open_icon', () => {
  beforeEach(() => {
    vi.resetModules()
    stubBrowserGlobals()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('passes explicit grid, list, and graph view modes in WebMCP open_icon', async () => {
    const { createAgentTools } = await import('../src/utils/agent-tools')
    const router = createTestRouter()
    await router.push('/collection/all?s=home')
    await router.isReady()

    const openIcon = createAgentTools(router).find(tool => tool.name === 'open_icon')!
    expect(openIcon).toBeDefined()

    // Navigate from search page to icon without view param
    await openIcon.execute({ id: 'mdi:home' })
    expect(router.currentRoute.value.path).toBe('/collection/mdi')
    expect(router.currentRoute.value.query).toEqual({ icon: 'mdi:home' })

    // Open in graph view on a supported collection
    await openIcon.execute({ id: 'mdi:home', view: 'graph' })
    expect(router.currentRoute.value.query).toEqual({ icon: 'mdi:home', view: 'graph' })

    // Explicitly switch back to grid and list views
    await openIcon.execute({ id: 'mdi:home', view: 'grid' })
    expect(router.currentRoute.value.query).toEqual({ icon: 'mdi:home', view: 'grid' })

    await openIcon.execute({ id: 'mdi:home', view: 'list' })
    expect(router.currentRoute.value.query).toEqual({ icon: 'mdi:home', view: 'list' })

    // Omit view=graph on unsupported flag collections
    await openIcon.execute({ id: 'circle-flags:us', view: 'graph' })
    expect(router.currentRoute.value.path).toBe('/collection/circle-flags')
    expect(router.currentRoute.value.query).toEqual({ icon: 'circle-flags:us' })
  })

  it('handles duplicate ?s= and ?icon= query params without throwing', async () => {
    const { useSearch } = await import('../src/hooks/search')
    const router = createTestRouter()
    await router.push('/collection/mdi?s=home&s=arrow&icon=mdi:home&icon=mdi:star')
    await router.isReady()

    const app = createApp({
      render: () => null,
    })
    app.use(router)

    const collection = shallowRef<CollectionMeta | null>({
      id: 'mdi',
      name: 'Material Design Icons',
      icons: ['home', 'home-outline', 'arrow-left'],
    })

    const scope = effectScope()
    let result!: ReturnType<typeof useSearch>
    app.runWithContext(() => {
      scope.run(() => {
        result = useSearch(collection)
      })
    })

    await nextTick()
    expect(result.search.value).toBe('home')
    expect(result.hasTextSearch.value).toBe(true)
    expect(firstQueryValue(router.currentRoute.value.query.icon)).toBe('mdi:home')

    scope.stop()
  })
})
