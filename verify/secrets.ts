// Every secret a deployed effect reads must exist where the target keeps them.
// The edge reads its environment per call, so a missing one otherwise surfaces
// only when an order fails. Names only: no target hands a value back, and none
// is asked for.

/** An effect's sink as a deployment's section of config.json names it
 * (mecha's services/airlock/config.ts). */
export type Sink = { [field: string]: string | boolean } | null;

/** A deployment as mecha's config.ts `deploymentNamed` reads it. */
export type ReachedDeployment = { name: string; effects: Record<string, Sink> };

/** One with its section, whose `ai` names its models. */
export type SectionedDeployment = ReachedDeployment & { section: { ai?: unknown } };

/** mecha's expand.ts `references`. */
export type References = (s: string) => { name: string; required: boolean }[];

/** The secret names effects.json declares: the handlers' and the credentials'. */
export function declaredSecrets(manifest: string): string[] {
  const effects = (JSON.parse(manifest) as { effects: Record<string, { secrets?: string[]; credential?: { secret: string } }> }).effects;
  return [...new Set(Object.values(effects).flatMap((e) => [...(e.secrets ?? []), ...(e.credential ? [e.credential.secret] : [])]))].sort();
}

/** The dispatcher's secrets: those of the effects the deployment reaches,
 * since the object settles any other not deployed and never dispatches it
 * (mecha's config.ts notDeployed); the variables their sinks' references
 * require; and the AI settings its routed tiers read (mecha's
 * routedSettings), each deployment's choice of route, and the variables its
 * models' references require. `optional` are the variables their references
 * default, which the release carries where its environment holds them and
 * nothing requires. */
export function dispatcherSecrets(
  manifest: string,
  settings: Record<string, unknown>,
  deployment: ReachedDeployment & { section?: { ai?: unknown } },
  references: References,
): { required: string[]; optional: string[] } {
  const { effects } = JSON.parse(manifest) as { effects: Record<string, unknown> };
  const reached = Object.keys(effects).filter((name) => {
    if (!Object.hasOwn(deployment.effects, name)) throw new Error(`deployment ${deployment.name} names no sink for effect ${name}: generate the app`);
    const sink = deployment.effects[name];
    return sink !== null && !("deployed" in sink);
  });
  // The gateway expands the default model and endpoint at discovery; other
  // routes need their variables only when a request or secret selects them.
  const expanded = (o: unknown): string[] =>
    typeof o === "string" ? [o] : typeof o === "object" && o !== null ? [(o as { model?: unknown }).model, (o as { endpoint?: unknown }).endpoint].filter((x): x is string => typeof x === "string") : [];
  const tiers = Object.values(((deployment.section?.ai as { models?: Record<string, Record<string, unknown>> } | undefined)?.models) ?? {}).flatMap((m) => Object.values(m));
  const routed = (o: unknown): o is { routes: Record<string, unknown>; requestRoute?: string } => typeof o === "object" && o !== null && "routes" in o;
  const models = tiers.flatMap(o => !routed(o) ? expanded(o) : o.requestRoute ? expanded(o.routes[o.requestRoute]) : []).flatMap(references);
  const routes = tiers.filter(routed).flatMap(o => Object.entries(o.routes).filter(([name]) => name !== o.requestRoute)
    .flatMap(([, route]) => expanded(route))).flatMap(references).map(r => ({ ...r, required: false }));
  const named = [
    ...reached.flatMap((name) => Object.values(deployment.effects[name]!).flatMap((v) => typeof v === "string" ? references(v) : [])),
    ...models,
    ...routes,
  ];
  const deployed = Object.fromEntries(reached.map((name) => [name, effects[name]]));
  const required = new Set([...declaredSecrets(JSON.stringify({ effects: deployed })), ...named.filter((r) => r.required).map((r) => r.name), ...Object.keys(settings)]);
  return { required: [...required].sort(), optional: [...new Set(named.map((r) => r.name).filter((n) => !required.has(n)))].sort() };
}

/** Names a target's own listing holds, or throws what is missing. */
export function requireSecrets(declared: string[], held: string[], groups: string[][] = []): void {
  const missing = [...declared.filter((name) => !held.includes(name)),
    ...groups.filter(group => !group.some(name => held.includes(name))).map(group => group.join(" or "))];
  if (missing.length > 0) throw new Error(`the deployment holds no ${missing.join(", ")}, which its effects declare`);
}

/** `wrangler secret list`'s JSON, as names. */
export function wranglerSecretNames(listing: string): string[] {
  return (JSON.parse(listing) as { name: string }[]).map((s) => s.name);
}
