package test

import "github.com/bonisoft3/pronto"

code: pronto.#App & {
	meta:         {name: "native-delivery", description: "Library delivery", ir: sha256: "", targets: [], clocks: [], decisions: {}, tests: {}}
	state:        {entities: {}, pipelines: {}}
	capabilities: {hatches: {}, vendored: {}}
	surface: {
		screens: {
			discover: {basecoat: true, vercel: true, ssr: "spa", title: "Discover", route: "/", markup: "<main></main>", reads: [], forms: [], states: [], files: shared: []}
			away:     {ssr: "spa", title: "Away", route: "/away", markup: "<main></main>", reads: [], forms: [], states: [], files: shared: []}
		}
		handlers: {}
		flows:    {}
	}
}
let C = code
let S = (pronto.#shellConfig & {"code": C}).out
out: {app: C.meta.name, server: false, tables: [], migrations: [], routes: S.routes, local: S.local, seed: S.seed, schema: S.schema, types: S.types, carriers: S.carriers, if S.hostDom != _|_ {hostDom: S.hostDom}, if S.preferences != _|_ {preferences: S.preferences}}
