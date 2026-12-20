const DASH = 45 // '-'

/**
 * A list of query words, with a weight from 0 to 1.
 * The typed query has the weight 1, the predicted queries have less.
 */
export interface RankTerm {
  parts: string[]
  weight: number
  /** Present when this term came from a predicted synonym or spelling correction. */
  predictedFrom?: {
    from: string
    word: string
    kind: 'related' | 'correction' | 'completion'
  }
}

export interface RankedIconMatch {
  id: string
  score: number
  /** Normalized query words that produced the winning score for this icon. */
  matchedTerms: readonly string[]
  predictedFrom?: {
    from: string
    word: string
    kind: 'related' | 'correction' | 'completion'
  }
}

/**
 * Score how close an icon name is to the query words, from 0 to 1.
 * The name can have a `prefix:`, it is ignored. The query words must be lower case, without `-`.
 *
 * - A word equal to a query word is the best match, then a word that starts with it,
 *   then a word that contains it. A name that matches only fuzzily has a low score.
 * - Each name word that no query word matches lowers the score,
 *   so `search` comes before `text-search`, which comes before `clipboard-text-search-outline`.
 * - A match on the first word is a bit better, so `search-web` comes before `web-search`.
 */
export function scoreName(name: string, parts: string[]): number {
  const start = name.indexOf(':') + 1
  let words = 1
  for (let i = start; i < name.length; i++) {
    if (name.charCodeAt(i) === DASH)
      words++
  }

  let total = 0
  let first = false
  // The bits of the name words that a query word matches
  let matched = 0
  let count = 0
  for (const part of parts) {
    let best = 0
    let bestPosition = -1
    let position = name.indexOf(part, start)
    while (position >= 0) {
      const end = position + part.length
      const atStart = position === start || name.charCodeAt(position - 1) === DASH
      const atEnd = end === name.length || name.charCodeAt(end) === DASH
      const quality = atStart
        ? atEnd ? 1 : 0.7
        : 0.3
      if (quality > best) {
        best = quality
        bestPosition = position
        if (best === 1)
          break
      }
      position = name.indexOf(part, position + 1)
    }
    if (bestPosition < 0) {
      // The match is fuzzy
      total += 0.1
      continue
    }
    total += best
    if (bestPosition === start)
      first = true
    let word = 0
    for (let i = start; i < bestPosition; i++) {
      if (name.charCodeAt(i) === DASH)
        word++
    }
    const bit = 1 << (word % 31)
    if (!(matched & bit)) {
      matched |= bit
      count++
    }
  }

  const extra = words - count
  return total / parts.length / (1 + extra * 0.5) * (first ? 1 : 0.95)
}

/** Keep every ID for drawing filters, but materialize details only on demand. */
export interface TextScores {
  ids: string[]
  scores: Float64Array
  matchAt: (index: number) => RankedIconMatch
}

function normalizeParts(term: RankTerm) {
  // Push in a loop: flatMap().filter() flips the array between holey and packed
  // as V8 tiers up, which deoptimizes scoreName and leaves it about 2x slower.
  const parts: string[] = []
  for (const part of term.parts) {
    for (const piece of part.split('-')) {
      if (piece)
        parts.push(piece)
    }
  }
  return parts
}

export function scoreText(term: RankTerm, ids: string[]): TextScores {
  const matchedTerms = normalizeParts(term)
  const scores = new Float64Array(ids.length)
  for (let i = 0; i < ids.length; i++) {
    scores[i] = matchedTerms.length
      ? term.weight * scoreName(ids[i], matchedTerms)
      : term.weight
  }

  return {
    ids,
    scores,
    matchAt: i => ({
      id: ids[i],
      score: scores[i],
      matchedTerms,
      predictedFrom: term.predictedFrom,
    }),
  }
}

