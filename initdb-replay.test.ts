// The k8s, gcp and external-database appliance initdb scripts replay generated
// steps on a database they already built, each statement committing alone.
// Regression rationale: the appliance skipped functions, machines and
// validations, and replaying validations before the machines dropped a legacy
// validation trigger while no guard replaced it; and the schedule seed, an
// upsert, ran once per volume, so no release restated a changed schedule.
import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import { cue, readProgram } from "./effects-fixtures.ts";

Deno.test("retained-database replay installs extensions first, validations after the machines, and restates the schedules", async () => {
  const res = await cue(["export", "-", "-e", "out", "--out", "json"], `package probe
import (
  k8sschema "github.com/bonisoft3/pronto/k8s/schema"
  "github.com/bonisoft3/pronto/k8s/envs"
  gcpschema "github.com/bonisoft3/pronto/gcp/schema"
)
out: k8s: [for o in (k8sschema.#BuildManifests & {release: {name: "replay"}, env: envs.Kind}).objects if o.kind == "Job" if o.metadata.name == "replay-initdb" {o.spec.template.spec.containers[0].command}][0]
out: gcp: (gcpschema.#Build & {release: {name: "replay", project: "replay-test", database: tokenRoles: ["anon", "app_user", "service"]}}).job.spec.template.spec.template.spec.containers[0].command
`);
  assert(res.success, res.stderr);
  const docker = await cue(["export", "-", "-e", '_build.project.targets["release-docker"].dockerfile.epilogue', "--out", "json"], readProgram().replace("targets: []", 'targets: ["docker"]'));
  assert(docker.success, docker.stderr);
  const external = (JSON.parse(docker.stdout) as string[]).find((s) => s.startsWith("COPY <<'EXTERNAL_INITDB'"))!;
  const commands = { ...(JSON.parse(res.stdout) as Record<string, string[]>), docker: [external] };
  for (const [platform, command] of Object.entries(commands)) {
    const loop = command.join("\n").match(/for (?:f|step) in ([^;]*_mecha_actors\.sql[^;]*); do/)![1].split(" ").map((f) => f.split("/").at(-1)!);
    const at = (step: string) => loop.findIndex((f) => f.endsWith(step));
    assert(at("000_extensions.sql") === 0, `${platform}: ${loop}`);
    assert(at("_functions.sql") > 0 && at("_functions.sql") < at("_machines.sql"), `${platform}: ${loop}`);
    assert(at("_machines.sql") < at("_validations.sql"), `${platform}: ${loop}`);
    assert(at("801_schedule_seed.sql") > at("_mecha_actors.sql"), `${platform}: ${loop}`);
    assert(at("800_schedule.sql") === at("801_schedule_seed.sql") - 1, `${platform}: ${loop}`);
    assert(at("802_signals.sql") > at("801_schedule_seed.sql"), `${platform}: ${loop}`);
  }
});

// Regression: the appliance's bounded replay skipped a step sorting past a
// pending migration and went on, so with 009_validations.sql and
// 010_machines.sql a pending 010_backfill.sql replayed validations first.
Deno.test("an appliance's replay before a pending migration stops at the first step past it", async () => {
  const docker = await cue(["export", "-", "-e", '_build.project.targets["release-docker"].dockerfile.epilogue', "--out", "json"], readProgram().replace("targets: []", 'targets: ["docker"]'));
  assert(docker.success, docker.stderr);
  const external = (JSON.parse(docker.stdout) as string[]).find((s) => s.startsWith("COPY <<'EXTERNAL_INITDB'"))!;
  const fn = external.slice(external.indexOf("replayed=' '"), external.indexOf("\n}\n", external.indexOf("pronto_replay_generated() {")) + 3);
  const dir = await Deno.makeTempDir();
  try {
    for (const f of ["000_extensions.sql", "005_create_tables.sql", "009_validations.sql", "010_machines.sql", "010_backfill.sql"]) await Deno.writeTextFile(`${dir}/${f}`, "");
    const script = 'pronto_generated_set() { shift; for f in "$@"; do echo "${f##*/}"; done; echo --; }\n' +
      fn.replaceAll("/docker-entrypoint-initdb.d", dir) + "\npronto_replay_generated apply 010_backfill.sql\npronto_replay_generated apply\n";
    const out = await new Deno.Command("sh", { args: ["-c", script], stdout: "piped", stderr: "piped" }).output();
    assert(out.success, new TextDecoder().decode(out.stderr));
    const [before, after] = new TextDecoder().decode(out.stdout).split("--\n");
    assertEquals(before.trim().split("\n"), ["000_extensions.sql", "005_create_tables.sql"]);
    assertEquals(after.trim().split("\n"), ["010_machines.sql", "009_validations.sql"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
