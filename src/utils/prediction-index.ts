// Local offsets fit in 16 bits. Yield between blocks so building the index
// for all collections doesn't monopolize the main thread.
const BLOCK_SIZE = 32768
const PAIR_COUNT = 64 * 64

// Hash pairs into a small table. The final includes() checks the full string,
// so collisions (including non-ASCII characters) only add candidates.
function pairKey(text: string, end: number) {
  return (text.charCodeAt(end - 1) & 63) * 64 + (text.charCodeAt(end) & 63)
}

function indexBlock(ids: readonly string[], base: number) {
  const end = Math.min(base + BLOCK_SIZE, ids.length)
  const offsets = new Uint32Array(PAIR_COUNT + 1)
  const seen = new Uint16Array(PAIR_COUNT)

  // Count each pair once per ID, then fill a contiguous list in source order.
  function visit(positions?: Uint16Array) {
    seen.fill(0)
    for (let i = base; i < end; i++) {
      const id = ids[i]
      const local = i - base
      for (let j = 1; j < id.length; j++) {
        const key = pairKey(id, j)
        if (seen[key] === local + 1)
          continue
        seen[key] = local + 1
        if (positions)
          positions[offsets[key]++] = local
        else
          offsets[key + 1]++
      }
    }
  }

  visit()
  for (let i = 1; i < offsets.length; i++)
    offsets[i] += offsets[i - 1]
  const positions = new Uint16Array(offsets[PAIR_COUNT])
  visit(positions)
  // The write cursors now point to the ends of the lists.
  offsets.copyWithin(1, 0, PAIR_COUNT)
  offsets[0] = 0
  return { base, offsets, positions }
}

export async function buildPredictionIndex(ids: readonly string[], signal: AbortSignal) {
  const blocks: ReturnType<typeof indexBlock>[] = []
  for (let base = 0; base < ids.length; base += BLOCK_SIZE) {
    if (base)
      await new Promise(resolve => setTimeout(resolve, 0))
    if (signal.aborted)
      return
    blocks.push(indexBlock(ids, base))
  }

  return (pattern: string) => {
    if (pattern.length < 2)
      return ids.filter(id => id.includes(pattern))

    const results: string[] = []
    for (const { base, offsets, positions } of blocks) {
      // Only inspect candidates for the least frequent pair in this block.
      let key = pairKey(pattern, 1)
      for (let j = 2; j < pattern.length; j++) {
        const next = pairKey(pattern, j)
        if (offsets[next + 1] - offsets[next] < offsets[key + 1] - offsets[key])
          key = next
      }
      for (let i = offsets[key]; i < offsets[key + 1]; i++) {
        const id = ids[base + positions[i]]
        if (id.includes(pattern))
          results.push(id)
      }
    }
    return results
  }
}
