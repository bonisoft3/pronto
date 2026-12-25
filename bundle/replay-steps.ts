import { isDeepStrictEqual } from 'node:util'

export async function replaySteps<S, R>(
  steps: readonly S[], apply: (step: S) => Promise<R>,
  expected?: readonly R[], through = steps.length,
): Promise<R[]> {
  if (!Number.isSafeInteger(through) || through < 0 || through > steps.length) throw new Error('invalid replay prefix')
  if (expected && expected.length !== steps.length) throw new Error('recording requires a receipt for every step')
  const receipts: R[] = []
  for (const [i, step] of steps.slice(0, through).entries()) {
    let receipt: R
    try {
      receipt = await apply(step)
    } catch (cause) {
      throw new Error(`replay failed at step ${i + 1}: ${JSON.stringify(step)}`, { cause })
    }
    if (expected && !isDeepStrictEqual(receipt, expected[i])) {
      throw new Error(`replay diverged at step ${i + 1}: ${JSON.stringify(step)}\nexpected ${JSON.stringify(expected[i])}\nobserved ${JSON.stringify(receipt)}`)
    }
    receipts.push(receipt)
  }
  return receipts
}
