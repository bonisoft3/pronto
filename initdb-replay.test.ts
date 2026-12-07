// The k8s and gcp initdb Jobs replay generated steps on a database they already
// built, each statement committing alone. Regression rationale: the first
// validation on a database without plv8 failed because extensions were not
// replayed, and replaying validations before the machines dropped a legacy
// validation trigger while no guard replaced it.
import { assert } from "jsr:@std/assert@1.0.11";
import { cue } from "./effects-fixtures.ts";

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
  for (const [platform, command] of Object.entries(JSON.parse(res.stdout) as Record<string, string[]>)) {
    const loop = command.join("\n").match(/for f in ([^;]*_mecha_actors\.sql[^;]*); do/)![1].split(" ").map((f) => f.split("/").at(-1)!);
    const at = (step: string) => loop.findIndex((f) => f.endsWith(step));
    assert(at("000_extensions.sql") === 0, `${platform}: ${loop}`);
    assert(at("_functions.sql") > 0 && at("_functions.sql") < at("_machines.sql"), `${platform}: ${loop}`);
    assert(at("_machines.sql") < at("_validations.sql"), `${platform}: ${loop}`);
  }
});
