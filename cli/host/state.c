// The program's state on SQLite: the entities DEFINE creates, the declared
// effects a machine's arrows run over the step's relations, and each
// duckstream's refresh, which reruns its query, answers the rows of its sink
// that moved and applies them. The host runs only statements the program
// declared: a rule writes the step's records (`context`), never a table.
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "sqlite3.h"
int sqlite3_regexp_init(sqlite3 *, char **, const sqlite3_api_routines *);

typedef struct {
  char *name, *sink, *key, *sql;
} Stream;

static sqlite3 *db;
static Stream *streams;
static size_t nstreams;
static char **declared;
static size_t ndeclared;
static char *failure;

// The step's relations, which a declared effect reads: `context`, the
// records its reductions wrote, and `event`, built from the event and the
// request it answered only when an effect reads it.
static char *context_columns;
static size_t context_rows;
static struct {
  uint8_t op, request;
  uint8_t *data, *asked;
  size_t len, asked_len;
  int built;
  size_t rows;
} step;

// Effects repeat a handful of statements thousands of times: each is
// prepared once, by its text.
typedef struct {
  char *sql;
  sqlite3_stmt *st;
} Prepared;
static Prepared *prepared;
static size_t nprepared;

// Failure messages live until the next call: the host prints one and dies.
static int fail(const char *what, const char *detail) {
  free(failure);
  size_t a = strlen(what), b = detail ? strlen(detail) : 0;
  failure = malloc(a + b + 3);
  if (!failure) abort();
  memcpy(failure, what, a);
  if (detail) {
    memcpy(failure + a, ": ", 2);
    memcpy(failure + a + 2, detail, b);
    failure[a + 2 + b] = 0;
  } else {
    failure[a] = 0;
  }
  return -1;
}

const char *ps_failure(void) { return failure; }

typedef struct {
  char *at;
  size_t len, cap;
} Buf;

static void grow(Buf *b, size_t n) {
  if (b->len + n <= b->cap) return;
  b->cap = (b->len + n) * 2 + 64;
  b->at = realloc(b->at, b->cap);
  if (!b->at) abort();
}
static void add(Buf *b, const void *data, size_t n) {
  grow(b, n);
  memcpy(b->at + b->len, data, n);
  b->len += n;
}
static void adds(Buf *b, const char *s) { add(b, s, strlen(s)); }
// A name as SQL quotes an identifier, its quotes doubled.
static void addname(Buf *b, const char *s, size_t n) {
  add(b, "\"", 1);
  for (size_t i = 0; i < n; i++) {
    if (s[i] == '"') add(b, "\"", 1);
    add(b, s + i, 1);
  }
  add(b, "\"", 1);
}
static char *text(Buf *b) {
  add(b, "", 1);
  return b->at;
}

static int exec(const char *sql) {
  char *err = 0;
  if (sqlite3_exec(db, sql, 0, 0, &err) != SQLITE_OK) {
    int r = fail(sql, err);
    sqlite3_free(err);
    return r;
  }
  return 0;
}

// The NUL-terminated part at *p, or null past the end.
static const char *part(const uint8_t *data, size_t len, size_t *p) {
  if (*p >= len) return 0;
  const char *s = (const char *)data + *p;
  const void *end = memchr(s, 0, len - *p);
  if (!end) return 0;
  *p += strlen(s) + 1;
  return s;
}

static char *dup(const char *s) {
  char *d = strdup(s);
  if (!d) abort();
  return d;
}

