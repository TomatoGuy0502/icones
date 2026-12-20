import type { Stroke } from 'sketch-svg-match'
import { createIndex, match } from 'sketch-svg-match'
import { describe, expect, it, vi } from 'vitest'
import { compileExtendedQuery, mergePredictions, rankIconsDetailed, scoreText } from '../src/utils/rank'
import {
  buildRichTooltipPayload,
  combineSearchAndSketchScores,
  extractHighlightTerms,
  formatScoreBreakdown,
  formatScorePercent,
  getSearchGroupId,
  groupScoredMatches,
  groupTextMatches,
  parseRichTooltipPayload,
  SEARCH_GROUPS,
  splitHighlightSegments,
} from '../src/utils/search-groups'
import { matchSketchByGroups } from '../src/utils/sketch-groups'

describe('search groups & limits', () => {
  it('partitions matches into >95%, >90%, >75%, >50%, >30% and hides <30%', () => {
    const entries: [string, { score: number, textScore: number }][] = [
      [
        'exact',
        { score: 1.0, textScore: 1.0 },
      ],
      [
        'near-exact',
        { score: 0.91, textScore: 0.91 },
      ],
      [
        'strong',
        { score: 0.82, textScore: 0.82 },
      ],
      [
        'good',
        { score: 0.65, textScore: 0.65 },
      ],
      [
        'partial',
        { score: 0.38, textScore: 0.38 },
      ],
      [
        'borderline',
        { score: 0.30, textScore: 0.30 },
      ],
      [
        'too-low-1',
        { score: 0.29, textScore: 0.29 },
      ],
      [
        'too-low-2',
        { score: 0.08, textScore: 0.08 },
      ],
    ]

    const result = groupScoredMatches(entries)
    expect(result.groups.map(g => g.id)).toEqual([
      '95',
      '90',
      '75',
      '50',
      '30',
    ])
    expect(result.groups.map(g => g.label)).toEqual([
      '>95%',
      '>90%',
      '>75%',
      '>50%',
      '>30%',
    ])
    expect(result.groups[0].icons).toEqual(['exact'])
    expect(result.groups[1].icons).toEqual(['near-exact'])
    expect(result.groups[2].icons).toEqual(['strong'])
    expect(result.groups[3].icons).toEqual(['good'])
    expect(result.groups[4].icons).toEqual(['partial', 'borderline'])
    expect(result.icons).not.toContain('too-low-1')
    expect(result.icons).not.toContain('too-low-2')
    expect(result.scores.has('too-low-1')).toBe(false)
    expect(result.totalMatched).toBe(6)
  })

  it('keeps >95% unlimited while enforcing per-group limits on >90% and lower tiers', () => {
    const entries: [string, { score: number }][] = []
    for (let i = 0; i < 220; i++) {
      entries.push([
        `exact-${i}`,
        { score: 0.99 - i * 0.0001 },
      ])
    }
    for (let i = 0; i < 200; i++) {
      entries.push([
        `top-${i}`,
        { score: 0.94 - i * 0.0001 },
      ])
    }
    for (let i = 0; i < 180; i++) {
      entries.push([
        `hi-${i}`,
        { score: 0.88 - i * 0.0005 },
      ])
    }
    for (let i = 0; i < 120; i++) {
      entries.push([
        `mid-${i}`,
        { score: 0.70 - i * 0.001 },
      ])
    }
    for (let i = 0; i < 90; i++) {
      entries.push([
        `low-${i}`,
        { score: 0.45 - i * 0.001 },
      ])
    }
    for (let i = 0; i < 50; i++) {
      entries.push([
        `drop-${i}`,
        { score: 0.25 - i * 0.002 },
      ])
    }

    const result = groupScoredMatches(entries)
    const byId = Object.fromEntries(result.groups.map(g => [g.id, g]))

    // >95% has unlimited items
    expect(byId['95'].icons.length).toBe(220)
    expect(byId['95'].total).toBe(220)

    // >90% and lower tiers respect their configured limits while preserving total match counts
    const limit90 = SEARCH_GROUPS.find(g => g.id === '90')!.limit
    const limit75 = SEARCH_GROUPS.find(g => g.id === '75')!.limit
    const limit50 = SEARCH_GROUPS.find(g => g.id === '50')!.limit
    const limit30 = SEARCH_GROUPS.find(g => g.id === '30')!.limit

    expect(byId['90'].icons.length).toBe(limit90)
    expect(byId['90'].total).toBe(200)
    expect(byId['75'].icons.length).toBe(limit75)
    expect(byId['75'].total).toBe(180)
    expect(byId['50'].icons.length).toBe(limit50)
    expect(byId['50'].total).toBe(120)
    expect(byId['30'].icons.length).toBe(limit30)
    expect(byId['30'].total).toBe(90)

    // <30% has limit 0
    expect(result.icons.some(id => id.startsWith('drop-'))).toBe(false)
  })

  it('omits empty groups and handles boundary scores cleanly', () => {
    expect(getSearchGroupId(1)).toBe('95')
    expect(getSearchGroupId(0.95)).toBe('95')
    expect(getSearchGroupId(0.949)).toBe('90')
    expect(getSearchGroupId(0.9)).toBe('90')
    expect(getSearchGroupId(0.899)).toBe('75')
    expect(getSearchGroupId(0.75)).toBe('75')
    expect(getSearchGroupId(0.749)).toBe('50')
    expect(getSearchGroupId(0.5)).toBe('50')
    expect(getSearchGroupId(0.499)).toBe('30')
    expect(getSearchGroupId(0.3)).toBe('30')
    expect(getSearchGroupId(0.299)).toBeNull()

    const result = groupScoredMatches([
      [
        'only-mid',
        { score: 0.6 },
      ],
    ])
    expect(result.groups.map(g => g.id)).toEqual(['50'])
  })

  it('combines text and drawing scores cleanly', () => {
    expect(combineSearchAndSketchScores(1, 1)).toBe(1)
    expect(combineSearchAndSketchScores(0.6, 0.9)).toBeCloseTo(0.75)
    expect(combineSearchAndSketchScores(0.2, 0.2)).toBeCloseTo(0.2)
  })
})

