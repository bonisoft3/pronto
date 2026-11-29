import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from 'jsr:@std/assert@1.0.11'
import { copySql, holdRuns, r2Endpoint, refuseQuoted, rillCommands, rillService } from './rill-cloudflare.ts'

Deno.test('the sink\'s bucket is read over R2\'s S3 API for the account', () => {
  const account = '0123456789abcdef0123456789abcdef'
  assertEquals(r2Endpoint(account), `https://${account}.r2.cloudflarestorage.com`)
  // An id with a bucket or path after it once named another host, silently.
  for (const bad of [`${account}/snap-events`, 'acct', `${account}.evil.example`]) assertThrows(() => r2Endpoint(bad), Error, 'is not 32 hex digits')
})

// The copy names the bucket in one statement, a SELECT over read_parquet, and
// nothing in it writes to S3: the operator's key reads alone, and R2 refuses
// it a write besides.
Deno.test('the copy reads the sink\'s Parquet and writes the local lake alone', () => {
  // The columns are the lake's own, so a column added there is copied too.
  const sql = copySql({ endpoint: 'https://acct.r2.cloudflarestorage.com', bucket: 'snap-events', prefix: 'events', keyId: 'id', secret: "it's", extensions: '/d/extensions', catalog: '/l/catalog.ducklake', data: '/l/data', columns: 'message_id VARCHAR NOT NULL,\n  "at" TIMESTAMPTZ NOT NULL,\n  properties JSON NOT NULL,\n  trace_id VARCHAR' })
  const s3 = sql.split('\n').filter((l) => /s3:|basin/.test(l))
  assertEquals(s3, [
    "CREATE TEMPORARY SECRET basin (TYPE S3, KEY_ID 'id', SECRET 'it''s', REGION 'auto', ENDPOINT 'acct.r2.cloudflarestorage.com', URL_STYLE 'path', USE_SSL true, SCOPE 's3://snap-events/');",
    'INSERT INTO lake.events SELECT CAST("message_id" AS VARCHAR), CAST("at" AS TIMESTAMPTZ), CAST("properties" AS JSON), CAST("trace_id" AS VARCHAR) FROM read_parquet(\'s3://snap-events/events/**/*.parquet\', hive_partitioning = false, union_by_name = true);',
  ])
  assertEquals(sql.includes('COPY'), false)
  // A timestamp written without a zone is UTC whatever the operator's zone.
  assertEquals(sql.includes("SET TimeZone = 'UTC';"), true)
  assertEquals(sql.includes("ATTACH 'ducklake:/l/catalog.ducklake' AS lake (DATA_PATH '/l/data/', DATA_INLINING_ROW_LIMIT 0);"), true)
  assertEquals(sql.trimEnd().endsWith('DETACH lake;'), true)
  // The copy's extensions are its own, never the operator's ~/.duckdb.
  assertEquals(sql.startsWith("SET extension_directory = '/d/extensions';\n"), true)
  // A local S3 is plain HTTP.
  assertStringIncludes(copySql({ endpoint: 'http://127.0.0.1:9000', bucket: 'b', prefix: 'events', keyId: 'k', secret: 's', extensions: '/e', catalog: '/c', data: '/d', columns: 'c VARCHAR' }), "ENDPOINT '127.0.0.1:9000', URL_STYLE 'path', USE_SSL false")
  // The secret holds a host alone, so the rest of a URL would be dropped unseen.
  for (const endpoint of ['https://h/prefix', 'https://h/?x=1', 'https://h/#a', 'https://u:p@h']) {
    assertThrows(() => copySql({ endpoint, bucket: 'b', prefix: 'events', keyId: 'k', secret: 's', extensions: '/e', catalog: '/c', data: '/d', columns: 'c VARCHAR' }), Error, 'more than a scheme, host and port')
  }
  assertThrows(() => copySql({ endpoint: 'ftp://h', bucket: 'b', prefix: 'events', keyId: 'k', secret: 's', extensions: '/e', catalog: '/c', data: '/d', columns: 'c VARCHAR' }), Error, 'no http(s) URL')
})

const compose = JSON.stringify({
  services: {
    'snapcards-rill': {
      build: { context: '..', dockerfile: '.bayt/Dockerfile.rill', target: 'rill', args: { BUILDKIT_SYNTAX: 'docker/dockerfile:1.27@sha256:x' } },
      platform: 'linux/amd64',
    },
    'snapcards-rill_bayt': { build: { context: '..', dockerfile: '.bayt/Dockerfile.rill', target: 'rill_bayt' } },
  },
})

