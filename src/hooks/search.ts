import type { Prediction } from 'gpu-icons-search'
import type { Ref } from 'vue'
import type { CollectionMeta } from '../data'
import type { RankedIconMatch, RankTerm } from '../utils/rank'
import type { GroupedSearchResults, SearchMatchDetail, SearchResultGroup } from '../utils/search-groups'
import type { SketchSearchResult } from '../utils/sketch-groups'
import { asyncExtendedMatch, AsyncFzf } from 'fzf'
import { computed, markRaw, shallowRef, watch } from 'vue'
import { specialTabs } from '../data'
import { arrayIntersection, arrayUnion, filterCollectionIcons } from '../utils/filters'
import { predictWords } from '../utils/predict'
import { cleanupQuery, firstQueryValue, parseQueryList, serializeQueryList } from '../utils/query'
import { compileExtendedQuery, rankIconsDetailed } from '../utils/rank'
import {
  combineSearchAndSketchScores,
  extractHighlightTerms,
  groupScoredMatches,
  splitHighlightSegments,
} from '../utils/search-groups'

export { arrayIntersection, arrayUnion, filterCollectionIcons }
export type { GroupedSearchResults, SearchMatchDetail, SearchResultGroup, SketchSearchResult }

// Each ordinary fzf term must occur as a subsequence, in any term order.
function isFuzzyCandidate(id: string, parts: string[]) {
  for (const part of parts) {
    let pos = 0
    for (let i = 0; i < part.length; i++) {
      pos = id.indexOf(part[i], pos) + 1
      if (!pos)
        return false
    }
  }
  return true
}

function extendedFinder(ids: string[]) {
  let activeSignal: AbortSignal
  const finder = new AsyncFzf(ids, {
    casing: 'case-insensitive',
    match(query, token) {
      // Capture this request's signal before a later search can reuse the finder.
      // fzf checks the token before each batch, even when the next query uses a different finder.
      const signal = activeSignal
      return (asyncExtendedMatch<string>).call(this, query, {
        get cancelled() {
          return token.cancelled || signal.aborted
        },
      })
    },
  })

  return (pattern: string, signal: AbortSignal) => {
    activeSignal = signal
    return finder.find(pattern)
  }
}