int ps_define(const uint8_t *data, size_t len) {
  if (db) return fail("the state is defined once", 0);
  if (sqlite3_open_v2(":memory:", &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, 0) != SQLITE_OK)
    return fail("opening the state", sqlite3_errmsg(db));
  if (exec("PRAGMA foreign_keys = ON")) return -1;
  // REGEXP, which a CHECK from a cel `matches()` calls.
  if (sqlite3_regexp_init(db, 0, 0) != SQLITE_OK) return fail("REGEXP", sqlite3_errmsg(db));
  // One transaction for the whole run: the state lives as long as the
  // process, no one else reads it and a failure dies, so a commit per
  // statement would buy nothing and cost most of each effect.
  if (exec("BEGIN")) return -1;
  size_t p = 0;
  const char *tag;
  while ((tag = part(data, len, &p))) {
    if (!strcmp(tag, "T")) {
      const char *ddl = part(data, len, &p);
      if (!ddl) return fail("a table without its statement", 0);
      if (exec(ddl)) return -1;
    } else if (!strcmp(tag, "S")) {
      const char *name = part(data, len, &p), *sink = part(data, len, &p), *key = part(data, len, &p),
                 *sql = part(data, len, &p);
      if (!sql) return fail("a stream without its name, sink, key and query", 0);
      streams = realloc(streams, (nstreams + 1) * sizeof *streams);
      if (!streams) abort();
      streams[nstreams++] = (Stream){dup(name), dup(sink), dup(key), dup(sql)};
    } else if (!strcmp(tag, "E")) {
      const char *sql = part(data, len, &p);
      if (!sql) return fail("an effect without its statement", 0);
      declared = realloc(declared, (ndeclared + 1) * sizeof *declared);
      if (!declared) abort();
      declared[ndeclared++] = dup(sql);
    } else {
      return fail("an unknown part of the state", tag);
    }
  }
  return 0;
}

static sqlite3_stmt *prepare(const char *sql) {
  for (size_t i = 0; i < nprepared; i++)
    if (!strcmp(prepared[i].sql, sql)) {
      sqlite3_reset(prepared[i].st);
      sqlite3_clear_bindings(prepared[i].st);
      return prepared[i].st;
    }
  sqlite3_stmt *st;
  if (sqlite3_prepare_v3(db, sql, -1, SQLITE_PREPARE_PERSISTENT, &st, 0) != SQLITE_OK) return 0;
  prepared = realloc(prepared, (nprepared + 1) * sizeof *prepared);
  if (!prepared) abort();
  prepared[nprepared++] = (Prepared){dup(sql), st};
  return st;
}

typedef struct {
  const char *name;
  size_t name_len;
  uint8_t tag;
  int64_t n;
  double real;
  const char *text;
  uint32_t text_len;
} Column;

// `[u16 n](column\0 value)*`, a value `[u8 0]` null, `[u8 1][i64]`,
// `[u8 2][u32 len][bytes]` or `[u8 3][f64]`, as the core's proto.rs writes them.
static int columns(const uint8_t *data, size_t len, size_t *p, Column **out, size_t *count) {
  if (*p + 2 > len) return fail("a record cut short", 0);
  uint16_t n;
  memcpy(&n, data + *p, 2);
  *p += 2;
  *out = calloc(n ? n : 1, sizeof **out);
  if (!*out) abort();
  *count = n;
  for (size_t i = 0; i < n; i++) {
    Column *c = &(*out)[i];
    c->name = part(data, len, p);
    if (!c->name || *p >= len) return fail("a record cut short", 0);
    c->name_len = strlen(c->name);
    c->tag = data[(*p)++];
    if (c->tag == 1) {
      if (*p + 8 > len) return fail("a record cut short", 0);
      memcpy(&c->n, data + *p, 8);
      *p += 8;
    } else if (c->tag == 2) {
      if (*p + 4 > len) return fail("a record cut short", 0);
      memcpy(&c->text_len, data + *p, 4);
      if (*p + 4 + c->text_len > len) return fail("a record cut short", 0);
      c->text = (const char *)data + *p + 4;
      *p += 4 + c->text_len;
    } else if (c->tag == 3) {
      if (*p + 8 > len) return fail("a record cut short", 0);
      memcpy(&c->real, data + *p, 8);
      *p += 8;
    } else if (c->tag != 0) {
      return fail("a record's value of no kind", 0);
    }
  }
  return 0;
}

