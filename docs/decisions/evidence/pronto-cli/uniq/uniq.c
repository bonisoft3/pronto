// uniq -c in plain C: 1 MB chunks, a run of equal adjacent lines counted.
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#define CHUNK (1 << 20)
static char in[CHUNK], out[3 * CHUNK], prev[1 << 16], part[1 << 16];
static size_t prevLen, partLen, outLen; static long count;
static void flush(void) { fwrite(out, 1, outLen, stdout); outLen = 0; }
static void emit(void) { if (outLen > 2 * CHUNK) flush(); outLen += sprintf(out + outLen, "%7ld ", count); memcpy(out + outLen, prev, prevLen); outLen += prevLen; out[outLen++] = '\n'; }
static void line(const char *p, size_t n) {
  if (count && n == prevLen && memcmp(p, prev, n) == 0) { count++; return; }
  if (count) emit();
  memcpy(prev, p, n); prevLen = n; count = 1;
}
int main(void) {
  ssize_t r;
  while ((r = read(0, in, CHUNK)) > 0) {
    char *p = in, *end = in + r, *nl;
    while ((nl = memchr(p, '\n', end - p))) {
      if (partLen) { memcpy(part + partLen, p, nl - p); line(part, partLen + (nl - p)); partLen = 0; }
      else line(p, nl - p);
      p = nl + 1;
    }
    memcpy(part + partLen, p, end - p); partLen += end - p;
  }
  if (partLen) line(part, partLen);
  if (count) emit();
  flush(); return 0;
}