export function useSearch(collection: Ref<CollectionMeta | null>) {
  const route = useRoute()
  const router = useRouter()

  const categories = computed({
    get() {
      return parseQueryList(route.query.category)
    },
    set(value: string[]) {
      router.replace({
        query: cleanupQuery({
          ...route.query,
          category: serializeQueryList(value),
        }),
      })
    },
  })
  const variants = computed({
    get() {
      return parseQueryList(route.query.variant)
    },
    set(value: string[]) {
      router.replace({
        query: cleanupQuery({
          ...route.query,
          variant: serializeQueryList(value),
        }),
      })
    },
  })
  const search = computed({
    get() {
      return firstQueryValue(route.query.s)
    },
    set(value: string) {
      router.replace({
        query: cleanupQuery({ ...route.query, s: value }),
      })
    },
  })

  const isAll = computed(() => collection.value && specialTabs.includes(collection.value.id))
  const searchParts = computed(() => search.value.trim().toLowerCase().split(' ').filter(Boolean))

  // Matching any character used in extended match
  // https://github.com/junegunn/fzf#search-syntax
  const useExtendedMatch = computed(() => /[ '^$!]/.test(search.value))

  const iconSource = computed(() => {
    if (!collection.value)
      return []

    return filterCollectionIcons(collection.value, categories.value, variants.value)
  })

  const findExtended = computed(() => extendedFinder(iconSource.value))

  const fzfFast = computed(() => {
    return markRaw(new AsyncFzf(iconSource.value, {
      casing: 'case-insensitive',
      // v1 is faster
      // https://fzf.netlify.app/docs/latest#async-finder-considering-other-options-first
      fuzzy: 'v1',
    }))
  })

  const textResults = shallowRef<RankedIconMatch[] | null>(null)
  const sketchMatches = shallowRef<SketchSearchResult | null>(null)

  const hasFilterScope = computed(() => Boolean(
    categories.value.length
    || variants.value.length
    || collection.value?.id === 'recent',
  ))

  const iconSourceSet = computed(() => hasFilterScope.value
    ? new Set(iconSource.value)
    : null)

  const sketchFilterIds = computed<ReadonlySet<string> | undefined>(() => {
    if (textResults.value !== null)
      return new Set(textResults.value.map(m => m.id))
    return iconSourceSet.value ?? undefined
  })

  const groupedResults = computed<GroupedSearchResults | null>(() => {
    const text = textResults.value
    const sketch = sketchMatches.value
    if (!text && !sketch)
      return null

    if (text && !sketch) {
      return groupScoredMatches(
        text.map((m): [string, SearchMatchDetail] => [
          m.id,
          {
            score: m.score,
            textScore: m.score,
            matchedTerms: m.matchedTerms,
            predictedFrom: m.predictedFrom,
          },
        ]),
        { presorted: true },
      )
    }

    if (!text && sketch) {
      const allowed = iconSourceSet.value
      const filtered = allowed
        ? sketch.matches.filter(m => allowed.has(m.id))
        : sketch.matches
      return groupScoredMatches(
        filtered.map((m): [string, SearchMatchDetail] => [
          m.id,
          {
            score: m.score,
            sketchScore: m.score,
          },
        ]),
        {
          groupTotals: allowed ? undefined : sketch.groupTotals,
          presorted: true,
        },
      )
    }

    // Both text search and drawing search are active: intersect and combine scores
    const textById = new Map<string, RankedIconMatch>()
    for (let i = 0; i < text!.length; i++)
      textById.set(text![i].id, text![i])

    const combined: [string, SearchMatchDetail][] = []
    for (let i = 0; i < sketch!.matches.length; i++) {
      const s = sketch!.matches[i]
      const t = textById.get(s.id)
      if (!t)
        continue
      combined.push([
        s.id,
        {
          score: combineSearchAndSketchScores(t.score, s.score),
          textScore: t.score,
          sketchScore: s.score,
          matchedTerms: t.matchedTerms,
          predictedFrom: t.predictedFrom,
        },
      ])
    }

    return groupScoredMatches(combined, { presorted: false })
  })

  const searchGroups = computed<readonly SearchResultGroup[] | null>(() => groupedResults.value?.groups ?? null)
  const searchScores = computed<ReadonlyMap<string, SearchMatchDetail> | null>(() => groupedResults.value?.scores ?? null)

  const icons = computed(() => {
    if (groupedResults.value)
      return groupedResults.value.icons
    return iconSource.value
  })

  function filterAll(pattern: string, source = iconSource.value) {
    const result: string[] = []
    for (let i = 0; i < source.length; i++) {
      const item = source[i]
      if (item.includes(pattern))
        result.push(item)
    }
    return result
  }

  async function find(pattern: string, extended: boolean, signal: AbortSignal, literal?: string) {
    // Avoid converting the entire catalog to runes and scheduling one fzf
    // batch per 1000 IDs. Leave operator syntax to the full finder.
    const source = iconSource.value
    const canPrefilter = literal === undefined
      ? /^[a-z0-9: -]+$/.test(pattern)
      : /^[a-z0-9:-]+$/.test(literal)
    if (extended && source.length >= 32768 && canPrefilter) {
      const parts = searchParts.value
      const candidates: string[] = []
      for (let i = 0; i < source.length; i++) {
        if (i && i % 65536 === 0) {
          await new Promise(resolve => setTimeout(resolve, 0))
          if (signal.aborted)
            return []
        }
        const id = source[i]
        // A predicted word is quoted in the pattern, so it must match literally.
        const matches = literal
          ? id.includes(literal)
          : isFuzzyCandidate(id, parts)
        // Let fzf handle case folding and Unicode normalization for unusual IDs.
        if (matches || /[^a-z0-9:-]/.test(id))
          candidates.push(id)
      }
      const findCandidates = extendedFinder(candidates)
      return (await findCandidates(pattern, signal)).map(i => i.item)
    }
    const result = extended
      ? await findExtended.value(pattern, signal)
      : await fzfFast.value.find(pattern)
    return result.map(i => i.item)
  }

  async function runSearch(signal: AbortSignal, immediateResults?: string[]) {
    const parts = searchParts.value
    const extended = useExtendedMatch.value
    const plain = isAll.value && !extended
    const typed = parts.join(' ')

    try {
      const results = immediateResults ?? (plain
        ? filterAll(typed)
        : await find(typed, extended, signal))
      if (signal.aborted)
        return

      // The user writes fzf syntax, keep the query as typed while scoring matches cleanly
      if (/['^$!|]/.test(typed)) {
        const scored = results.map(compileExtendedQuery(typed))
        scored.sort((a, b) => b.score - a.score)
        textResults.value = scored
        return
      }

      const matches: [RankTerm, string[]][] = [
        [
          { parts, weight: 1 },
          results,
        ],
      ]
      if (!immediateResults)
        textResults.value = rankIconsDetailed(matches)

      // Rank the matches of the predicted words together with the matches of the typed text.
      // A close match of a predicted word comes before a loose match of the typed text.
      const predictions = await predictWords(typed, signal)
      if (signal.aborted)
        return
      for (const prediction of predictions) {
        const index = parts.indexOf(prediction.from)
        const predictedParts = index < 0
          ? [prediction.word]
          : parts.map((part, i) => i === index
              ? prediction.word
              : part)
        const pattern = plain
          ? predictedParts.join(' ')
          // The quote makes fzf match the word exactly
          : predictedParts.map(part => part === prediction.word
              ? `'${part}`
              : part).join(' ')
        const found = plain
          ? filterAll(pattern)
          : await find(pattern, true, signal, prediction.word.toLowerCase())
        if (signal.aborted)
          return
        matches.push([
          {
            parts: predictedParts,
            weight: predictionWeight(prediction),
            predictedFrom: {
              from: prediction.from,
              word: prediction.word,
              kind: prediction.kind,
            },
          },
          found,
        ])
      }
      if (predictions.length)
        textResults.value = rankIconsDetailed(matches)
    }
    catch {
      // The search is canceled
    }
  }

  // Keep only the last literal matches. Predictions always search the entire scope.
  let lastPlain: { pattern: string, results: string[] } | undefined

  // Compare filter values, since parsing the route creates new arrays even for unrelated changes.
  watch([
    search,
    () => serializeQueryList(categories.value),
    () => serializeQueryList(variants.value),
    () => collection.value,
  ], ([value, category, variant, source], [previous, prevCategory, prevVariant, prevSource], onCleanup) => {
    const cached = lastPlain
    lastPlain = undefined
    const parts = searchParts.value
    if (!parts.length) {
      textResults.value = null
      return
    }

    const controller = new AbortController()
    onCleanup(() => controller.abort())

    // Apply scope changes immediately, and debounce only when typing.
    const sameScope = category === prevCategory && variant === prevVariant && source === prevSource
    if (value === previous || !sameScope) {
      void runSearch(controller.signal)
      return
    }

    let immediateResults: string[] | undefined
    if (isAll.value && !useExtendedMatch.value) {
      const pattern = parts.join(' ')
      const canReuse = cached && pattern.startsWith(cached.pattern)
      immediateResults = filterAll(pattern, canReuse ? cached.results : iconSource.value)
      lastPlain = { pattern, results: immediateResults }
      textResults.value = rankIconsDetailed([
        [
          { parts, weight: 1 },
          immediateResults,
        ],
      ])
    }

    const timer = setTimeout(() => void runSearch(controller.signal, immediateResults), 200)
    onCleanup(() => clearTimeout(timer))
  }, { immediate: true })

  return {
    collection,
    search,
    categories,
    variants,
    iconSource,
    icons,
    searchGroups,
    searchScores,
    sketchMatches,
    sketchFilterIds,
    hasTextSearch: computed(() => searchParts.value.length > 0),
  }
}

/**
 * A predicted word weighs less than the typed text, and a related word less than a correction.
 */
function predictionWeight(prediction: Prediction) {
  return (prediction.kind === 'related'
    ? 0.6
    : 0.7) + prediction.score * 0.3
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

// @unocss-include
export function getSearchHighlightHTML(
  text: string,
  search: string,
  baseClass = 'color-fade',
  activeClass = 'text-primary',
  terms?: readonly string[],
) {
  const effectiveTerms = terms?.length
    ? terms
    : extractHighlightTerms(search)
  const segments = splitHighlightSegments(text, effectiveTerms)
  const inner = segments
    .map(seg => seg.match
      ? `<b class="${activeClass}">${escapeHtml(seg.text)}</b>`
      : escapeHtml(seg.text))
    .join('')
  return `<span class="${baseClass}">${inner}</span>`
}
