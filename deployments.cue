package pronto

import (
	"encoding/json"
	"list"
	"regexp"
	"strings"

	mechaCluster "github.com/bonisoft3/pronto/clusters:mecha"
)

// What a deployment may touch (docs/release-targets.md#deployments): stand-ins
// and fake keys, providers' test accounts, or real accounts.
#DeploymentTier: "dev" | "sandbox" | "production"

// A string a running deployment expands from its environment, in expand.ts's forms
// (libraries/mecha/services/airlock/expand.ts): $NAME, ${NAME},
// ${NAME:-default} and $$, a `$` that starts no name staying literal.
#Expandable: =~#"^([^$]|\$\$|\$\{[A-Za-z_][A-Za-z0-9_]*(:-[^$}]*)?\}|\$[A-Za-z_]|\$[^{$A-Za-z_]|\$$)*$"#

// A value the deployment's environment supplies: a string holding at least
// one reference, a `$$` being a dollar and none, held to #Expandable where
// every string of config.json is.
#EnvReference: =~#"(^|[^$])(\$\$)*\$(\{[A-Za-z_][A-Za-z0-9_]*(:-[^$}]*)?\}|[A-Za-z_])"#

// An https origin a reference completes: one opening with the scheme, or
// with the reference that supplies it.
#OriginReference: #EnvReference & =~#"^(https://|\$\{[A-Za-z_]|\$[A-Za-z_])"#

// The variables a string's references name, those with a default among
// them, and those without one, which the environment must set.
#References: {
	s: string
	let plain = strings.Replace(s, "$$", "", -1)
	let pattern = #"\$(\{([A-Za-z_][A-Za-z0-9_]*)(:-[^}]*)?\}|([A-Za-z_][A-Za-z0-9_]*))"#
	let found = [if plain =~ pattern for m in regexp.FindAllSubmatch(pattern, plain, -1) {m}][0:]
	out: [for m in found {m[2] + m[4]}]
	required: [for m in found if m[3] == "" {m[2] + m[4]}]
}

// The targets that run the stand-ins, the compose stack's simulators, in a
// vendor's place: the dev cycle's, and k8s, which runs them as bridges. A
// dev-tier deployment reaches stand-ins, so it runs on one of these.
#SimulatorTargets: ["compose", "host", "k8s"]

// What one deployment may set apart from another of the same target: its runtime
// configuration, never its code. A layer holds nothing else, so every deployment of
// one target runs one asset, and moving it from sandbox to production changes
// configuration alone.
#DeploymentLayer: {
	flags?: [string]: string
	effects?: [string]: sink?: {
		origin?: mechaCluster.#Origin | #OriginReference
		bridge?: string
		ai?:     mechaCluster.#AiModality
		tier?:   mechaCluster.#AiBackendTier
	}
	// Who may sign in: a subset of capabilities.auth.providers, none to turn
	// sign-in off, and the broker standing in for those it brokers (mecha's
	// services/auth/deployment.ts).
	identity?: {
		providers?: [...=~"^[a-z][a-z0-9]*$"] & list.UniqueItems()
		broker?:    =~"^https://[A-Za-z0-9.-]+(:[0-9]+)?$" | #OriginReference
		// What a passkey may do here (capabilities.auth.passkeys), which
		// enrolls only where the program does.
		passkeys?: "signup" | "enrolled" | "step-up" | "off"
		// The keys each of capabilities.auth.exchange signs with
		// (docs/identity.md#token-exchange): an Ed25519 public key, or a
		// shared secret's variable in the dev deployment, whose tokens a
		// simulator signs; `iss` and `aud` checked where named, as stated.
		exchange?: [=~"^[a-z][a-z0-9]*$"]: {
			keys: [#ExchangeKey, ...#ExchangeKey]
			issuer?:   string & !="" & !~"\\$"
			audience?: string & !="" & !~"\\$"
		}
	}
	// Whether the conversions meta.ads.buy declares are sent (#TierDefaults).
	conversions?: bool
	// Its models over its target's defaults, per modality and tier (mecha's
	// services/airlock/ai-models.ts); a backend tier routed by a setting
	// only on cloudflare, whose dispatcher reads its environment per call.
	ai?: mechaCluster.#AiEdgeOverrides
	// How many effects its airlock runs at once, one unless stated (mecha's
	// services/airlock/config.ts MAX_CONCURRENCY).
	airlock?: concurrency: int & >=1 & <=10
}

// A running instance of the app beside the dev deployment launch and integrate run.
#Deployment: {
	target:     #Target
	tier:       #DeploymentTier
	domain?:    string
	ssrOrigin?: string
	// The infrastructure it runs as, its Workers' on cloudflare, its
	// namespace's on k8s, its service's on gcp: `<meta.name>-<deployment>`
	// unless stated.
	name?: string
	// The app-relative SOPS file its keys are decrypted from.
	secrets?: =~"^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*$" & !~"(^|/)\\.\\.(/|$)"
	with?:    #DeploymentLayer
}