describe('detailed ranking & extended syntax scoring', () => {
  it('preserves scores, matched terms, and predicted word metadata', () => {
    const detailed = rankIconsDetailed([
      [
        {
          parts: ['home'],
          weight: 1,
        },
        ['home', 'home-outline'],
      ],
      [
        {
          parts: ['house'],
          weight: 0.9,
          predictedFrom: { from: 'home', word: 'house', kind: 'related' },
        },
        ['house'],
      ],
    ])

    expect(detailed[0]).toMatchObject({
      id: 'home',
      score: 1,
      matchedTerms: ['home'],
    })
    expect(detailed[1]).toMatchObject({
      id: 'house',
      score: 0.9,
      matchedTerms: ['house'],
      predictedFrom: { from: 'home', word: 'house', kind: 'related' },
    })
    expect(detailed[2].id).toBe('home-outline')
    expect(detailed[2].score).toBeCloseTo(2 / 3)
  })

  it('scores fzf extended syntax queries without dropping valid filter matches', () => {
    expect(compileExtendedQuery('^mdi:')('mdi:home').score).toBe(1)
    expect(compileExtendedQuery('^mdi: arrow')('mdi:arrow-right').score).toBeGreaterThan(0.6)
    expect(compileExtendedQuery('!outline')('home').score).toBe(1)
    expect(compileExtendedQuery('\'home !outline')('home')).toEqual({
      id: 'home',
      score: 1,
      matchedTerms: ['home'],
    })
  })

  it('selects the best alternative independently for each icon', () => {
    const score = compileExtendedQuery('HOME | star | !outline')
    expect(['star', 'home', 'star'].map(score)).toEqual([
      {
        id: 'star',
        score: 1,
        matchedTerms: ['star'],
      },
      {
        id: 'home',
        score: 1,
        matchedTerms: ['home'],
      },
      {
        id: 'star',
        score: 1,
        matchedTerms: ['star'],
      },
    ])
  })
})

