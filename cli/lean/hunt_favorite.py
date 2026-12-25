"""Probe RealWorld through the public API on an isolated deployment."""

import json
import os
import random
import ssl
import subprocess
import sys
import time
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path

from favorite_schedules import minimize

HERE = Path(__file__).resolve().parent
DENO, DOCKER, DATABASE, WORKER, directory, mode = sys.argv[1:]
LEAN = HERE.parents[1] / "lean"
WORK = Path(directory)
TLS = ssl.create_default_context(cafile=os.environ["DENO_CERT"])


def run(*cmd, **kwargs):
    return subprocess.check_output(cmd, text=True, **kwargs).strip()


def sql(statement):
    return run("docker", "exec", "-i", DATABASE, "sh", "-ec",
               'psql -XqAt -U postgres -d "$POSTGRES_DB" -v ON_ERROR_STOP=1', input=statement)


def until(read, accept, timeout=30):
    deadline = time.monotonic() + timeout
    while True:
        value = read()
        if accept(value):
            return value
        if time.monotonic() >= deadline:
            raise AssertionError(f"deadline expired, last observation {value}")
        time.sleep(.1)


class Reader:
    def __init__(self, host):
        self.host = host
        self.headers = {"Content-Type": "application/json", "Prefer": "return=representation"}
        guest = self.call("/auth/guest", "POST", {})
        self.headers["Authorization"] = "Bearer " + guest["token"]
        self.user = guest["user"]["id"]
        self.id = str(uuid.uuid4())

    def call(self, path, method="GET", body=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.host + path, data, self.headers, method=method)
        with urllib.request.urlopen(req, context=TLS, timeout=25) as response:
            return json.load(response)

    def article(self):
        article, = self.call("/crud/article", "POST", {"title": str(uuid.uuid4()), "body": "test"})
        return article["id"]

    def write(self, group, first, active=True):
        data = {"article_id": group, "deleted_at": None if active else "2026-01-01T00:00:00.000000Z"}
        if first:
            row, = self.call("/crud/favorite", "POST", dict(data, id=self.id))
        else:
            row, = self.call("/crud/favorite?id=eq." + self.id, "PATCH", data)
        assert (row["id"], row["article_id"], row["user_id"], row["phase"]) == (
            self.id, group, self.user, "active" if active else "withdrawn")
        return row

    def stats(self, groups):
        rows = self.call("/crud/article_stats?article_id=in.(" + ",".join(groups) + ")")
        return {r["article_id"]: (int(r["favorite_count"]), int(r["counted_txid"])) for r in rows}


def model(rows, groups):
    # Probe absent groups with an idempotent retraction of an unused key.
    events = list(rows) + [dict(article_id=g, user_id="probe", deleted_at="absent") for g in groups]
    cuts = json.loads(run("lean", "--run", "FavoriteCount.lean", cwd=HERE,
                          env={**os.environ, "LEAN_PATH": directory}, input=json.dumps(events) + "\n"))
    return cuts[-len(groups):]


def journal(group):
    return json.loads(sql(f"""SELECT coalesce(json_agg(json_build_array(
        r->>'favorite_count', r->>'counted_txid') ORDER BY seq),'[]')
        FROM (SELECT seq, (change->>'after')::jsonb r FROM pronto_recording.events) s
        WHERE r->>'article_id'='{group}'"""))


def snapshot(group, reader):
    # This diagnostic reads the count and private contribution in one statement.
    # Its snapshot belongs to this read, never to the asynchronous worker.
    return json.loads(sql(f"""
        WITH s AS MATERIALIZED (SELECT pg_current_snapshot() AS snap),
        summary AS (
          SELECT max(txid::bigint) FILTER (WHERE user_id='{reader.user}') AS mine,
                 count(*) FILTER (WHERE deleted_at IS NULL) AS total,
                 count(*) FILTER (WHERE user_id='{reader.user}' AND deleted_at IS NULL) = 1 AS counted,
                 coalesce(max(txid::bigint), 0) AS watermark
          FROM favorite WHERE article_id='{group}'
        )
        SELECT json_build_object(
          'snapshot', snap::text,
          'cut', json_build_object('upper', pg_snapshot_xmax(snap)::text::bigint,
              'running', ARRAY(SELECT x::text::bigint FROM pg_snapshot_xip(snap) AS x)),
          'currentXid', mine, 'total', total, 'counted', counted, 'watermark', watermark)
        FROM s CROSS JOIN summary
    """))