Deno.test('the rill image is built from the target bayt wrote and run on loopback over the copy, read-only', () => {
  const app = path.resolve('/apps/snap')
  const r = rillService(app, compose)
  const dockerfile = path.join(app, '.bayt', 'Dockerfile.rill')
  assertEquals(r, { service: 'snapcards-rill', context: app, dockerfile, target: 'rill', platform: 'linux/amd64', syntax: 'docker/dockerfile:1.27@sha256:x' })
  const lake = path.join(app, '.pronto', 'development', 'rill-cloudflare', 'runs', '1-x')
  const { build, run } = rillCommands(r, lake, 9009)
  assertEquals(build, ['buildx', 'build', '--load', '--platform', 'linux/amd64', '--target', 'rill', '--build-arg', 'BUILDKIT_SYNTAX=docker/dockerfile:1.27@sha256:x', '-f', dockerfile, '-t', 'snapcards-rill:cloudflare', app])
  assertEquals(run.slice(run.indexOf('-p'), run.indexOf('-p') + 2), ['-p', '127.0.0.1:9009:9009'])
  assertEquals(run.slice(run.indexOf('--mount'), run.indexOf('--mount') + 2), ['--mount', `type=bind,src=${lake},dst=${lake},readonly`])
})

Deno.test('an app without exactly one rill target is refused', () => {
  assertThrows(() => rillService('/a', JSON.stringify({ services: {} })), Error, 'holds 0 services built from the rill target')
})

// A copy that failed and whose run could not be removed once reported only the
// removal's error, and the copy's, the one the operator acts on, was lost. The
// fake exits without reading its input, and when it won that race the broken
// pipe once stood in for its error. The fake is a shell script found on PATH,
// and the run is made unremovable by mode bits, so the case is POSIX's; root
// removes it all the same, and then the copy's error stands alone. The copy
// runs in a child given its own PATH: this suite runs --parallel, and a PATH
// set on this process would reach every other test's commands.
Deno.test({
  name: 'a failed copy whose run cannot be removed reports both failures',
  ignore: Deno.build.os === 'windows',
  fn: async () => {
    const dir = await Deno.makeTempDir()
    const bin = await Deno.makeTempDir()
    const runs = `${dir}/runs`
    try {
      await Deno.writeTextFile(`${bin}/duckdb`, `#!/bin/sh\nchmod 555 '${runs}'\necho 'the copy failed' >&2\nexit 1\n`)
      await Deno.chmod(`${bin}/duckdb`, 0o755)
      const copy = `
        const { copyEvents } = await import(${JSON.stringify(new URL('./rill-cloudflare.ts', import.meta.url).href)})
        const e = await copyEvents(${JSON.stringify(dir)}, { endpoint: 'http://e', bucket: 'b', prefix: 'events', keyId: 'k', secret: 'read-secret', columns: 'c VARCHAR' }).then(() => null, (e) => e)
        console.log(JSON.stringify(e === null ? null : e instanceof AggregateError
          ? { errors: [String(e.errors[0]), e.errors[1] instanceof Deno.errors.PermissionDenied] }
          : { error: String(e) }))
      `
      const out = await new Deno.Command(Deno.execPath(), {
        args: ['eval', '--config', fileURLToPath(new URL('./deno.json', import.meta.url)), copy],
        env: { PATH: `${bin}${path.delimiter}${Deno.env.get('PATH')}` },
        stdout: 'piped',
        stderr: 'inherit',
      }).output()
      assertEquals(out.success, true)
      const got = JSON.parse(new TextDecoder().decode(out.stdout))
      if (Deno.uid() === 0) {
        assertStringIncludes(got.error, 'the copy failed')
      } else {
        assertStringIncludes(got.errors[0], 'the copy failed')
        assertEquals(got.errors[1], true)
      }
    } finally {
      await Deno.chmod(runs, 0o755)
      await Deno.remove(dir, { recursive: true })
      await Deno.remove(bin, { recursive: true })
    }
  },
})