// The tier policies pronto ships, as defaults of meta.tiers an app reads and
// may override there: the dev tier offers no sign-in, its stand-ins standing
// in for every provider, so its passkeys sign up, and conversions are sent
// from dev, to the ads simulator, and production, never sandbox.
#TierDefaults: {
	// Whether capabilities.auth declares providers.
	signIn: bool
	// capabilities.auth.passkeys.
	passkeys: *"signup" | "enrolled" | "step-up" | "off"
	// Whether meta.ads.buy declares conversions.
	conversions: bool
	out: {
		dev: {
			if signIn {identity: providers: *[] | [...string]}
			if passkeys != "signup" {identity: passkeys: *"signup" | "enrolled" | "step-up" | "off"}
			if conversions {conversions: *true | bool}
		}
		sandbox: {if conversions {conversions: *false | bool}}
		production: {if conversions {conversions: *true | bool}}
	}
}

// An Ed25519 key is its 32 raw bytes in base64, public and so stated in
// place; a shared secret is never stated, only the variable holding it.
#ExchangeKey: {alg: "EdDSA", key: =~"^[A-Za-z0-9+/_-]{43}=?$"} | {alg: "HS256", key: #EnvReference}

// A layer's facts by path, so two layers are compared fact by fact.
#LayerLeaves: {
	layer: _
	out: {
		if layer.flags != _|_ for k, v in layer.flags {"flags.\(k)": v}
		if layer.effects != _|_ for n, e in layer.effects if e.sink != _|_ for f, v in e.sink {"effects.\(n).sink.\(f)": v}
		if layer.identity != _|_ for f, v in layer.identity {"identity.\(f)": v}
		if layer.conversions != _|_ {conversions: layer.conversions}
		if layer.airlock != _|_ {"airlock.concurrency": layer.airlock.concurrency}
		if layer.ai != _|_ for m, ts in layer.ai for t, v in ts {"ai.\(m).\(t)": v}
	}
}

// A bridge or the AI gateway as the airlock's daprd reaches it: its address
// on the mesh, and the variable mecha's airlock-mesh names it by where it is
// elsewhere (the host's).
#MeshPeer: {
	let P = self
	sink:    _
	bridges: _
	let at = P.sink
	out: [
		if at.bridge != _|_ if P.bridges[at.bridge] != _|_ {
			let b = P.bridges[at.bridge]
			url: "http://\(b.container):\(b.port)\([if b.action != _|_ {"/actions/\(b.action)"}, ""][0])"
			env: "BRIDGE_\(strings.ToUpper(strings.Replace(b.name, "-", "_", -1)))_URL"
		},
		if at.ai != _|_ {{url: "http://tsbifrost:\(mechaCluster.#TsBifrostPort)", env: "TSBIFROST_URL"}},
		null,
	][0]
}

// An effect's sink as config.json carries it: an origin, a bridge or the AI
// gateway with the URL its daprd endpoint dials. A bridge the deployment's
// target does not run is marked `deployed: false`, and the airlock settles the
// effect not deployed.
#SinkConfig: {
	let S = self
	sink:     _
	bridges:  _
	deployed: bool
	let at = S.sink
	let peer = (#MeshPeer & {sink: S.sink, bridges: S.bridges}).out
	out: [
		if at.origin != _|_ {{origin: at.origin}},
		if at.bridge != _|_ if peer != null if S.deployed {{bridge: at.bridge, url: "${\(peer.env):-\(peer.url)}"}},
		if at.bridge != _|_ if peer != null if !S.deployed {{bridge: at.bridge, deployed: false}},
		if at.ai != _|_ {{ai: at.ai, tier: [if at.tier != _|_ {at.tier}, "cheap"][0], url: "${\(peer.env):-\(peer.url)}"}},
		null,
	][0]
}

