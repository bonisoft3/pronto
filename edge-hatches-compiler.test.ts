import { assertEquals, assertStringIncludes } from '@std/assert';
import { cloudflareJob, cue, emitFiles, paymentProgram } from './effects-fixtures.ts';

const hatch = `
app: capabilities: hatches: commerce: {
 kind: "container", note: "trusted provider ingress"
 edge: {
  src: "commerce/dist/edge.js", route: "/commerce"
  environment: ["PAYMENT_KEY"]
  publicAttributes: "data-commerce-mode": "live"
  email: {name: "MAIL", recipients: ["fulfillment@example.test"]}
 }
}
`;
Deno.test('verification without an airlock needs no Cloudflare credentials', async () => {
 const app = paymentProgram({ machine: 'pending: type: "final"' })
  .replace(/effects: charge: \{[\s\S]*?\n    \}\n/, '')
  .replace('targets: []', 'targets: ["cloudflare"]');
 const files = await emitFiles(app);
 assertEquals(files['.pronto/airlock/effects.json'], undefined);
 const job = cloudflareJob(files['.github/workflows/cd.yml'].text);
 assertEquals(job.steps.filter(step => step.run?.startsWith('sayt verify@cloudflare')).map(step => step.env), [undefined]);
});

Deno.test('edge hatch declarations preserve names, routes and target-only configuration', async () => {
 const files = await emitFiles(paymentProgram() + hatch);
 const manifest = files['.pronto/edge-hatches.json'] as unknown as {data: {name: string; edge: {environment: string[]; route: string}}[]};
 assertEquals(manifest.data[0].name, 'commerce');
 assertEquals(manifest.data[0].edge.route, '/commerce');
 assertEquals(manifest.data[0].edge.environment, ['PAYMENT_KEY']);
 const cloudflare = await emitFiles(paymentProgram().replace('targets: []', 'targets: ["cloudflare"]') + hatch);
 const job = cloudflareJob(cloudflare['.github/workflows/cd.yml'].text);
 const accounts = {
  CLOUDFLARE_API_TOKEN: '${{ secrets.CLOUDFLARE_API_TOKEN }}',
  CLOUDFLARE_ACCOUNT_ID: '${{ secrets.CLOUDFLARE_ACCOUNT_ID }}',
 };
 assertEquals(job.env, undefined);
 assertEquals(job.steps.filter(step => step.env).map(step => [step.name ?? step.run, step.env]), [
  ['Check deployment credentials', accounts],
  ['sayt release@cloudflare', { ...accounts, JWT_SECRET: '${{ secrets.JWT_SECRET }}', PAYMENT_KEY: '${{ secrets.PAYMENT_KEY }}' }],
  ['sayt verify@cloudflare --target="$(cat dist/cloudflare/origin.txt)"', accounts],
 ]);
 for (const route of ['/crud', '/rtc-ice', '/commerce/nested']) {
  const result = await cue(["export", "-", "-e", "out"], paymentProgram() + hatch.replace('"/commerce"', JSON.stringify(route)));
  assertEquals(result.success, false);
 }
});

const door = `
app: capabilities: hatches: commerce: {
 kind: "container", note: "trusted provider ingress"
 door: {route: "/commerce", port: 8080, publicAttributes: "data-commerce-mode": "live"}
}
_cluster: surface: targets: commerce: {activate: "", dockerfile: {from: name: "alpine:3.22"}, compose: {}}
`;
// A container door has one mode: its service is in every launch and the tree it
// serves always carries the hatch's public attributes. Pages keeps its own.
Deno.test('door hatch routes the cluster door, joins the launch and marks the served tree', async () => {
 const files = await emitFiles(paymentProgram() + door);
 const caddy = files['.pronto/docker/Caddyfile'].text;
 assertStringIncludes(caddy, '@door_commerce path /commerce /commerce/*');
 assertStringIncludes(caddy, 'reverse_proxy {$PRONTO_UPSTREAM_COMMERCE:commerce:8080} {\n      header_up dapr-app-id commerce\n      import bounded-hatch');
 assertStringIncludes(caddy, '(bounded-hatch) {');
 const facts = files['.pronto/cluster.json'] as unknown as {data: {doors?: string[]}};
 assertEquals(facts.data.doors, ['commerce']);
 const served = paymentProgram().replace('statics: []', 'statics: [{file: "shell/index.html", target: "/srv/shell/index.html"}]') + door;
 const cluster = await cue(['export', '-', '-e', '_cluster.surface.targets', '--out', 'json'], served);
 if (!cluster.success) throw new Error(cluster.stderr);
 const targets = JSON.parse(cluster.stdout);
 assertEquals(targets.commerce.compose.profiles, undefined);
 assertEquals(targets.launch.compose.depends_on.commerce, {condition: 'service_healthy'});
 assertEquals(targets.served.compose.build, undefined);
 const [run] = targets.served.dockerfile.epilogue;
 assertEquals(run.includes('COMPOSE_PROFILES'), false);
 assertStringIncludes(run, String.raw`s/([[:space:]])data-commerce-mode="[^"]*"/\1data-commerce-mode="live"/g`);
 for (const route of ['/crud', '/shell', '/commerce/nested']) {
  const result = await cue(['export', '-', '-e', 'out'], paymentProgram() + door.replace('"/commerce"', JSON.stringify(route)));
  assertEquals(result.success, false);
 }
});

