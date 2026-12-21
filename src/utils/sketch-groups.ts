import type { PreparedQuery, SketchIndex, SketchMatch, Stroke } from 'sketch-svg-match'
import type { SearchGroupConfig, SearchGroupId } from './search-groups'
import { prepareQuery } from 'sketch-svg-match'
import { SEARCH_GROUPS, SEARCH_MIN_SCORE } from './search-groups'

export interface SketchSearchResult {
  matches: SketchMatch[]
  /** Total matched icons per score tier before per-group limits (when scored directly into groups). */
  groupTotals?: Partial<Record<SearchGroupId, number>>
}

const POPCOUNT_BYTE = new Uint8Array(256)
for (let i = 0; i < 256; i++)
  POPCOUNT_BYTE[i] = (i & 1) + POPCOUNT_BYTE[i >> 1]

function insertTopK(top: SketchMatch[], limit: number, id: string, score: number): number {
  if (top.length < limit) {
    top.push({ id, score })
    if (top.length === limit) {
      top.sort((a, b) => b.score - a.score)
      return top[limit - 1].score
    }
    return Number.NEGATIVE_INFINITY
  }
  let pos = limit - 1
  while (pos > 0 && top[pos - 1].score < score) {
    top[pos] = top[pos - 1]
    pos--
  }
  top[pos] = { id, score }
  return top[limit - 1].score
}

function dotInt8(qVecs: Int8Array, vecs: Int8Array, base: number, dims: number, dims8: number): number {
  let dot = 0
  let j = 0
  for (; j < dims8; j += 8) {
    dot += qVecs[j] * vecs[base + j]
      + qVecs[j + 1] * vecs[base + j + 1]
      + qVecs[j + 2] * vecs[base + j + 2]
      + qVecs[j + 3] * vecs[base + j + 3]
      + qVecs[j + 4] * vecs[base + j + 4]
      + qVecs[j + 5] * vecs[base + j + 5]
      + qVecs[j + 6] * vecs[base + j + 6]
      + qVecs[j + 7] * vecs[base + j + 7]
  }
  for (; j < dims; j++)
    dot += qVecs[j] * vecs[base + j]
  return dot
}

function hammingDistance(qVecs: Uint8Array, vecs: Uint8Array, base: number, dims: number): number {
  let diff = 0
  for (let j = 0; j < dims; j++)
    diff += POPCOUNT_BYTE[qVecs[j] ^ vecs[base + j]]
  return diff
}

interface GroupOptions {
  filterIds?: ReadonlySet<string>
  includeBelowMinScore?: boolean
  groups?: readonly SearchGroupConfig[]
  /** Advance whenever the sketch changes. Omit to disable incremental scoring. */
  strokeRevision?: number
}

/**
 * Match freehand sketch strokes against one or more `SketchIndex` chunks in a single pass,
 * removing the fixed global 150-icon limit and applying per-tier limits instead:
 * - `>95%`: unlimited
 * - `>90%`, `>75%`, `>50%`, `>30%`: capped to each group's configured limit
 * - `<30%`: excluded (`limit: 0`)
 *
 * When `includeBelowMinScore` is true (used alongside an active text search with `filterIds`),
 * returns all scored matches inside `filterIds` so text + drawing scores can be combined
 * accurately before final grouping.
 */
export function matchSketchByGroups(
  indexOrIndexes: SketchIndex | readonly SketchIndex[],
  strokes: readonly Stroke[],
  options: GroupOptions = {},
): SketchSearchResult {
  const indexes = Array.isArray(indexOrIndexes)
    ? indexOrIndexes
    : [indexOrIndexes as SketchIndex]
  return createGroupedSketchMatcher()(indexes, strokes, options)
}

// One matcher per worker (or synchronous fallback). Retain only the current
// filter and drawing. Ordered appends preserve the original tie-breaking order.
export function createGroupedSketchMatcher() {
  let filter: ReadonlySet<string> | undefined
  let rows = new WeakMap<SketchIndex, number[]>()
  let current: {
    indexes: readonly SketchIndex[]
    revision: number | undefined
    includeAll: boolean
    groups?: readonly SearchGroupConfig[]
    accumulator: ReturnType<typeof createAccumulator>
  } | undefined

  function selectedRows(index: SketchIndex) {
    if (!filter)
      return
    let selected = rows.get(index)
    if (!selected) {
      selected = []
      for (let i = 0; i < index.ids.length; i++) {
        if (filter.has(index.ids[i]))
          selected.push(i)
      }
      rows.set(index, selected)
    }
    return selected
  }

  return (indexes: readonly SketchIndex[], strokes: readonly Stroke[], options: GroupOptions = {}): SketchSearchResult => {
    if (filter !== options.filterIds) {
      filter = options.filterIds
      rows = new WeakMap()
      current = undefined
    }

    const revision = options.strokeRevision
    const includeAll = Boolean(options.includeBelowMinScore)
    if (
      !current
      || revision === undefined
      || current.revision !== revision
      || current.includeAll !== includeAll
      || current.groups !== options.groups
      || !current.indexes.every((idx, i) => indexes[i] === idx)
    ) {
      const first = indexes.find(idx => idx.ids.length)
      const query = first && prepareQuery(strokes, { algorithm: first.algorithm })
      if (!query) {
        current = undefined
        return { matches: [] }
      }
      current = {
        indexes: [],
        revision,
        includeAll,
        groups: options.groups,
        accumulator: createAccumulator(query, options),
      }
    }

    for (let i = current.indexes.length; i < indexes.length; i++)
      current.accumulator.add(indexes[i], selectedRows(indexes[i]))
    current.indexes = indexes.slice()
    return current.accumulator.result()
  }
}