/** Keep typed IDs first on ties, then predictions in first-seen order. */
export function mergePredictions(base: TextScores, predictions: [RankTerm, string[]][]): TextScores {
  const best = new Map<string, RankedIconMatch>()
  for (const [term, ids] of predictions) {
    const matchedTerms = normalizeParts(term)
    if (!matchedTerms.length)
      continue
    for (const id of ids) {
      const score = term.weight * scoreName(id, matchedTerms)
      const previous = best.get(id)
      if (!previous || score > previous.score) {
        best.set(id, {
          id,
          score,
          matchedTerms,
          predictedFrom: term.predictedFrom,
        })
      }
    }
  }
  if (!best.size)
    return base

  const winners = new Map<number, RankedIconMatch>()
  for (let i = 0; i < base.ids.length; i++) {
    const match = best.get(base.ids[i])
    if (!match)
      continue
    if (match.score > base.scores[i])
      winners.set(i, match)
    best.delete(match.id)
  }

  const ids = base.ids.concat(Array.from(best.keys()))
  const scores = new Float64Array(ids.length)
  scores.set(base.scores)
  for (const [i, match] of winners)
    scores[i] = match.score
  for (let i = base.ids.length; i < ids.length; i++)
    scores[i] = best.get(ids[i])!.score

  return {
    ids,
    scores,
    matchAt: i => i < base.ids.length
      ? winners.get(i) ?? base.matchAt(i)
      : best.get(ids[i])!,
  }
}

export function rankIconsDetailed(matches: [RankTerm, string[]][]): RankedIconMatch[] {
  if (!matches.length)
    return []
  const ranked = mergePredictions(scoreText(...matches[0]), matches.slice(1))
  return ranked.ids.map((_, i) => ranked.matchAt(i)).sort((a, b) => b.score - a.score)
}

/**
 * Build a scorer once per fzf extended-syntax query (e.g. `^mdi: arrow`, `'home`, `!outline`, `home | star`).
 * Strips syntax operators and ignores negated terms; pure prefix/negation filters score 1.
 */
export function compileExtendedQuery(query: string): (icon: string) => RankedIconMatch {
  const alternatives = query
    .toLowerCase()
    .split('|')
    .map(alt => alt.trim())
    .filter(Boolean)

  const terms: string[][] = []
  let hadFilterOnlyAlt = false

  for (const alt of alternatives) {
    const tokens = alt.split(/\s+/).filter(Boolean)
    const positiveParts: string[] = []
    let hasPrefixOrNegation = false

    for (const raw of tokens) {
      if (raw.startsWith('!')) {
        hasPrefixOrNegation = true
        continue
      }
      let cleaned = raw.replace(/^['^]+/, '').replace(/\$+$/, '')
      if (!cleaned)
        continue
      const colon = cleaned.indexOf(':')
      if (colon >= 0) {
        hasPrefixOrNegation = true
        cleaned = cleaned.slice(colon + 1)
      }
      if (!cleaned)
        continue
      for (const piece of cleaned.split('-')) {
        if (piece)
          positiveParts.push(piece)
      }
    }

    if (!positiveParts.length) {
      if (hasPrefixOrNegation)
        hadFilterOnlyAlt = true
      continue
    }

    terms.push(positiveParts)
  }

  if (!terms.length) {
    const score = !alternatives.length || hadFilterOnlyAlt
      ? 1
      : 0
    const matchedTerms: readonly string[] = []
    return id => ({ id, score, matchedTerms })
  }

  return (id) => {
    let matchedTerms = terms[0]
    let score = scoreName(id, matchedTerms)
    for (let i = 1; i < terms.length; i++) {
      const candidate = scoreName(id, terms[i])
      if (candidate > score) {
        score = candidate
        matchedTerms = terms[i]
      }
    }
    return { id, score, matchedTerms }
  }
}

/**
 * Sort the icons by their best score over the terms, highest first.
 * `matches` holds, for each term, the icons that the term found.
 * The first term is the typed text, it can find many icons, the others should find fewer.
 * An icon that has the same score as another keeps its order.
 */
export function rankIcons(matches: [RankTerm, string[]][]): string[] {
  return rankIconsDetailed(matches).map(m => m.id)
}
