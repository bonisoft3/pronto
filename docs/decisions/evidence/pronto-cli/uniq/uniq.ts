// uniq -c as a pure module: no imports, every byte of state in its own memory.
// The host writes a chunk at input(), calls process(n), and drains take() bytes
// from output() after each call.
const IN: usize = 1 << 20
const OUT: usize = 2 << 20
const PREV: usize = 5 << 20
const PART: usize = (5 << 20) + (1 << 16)
let prevLen: usize = 0
let partLen: usize = 0
let outLen: usize = 0
let count: u64 = 0

export function input(): usize { return IN }
export function output(): usize { return OUT }
export function take(): usize { const n = outLen; outLen = 0; return n }

function emit(): void {
  let digits: usize = 0
  let t = count
  do { digits++; t /= 10 } while (t > 0)
  for (let i = digits; i < 7; i++) store<u8>(OUT + outLen++, 32)
  let pos = OUT + outLen + digits
  t = count
  do { pos--; store<u8>(pos, <u8>(48 + t % 10)); t /= 10 } while (t > 0)
  outLen += digits
  store<u8>(OUT + outLen++, 32)
  memory.copy(OUT + outLen, PREV, prevLen)
  outLen += prevLen
  store<u8>(OUT + outLen++, 10)
}

function line(p: usize, n: usize): void {
  if (count > 0 && n == prevLen && memory.compare(p, PREV, n) == 0) { count++; return }
  if (count > 0) emit()
  memory.copy(PREV, p, n)
  prevLen = n
  count = 1
}

export function process(n: usize): void {
  let p: usize = IN
  const end = IN + n
  while (true) {
    let nl = p
    while (nl < end && load<u8>(nl) != 10) nl++
    if (nl == end) break
    if (partLen > 0) {
      memory.copy(PART + partLen, p, nl - p)
      line(PART, partLen + (nl - p))
      partLen = 0
    } else line(p, nl - p)
    p = nl + 1
  }
  memory.copy(PART + partLen, p, end - p)
  partLen += end - p
}

export function finish(): void {
  if (partLen > 0) { line(PART, partLen); partLen = 0 }
  if (count > 0) emit()
}