static void bind(sqlite3_stmt *st, int at, const Column *c) {
  if (c->tag == 1) sqlite3_bind_int64(st, at, c->n);
  else if (c->tag == 2) sqlite3_bind_text(st, at, c->text, (int)c->text_len, SQLITE_STATIC);
  else if (c->tag == 3) sqlite3_bind_double(st, at, c->real);
  else sqlite3_bind_null(st, at);
}

static uint8_t *copy(const uint8_t *data, size_t len) {
  uint8_t *c = malloc(len ? len : 1);
  if (!c) abort();
  memcpy(c, data, len);
  return c;
}

// A new step: its event, the request that event answers, and no records yet.
int ps_step(uint8_t op, const uint8_t *data, size_t len, uint8_t request, const uint8_t *asked, size_t asked_len) {
  free(step.data);
  free(step.asked);
  step.op = op;
  step.request = request;
  step.data = copy(data, len);
  step.len = len;
  step.asked = copy(asked, asked_len);
  step.asked_len = asked_len;
  step.built = 0;
  if (context_rows) {
    context_rows = 0;
    return exec("DELETE FROM temp.pronto_context");
  }
  return 0;
}

// One record of `context`. Its table has the record's columns, made again
// when a record names others.
int ps_context(const uint8_t *data, size_t len) {
  if (!db) return fail("a record before the state is defined", 0);
  Column *cs = 0;
  size_t n = 0, p = 0;
  int r = -1;
  Buf names = {0}, b = {0};
  if (columns(data, len, &p, &cs, &n)) goto done;
  for (size_t i = 0; i < n; i++) {
    if (i) adds(&names, ", ");
    addname(&names, cs[i].name, cs[i].name_len);
  }
  text(&names);
  if (!context_columns || strcmp(context_columns, names.at)) {
    if (context_rows) { fail("a step's records name different columns", names.at); goto done; }
    adds(&b, "DROP TABLE IF EXISTS temp.pronto_context; CREATE TEMP TABLE pronto_context(");
    adds(&b, names.at);
    adds(&b, ")");
    if (exec(text(&b))) goto done;
    free(context_columns);
    context_columns = dup(names.at);
    b.len = 0;
  }
  adds(&b, "INSERT INTO temp.pronto_context(");
  adds(&b, names.at);
  adds(&b, ") VALUES(");
  for (size_t i = 0; i < n; i++) adds(&b, i ? ", ?" : "?");
  adds(&b, ")");
  const char *sql = text(&b);
  sqlite3_stmt *st = prepare(sql);
  if (!st) { fail(sql, sqlite3_errmsg(db)); goto done; }
  for (size_t i = 0; i < n; i++) bind(st, (int)i + 1, &cs[i]);
  if (sqlite3_step(st) != SQLITE_DONE) { fail(sql, sqlite3_errmsg(db)); sqlite3_reset(st); goto done; }
  sqlite3_reset(st);
  context_rows++;
  r = 0;
done:
  free(cs);
  free(names.at);
  free(b.at);
  return r;
}

enum { EV_ENTRIES = 3, LIST = 13, ENTRY_HEADER = 71 };

static uint64_t u64_at(const uint8_t *d) { uint64_t v; memcpy(&v, d, 8); return v; }
static uint32_t u32_at(const uint8_t *d) { uint32_t v; memcpy(&v, d, 4); return v; }