describe('highlight segmentation & rich tooltip payloads', () => {
  it('splits multi-word case-insensitive matches into clean segments', () => {
    const terms = extractHighlightTerms('Arrow Left')
    expect(terms).toEqual(['arrow', 'left'])

    expect(splitHighlightSegments('mdi:arrow-left-bold', terms)).toEqual([
      { text: 'mdi:', match: false },
      { text: 'arrow', match: true },
      { text: '-', match: false },
      { text: 'left', match: true },
      { text: '-bold', match: false },
    ])
  })

  it('formats percentages, breakdowns, and round-trips rich tooltip payloads', () => {
    expect(formatScorePercent(1)).toBe('100%')
    expect(formatScorePercent(0.9999)).toBe('100%')
    expect(formatScorePercent(0.942)).toBe('94.2%')
    expect(formatScorePercent(0.9)).toBe('90%')

    const breakdown = formatScoreBreakdown({
      score: 0.82,
      textScore: 0.67,
      sketchScore: 0.97,
    })
    expect(breakdown).toBe('Text 67% · Draw 97%')

    const payload = buildRichTooltipPayload('house-heart', 'home', {
      score: 0.6,
      textScore: 0.6,
      matchedTerms: ['house'],
      predictedFrom: { from: 'home', word: 'house', kind: 'related' },
    })
    expect(payload).not.toBeNull()
    const parsed = parseRichTooltipPayload(JSON.stringify(payload))
    expect(parsed).toMatchObject({
      name: 'house-heart',
      score: 0.6,
      textScore: 0.6,
      predictedWord: 'house',
    })
    expect(parsed?.terms).toContain('house')
  })
})

describe('matchSketchByGroups', () => {
  function poly(pts: [number, number][]): Stroke {
    return {
      points: pts.map(([x, y]) => ({ x, y })),
    }
  }

  it('matches sketch-svg-match scores accurately and keeps >95% unlimited while capping >90%', () => {
    const plusBody = '<path fill="none" stroke="currentColor" stroke-width="2" d="M12 5v14M5 12h14"/>'
    const icons = Array.from({ length: 180 }, (_, i) => ({
      id: `plus-${i}`,
      body: plusBody,
      width: 24,
      height: 24,
    }))
    icons.push({
      id: 'square',
      body: '<rect x="3" y="3" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"/>',
      width: 24,
      height: 24,
    })

    const strokes: Stroke[] = [
      poly([
        [50, 12],
        [50, 88],
      ]),
      poly([
        [12, 50],
        [88, 50],
      ]),
    ]

    const hybridIdx = createIndex(icons, { algorithm: 'hybrid' })
    const hybridGrouped = matchSketchByGroups(hybridIdx, strokes)
    const hybridDirect = match(hybridIdx, strokes, { limit: 10 })

    // All 180 identical plus icons score >95% on hybrid and are returned (unlimited)
    expect(hybridGrouped.groupTotals?.['95']).toBe(180)
    expect(hybridGrouped.matches.filter(m => m.score >= 0.95).length).toBe(180)
    expect(hybridGrouped.matches[0].score).toBeCloseTo(hybridDirect[0].score, 5)

    const dhashIdx = createIndex(icons, { algorithm: 'dhash' })
    const dhashGrouped = matchSketchByGroups(dhashIdx, strokes)
    const dhashDirect = match(dhashIdx, strokes, { limit: 10 })

    // All 180 identical plus icons score in >90% on dhash and are capped to 150
    expect(dhashDirect[0].score).toBeGreaterThanOrEqual(0.9)
    expect(dhashDirect[0].score).toBeLessThan(0.95)
    expect(dhashGrouped.groupTotals?.['90']).toBe(180)
    expect(dhashGrouped.matches.filter(m => m.score >= 0.9 && m.score < 0.95).length).toBe(150)
    expect(dhashGrouped.matches[0].score).toBeCloseTo(dhashDirect[0].score, 5)
  })

  it('supports filterIds with includeBelowMinScore for combined text + drawing scoring', () => {
    const idx = createIndex([
      {
        id: 'plus',
        body: '<path fill="none" stroke="currentColor" stroke-width="2" d="M12 5v14M5 12h14"/>',
        width: 24,
        height: 24,
      },
      {
        id: 'circle',
        body: '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/>',
        width: 24,
        height: 24,
      },
      {
        id: 'square',
        body: '<rect x="4" y="4" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"/>',
        width: 24,
        height: 24,
      },
    ], { algorithm: 'hybrid' })

    const strokes: Stroke[] = [
      poly([
        [50, 12],
        [50, 88],
      ]),
      poly([
        [12, 50],
        [88, 50],
      ]),
    ]

    const result = matchSketchByGroups(idx, strokes, {
      filterIds: new Set(['circle', 'square']),
      includeBelowMinScore: true,
    })
    expect(result.matches.map(m => m.id).sort()).toEqual(['circle', 'square'])
  })
})