def check_snapshots(reads, history, expected):
    versions = [dict(xid=int(row["txid"]), active=row["deleted_at"] is None) for row in history]
    probes = []
    for read in reads:
        snap = read["snapshot"]
        checks = ",".join(f"pg_visible_in_snapshot('{v['xid']}'::xid8,'{snap}'::pg_snapshot)" for v in versions)
        visibility = json.loads(sql(f"SELECT array_to_json(ARRAY[{checks}])"))
        probes.append(dict(read, versions=versions, pgVisible=visibility))
    overlays = json.loads(run("lean", "--run", "SnapshotReplay.lean", cwd=LEAN,
                              env={**os.environ, "LEAN_PATH": directory}, input=json.dumps(probes) + "\n"))
    assert overlays == expected, (overlays, expected)
    print("Snapshot checks (withdraw, activate)", overlays, flush=True)


def inversion(group, first, second, stack):
    # The FK check waits on this parent lock after the insert has acquired its xid.
    with subprocess.Popen(["docker", "exec", "-i", DATABASE, "sh", "-ec",
                           'psql -XqAt -U postgres -d "$POSTGRES_DB" -v ON_ERROR_STOP=1'],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as lock:
        lock.stdin.write(f"BEGIN; SELECT id FROM app_user WHERE id='{first.user}' FOR UPDATE;\n")
        lock.stdin.flush()
        assert lock.stdout.readline().strip() == first.user
        with ThreadPoolExecutor(2) as pool:
            delayed = pool.submit(first.write, group, True)
            try:
                until(lambda: sql("SELECT count(*) FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid))>0"),
                      lambda n: int(n) > 0, 5)
                fast = second.write(group, True)
                until(lambda: second.stats([group]), lambda s: s.get(group) == (1, int(fast["txid"])), 10)
                partial = snapshot(group, first)
                run("docker", "pause", WORKER)
                stack.callback(run, "docker", "unpause", WORKER)
            finally:
                lock.communicate("COMMIT;\n", timeout=5)
            slow = delayed.result()
        assert lock.returncode == 0
    assert int(slow["txid"]) < int(fast["txid"]), (slow, fast)
    return fast, slow, partial


def faults(author):
    group = author.article()
    first, second = Reader(DOCKER), Reader(DOCKER)
    empty = snapshot(group, first)
    with ExitStack() as stack:
        fast, slow, partial = inversion(group, first, second, stack)
        high = int(fast["txid"])
        stale, = first.call("/crud/article_stats?article_id=eq." + group)
        mine, = first.call("/crud/favorite?id=eq." + first.id)
        assert first.call("/crud/favorite_count?article_id=eq." + group) == []
        assert int(stale["favorite_count"]) == 1 and int(stale["counted_txid"]) == high
    # The delayed write's own read ran before the fast one existed.
    assert int(mine["others_at_write"]) == 0, mine
    until(lambda: first.stats([group]), lambda s: s.get(group) == (2, high))
    pair = until(lambda: first.call("/crud/favorite_count?article_id=eq." + group),
                 lambda p: len(p) == 1 and int(p[0]["as_of_txid"]) == int(slow["txid"]))
    fresh, = first.call("/crud/article_stats?article_id=eq." + group)
    complete = snapshot(group, first)
    assert partial["watermark"] == complete["watermark"] == high
    assert (partial["total"], complete["total"]) == (1, 2)
    expected = model([fast, slow], [group])[0]
    print("Commit order", high, "then", slow["txid"], "same watermark", high, flush=True)
    network, = json.loads(run("docker", "inspect", WORKER, "--format", "{{json .NetworkSettings.Networks}}"))
    run("docker", "network", "disconnect", network, WORKER)
    try:
        with ThreadPoolExecutor(2) as pool:
            withdrawn = list(pool.map(lambda r: r.write(group, False, False), (first, second)))
        assert first.stats([group])[group] == (2, high)
    finally:
        run("docker", "network", "connect", "--alias", "transform", network, WORKER)
    run("docker", "kill", WORKER)
    run("docker", "start", WORKER)
    watermark = max(int(row["txid"]) for row in withdrawn)
    until(lambda: first.stats([group]), lambda s: s.get(group) == (0, watermark), 45)
    retracted = snapshot(group, first)
    check_snapshots([empty, partial, complete, retracted], [withdrawn[0], slow],
                    [[0, 1], [1, 2], [1, 2], [0, 1]])
    checkpoints = [(model([fast], [group])[0], high), (expected, high),
                   (model(withdrawn, [group])[0], watermark)]
    commits = [tuple(map(int, row)) for row in journal(group)]
    assert [x for i, x in enumerate(commits) if not i or x != commits[i-1]] == checkpoints, (commits, checkpoints)
    print("Delayed commit, partition and restart", commits, flush=True)
    return [stale, fresh, mine, *pair], expected


def move(author, host, history):
    groups = ([author.article(), author.article()] if host == DOCKER else
              [f"d3b0000{i}-0000-4000-8000-00000000000{i}" for i in (5, 6)])
    reader = Reader(host)
    previous = None
    for i, (target, active) in enumerate(history):
        group = groups[target]
        row = reader.write(group, i == 0, active)
        source = reader.call("/crud/favorite?id=eq." + reader.id)
        assert len(source) == 1 and source[0]["article_id"] == group
        expected = model(source, groups)
        stats = until(lambda: reader.stats(groups),
                      lambda s: s.get(group) == (expected[target], int(row["txid"])))
        actual = [stats.get(g, (0, 0))[0] for g in groups]
        if actual != expected:
            assert previous != group
            return dict(history=history[:i+1], expected=expected, actual=actual,
                        groups=groups, reader=reader.user, old=previous, new=group)
        previous = group
    return None


def hunt(author):
    rng = random.Random(2933)
    history = [(0, True), *[(0, rng.choice([True, False])) for _ in range(4)], (0, True), (1, True)]
    failure = move(author, DOCKER, history)
    if not failure:
        return
    small = minimize(failure["history"], lambda events: move(author, DOCKER, events) is not None)
    result = move(author, DOCKER, small)
    assert result and move(author, DENO, small) is None, "release disagreement did not reproduce"
    old, new, user = result["old"], result["new"], result["reader"]
    # Allow independent workers to finish before diagnosing the old group.
    until(lambda: sql(f"SELECT count(*) FROM favorite_index WHERE user_id='{user}' AND article_id='{new}' AND active"),
          lambda count: count == "1")
    until(lambda: sql(f"SELECT count(*) FROM favorite_count WHERE user_id='{user}' AND article_id='{new}'"),
          lambda count: count == "1")
    # A fresh unrelated write is a progress witness for the same recount worker.
    barrier = Reader(DOCKER)
    other = author.article()
    stamp = barrier.write(other, True)["txid"]
    until(lambda: barrier.stats([other]), lambda s: s.get(other) == (1, int(stamp)))
    details = sql(f"""SELECT a.article_id, a.favorite_count, i.active, p.mine_counted,
        (SELECT count(*) FROM favorite f WHERE f.article_id=a.article_id AND f.deleted_at IS NULL)
        FROM article_stats a JOIN favorite_index i USING(article_id)
        JOIN favorite_count p USING(article_id,user_id)
        WHERE a.article_id IN ('{old}','{new}') AND i.user_id='{user}' ORDER BY a.article_id""")
    assert f"{old}|1|t|1|0" in details.splitlines(), details
    print(f"Minimized move {len(history)} → {len(small)}", result,
          "article | public | profile | private | source", details, sep="\n", flush=True)
    return result


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("assertions required")
    for module in ("CountFold", "Snapshot"):
        run("lean", "-o", WORK / f"{module}.olean", f"{module}.lean",
            cwd=LEAN, env={**os.environ, "LEAN_PATH": directory})
    author = Reader(DOCKER)
    observations, expected = faults(author)
    if mode == "--hunt":
        shown = json.loads(run("deno", "run", "--no-config", "--allow-read", "--allow-env",
                               LEAN / "favorite-observation.ts", json.dumps(observations)))
        print("Client arithmetic", shown, "Lean", expected, flush=True)
        failures = []
        # Paired, every delivery order shows Lean's count; unpaired, the
        # write's own read of the others plus the reader's intent.
        unpaired = shown.pop("unpaired")
        if any(value != expected for order in shown.values() for value in order):
            failures.append("commit inversion miscounted the acknowledged reader")
        if unpaired != [int(observations[2]["others_at_write"]) + 1] * 2:
            failures.append("acknowledged reader shown without the write's own evidence")
        if hunt(author):
            failures.append("moving a favorite left the old article projected")
        if failures:
            raise AssertionError(", ".join(failures))
