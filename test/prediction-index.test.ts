import { expect, it } from 'vitest'
import { buildPredictionIndex } from '../src/utils/prediction-index'

it('matches includes in source order across blocks, repeated pairs and hash collisions', async () => {
  const ids = [
    'mdi:aaaa',
    'mdi:home',
    'mdi:!!',
    'mdi:aa',
    'mdi:home',
    'mdi:星星',
  ]
  ids.push(...Array.from({ length: 32768 }, (_, i) => `set:${i}`), 'mdi:home-outline')
  const find = await buildPredictionIndex(ids, new AbortController().signal)
  for (const pattern of [
    '',
    'a',
    'aa',
    'aaa',
    '!!',
    'home',
    'mdi:',
    'e-o',
    '星星',
    'absent',
    '327',
  ])
    expect(find!(pattern)).toEqual(ids.filter(id => id.includes(pattern)))
})

it('stops building between blocks when a query is superseded', async () => {
  const controller = new AbortController()
  const pending = buildPredictionIndex(Array.from({ length: 32769 }, (_, i) => `mdi:home-${i}`), controller.signal)
  controller.abort()
  await expect(pending).resolves.toBeUndefined()
})