// Every deployment of the app and the configuration each runs, as config.json
// carries it: a whole section per deployment, which a runtime takes by the
// name PRONTO_DEPLOYMENT gives it.
//
// The deployments are `dev`, the one launch and integrate run, the declared
// ones, and for each of meta.targets no declared one releases to, its
// production deployment, named after it and running as the app (meta.targets
// is their shorthand). A deployment's configuration is the program's unified
// with tiers[d.tier] and d.with: two layers stating one fact apart are
// refused, naming both, so each fact has one owner.
//
// An effect whose sink the program states is shared, and a layer may only
// restate it; one the program leaves to its layers is each deployment's.
#Deployments: {
	let C = self
	meta:    _
	effects: _
	bridges: _
	flags?: [string]: _
	// capabilities.auth.providers.
	providers: [...string]
	// capabilities.auth.exchange.
	exchanges: [...string]
	// capabilities.auth.passkeys.
	passkeys: "signup" | "enrolled" | "step-up" | "off"
	// Whether capabilities.auth.stepUp.external requires level "strong".
	strongStepUp: *false | bool
	// Whether capabilities.ai is declared.
	ai: bool
	// capabilities.ai's tiers per modality it declares.
	aiTiers: [mechaCluster.#AiModality]: [...string]
	// capabilities.ai.models: every deployment's, which a layer may restate
	// and never change.
	aiModels: _
	// Whether meta.ads.buy declares conversions.
	conversions: bool
	// The effects that send them (#conversionEffects).
	conversionEffects: [...string]

	_declared:  [if C.meta.deployments != _|_ {C.meta.deployments}, {}][0]
	_tiers:     [if C.meta.tiers != _|_ {C.meta.tiers}, {}][0]
	_targetSet: {for t in C.meta.targets {(t): true}}
	// The page's cluster runs in the tab or under Deno (mecha-browser's
	// cluster.ts), whose /auth/oidc offers no provider.
	_authless: ["pages", "deno"]

	deployments: {
		dev: {tier: "dev", target: "compose"}
		for t in C.meta.targets if C._declared[t] == _|_ if len([for _, d in C._declared if d.target == t {d}]) == 0 {(t): {tier: "production", target: t, name: C.meta.name}}
		for n, d in C._declared if n != "dev" {(n): d, (n): name: *"\(C.meta.name)-\(n)" | string}
	}
	// Whether a deployment runs a declared bridge: a dev-tier one, where the
	// bridge has a simulator; any other, where its target is one of the
	// bridge's.
	_runs: {for cn, c in C.deployments {(cn): {for b, x in C.bridges {(b): [if c.tier == "dev" {x.simulator != _|_}, list.Contains(x.targets, c.target)][0]}}}}

	// Each layer once, by where it is written.
	_layers: {
		for t, l in C._tiers {"tiers.\(t)": l}
		for n, d in C._declared if d.with != _|_ {"deployments.\(n).with": d.with}
	}
	// The bridges some layer reaches.
	_layerBridges: {for _, l in C._layers if l.effects != _|_ for _, e in l.effects if e.sink.bridge != _|_ {(e.sink.bridge): true}}

	// Each effect's sink as the program states it.
	_top: {for n, x in C.effects {
		(n): {
			if x.sink.origin != _|_ {origin: x.sink.origin}
			if x.sink.bridge != _|_ {bridge: x.sink.bridge}
			if x.sink.ai != _|_ {ai: x.sink.ai, tier: x.sink.tier}
		}
	}}

	_resolved: {for cn, c in C.deployments {
		(cn): {
			let tierLeaves = (#LayerLeaves & {layer: [if C._tiers[c.tier] != _|_ {C._tiers[c.tier]}, {}][0]}).out
			let ownLeaves = (#LayerLeaves & {layer: [if c.with != _|_ {c.with}, {}][0]}).out
			conflicts: [for k, v in tierLeaves if ownLeaves[k] != _|_ if json.Marshal(v) != json.Marshal(ownLeaves[k]) {
				"deployment \(cn): tiers.\(c.tier) states \(k) \(json.Marshal(v)) and deployments.\(cn).with states \(json.Marshal(ownLeaves[k])): a fact has one owner"
			}]
			leaves: {
				for k, v in tierLeaves {(k): v}
				for k, v in ownLeaves if tierLeaves[k] == _|_ {(k): v}
			}

			effects: {if c.target != "pages" for n, x in C.effects {
				let stated = {for f in ["origin", "bridge", "ai", "tier"] if leaves["effects.\(n).sink.\(f)"] != _|_ {(f): leaves["effects.\(n).sink.\(f)"]}}
				let top = C._top[n]
				let shared = len(top) > 0
				let named = stated.origin != _|_ || stated.bridge != _|_ || stated.ai != _|_
				// A layer restating a shared sink restates all of it: an AI
				// sink without a tier is the cheap one, as the program's is.
				let sinkFields = ["origin", "bridge", "ai", "tier"]
				let full = {for f in sinkFields if stated[f] != _|_ {(f): stated[f]}, if stated.ai != _|_ if stated.tier == _|_ {tier: "cheap"}}
				(n): {
					restated: [if shared if named if len([for f in sinkFields if (full[f] != _|_) != (top[f] != _|_) {f}])+len([for f in sinkFields if full[f] != _|_ if top[f] != _|_ if full[f] != top[f] {f}]) > 0 {json.Marshal(full)}]
					// The program's where it states one, a layer differing refused
					// (restated). Indexed: CUE refuses a conditional on the
					// program's sink, which a consumer of `at` reaches again.
					at: [[if named {stated}, null][0], top][list.Min([1, len(top)])]
					fromLayer: named && !shared
				}
			}}
			identity: {
				let offered = leaves["identity.providers"]
				if offered != _|_ {providers: offered}
				if offered == _|_ {providers: C.providers}
				if leaves["identity.broker"] != _|_ {broker: leaves["identity.broker"]}
				let mode = [if leaves["identity.passkeys"] != _|_ {leaves["identity.passkeys"]}, C.passkeys][0]
				if mode != "signup" {passkeys: mode}
				if leaves["identity.exchange"] != _|_ {exchange: leaves["identity.exchange"]}
			}
			if C.conversions {conversions: leaves.conversions}
			ai: {for m in ["text", "image"] {
				(m): {
					for t in ["device", "cheap", "heavy"] if leaves["ai.\(m).\(t)"] != _|_ {(t): leaves["ai.\(m).\(t)"]}
					if C.aiModels[m] != _|_ for t, v in C.aiModels[m] if leaves["ai.\(m).\(t)"] == _|_ {(t): v}
				}
			}}
			aiRestated: [if C.aiModels != _|_ for m, ts in C.aiModels for t, v in ts if leaves["ai.\(m).\(t)"] != _|_ if json.Marshal(v) != json.Marshal(leaves["ai.\(m).\(t)"]) {"ai.\(m).\(t)"}]
		}
	}}

	config: {
		deployments: {for cn, c in C.deployments {
			let r = C._resolved[cn]

			// A deployment sending no conversions reaches none of their
			// sinks, so its airlock settles each not deployed.
			let sinks = {for n, e in r.effects {
				(n): [
					if list.Contains(C.conversionEffects, n) if !r.conversions {null},
					(#SinkConfig & {sink: e.at, bridges: C.bridges, deployed: [if e.at != null if e.at.bridge != _|_ if C._runs[cn][e.at.bridge] != _|_ {C._runs[cn][e.at.bridge]}, true][0]}).out,
				][0]
			}}
			(cn): {
				tier:   c.tier
				target: c.target
				if c.domain != _|_ {domain: c.domain}
				if c.ssrOrigin != _|_ {ssrOrigin: c.ssrOrigin}
				if c.secrets != _|_ {secrets: c.secrets}
				if C.flags != _|_ {flags: {for k, f in C.flags {
					let v = r.leaves["flags.\(k)"]
					if v != _|_ {(k): v}
					if v == _|_ {(k): f.defaultVariant}
				}}}
				if len(sinks) > 0 {effects: sinks}
				if r.leaves["airlock.concurrency"] != _|_ {airlock: concurrency: r.leaves["airlock.concurrency"]}
				if len(C.providers)+len(C.exchanges) > 0 if !list.Contains(C._authless, c.target) {identity: r.identity}
				if C.conversions {conversions: r.conversions}
				// Its models: the tiers capabilities.ai declares, and the
				// program's and its layers' overrides of its defaults.
				if C.ai {
					ai: {
						for m, ts in C.aiTiers {(m): ts}
						let models = {for m, ts in r.ai if len(ts) > 0 {(m): ts}}
						if len(models) > 0 {"models": models}
					}
				}
			}
		}}
	}

	// The variables each deployment's references name, whether or not one
	// has a default.
	references: {for cn, s in C.config.deployments {
		(cn): list.SortStrings([for v, _ in {
			for x in C._strings if strings.HasPrefix(x.at, "deployments.\(cn).") for r in (#References & {s: x.value}).out {(r): true}
		} {v}])
	}}

	// The variables each deployment's AI models reference, which its gateway
	// expands.
	aiReferences: {for cn, _ in C.config.deployments {
		(cn): list.SortStrings([for v, _ in {
			for x in C._strings if strings.HasPrefix(x.at, "deployments.\(cn).ai.") for r in (#References & {s: x.value}).out {(r): true}
		} {v}])
	}}

	// The variables each deployment's identity references, which its auth
	// service expands.
	identityReferences: {for cn, _ in C.config.deployments {
		(cn): list.SortStrings([for v, _ in {
			for x in C._strings if strings.HasPrefix(x.at, "deployments.\(cn).identity.") for r in (#References & {s: x.value}).out {(r): true}
		} {v}])
	}}

	// What each deployment's runtime requires of its environment: the keys of
	// the effects it reaches (mecha's config.ts reaches), handlers' and
	// credentials', which its airlock reads; and the references without a
	// default its sinks name, which its daprd expands. Those with a default
	// alone it takes where the environment sets them (meshDefaulted).
	keys: {for cn, s in C.config.deployments {
		(cn): {
			let named = {for x in C._strings if strings.HasPrefix(x.at, "deployments.\(cn).effects.") for r in (#References & {s: x.value}).out {(r): true}}
			airlock: list.SortStrings([for k, _ in {
				if s.effects != _|_ for e, at in s.effects if at != null if at.deployed == _|_
				let x = C.effects[e]
				for k in list.Concat([x._envSecrets, [if x.sink.credential != _|_ {x.sink.credential.secret}]]) {(k): true}
			} {k}])
			mesh: list.SortStrings([for v, _ in {
				for x in C._strings if strings.HasPrefix(x.at, "deployments.\(cn).effects.") for r in (#References & {s: x.value}).required {(r): true}
			} {v}])
			meshDefaulted: list.SortStrings([for v, _ in named if !list.Contains(mesh, v) {v}])
		}
	}}

	// Every string config.json holds, by where a running deployment would read it.
	_strings: list.Concat([
		[for cn, s in C.config.deployments for f in ["domain", "ssrOrigin", "secrets"] if s[f] != _|_ {deployment: cn, at: "deployments.\(cn).\(f)", value: s[f]}],
		[for cn, s in C.config.deployments if s.effects != _|_ for n, e in s.effects if e != null for f, v in e if (v & string) != _|_ {deployment: cn, at: "deployments.\(cn).effects.\(n).\(f)", value: v}],
		[for cn, s in C.config.deployments if s.identity.broker != _|_ {deployment: cn, at: "deployments.\(cn).identity.broker", value: s.identity.broker}],
		[for cn, s in C.config.deployments if s.identity.exchange != _|_ for x, e in s.identity.exchange for i, k in e.keys {deployment: cn, at: "deployments.\(cn).identity.exchange.\(x).keys[\(i)].key", value: k.key}],
		[for cn, s in C.config.deployments if s.ai.models != _|_ for m, ts in s.ai.models for t, v in ts
		for f, x in {if (v & string) != _|_ {model: v}, if (v & string) == _|_ for k, y in v if (y & string) != _|_ {(k): y}} {
			deployment: cn, at: "deployments.\(cn).ai.models.\(m).\(t).\(f)", value: x
		}],
	])

	violations: list.Concat([
		[for w, l in C._layers if l.flags != _|_ for k, v in l.flags if C.flags[k] == _|_ {"\(w): unknown flag \(k)"}],
		[for w, l in C._layers if l.flags != _|_ for k, v in l.flags if C.flags[k] != _|_ if C.flags[k].variants[v] == _|_ {"\(w): flag \(k) has no variant \(v)"}],
		[for n, _ in C._declared if n == "dev" {
			"deployment dev is reserved: it is the deployment launch and integrate run"
		}],
		[for n, _ in C._declared if n !~ "^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$" {
			"deployment \(n) is not a DNS label"
		}],
		[for n, d in C.deployments if n != "dev" if n =~ "^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$" if d.name !~ "^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$" {
			"deployment \(n) runs as \(d.name), which is not a DNS label"
		}],
		// A deployment's release rule is named after it, beside its target's.
		[for n, d in C._declared if (n & #Target) != _|_ if n != d.target {
			"deployment \(n) is named after target \(n) and releases to \(d.target): name it after neither or after its own"
		}],
		// meta.targets names the assets the app builds, a deployment the
		// asset it runs.
		[for n, d in C._declared if C._targetSet[d.target] == _|_ {
			"deployment \(n) releases to \(d.target), which meta.targets does not name"
		}],
		// Two deployments of one target named alike would release over each
		// other.
		[for t, _ in C._targetSet for nm, ds in {for n, d in C.deployments if d.target == t {(d.name): (n): true}} if len(ds) > 1 {
			"deployments \(strings.Join([for n, _ in ds {n}], " and ")) of \(t) are both named \(nm): name each its own with `name`"
		}],
		// A gcp release names its run account `<name>-run`, which Google
		// holds to 6 to 30 characters (GCP.deployment).
		[for n, d in C.deployments if d.target == "gcp" if len(d.name) < 2 || len(d.name) > 26 {
			"deployment \(n) runs as \(d.name), whose gcp run account \(d.name)-run is not 6 to 30 characters: name it with `name`"
		}],
		// `--` parts a gcp deployment's name from its previews'.
		[for n, d in C.deployments if d.target == "gcp" if strings.Contains(d.name, "--") {
			"deployment \(n) runs as \(d.name), whose `--` a gcp release parts a deployment from its preview by: name it with `name`"
		}],
		// The k8s and gcp releases register the broker's clients and route
		// the domain before anything they run could expand a reference.
		[for n, sec in C.config.deployments if sec.target == "k8s" || sec.target == "gcp"
		for f, v in {if sec.identity.broker != _|_ {"identity.broker": sec.identity.broker}, if sec.domain != _|_ {domain: sec.domain}}
		if len((#References & {s: v}).out) > 0 {
			"deployments.\(n).\(f) is a reference, which a \(sec.target) release, reading it before anything it runs could expand it, does not: write it out"
		}],
		// A k8s release's gateway host is otherwise <name>.<domainSuffix> of
		// the cluster environment it is handed, which its verify cannot know.
		[for n, d in C.deployments if d.target == "k8s" if [if d.domain != _|_ {d.domain}, ""][0] == "" {
			"deployment \(n) states no domain, the host a k8s release serves its gateway at and its verify checks: \([if C._declared[n] != _|_ {"state it"}, "declare it in meta.deployments"][0]) with `domain`"
		}],
		// Cloud Run maps the domain release.cue's GCP names.
		[for n, d in C._declared if d.target == "gcp" if d.domain != _|_ {
			"deployment \(n) names a domain, which a gcp release maps from release.cue's GCP.domain: state it there"
		}],
		// The k8s release runs the AI gateway only among the stand-ins.
		[for n, s in C.config.deployments if s.target == "k8s" if s.tier != "dev" if s.effects != _|_ for e, at in s.effects if at != null if at.ai != _|_ {
			"deployment \(n) reaches the AI gateway for effect \(e), and a k8s release runs it only among a dev-tier deployment's stand-ins: give the deployment another sink for it"
		}],
		[for n, d in C._declared if d.tier == "dev" if !list.Contains(#SimulatorTargets, d.target) {
			"deployment \(n) is of tier dev, whose sinks are stand-ins, and \(d.target) runs none: a dev-tier deployment runs on \(strings.Join([for t in #SimulatorTargets if (t & #Target) != _|_ {t}], " or "))"
		}],
		[for n, d in C._declared if d.with.identity != _|_ if list.Contains(C._authless, d.target) {
			"deployments.\(n).with names identity, but \(d.target) runs no sign-in service"
		}],
		[for w, l in C._layers if l.effects != _|_ for n, e in l.effects if e.sink != _|_
		let k = len([for f in ["origin", "bridge", "ai"] if e.sink[f] != _|_ {f}]) if k != 1 {
			"\(w): effect \(n)'s sink names \([if k == 0 {"none"}, "more than one"][0]) of origin, bridge and ai: a layer's sink names exactly one"
		}],
		[for w, l in C._layers if l.effects != _|_ for n, e in l.effects if e.sink.tier != _|_ if e.sink.ai == _|_ {
			"\(w): effect \(n)'s sink names an AI tier and no ai"
		}],
		[for w, l in C._layers if l.effects != _|_ for n, _ in l.effects if C.effects[n] == _|_ {
			"\(w) names effect \(n), which the program does not declare"
		}],
		[for w, l in C._layers if l.identity != _|_ if len(C.providers)+len(C.exchanges) == 0 {
			"\(w) names identity, but capabilities.auth declares no providers or exchange"
		}],
		[for w, l in C._layers if l.identity.exchange != _|_ for x, _ in l.identity.exchange if !list.Contains(C.exchanges, x) {
			"\(w) names exchange \(x), which capabilities.auth.exchange does not declare"
		}],
		// A shared secret is anyone's who reads it, and only the local stack's
		// auth service is given a deployment's variables: a released
		// deployment takes an asymmetric key alone.
		[for cn, s in C.config.deployments if s.identity.exchange != _|_ if s.tier != "dev" for x, e in s.identity.exchange for k in e.keys if k.alg == "HS256" {
			"deployment \(cn) verifies exchange \(x) with a shared secret, which only the dev deployment takes: name its Ed25519 key"
		}],
		[for w, l in C._layers if l.identity.passkeys != _|_ if l.identity.passkeys == "enrolled" if C.passkeys != "enrolled" {
			"\(w) enrolls passkeys, which capabilities.auth.passkeys does not: a deployment enrolls only where the program does"
		}],
		[for cn, s in C.config.deployments if s.identity.passkeys != _|_ if s.identity.passkeys == "enrolled" if len(s.identity.providers) == 0 {
			"deployment \(cn) enrolls passkeys and offers no provider to make an account through: give it a provider, or let its passkeys sign up (with: identity: passkeys: \"signup\")"
		}],
		[for cn, s in C.config.deployments if s.identity.passkeys != _|_ if s.identity.passkeys == "step-up" if len(s.identity.providers) == 0 {
			"deployment \(cn) restricts passkeys to step-up and offers no provider to sign in through: give it a provider, or let its passkeys sign up (with: identity: passkeys: \"signup\")"
		}],
		[for cn, s in C.config.deployments if s.identity.passkeys != _|_ if s.identity.passkeys == "off" if len(s.identity.providers) == 0 {
			"deployment \(cn) turns passkeys off and offers no provider to sign in through: give it a provider, or let its passkeys sign up (with: identity: passkeys: \"signup\")"
		}],
		[for cn, s in C.config.deployments if C.strongStepUp if s.identity.passkeys != _|_ if s.identity.passkeys == "off" {
			"deployment \(cn) turns passkeys off, but capabilities.auth.stepUp.external requires level \"strong\", which needs a passkey"
		}],
		[for w, l in C._layers if l.identity.providers != _|_ for p in l.identity.providers if !list.Contains(C.providers, p) {
			"\(w) offers sign-in through \(p), which capabilities.auth.providers does not declare"
		}],
		[for w, l in C._layers if l.conversions != _|_ if !C.conversions {
			"\(w) sets conversions, but meta.ads.buy declares none"
		}],
		[for w, l in C._layers if l.airlock != _|_ if len(C.effects) == 0 {
			"\(w) sets airlock.concurrency, but the program declares no effect"
		}],
		[for cn, r in C._resolved if r.leaves["airlock.concurrency"] != _|_ if list.Contains(["cloudflare", "pages", "deno"], C.deployments[cn].target) {
			"deployment \(cn) sets airlock.concurrency, which \(C.deployments[cn].target) does not read: state it for the other deployments alone"
		}],
		[for _, r in C._resolved for m in r.conflicts {m}],
		[for cn, r in C._resolved for n, e in r.effects for f in e.restated {
			"deployment \(cn): effect \(n)'s sink is the program's \(json.Marshal(C._top[n])), which every deployment shares, and its layers state \(f)"
		}],
		[for cn, r in C._resolved for n, e in r.effects if e.at == null || len([for f in ["origin", "bridge", "ai"] if e.at[f] != _|_ {f}]) == 0 {
			"deployment \(cn) names no sink for effect \(n)"
		}],
		[for cn, r in C._resolved for n, e in r.effects if e.at != null if len([for f in ["origin", "bridge", "ai"] if e.at[f] != _|_ {f}]) > 1 {
			"deployment \(cn): effect \(n)'s sink names more than one of origin, bridge and ai"
		}],
		[for cn, r in C._resolved for n, e in r.effects if e.at != null if e.at.tier != _|_ if e.at.ai == _|_ {
			"deployment \(cn): effect \(n)'s sink names an AI tier and no ai"
		}],
		[for cn, r in C._resolved for n, e in r.effects if e.fromLayer if e.at.bridge != _|_ if C.bridges[e.at.bridge] == _|_ {
			"deployment \(cn): effect \(n) reaches undeclared bridge: \(e.at.bridge)"
		}],
		// A bridge a layer names is one the deployment runs: on the stand-ins,
		// one with a simulator; elsewhere, one naming the deployment's target.
		[for cn, r in C._resolved for n, e in r.effects if e.fromLayer if e.at.bridge != _|_ if C._runs[cn][e.at.bridge] != _|_ if !C._runs[cn][e.at.bridge] {
			[
				if C.deployments[cn].tier == "dev" {"deployment \(cn) reaches bridge \(e.at.bridge) for effect \(n), which has no simulator"},
				"deployment \(cn) reaches bridge \(e.at.bridge) for effect \(n) on \(C.deployments[cn].target), which \(e.at.bridge) does not name in its targets",
			][0]
		}],
		[for cn, r in C._resolved for n, e in r.effects if e.fromLayer if e.at.ai != _|_ if !C.ai {
			"deployment \(cn): effect \(n) reaches AI modality \(e.at.ai) without capabilities.ai declared"
		}],
		[for w, l in C._layers if C.ai if l.effects != _|_ for n, e in l.effects if e.sink.ai != _|_
		let tier = [if e.sink.tier != _|_ {e.sink.tier}, "cheap"][0]
		if !list.Contains([if C.aiTiers[e.sink.ai] != _|_ {C.aiTiers[e.sink.ai]}, []][0], tier) {
			"\(w): effect \(n) reaches AI \(e.sink.ai) tier \(tier), which is not declared in capabilities.ai.\(e.sink.ai)"
		}],
		[for w, l in C._layers if l.ai != _|_ if !C.ai {
			"\(w) names ai, but capabilities.ai is not declared"
		}],
		[for w, l in C._layers if C.ai if l.ai != _|_ for m, ts in l.ai for t, _ in ts if !list.Contains([if C.aiTiers[m] != _|_ {C.aiTiers[m]}, []][0], t) {
			"\(w): ai.\(m).\(t) is not declared in capabilities.ai.\(m)"
		}],
		[for cn, r in C._resolved for f in r.aiRestated {
			"deployment \(cn): \(f) is capabilities.ai.models', which every deployment shares, and its layers state another"
		}],
		// Only the edge's dispatcher reads its environment per call; a
		// stack's is fixed when it starts.
		[for cn, r in C._resolved if C.deployments[cn].target != "cloudflare" for m, ts in r.ai for t, v in ts if (v & string) == _|_ if v.secret != _|_ {
			"deployment \(cn) routes ai.\(m).\(t) by \(v.secret), and only a cloudflare deployment's dispatcher reads a setting per call: name one model"
		}],
		[for cn, r in C._resolved for m, ts in r.ai for t, v in ts if (v & string) == _|_ if v.requestRoute != _|_ {
			if C.deployments[cn].target != "cloudflare" {
				"deployment \(cn): ai.\(m).\(t) request routes need a cloudflare deployment"
			}
			if v.routes[v.requestRoute] == _|_ {
				"deployment \(cn): ai.\(m).\(t) has no default route \(v.requestRoute)"
			}
		}],
		// A dev-tier deployment's keys are the program's: launch sets no
		// variable.
		[for x in C._strings if C.config.deployments[x.deployment].tier == "dev" for v in (#References & {s: x.value}).required {
			"\(x.at) names \(v) with no default, and a dev-tier deployment needs no variable set: write ${\(v):-<stand-in>}"
		}],
		[for s in C._strings if (s.value & #Expandable) == _|_ {
			"\(s.at) is \(json.Marshal(s.value)), which holds a reference that is not a supported form: write $NAME, ${NAME} or ${NAME:-default}, and $$ for a dollar"
		}],
	])
}

// The keys the app's sign-in providers take; Bluesky's client is the origin,
// so a deployment holds nothing of its.
#ProviderKeys: {
	code: _
	out: [if code.capabilities.auth != _|_ if code.capabilities.auth.providers != _|_ for p in code.capabilities.auth.providers if p != "bluesky" for k in ["CLIENT_ID", "CLIENT_SECRET", "ISSUER"] {"OIDC_\(strings.ToUpper(p))_\(k)"}]
}

// A target's rule run as one deployment: each command first loads its name
// as PRONTO_DEPLOYMENT, the facts it declares as the verb's flags would set
// them (SAY_<VERB>_ARGS_*, pronto's release-targets.md: --domain,
// --ssr-origin, --name), and where `decrypt` holds, its SOPS file into the
// environment, as `sops exec-env` would without quoting nu into a shell, by
// the sops the toolchain pins (distribution's #Tools). Per command, since
// each runs in its own nu. A deployment with a SOPS file takes
// its keys from it alone: every key the app names, and every variable any
// deployment's section references, is withheld from the caller's environment
// first, so one the file lacks is missing, never the caller's production value.
#DeploymentRule: {
	verb:       "release" | "verify"
	name:       string
	deployment: #Deployment
	platform:   string
	decrypt:    bool
	withheld: [...string]
	rule: {priority?: int, cmds: [...{do: string, use?: string}], ...}
	let args = {
		if deployment.domain != _|_ {DOMAIN: deployment.domain}
		if deployment.ssrOrigin != _|_ {SSR_ORIGIN: deployment.ssrOrigin}
		NAME: deployment.name
	}
	let load = "load-env \(json.Marshal({PRONTO_DEPLOYMENT: name, for k, v in args {"SAY_\(strings.ToUpper(verb))_ARGS_\(k)": v}})); "
	let hide = [if len(withheld) > 0 {"hide-env -i \(strings.Join(withheld, " ")); "}, ""][0]
	let sops = [if decrypt if deployment.secrets != _|_ {hide + "use tools.nu [run-mise]; load-env (run-mise exec -- sops decrypt --output-type json \(deployment.secrets) | from json | update cells { into string }); "}, ""][0]
	out: {
		if rule.priority != _|_ {priority: rule.priority}
		"platform": platform
		cmds: [for c in rule.cmds {
			if c.use != _|_ {use: c.use}
			do: sops + load + c.do
		}]
	}
}

// The release and verify rules of every deployment but dev, each its
// target's rule run as it (#DeploymentRule): at `verb@<deployment>`, and at
// `verb@<target>` for the one named after its target, as each of meta.targets
// no declared deployment releases to has. A target's own rule names no deployment, so
// a runtime it reaches refuses; `verb@<target>` with no deployment of that name
// refuses ahead of it, naming the app's deployments: none is inferred. A
// release decrypts the deployment's keys, a verify only names them.
#DeploymentRules: {
	let R = self
	deployments: [string]: #Deployment
	// Every key the app names (#DeploymentRule).
	withheld: [...string]
	// The target rules per verb, as the loop emits them.
	rulemap: [string]: [string]: _
	_ruled: {
		release: ["pages", "deno", "cloudflare", "docker", "k8s", "gcp"]
		verify: ["pages", "cloudflare", "docker", "k8s", "gcp"]
	}
	_listed: strings.Join([for n, d in R.deployments {"\(n) (\(d.target), \(d.tier))"}], ", ")
	out: {for verb, targets in _ruled {
		(verb): {
			for n, d in R.deployments if n != d.target if list.Contains(targets, d.target) {
				(n): (#DeploymentRule & {"verb": verb, name: n, deployment: d, platform: n, decrypt: verb == "release", withheld: R.withheld, rule: R.rulemap[verb][d.target]}).out
			}
			for t in targets if R.deployments[t] != _|_ {
				"deployment-\(t)": (#DeploymentRule & {"verb": verb, name: t, deployment: R.deployments[t], platform: t, decrypt: verb == "release", withheld: R.withheld, rule: R.rulemap[verb][t]}).out & {priority: -1, stop: true}
			}
			for t in targets if R.deployments[t] == _|_ if len([for _, d in R.deployments if d.target == t {d}]) > 0 {
				let msg = "\(verb)@\(t) runs the deployment named \(t), and none is: the deployments are \(R._listed); run one as ./saytw \(verb)@<name>"
				"no-deployment-\(t)": {platform: t, priority: -1, stop: true, cmds: [{do: "error make {msg: \(json.Marshal(msg))}"}]}
			}
		}
	}}
}
