export type CollectionViewMode = 'grid' | 'list' | 'graph'

export function cleanupQuery(query: Record<string, string | undefined | null | (string | null)[]>) {
  for (const key of Object.keys(query)) {
    const value = query[key]
    if (!value || (Array.isArray(value) && value.length === 0))
      delete query[key]
  }
  return query
}

export function firstQueryValue(value: string | null | undefined | (string | null)[]): string {
  if (Array.isArray(value))
    return value.find((entry): entry is string => typeof entry === 'string') ?? ''
  return typeof value === 'string'
    ? value
    : ''
}

export function resolveCollectionViewMode(options: {
  rawView: string
  listType: string
  preferGraph: boolean
  graphEnabled: boolean
}): CollectionViewMode {
  if (options.graphEnabled && (options.rawView === 'graph' || (!options.rawView && options.preferGraph)))
    return 'graph'
  if (options.rawView === 'grid' || options.rawView === 'list')
    return options.rawView
  return options.listType === 'list'
    ? 'list'
    : 'grid'
}

export function parseQueryList(value: string | null | undefined | (string | null)[]): string[] {
  if (!value)
    return []
  const raw = Array.isArray(value)
    ? value
    : [value]
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of raw) {
    if (!entry)
      continue
    for (const part of entry.split(',')) {
      const item = part.trim()
      if (item && !seen.has(item)) {
        seen.add(item)
        result.push(item)
      }
    }
  }
  return result
}

export function serializeQueryList(values: readonly string[]): string {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const item = value.trim()
    if (item && !seen.has(item)) {
      seen.add(item)
      result.push(item)
    }
  }
  return result.join(',')
}
