// ~1 GB of sorted lines with runs of repeats, deterministic.
#include <stdio.h>
#include <stdint.h>
int main(void) {
  uint64_t s = 42, bytes = 0, key = 0;
  static char buf[1 << 20]; setvbuf(stdout, buf, _IOFBF, sizeof buf);
  while (bytes < 1000000000ull) {
    s = s * 6364136223846793005ull + 1442695040888963407ull;
    int run = 1 + (int)((s >> 33) % 20);
    for (int i = 0; i < run; i++) bytes += printf("user-%010llu event=login region=eu\n", (unsigned long long)key);
    key++;
  }
  return 0;
}
