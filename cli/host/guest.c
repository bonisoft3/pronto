#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "guest.h"

static int wasm_rt_ready = 0;

typedef struct {
  w2c_pronto__guest mod;
} pronto_guest_t;

static wasm_rt_memory_t *guest_mem(pronto_guest_t *g) {
  return w2c_pronto__guest_memory(&g->mod);
}

void *pronto_guest_new(const uint8_t *name, size_t len) {
  if (!wasm_rt_ready) {
    wasm_rt_init();
    wasm_rt_ready = 1;
  }
  pronto_guest_t *g = (pronto_guest_t *)calloc(1, sizeof(pronto_guest_t));
  if (!g) return NULL;
  wasm2c_pronto__guest_instantiate(&g->mod);

  uint32_t ptr = w2c_pronto__guest_guest_in_buf(&g->mod, (uint32_t)len);
  wasm_rt_memory_t *mem = guest_mem(g);
  if ((uint64_t)ptr + len > mem->size) {
    wasm2c_pronto__guest_free(&g->mod);
    free(g);
    return NULL;
  }
  if (len > 0) memcpy(mem->data + ptr, name, len);

  uint32_t ok = w2c_pronto__guest_guest_init(&g->mod, (uint32_t)len);
  if (!ok) {
    wasm2c_pronto__guest_free(&g->mod);
    free(g);
    return NULL;
  }
  return g;
}

size_t pronto_guest_step(void *handle, uint8_t op, const uint8_t *data, size_t len, const uint8_t **rows_out) {
  pronto_guest_t *g = (pronto_guest_t *)handle;
  uint32_t in_ptr = w2c_pronto__guest_guest_in_buf(&g->mod, (uint32_t)len);
  wasm_rt_memory_t *mem = guest_mem(g);
  if ((uint64_t)in_ptr + len > mem->size) abort();
  if (len > 0) memcpy(mem->data + in_ptr, data, len);

  uint32_t out_len = w2c_pronto__guest_guest_step(&g->mod, (uint32_t)op, (uint32_t)len);
  mem = guest_mem(g);
  uint32_t out_ptr = w2c_pronto__guest_guest_out_ptr(&g->mod);
  if ((uint64_t)out_ptr + out_len > mem->size) abort();

  *rows_out = out_len ? (mem->data + out_ptr) : NULL;
  return (size_t)out_len;
}

void pronto_guest_free(void *handle) {
  if (!handle) return;
  pronto_guest_t *g = (pronto_guest_t *)handle;
  wasm2c_pronto__guest_free(&g->mod);
  free(g);
}