Deno.test('capabilities.raster emits compose service and cluster metadata, and refuses cloudflare without workersPaid', async () => {
 const program = `${paymentProgram()}\napp: capabilities: raster: true\n`;
 const files = await emitFiles(program);
 const clusterMeta = files['.pronto/cluster.json'] as unknown as { data: { raster?: { port: number; playwright: string; deno: string } } };
 assertEquals(clusterMeta.data.raster?.port, 8091);
 const cluster = await cue(['export', '-', '-e', '_cluster.surface.targets', '--out', 'json'], program);
 if (!cluster.success) throw new Error(cluster.stderr);
 const targets = JSON.parse(cluster.stdout);
 assertEquals(targets.raster.expose.http.port, 8091);
 assertEquals(targets.launch.compose.depends_on.raster, { condition: 'service_healthy' });
 const unpaid = await cue(['export', '-', '-e', 'out'], program.replace('targets: []', 'targets: ["cloudflare"]'));
 assertEquals(unpaid.success, false);
 assertStringIncludes(unpaid.stderr, 'workersPaid');
 const paid = await cue(['export', '-', '-e', 'out'], `${program.replace('targets: []', 'targets: ["cloudflare"]')}\napp: meta: cloudflare: workersPaid: true\n`);
 assertEquals(paid.success, true);
});

const containerEdgeHatch = `
app: capabilities: hatches: whatsapp: {
 kind: "container", note: "Cloudflare container hatch"
 edge: {
  kind: "container", route: "/whatsapp", port: 8772
  instanceType: "lite", sleepAfter: "65m", internet: true
  vars: { WHATSAPP_SESSION_TTL: "1h" }
  secrets: ["WHATSAPP_OPERATOR_TOKEN"]
 }
}
`;
Deno.test('container edge hatches compile into edge-hatches.json and require workersPaid on cloudflare', async () => {
 const files = await emitFiles(paymentProgram() + containerEdgeHatch);
 const manifest = files['.pronto/edge-hatches.json'] as unknown as { data: { name: string; edge: { kind: string; route: string; port: number; sleepAfter: string; internet: boolean; vars: Record<string, string>; secrets: string[] } }[] };
 assertEquals(manifest.data[0].name, 'whatsapp');
 assertEquals(manifest.data[0].edge.kind, 'container');
 assertEquals(manifest.data[0].edge.port, 8772);
 assertEquals(manifest.data[0].edge.sleepAfter, '65m');
 assertEquals(manifest.data[0].edge.internet, true);
 assertEquals(manifest.data[0].edge.vars, { WHATSAPP_SESSION_TTL: '1h' });
 assertEquals(manifest.data[0].edge.secrets, ['WHATSAPP_OPERATOR_TOKEN']);
 const unpaid = await cue(['export', '-', '-e', 'out'], paymentProgram().replace('targets: []', 'targets: ["cloudflare"]') + containerEdgeHatch);
 assertEquals(unpaid.success, false);
 assertStringIncludes(unpaid.stderr, 'workersPaid');
 const paid = await cue(['export', '-', '-e', 'out'], `${paymentProgram().replace('targets: []', 'targets: ["cloudflare"]')}\napp: meta: cloudflare: workersPaid: true\n${containerEdgeHatch}`);
 assertEquals(paid.success, true);
});
