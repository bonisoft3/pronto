// Minimal PostgreSQL v3 parameterized client for Deno (plain TCP and TLS,
// Cleartext and SCRAM-SHA-256 auth). Zero external dependencies so deno bundle
// keeps consent.mjs self-contained.

export type QueryResult = {
  columns: string[];
  rows: Record<string, string | null>[];
};

export type PgClient = {
  exec: (sql: string) => Promise<void>;
  query: (sql: string, params?: readonly (string | number | boolean | null)[]) => Promise<QueryResult>;
  withLock: <T>(lockKey: string, fn: () => Promise<T>) => Promise<T>;
};

const enc = new TextEncoder();
const dec = new TextDecoder();

function u16(v: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v);
  return b;
}

function i32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, v);
  return b;
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const len = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function cstr(s: string): Uint8Array {
  return concat(enc.encode(s), new Uint8Array([0]));
}

function packet(tag: string | null, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const len = i32(payload.byteLength + 4);
  return tag === null ? concat(len, payload) : concat(new Uint8Array([tag.charCodeAt(0)]), len, payload);
}

function b64Decode(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64Encode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function hmacSha256(key: Uint8Array<ArrayBuffer>, msg: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new Uint8Array(msg)));
}

async function sha256(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

async function pbkdf2Sha256(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array<ArrayBuffer>> {
  const base = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, 256));
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

class WireReader {
  private buf = new Uint8Array(0);
  constructor(private readonly conn: Deno.Conn) {}

  async readExact(n: number): Promise<Uint8Array> {
    while (this.buf.byteLength < n) {
      const chunk = new Uint8Array(16384);
      const read = await this.conn.read(chunk);
      if (read === null) throw new Error("PostgreSQL connection closed unexpectedly");
      this.buf = concat(this.buf, chunk.subarray(0, read));
    }
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }

  async nextMessage(): Promise<{ tag: string; payload: Uint8Array }> {
    const head = await this.readExact(5);
    const tag = String.fromCharCode(head[0]);
    const len = new DataView(head.buffer, head.byteOffset).getInt32(1);
    if (len < 4) throw new Error(`Invalid PostgreSQL packet length: ${len}`);
    const payload = await this.readExact(len - 4);
    return { tag, payload };
  }
}

function parseErrorPayload(payload: Uint8Array): Error {
  const fields: Record<string, string> = {};
  let i = 0;
  while (i < payload.length && payload[i] !== 0) {
    const code = String.fromCharCode(payload[i++]);
    const end = payload.indexOf(0, i);
    if (end === -1) break;
    fields[code] = dec.decode(payload.subarray(i, end));
    i = end + 1;
  }
  const msg = fields.M ?? "PostgreSQL query failed";
  return new Error(fields.C ? `${msg} (SQLSTATE ${fields.C})` : msg);
}

async function writeAll(conn: Deno.Conn, data: Uint8Array): Promise<void> {
  let off = 0;
  while (off < data.byteLength) off += await conn.write(data.subarray(off));
}

function parseDsn(rawUrl: string) {
  const u = new URL(rawUrl);
  const user = decodeURIComponent(u.username || "postgres");
  const password = decodeURIComponent(u.password || "");
  const hostname = u.hostname || "127.0.0.1";
  const port = Number(u.port || "5432");
  const database = decodeURIComponent(u.pathname.replace(/^\//, "")) || user;
  const sslmode = (u.searchParams.get("sslmode") ?? "").toLowerCase();
  return { user, password, hostname, port, database, useTls: sslmode === "require" || sslmode === "verify-ca" || sslmode === "verify-full" };
}

async function openAuthed(dsn: ReturnType<typeof parseDsn>): Promise<{ conn: Deno.Conn; reader: WireReader }> {
  const tcp = await Deno.connect({ hostname: dsn.hostname, port: dsn.port });
  let conn: Deno.Conn = tcp;
  try {
    if (dsn.useTls) {
      await writeAll(tcp, concat(i32(8), i32(80877103)));
      const reply = new Uint8Array(1);
      const n = await tcp.read(reply);
      if (n !== 1 || reply[0] !== 83) throw new Error("PostgreSQL server declined TLS upgrade");
      conn = await Deno.startTls(tcp, { hostname: dsn.hostname });
    }
    const reader = new WireReader(conn);
    await writeAll(
      conn,
      packet(
        null,
        concat(
          i32(196608),
          cstr("user"),
          cstr(dsn.user),
          cstr("database"),
          cstr(dsn.database),
          cstr("client_encoding"),
          cstr("UTF8"),
          new Uint8Array([0]),
        ),
      ),
    );

    let scramServerSig: Uint8Array<ArrayBuffer> | null = null;
    let sentNonce = "";
    let clientFirstBare = "";
    while (true) {
      const { tag, payload } = await reader.nextMessage();
      if (tag === "E") throw parseErrorPayload(payload);
      if (tag === "Z") return { conn, reader };
      if (tag !== "R") continue;
      const view = new DataView(payload.buffer, payload.byteOffset);
      const code = view.getInt32(0);
      if (code === 0) continue;
      if (code === 3) {
        await writeAll(conn, packet("p", cstr(dsn.password)));
        continue;
      }
      if (code === 10) {
        const mechs = dec.decode(payload.subarray(4)).split("\0").filter(Boolean);
        if (!mechs.includes("SCRAM-SHA-256")) {
          throw new Error(`Unsupported PostgreSQL SASL mechanisms: ${mechs.join(", ")}`);
        }
        const nonceBytes = new Uint8Array(18);
        crypto.getRandomValues(nonceBytes);
        sentNonce = b64Encode(nonceBytes).replace(/=/g, "");
        clientFirstBare = `n=,r=${sentNonce}`;
        const clientFirst = `n,,${clientFirstBare}`;
        const msgBytes = enc.encode(clientFirst);
        await writeAll(conn, packet("p", concat(cstr("SCRAM-SHA-256"), i32(msgBytes.byteLength), msgBytes)));
        continue;
      }
      if (code === 11) {
        const serverFirst = dec.decode(payload.subarray(4));
        const attrs = Object.fromEntries(serverFirst.split(",").map((kv) => [kv[0], kv.slice(2)]));
        const r = attrs.r;
        const s = attrs.s;
        const iter = Number(attrs.i);
        if (!r || !sentNonce || !r.startsWith(sentNonce) || !s || !Number.isFinite(iter) || iter < 1) {
          throw new Error("Invalid SCRAM-SHA-256 server-first-message");
        }
        const salted = await pbkdf2Sha256(dsn.password, b64Decode(s), iter);
        const clientKey = await hmacSha256(salted, enc.encode("Client Key"));
        const storedKey = await sha256(clientKey);
        const serverKey = await hmacSha256(salted, enc.encode("Server Key"));
        const clientFinalWithoutProof = `c=biws,r=${r}`;
        const authMessage = enc.encode(`${clientFirstBare},${serverFirst},${clientFinalWithoutProof}`);
        const clientSig = await hmacSha256(storedKey, authMessage);
        const proof = new Uint8Array(clientKey.length);
        for (let i = 0; i < proof.length; i++) proof[i] = clientKey[i] ^ clientSig[i];
        scramServerSig = await hmacSha256(serverKey, authMessage);
        await writeAll(conn, packet("p", enc.encode(`${clientFinalWithoutProof},p=${b64Encode(proof)}`)));
        continue;
      }
      if (code === 12) {
        const serverFinal = dec.decode(payload.subarray(4));
        const v = serverFinal.startsWith("v=") ? b64Decode(serverFinal.slice(2)) : null;
        if (!v || !scramServerSig || !constantTimeEqual(v, scramServerSig)) {
          throw new Error("SCRAM-SHA-256 server signature verification failed");
        }
        continue;
      }
      throw new Error(`Unsupported PostgreSQL authentication method: ${code}`);
    }
  } catch (err) {
    try { conn.close(); } catch { /* ignore close after failed handshake */ }
    throw err;
  }
}

function readResultRows(columns: string[], payload: Uint8Array): Record<string, string | null> {
  const view = new DataView(payload.buffer, payload.byteOffset);
  const count = view.getInt16(0);
  let off = 2;
  const row: Record<string, string | null> = {};
  for (let i = 0; i < count; i++) {
    const len = view.getInt32(off);
    off += 4;
    if (len === -1) {
      row[columns[i]] = null;
    } else {
      row[columns[i]] = dec.decode(payload.subarray(off, off + len));
      off += len;
    }
  }
  return row;
}

function readColumns(payload: Uint8Array): string[] {
  const view = new DataView(payload.buffer, payload.byteOffset);
  const count = view.getInt16(0);
  let off = 2;
  const columns: string[] = [];
  for (let i = 0; i < count; i++) {
    const end = payload.indexOf(0, off);
    columns.push(dec.decode(payload.subarray(off, end)));
    off = end + 1 + 18;
  }
  return columns;
}

async function runSimple(conn: Deno.Conn, reader: WireReader, sql: string): Promise<void> {
  await writeAll(conn, packet("Q", cstr(sql)));
  let err: Error | null = null;
  while (true) {
    const { tag, payload } = await reader.nextMessage();
    if (tag === "E" && !err) err = parseErrorPayload(payload);
    if (tag === "Z") break;
  }
  if (err) throw err;
}

async function runExtended(
  conn: Deno.Conn,
  reader: WireReader,
  sql: string,
  params: readonly (string | number | boolean | null)[],
): Promise<QueryResult> {
  const parse = packet("P", concat(cstr(""), cstr(sql), u16(0)));
  const encodedParams = params.map((p) => {
    if (p === null || p === undefined) return i32(-1);
    const bytes = enc.encode(typeof p === "boolean" ? (p ? "true" : "false") : String(p));
    return concat(i32(bytes.byteLength), bytes);
  });
  const bind = packet("B", concat(cstr(""), cstr(""), u16(0), u16(params.length), ...encodedParams, u16(0)));
  const describe = packet("D", concat(enc.encode("P"), cstr("")));
  const execute = packet("E", concat(cstr(""), i32(0)));
  const sync = packet("S", new Uint8Array(0));
  await writeAll(conn, concat(parse, bind, describe, execute, sync));

  let columns: string[] = [];
  const rows: Record<string, string | null>[] = [];
  let err: Error | null = null;
  while (true) {
    const { tag, payload } = await reader.nextMessage();
    if (tag === "T") columns = readColumns(payload);
    else if (tag === "D") rows.push(readResultRows(columns, payload));
    else if (tag === "E" && !err) err = parseErrorPayload(payload);
    else if (tag === "Z") break;
  }
  if (err) throw err;
  return { columns, rows };
}

export function pgClient(databaseUrl: string): PgClient {
  const dsn = parseDsn(databaseUrl);
  return {
    async exec(sql) {
      const { conn, reader } = await openAuthed(dsn);
      try {
        await runSimple(conn, reader, sql);
      } finally {
        try { await writeAll(conn, packet("X", new Uint8Array(0))); } catch { /* ignore terminate failure */ }
        try { conn.close(); } catch { /* ignore close failure */ }
      }
    },
    async query(sql, params = []) {
      const { conn, reader } = await openAuthed(dsn);
      try {
        return await runExtended(conn, reader, sql, params);
      } finally {
        try { await writeAll(conn, packet("X", new Uint8Array(0))); } catch { /* ignore terminate failure */ }
        try { conn.close(); } catch { /* ignore close failure */ }
      }
    },
    async withLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
      const { conn, reader } = await openAuthed(dsn);
      try {
        await runExtended(conn, reader, "SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey]);
        try {
          return await fn();
        } finally {
          try { await runExtended(conn, reader, "SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]); } catch { /* ignore unlock failure */ }
        }
      } finally {
        try { await writeAll(conn, packet("X", new Uint8Array(0))); } catch { /* ignore terminate failure */ }
        try { conn.close(); } catch { /* ignore close failure */ }
      }
    },
  };
}
