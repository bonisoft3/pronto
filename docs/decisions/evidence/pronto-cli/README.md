# Evidence for the pronto CLI record

Measured on 2026-11-27 on Apple Silicon, for
[[../../2026-11-27-pronto-cli|the pronto CLI record]].

## `uniq/`: one kernel four ways

`uniq -c` over a generated 1 GB file of sorted lines with runs of repeats, in
plain C, AssemblyScript compiled to an import-free Wasm module and then to C by
`wasm2c`, and QuickJS, against GNU `uniq`. Every output is compared with GNU's
byte for byte, and `uniq.wasm` must have no Import section.

    docker buildx build --load -t pronto-bench uniq
    docker run --rm -v "$PWD/uniq:/bench" pronto-bench ./run.sh

The file sits in the page cache and output goes to `/dev/null`, so this measures
compute, not storage.

## `sizes/`: stripped release binaries

Each is a minimal program with `opt-level = "z"`, LTO, one codegen unit,
`panic = "abort"` and `strip`, built with `cargo build --release` (rustc
1.99.1):

| crate | what it runs |
|---|---|
| `p_qjs` | rquickjs 0.15.0 evaluating a pure fold |
| `p_sqlite_qjs` | rusqlite (bundled SQLite) and rquickjs |
| `p_dbsp` | dbsp 0.391.0, a grouped sum with a retraction |
| `p_turso` | turso 0.8.4, a materialized view through an insert and a delete |
| `p_turso_qjs` | turso and rquickjs |