// `event`: a stat's or a listing's entries, each with its path (a listing's
// is the directory's joined with the name) and parent (the listed
// directory, none for a path stat'ed by itself); any other event, one row
// holding its payload as `data`.
static int build_event(void) {
  step.built = 1;
  step.rows = 0;
  if (step.op == EV_ENTRIES) {
    if (exec("DROP TABLE IF EXISTS temp.pronto_event; CREATE TEMP TABLE pronto_event(path, parent, name, kind, mode, uid, gid, nlink, ino, dev, size, atime, mtime, ctime)"))
      return -1;
    const char *sql = "INSERT INTO temp.pronto_event VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
    size_t dir_len = strnlen((const char *)step.asked, step.asked_len);
    for (size_t p = 0; p + ENTRY_HEADER <= step.len;) {
      const uint8_t *e = step.data + p;
      uint16_t nlen;
      memcpy(&nlen, e + 69, 2);
      if (p + ENTRY_HEADER + nlen > step.len) return fail("an entry cut short", 0);
      sqlite3_stmt *st = prepare(sql);
      if (!st) return fail(sql, sqlite3_errmsg(db));
      Buf path = {0};
      add(&path, step.asked, dir_len);
      if (step.request == LIST) {
        add(&path, "/", 1);
        add(&path, e + ENTRY_HEADER, nlen);
      }
      sqlite3_bind_text(st, 1, path.at, (int)path.len, SQLITE_TRANSIENT);
      if (step.request == LIST) sqlite3_bind_text(st, 2, (const char *)step.asked, (int)dir_len, SQLITE_STATIC);
      sqlite3_bind_text(st, 3, (const char *)e + ENTRY_HEADER, nlen, SQLITE_STATIC);
      sqlite3_bind_int64(st, 4, e[0]);
      sqlite3_bind_int64(st, 5, u32_at(e + 1));
      sqlite3_bind_int64(st, 6, u32_at(e + 5));
      sqlite3_bind_int64(st, 7, u32_at(e + 9));
      for (int f = 0; f < 7; f++) sqlite3_bind_int64(st, 8 + f, (int64_t)u64_at(e + 13 + 8 * f));
      int stepped = sqlite3_step(st);
      sqlite3_reset(st);
      free(path.at);
      if (stepped != SQLITE_DONE) return fail(sql, sqlite3_errmsg(db));
      step.rows++;
      p += ENTRY_HEADER + nlen;
    }
    return 0;
  }
  if (exec("DROP TABLE IF EXISTS temp.pronto_event; CREATE TEMP TABLE pronto_event(data)")) return -1;
  sqlite3_stmt *st = prepare("INSERT INTO temp.pronto_event VALUES(?)");
  if (!st) return fail("filling event", sqlite3_errmsg(db));
  sqlite3_bind_text(st, 1, (const char *)step.data, (int)step.len, SQLITE_STATIC);
  int stepped = sqlite3_step(st);
  sqlite3_reset(st);
  if (stepped != SQLITE_DONE) return fail("filling event", sqlite3_errmsg(db));
  step.rows = 1;
  return 0;
}

// A declared effect: the statement its arrow carries, which DEFINE must
// have declared. Over relations without rows it does nothing.
int ps_effect(const uint8_t *data, size_t len) {
  if (!db) return fail("an effect before the state is defined", 0);
  char *sql = malloc(len + 1);
  if (!sql) abort();
  memcpy(sql, data, len);
  sql[len] = 0;
  int r = -1, known = 0;
  for (size_t i = 0; i < ndeclared && !known; i++) known = !strcmp(declared[i], sql);
  if (!known) { fail("an effect the program does not declare", sql); goto done; }
  if (strstr(sql, "temp.pronto_context") && !context_rows) { r = 0; goto done; }
  if (strstr(sql, "temp.pronto_event")) {
    if (!step.built && build_event()) goto done;
    if (!step.rows) { r = 0; goto done; }
  }
  sqlite3_stmt *st = prepare(sql);
  if (!st) { fail(sql, sqlite3_errmsg(db)); goto done; }
  int stepped;
  while ((stepped = sqlite3_step(st)) == SQLITE_ROW) {}
  sqlite3_reset(st);
  if (stepped != SQLITE_DONE) { fail(sql, sqlite3_errmsg(db)); goto done; }
  r = 0;
done:
  free(sql);
  return r;
}

// The key's names, comma-separated as DEFINE carries them, each quoted.
static void keynames(Buf *b, const char *key, const char *prefix) {
  const char *s = key;
  while (*s) {
    const char *e = strchr(s, ',');
    size_t n = e ? (size_t)(e - s) : strlen(s);
    if (s != key) adds(b, ", ");
    if (prefix) adds(b, prefix);
    addname(b, s, n);
    s += n + (e ? 1 : 0);
  }
}

