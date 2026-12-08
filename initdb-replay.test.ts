// The k8s, gcp and external-database appliance initdb scripts replay generated
// steps on a database they already built, each statement committing alone.
// Regression rationale: the appliance skipped functions, machines and
// validations, and replaying validations before the machines dropped a legacy
// validation trigger while no guard replaced it.
import { assert } from "jsr:@std/assert@1.0.11";
import { cue, readProgram } from "./effects-fixtures.ts";

Deno.test("retained-database replay installs extensions first and validations after the machines", async () => {
  const res = await cue(["export", "-", "-e", "out", "--out", "json"], `package probe
import (
  k8sschema "bonisoft.org/plugins/pronto/k8s/schema"
  "bonisoft.org/plugins/pronto/k8s/envs"
  gcpschema "bonisoft.org/plugins/pronto/gcp/schema"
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
    const loop = command.join("\n").match(/for f in ([^;]*_mecha_actors\.sql[^;]*); do/)![1].split(" ").map((f) => f.split("/").at(-1)!);
    const at = (step: string) => loop.findIndex((f) => f.endsWith(step));
    assert(at("000_extensions.sql") === 0, `${platform}: ${loop}`);
    assert(at("_functions.sql") > 0 && at("_functions.sql") < at("_machines.sql"), `${platform}: ${loop}`);
    assert(at("_machines.sql") < at("_validations.sql"), `${platform}: ${loop}`);
    assert(at("802_signals.sql") > at("_mecha_actors.sql"), `${platform}: ${loop}`);
  }
});
