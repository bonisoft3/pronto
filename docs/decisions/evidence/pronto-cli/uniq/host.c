// The only effects: read stdin into the module's memory, write what it returns.
#include <stdio.h>
#include <unistd.h>
#include "uniq_wasm.h"
#define CHUNK (1 << 20)
int main(void) {
  wasm_rt_init();
  w2c_uniq m;
  wasm2c_uniq_instantiate(&m);
  wasm_rt_memory_t *mem = w2c_uniq_memory(&m);
  u32 in = w2c_uniq_input(&m), out = w2c_uniq_output(&m);
  ssize_t r;
  while ((r = read(0, mem->data + in, CHUNK)) > 0) {
    w2c_uniq_process(&m, (u32)r);
    fwrite(mem->data + out, 1, w2c_uniq_take(&m), stdout);
  }
  w2c_uniq_finish(&m);
  fwrite(mem->data + out, 1, w2c_uniq_take(&m), stdout);
  wasm2c_uniq_free(&m);
  wasm_rt_free();
  return 0;
}