// Appends each row the query answers to `out` as DELTA carries one.
static int rows(const char *sql, uint8_t gone, Buf *out) {
  sqlite3_stmt *st;
  if (sqlite3_prepare_v2(db, sql, -1, &st, 0) != SQLITE_OK) return fail(sql, sqlite3_errmsg(db));
  int n = sqlite3_column_count(st), stepped;
  while ((stepped = sqlite3_step(st)) == SQLITE_ROW) {
    uint16_t cols = (uint16_t)n;
    add(out, &gone, 1);
    add(out, &cols, 2);
    for (int i = 0; i < n; i++) {
      int type = sqlite3_column_type(st, i);
      if (type == SQLITE_NULL) {
        add(out, "\0", 1);
      } else if (type == SQLITE_INTEGER) {
        int64_t v = sqlite3_column_int64(st, i);
        add(out, "\1", 1);
        add(out, &v, 8);
      } else if (type == SQLITE_TEXT) {
        const unsigned char *t = sqlite3_column_text(st, i);
        uint32_t tl = (uint32_t)sqlite3_column_bytes(st, i);
        add(out, "\2", 1);
        add(out, &tl, 4);
        add(out, t, tl);
      } else if (type == SQLITE_FLOAT) {
        double v = sqlite3_column_double(st, i);
        add(out, "\3", 1);
        add(out, &v, 8);
      } else {
        sqlite3_finalize(st);
        return fail("a stream answered a value the CLI tier carries no kind for", sql);
      }
    }
  }
  sqlite3_finalize(st);
  return stepped == SQLITE_DONE ? 0 : fail(sql, sqlite3_errmsg(db));
}

// The sink's columns other than its key, each as `n.c IS NOT s.c`, joined
// by OR: a row whose key stayed moved when any of them did.
static int moved(Buf *b, const Stream *s) {
  sqlite3_stmt *st;
  if (sqlite3_prepare_v2(db, "SELECT name FROM pragma_table_info(?) WHERE pk = 0", -1, &st, 0) != SQLITE_OK)
    return fail("reading a sink's columns", sqlite3_errmsg(db));
  sqlite3_bind_text(st, 1, s->sink, -1, SQLITE_STATIC);
  while (sqlite3_step(st) == SQLITE_ROW) {
    const char *c = (const char *)sqlite3_column_text(st, 0);
    adds(b, " OR n.");
    addname(b, c, strlen(c));
    adds(b, " IS NOT s.");
    addname(b, c, strlen(c));
  }
  sqlite3_finalize(st);
  return 0;
}

// The key's columns of two aliases, equal: `n.k = s.k AND …`.
static void keyjoin(Buf *b, const char *key) {
  const char *s = key;
  while (*s) {
    const char *e = strchr(s, ',');
    size_t n = e ? (size_t)(e - s) : strlen(s);
    if (s != key) adds(b, " AND ");
    adds(b, "n.");
    addname(b, s, n);
    adds(b, " = s.");
    addname(b, s, n);
    s += n + (e ? 1 : 0);
  }
}

// The key's columns, each `IS NULL`, joined by OR.
static void keynull(Buf *b, const char *key) {
  const char *s = key;
  while (*s) {
    const char *e = strchr(s, ',');
    size_t n = e ? (size_t)(e - s) : strlen(s);
    if (s != key) adds(b, " OR ");
    addname(b, s, n);
    adds(b, " IS NULL");
    s += n + (e ? 1 : 0);
  }
}

// Whether the query answers any row; -1 on failure.
static int any_row(const char *sql) {
  sqlite3_stmt *st;
  if (sqlite3_prepare_v2(db, sql, -1, &st, 0) != SQLITE_OK) return fail(sql, sqlite3_errmsg(db));
  int stepped = sqlite3_step(st);
  sqlite3_finalize(st);
  if (stepped == SQLITE_ROW) return 1;
  return stepped == SQLITE_DONE ? 0 : fail(sql, sqlite3_errmsg(db));
}