describe('bounded text ranking', () => {
  it('keeps stable ties, totals and the unlimited tier while allocating only visible details', () => {
    const ids = Array.from({ length: 600 }, (_, i) => String(i))
    const scores = Float64Array.from(ids, (_, i) => i < 400
      ? 0.3
      : i < 411
        ? 0.45
        : 0.95)
    const matchAt = vi.fn((i: number) => ({
      id: ids[i],
      score: scores[i],
      matchedTerms: ['a'],
    }))
    const result = groupTextMatches({ ids, scores, matchAt })
    expect(result.totalMatched).toBe(600)
    expect(result.groups.map(g => g.total)).toEqual([189, 411])
    expect(result.icons).toEqual([
      ...ids.slice(411),
      ...ids.slice(400, 411),
      ...ids.slice(0, 19),
    ])
    expect(matchAt).toHaveBeenCalledTimes(result.icons.length)
  })

  it('matches full sorting at every cutoff, including late higher scores and ties', () => {
    const ids = Array.from({ length: 4000 }, (_, i) => String(i))
    const scores = Float64Array.from(ids, (_, i) => ((i * 73) % 101) / 100)
    const matchAt = (i: number) => ({
      id: ids[i],
      score: scores[i],
      matchedTerms: ['test'],
    })
    const full = groupScoredMatches(ids.map((id, i) => [
      id,
      {
        score: scores[i],
        textScore: scores[i],
        matchedTerms: ['test'],
        predictedFrom: undefined,
      },
    ]))
    expect(groupTextMatches({ ids, scores, matchAt })).toEqual(full)
  })

  it('promotes a prediction without changing the base scores, source order or tied winners', () => {
    const base = scoreText({
      parts: ['a'],
      weight: 1,
    }, ['star', 'a', 'a-b'])
    const original = base.scores.slice()
    const predictedFrom = { from: 'a', word: 'star', kind: 'related' as const }
    const merged = mergePredictions(base, [
      [
        {
          parts: ['star'],
          weight: 0.8,
          predictedFrom,
        },
        ['star', 'star-fill'],
      ],
      [
        {
          parts: ['a'],
          weight: 1,
          predictedFrom,
        },
        ['a'],
      ],
      [
        {
          parts: ['star'],
          weight: 0.7,
        },
        ['star', 'star-fill'],
      ],
    ])
    expect(base.scores).toEqual(original)
    expect(groupTextMatches(merged).icons).toEqual(['a', 'star', 'a-b', 'star-fill'])
    expect(merged.matchAt(0).predictedFrom).toEqual(predictedFrom)
    expect(merged.matchAt(1).predictedFrom).toBeUndefined()
    expect(merged.matchAt(3).matchedTerms).toEqual(['star'])
  })
})
