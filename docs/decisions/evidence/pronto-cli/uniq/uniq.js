// uniq -c for QuickJS: the same chunked scan over a Uint8Array.
import * as std from 'std'
const CHUNK = 1 << 20
const buf = new Uint8Array(CHUNK), out = new Uint8Array(3 * CHUNK)
let prev = new Uint8Array(1 << 16), prevLen = 0, count = 0, outLen = 0
const part = new Uint8Array(1 << 16); let partLen = 0
const flush = () => { std.out.write(out.buffer, 0, outLen); outLen = 0 }
const emit = () => {
  if (outLen > 2 * CHUNK) flush()
  const s = String(count).padStart(7, ' ') + ' '
  for (let i = 0; i < s.length; i++) out[outLen++] = s.charCodeAt(i)
  out.set(prev.subarray(0, prevLen), outLen); outLen += prevLen; out[outLen++] = 10
}
const line = (src, at, n) => {
  if (count && n === prevLen) {
    let i = 0; while (i < n && src[at + i] === prev[i]) i++
    if (i === n) { count++; return }
  }
  if (count) emit()
  prev.set(src.subarray(at, at + n)); prevLen = n; count = 1
}
for (;;) {
  const r = std.in.read(buf.buffer, 0, CHUNK)
  if (r <= 0) break
  let p = 0
  for (;;) {
    let nl = p; while (nl < r && buf[nl] !== 10) nl++
    if (nl === r) break
    if (partLen) { part.set(buf.subarray(p, nl), partLen); line(part, 0, partLen + nl - p); partLen = 0 }
    else line(buf, p, nl - p)
    p = nl + 1
  }
  part.set(buf.subarray(p, r), partLen); partLen += r - p
}
if (partLen) line(part, 0, partLen)
if (count) emit()
flush(); std.out.flush()