function createAccumulator(query: PreparedQuery, options: GroupOptions) {
  const includeAll = Boolean(options.includeBelowMinScore)

  const configs = options.groups ?? SEARCH_GROUPS
  const limit90 = configs.find(g => g.id === '90')?.limit ?? 150
  const limit75 = configs.find(g => g.id === '75')?.limit ?? 100
  const limit50 = configs.find(g => g.id === '50')?.limit ?? 60
  const limit30 = configs.find(g => g.id === '30')?.limit ?? 30

  const allMatches: SketchMatch[] = []
  const bucket95: SketchMatch[] = []
  const bucket90: SketchMatch[] = []
  const bucket75: SketchMatch[] = []
  const bucket50: SketchMatch[] = []
  const bucket30: SketchMatch[] = []
  let min90 = Number.NEGATIVE_INFINITY
  let min75 = Number.NEGATIVE_INFINITY
  let min50 = Number.NEGATIVE_INFINITY
  let min30 = Number.NEGATIVE_INFINITY
  let total95 = 0
  let total90 = 0
  let total75 = 0
  let total50 = 0
  let total30 = 0

  const record = (id: string, sim: number) => {
    if (includeAll) {
      allMatches.push({ id, score: sim })
      return
    }
    if (sim < SEARCH_MIN_SCORE)
      return
    if (sim >= 0.95) {
      total95++
      bucket95.push({ id, score: sim })
    }
    else if (sim >= 0.9) {
      total90++
      if (limit90 > 0 && sim > min90)
        min90 = insertTopK(bucket90, limit90, id, sim)
    }
    else if (sim >= 0.75) {
      total75++
      if (limit75 > 0 && sim > min75)
        min75 = insertTopK(bucket75, limit75, id, sim)
    }
    else if (sim >= 0.5) {
      total50++
      if (limit50 > 0 && sim > min50)
        min50 = insertTopK(bucket50, limit50, id, sim)
    }
    else {
      total30++
      if (limit30 > 0 && sim > min30)
        min30 = insertTopK(bucket30, limit30, id, sim)
    }
  }

  function add(idx: SketchIndex, rows?: number[]) {
    const count = rows?.length ?? idx.ids.length
    if (!count || idx.algorithm !== query.algorithm || idx.dims !== query.dims)
      return

    const ids = idx.ids
    const dims = idx.dims

    if (idx.algorithm === 'dhash') {
      const vecs = idx.vectors as Uint8Array
      const qVecs = query.vectors as Uint8Array
      const invBits = 1 / (dims * 8)
      for (let row = 0; row < count; row++) {
        const i = rows?.[row] ?? row
        const id = ids[i]
        const sim = 1 - hammingDistance(qVecs, vecs, i * dims, dims) * invBits
        record(id, sim)
      }
    }
    else {
      const vecs = idx.vectors as Int8Array
      const norms = idx.norms
      const qVecs = query.vectors as Int8Array
      const qNorm = query.norms?.[0] ?? 0
      if (!norms || qNorm < 1e-8)
        return
      const invQNorm = 1 / qNorm
      const dims8 = dims & -8
      for (let row = 0; row < count; row++) {
        const i = rows?.[row] ?? row
        const id = ids[i]
        const norm = norms[i]
        if (norm < 1e-8)
          continue
        const cos = dotInt8(qVecs, vecs, i * dims, dims, dims8) * invQNorm / norm
        const sim = (cos + 1) * 0.5
        record(id, sim)
      }
    }
  }

  // Callers can edit results while the accumulator retains its scores for later chunks.
  function copyMatch({ id, score }: SketchMatch): SketchMatch {
    return { id, score }
  }

  function result(): SketchSearchResult {
    if (includeAll) {
      allMatches.sort((a, b) => b.score - a.score)
      return {
        matches: allMatches.map(copyMatch),
      }
    }

    bucket95.sort((a, b) => b.score - a.score)
    if (bucket90.length < limit90)
      bucket90.sort((a, b) => b.score - a.score)
    if (bucket75.length < limit75)
      bucket75.sort((a, b) => b.score - a.score)
    if (bucket50.length < limit50)
      bucket50.sort((a, b) => b.score - a.score)
    if (bucket30.length < limit30)
      bucket30.sort((a, b) => b.score - a.score)

    return {
      matches: [
        ...bucket95,
        ...bucket90,
        ...bucket75,
        ...bucket50,
        ...bucket30,
      ].map(copyMatch),
      groupTotals: {
        95: total95,
        90: total90,
        75: total75,
        50: total50,
        30: total30,
      },
    }
  }

  return { add, result }
}