// A second run removed the first one's copy, which its Rill had mounted, then
// failed on the container name the first one held.
Deno.test('a run holds the copies until it ends, and a second run fails fast', async () => {
  const dir = await Deno.makeTempDir()
  try {
    const first = await holdRuns(`${dir}/rill-cloudflare`)
    await assertRejects(() => holdRuns(`${dir}/rill-cloudflare`), Error, 'another sayt rill@cloudflare is running')
    first.close()
    ;(await holdRuns(`${dir}/rill-cloudflare`)).close()
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})

// Rill runs as its image's user: on Linux, an operator whose uid differs from
// it copied the events and then saw Rill fail to open the 0700 run.
Deno.test({
  name: 'the run is readable to Rill\'s own user, and only the operator passes the directory around it',
  ignore: Deno.build.os === 'windows',
  fn: async () => {
    const dir = await Deno.makeTempDir()
    const bin = await Deno.makeTempDir()
    try {
      await Deno.writeTextFile(`${bin}/duckdb`, `#!/bin/sh\ncat >/dev/null\numask 077\nlake=$(ls -d '${dir}'/rill-cloudflare/runs/*)\nmkdir -p "$lake/data/main"\n: > "$lake/data/main/f.parquet"\n: > "$lake/catalog.ducklake"\necho "events 2"\n`)
      await Deno.chmod(`${bin}/duckdb`, 0o755)
      const copy = `
        const { copyEvents } = await import(${JSON.stringify(new URL('./rill-cloudflare.ts', import.meta.url).href)})
        console.log(JSON.stringify(await copyEvents(${JSON.stringify(`${dir}/rill-cloudflare`)}, { endpoint: 'http://e', bucket: 'b', prefix: 'events', keyId: 'k', secret: 'read-secret', columns: 'c VARCHAR' })))
      `
      const out = await new Deno.Command(Deno.execPath(), {
        args: ['eval', '--config', fileURLToPath(new URL('./deno.json', import.meta.url)), copy],
        env: { PATH: `${bin}${path.delimiter}${Deno.env.get('PATH')}` },
        stdout: 'piped',
        stderr: 'inherit',
      }).output()
      assertEquals(out.success, true)
      const { lake, events } = JSON.parse(new TextDecoder().decode(out.stdout))
      assertEquals(events, 2)
      assertEquals((await Deno.stat(lake)).mode! & 0o777, 0o755)
      assertEquals((await Deno.stat(`${lake}/data/main`)).mode! & 0o777, 0o755)
      assertEquals((await Deno.stat(`${lake}/data/main/f.parquet`)).mode! & 0o777, 0o644)
      assertEquals((await Deno.stat(`${lake}/catalog.ducklake`)).mode! & 0o777, 0o644)
      assertEquals((await Deno.stat(`${dir}/rill-cloudflare`)).mode! & 0o777, 0o700)
    } finally {
      await Deno.remove(dir, { recursive: true })
      await Deno.remove(bin, { recursive: true })
    }
  },
})

// The lock is the wrapper's, and a Rill outlives a wrapper killed without it:
// the next run took the lock and removed the copy that Rill had mounted.
Deno.test({
  name: 'a Rill left up by an earlier run is refused, and docker failing otherwise fails loudly',
  ignore: Deno.build.os === 'windows',
  fn: async () => {
    const bin = await Deno.makeTempDir()
    try {
      const probe = async (docker: string) => {
        await Deno.writeTextFile(`${bin}/docker`, `#!/bin/sh\n${docker}\n`)
        await Deno.chmod(`${bin}/docker`, 0o755)
        const code = `
          const { refuseSurvivor } = await import(${JSON.stringify(new URL('./rill-cloudflare.ts', import.meta.url).href)})
          console.log(JSON.stringify(await refuseSurvivor('emit-rill-cloudflare').then(() => null, (e) => e.message)))
        `
        const out = await new Deno.Command(Deno.execPath(), {
          args: ['eval', '--config', fileURLToPath(new URL('./deno.json', import.meta.url)), code],
          env: { PATH: `${bin}${path.delimiter}${Deno.env.get('PATH')}` },
          stdout: 'piped',
          stderr: 'inherit',
        }).output()
        assertEquals(out.success, true)
        return JSON.parse(new TextDecoder().decode(out.stdout))
      }
      assertEquals(await probe("echo 'Error: No such container: emit-rill-cloudflare' >&2; exit 1"), null)
      assertStringIncludes(await probe('echo running'), 'the container emit-rill-cloudflare, is running: stop it (docker rm -f emit-rill-cloudflare)')
      assertStringIncludes(await probe("echo 'Cannot connect to the Docker daemon' >&2; exit 1"), 'Cannot connect to the Docker daemon')
    } finally {
      await Deno.remove(bin, { recursive: true })
    }
  },
})

// Rill's connector puts the paths in SQL literals unescaped, so a checkout
// under "John's projects" copied the events and Rill then failed to attach.
Deno.test('a copy whose path holds a quote is refused before Rill runs', () => {
  assertThrows(() => refuseQuoted("/home/john/John's projects/app/.pronto/development/rill-cloudflare"), Error, 'holds a quote')
  refuseQuoted('/home/john/projects/app/.pronto/development/rill-cloudflare')
})