int ps_stream(const char *name, size_t name_len, uint8_t **out, size_t *out_len) {
  Stream *s = 0;
  for (size_t i = 0; i < nstreams; i++)
    if (strlen(streams[i].name) == name_len && !memcmp(streams[i].name, name, name_len)) s = &streams[i];
  if (!s) return fail("a refresh of no stream", 0);
  Buf b = {0}, delta = {0};
  int r = -1;
  // The result, in a table of the sink's columns, compared with the sink by
  // key through the sink's index: the rows whose key left, and the rows new
  // or changed, are kept apart, answered, and applied to the sink alone.
  adds(&b, "DROP TABLE IF EXISTS temp.pronto_next; CREATE TEMP TABLE pronto_next AS SELECT * FROM main.");
  addname(&b, s->sink, strlen(s->sink));
  // The scratch table holds no constraint of the sink's: its key is made
  // unique here, so a result that answers one key twice fails as it fills.
  adds(&b, " WHERE 0; CREATE UNIQUE INDEX temp.pronto_next_key ON pronto_next(");
  keynames(&b, s->key, 0);
  adds(&b, "); INSERT INTO temp.pronto_next ");
  adds(&b, s->sql);
  if (exec(text(&b))) goto done;
  b.len = 0;
  // And a row without its key could only be stored under a key it lacks.
  adds(&b, "SELECT 1 FROM temp.pronto_next WHERE ");
  keynull(&b, s->key);
  adds(&b, " LIMIT 1");
  int unkeyed = any_row(text(&b));
  if (unkeyed < 0) goto done;
  if (unkeyed) { fail("a stream answered a row without its key", s->name); goto done; }
  b.len = 0;
  adds(&b, "DROP TABLE IF EXISTS temp.pronto_gone; CREATE TEMP TABLE pronto_gone AS SELECT * FROM main.");
  addname(&b, s->sink, strlen(s->sink));
  adds(&b, " WHERE (");
  keynames(&b, s->key, 0);
  adds(&b, ") NOT IN (SELECT ");
  keynames(&b, s->key, 0);
  adds(&b, " FROM temp.pronto_next); DROP TABLE IF EXISTS temp.pronto_moved; CREATE TEMP TABLE pronto_moved AS SELECT n.* FROM temp.pronto_next n LEFT JOIN main.");
  addname(&b, s->sink, strlen(s->sink));
  adds(&b, " s ON ");
  keyjoin(&b, s->key);
  adds(&b, " WHERE s.");
  {
    const char *e = strchr(s->key, ',');
    addname(&b, s->key, e ? (size_t)(e - s->key) : strlen(s->key));
  }
  adds(&b, " IS NULL");
  if (moved(&b, s)) goto done;
  if (exec(text(&b))) goto done;
  b.len = 0;
  adds(&b, "SELECT * FROM temp.pronto_gone ORDER BY ");
  keynames(&b, s->key, 0);
  if (rows(text(&b), 1, &delta)) goto done;
  b.len = 0;
  adds(&b, "SELECT * FROM temp.pronto_moved ORDER BY ");
  keynames(&b, s->key, 0);
  if (rows(text(&b), 0, &delta)) goto done;
  b.len = 0;
  adds(&b, "DELETE FROM main.");
  addname(&b, s->sink, strlen(s->sink));
  adds(&b, " WHERE (");
  keynames(&b, s->key, 0);
  adds(&b, ") IN (SELECT ");
  keynames(&b, s->key, 0);
  adds(&b, " FROM temp.pronto_gone); INSERT OR REPLACE INTO main.");
  addname(&b, s->sink, strlen(s->sink));
  adds(&b, " SELECT * FROM temp.pronto_moved; DROP TABLE temp.pronto_next; DROP TABLE temp.pronto_gone; DROP TABLE temp.pronto_moved");
  if (exec(text(&b))) goto done;
  *out = (uint8_t *)delta.at;
  *out_len = delta.len;
  delta.at = 0;
  r = 0;
done:
  free(b.at);
  free(delta.at);
  return r;
}
