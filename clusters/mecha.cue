// Pronto's cluster roster, by indirection: each file here re-exports one
// virtual-cluster implementation from its product home. Pronto owns the
// list; the implementations own themselves (mecha's lives in
// bonisoft3/mecha). Consumers import github.com/bonisoft3/pronto/clusters:<name>.
//
// The seam pronto relies on: #Cluster is the compose topology with every
// service an addressable field — escape hatches unify services in, and the
// emitter derives the data plane from the program against it: migrations in
// mecha's canonical order (seeding pipeline-written singletons, since
// pipelines only fire on CDC), CDC for all server-side entities, and one
// idempotent stream transform per program pipeline. Schema evolution
// (pgroll) is mecha's reserved surface.
package mecha

import (
	"github.com/bonisoft3/mecha/packages/flagd"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"strings"
	impl "github.com/bonisoft3/mecha:cluster"
	ivm "github.com/bonisoft3/mecha/packages/incremental-views:incremental_views"
	pljs "github.com/bonisoft3/mecha/services/database/pljs"
	toolchain "github.com/bonisoft3/mecha/toolchain"
)

// A host tool's postinstall runs the recipe the roster carries in [vars] as
// postinstall_<name>, read from the config that declares the tool: inline,
// PostgreSQL's passes the 8191 characters cmd.exe runs on Windows. Both are
// base64: neither cmd.exe nor sh reads the loader's $env, and mise expands
// no $name in a var.
_nuPostinstall: {
	name: string
	let _f = ".postinstall-\(name).nu"
	let _l = ".postinstall-\(name).load.nu"
	let _loader = "open $env.MISE_CONFIG_FILE | get vars.postinstall_\(name) | decode base64 | decode utf-8 | save -f \(_f); ^nu \(_f); rm -f \(_f)"
	out: "nu -c \"'\(base64.Encode(null, _loader))' | decode base64 | decode utf-8 | save -f \(_l); ^nu \(_l); rm -f \(_l)\""
}

// A string as a nushell expression: base64, since the parser counts quotes
// and brackets inside raw strings.
_nuString: {
	v:   string
	out: "('\(base64.Encode(null, v))' | decode base64 | decode utf-8)"
}

_postgrestScript: #"""
	if $nu.os-info.name == "macos" {
	  let bin = ($env.MISE_TOOL_INSTALL_PATH | path join "postgrest")
	  ^install_name_tool -change /opt/homebrew/opt/libpq/lib/libpq.5.dylib "@executable_path/../../\#(_postgresTool)/\#(_postgresVersion)/lib/libpq.5.dylib" $bin
	  ^install_name_tool -change /usr/local/opt/libpq/lib/libpq.5.dylib "@executable_path/../../\#(_postgresTool)/\#(_postgresVersion)/lib/libpq.5.dylib" $bin
	  ^codesign --force -s - $bin
	}
	"""#

_postgresScript: #"""
	let os = (match $nu.os-info.name { "macos" => "macos", "windows" => "windows", _ => "linux" })
	let dlext = (match $os { "macos" => "dylib", "windows" => "dll", _ => "so" })
	let pg_dir = $env.MISE_TOOL_INSTALL_PATH
	let tmp = ($nu.temp-dir | path join $"mise-pg-build-($nu.pid)-(random int 1000..9999)")
	mkdir $tmp
	try {
	  let pljs = ($tmp | path join "pljs")
	  ^git clone --depth 1 --branch \#(pljs.#Source.tag) --recurse-submodules \#(pljs.#Source.repo) $pljs
	  let pljs_rev = (^git -C $pljs rev-parse HEAD | str trim)
	  if $pljs_rev != "\#(pljs.#Source.commit)" { error make { msg: $"unexpected pljs commit for \#(pljs.#Source.tag): ($pljs_rev)" } }
	  let fn_c = ($pljs | path join "src/functions.c")
	  let needle = \#((_nuString & {v: pljs.#Needle}).out)
	  let inject = ([$needle \#(strings.Join([for l in pljs.#AliasLines {(_nuString & {v: l}).out}], " "))] | str join "\n")
	  let aliased = (open --raw $fn_c | str replace $needle $inject)
	  if ($aliased | split row \#((_nuString & {v: pljs.#AliasMarker}).out) | length) != 2 { error make { msg: "pljs alias needle moved: functions.c gained no plv8 global" } }
	  $aliased | save -f $fn_c
	  let pljs_c = ($pljs | path join "src/pljs.c")
	  let errors_needle = \#((_nuString & {v: pljs.#Errors.needle}).out)
	  let errors = ([$errors_needle \#(strings.Join([for l in pljs.#Errors.lines {(_nuString & {v: l}).out}], " "))] | str join "\n")
	  let errors_pattern = \#((_nuString & {v: pljs.#Errors.pattern}).out)
	  let errors_replacement = \#((_nuString & {v: pljs.#Errors.replacement}).out)
	  let raised = (open --raw $pljs_c | str replace $errors_needle $errors | str replace -a -r $errors_pattern $errors_replacement)
	  if ($raised | split row \#((_nuString & {v: pljs.#Errors.marker}).out) | length) != \#(pljs.#Errors.sites + 1) { error make { msg: "pljs error sites changed" } }
	  let interrupted = ($raised | str replace -a -r \#((_nuString & {v: pljs.#Interrupt.signals}).out) "" | str replace -r \#((_nuString & {v: pljs.#Interrupt.pattern}).out) \#((_nuString & {v: pljs.#Interrupt.replacement}).out))
	  if ($interrupted | str contains "signal(SIG") or ($interrupted | split row \#((_nuString & {v: pljs.#Interrupt.marker}).out) | length) != 2 { error make { msg: "pljs interrupt sites changed" } }
	  $interrupted | save -f $pljs_c
	  let ivm_tgz = ($tmp | path join "pg_ivm.tar.gz")
	  http get --raw "\#(ivm.#Source.url)" | save -f $ivm_tgz
	  let ivm_got = (open --raw $ivm_tgz | hash sha256)
	  if $ivm_got != "\#(ivm.#Source.sha256)" { error make { msg: $"sha256 mismatch for pg_ivm: got ($ivm_got)" } }
	  ^tar -xzf $ivm_tgz -C $tmp
	  let ivm_dir = ($tmp | path join "pg_ivm-\#(ivm.#Source.commit)")
	  if $os == "windows" {
	    let ch = ($pg_dir | path join "include/server/c.h")
	    open --raw $ch | str replace -a "#ifdef __MINGW64__" "#if 0" | save -f $ch
	    let tc = ($pljs | path join "src/types.c")
	    open --raw $tc | str replace -a "(unsigned long)obj" "(Datum)obj" | save -f $tc
	    with-env { MISE_LOCKED: "0" } {
	      ^mise x zig@0.14.0 -- zig cc -target x86_64-windows-gnu -shared -O2 -Wno-implicit-function-declaration -D_GNU_SOURCE '-DCONFIG_VERSION="2025-04-26"' '-DPLJS_VERSION="\#(pljs.#Version)"' -DJSONB_DIRECT_CONVERSION -DEXPOSE_GC -Dunicode_to_utf8=qjs_unicode_to_utf8 -Dunicode_from_utf8=qjs_unicode_from_utf8 $"-I($pg_dir | path join 'include/server/port/win32')" $"-I($pg_dir | path join 'include/server')" $"-I($pg_dir | path join 'include')" $"-I($pljs)" $"-I($pljs | path join 'deps/quickjs')" ($pljs | path join "deps/quickjs/cutils.c") ($pljs | path join "deps/quickjs/dtoa.c") ($pljs | path join "deps/quickjs/libregexp.c") ($pljs | path join "deps/quickjs/libunicode.c") ($pljs | path join "deps/quickjs/quickjs.c") ($pljs | path join "src/pljs.c") ($pljs | path join "src/cache.c") ($pljs | path join "src/functions.c") ($pljs | path join "src/types.c") ($pljs | path join "src/params.c") ($pg_dir | path join "lib/postgres.lib") -o ($pg_dir | path join $"lib/pljs.($dlext)")
	      ^mise x zig@0.14.0 -- zig cc -target x86_64-windows-gnu -shared -O2 -Wno-ignored-attributes $"-I($pg_dir | path join 'include/server/port/win32')" $"-I($pg_dir | path join 'include/server')" $"-I($pg_dir | path join 'include')" $"-I($ivm_dir)" ($ivm_dir | path join "createas.c") ($ivm_dir | path join "matview.c") ($ivm_dir | path join "pg_ivm.c") ($ivm_dir | path join "ruleutils.c") ($ivm_dir | path join "subselect.c") ($pg_dir | path join "lib/postgres.lib") -o ($pg_dir | path join $"lib/pg_ivm.($dlext)")
	    }
	    mkdir ($pg_dir | path join "share/extension")
	    cp -f ($pljs | path join "pljs.control") ($pg_dir | path join "share/extension/pljs.control")
	    cp -f ($pljs | path join "pljs.sql") ($pg_dir | path join "share/extension/pljs--\#(pljs.#Version).sql")
	    cp -f ($ivm_dir | path join "pg_ivm.control") ($pg_dir | path join "share/extension/pg_ivm.control")
	    glob ($ivm_dir | path join "pg_ivm--*.sql" | str replace -a (char -u 5c) "/") | each {|f| cp -f $f ($pg_dir | path join "share/extension" | path join ($f | path basename)) }
	  } else {
	    if $os == "macos" {
	      let sdk = (^xcrun --show-sdk-path | str trim)
	      let mk = ($pg_dir | path join "lib/pgxs/src/Makefile.global")
	      open --raw $mk | str replace -a -r '-isysroot [^ \t\r\n]+' $"-isysroot ($sdk)" | save -f $mk
	    }
	    do { cd $pljs; \#(strings.Join([for p in pljs.#Patches {"^patch -p1 -i \(p)"}], "; ")) }
	    let cflags = (if $os == "macos" { [$env.CFLAGS? "\#(pljs.#QuickjsCflags)"] | compact | str join " " } else { $env.CFLAGS? | default "" })
	    let ldflags = (if $os == "linux" { [$env.PG_LDFLAGS? "\#(pljs.#ElfLdflags)"] | compact | str join " " } else { $env.PG_LDFLAGS? | default "" })
	    with-env { CFLAGS: $cflags } { ^make -C ($pljs | path join "deps/quickjs") -j4 libquickjs.a }
	    ^make -C $pljs -j4 $"PG_CONFIG=($pg_dir | path join 'bin/pg_config')" with_llvm=no $"PG_LDFLAGS=($ldflags)" install
	    ^make -C $ivm_dir -j4 $"PG_CONFIG=($pg_dir | path join 'bin/pg_config')" with_llvm=no install
	  }
	  [\#(strings.Join([for l in pljs.#Control {(_nuString & {v: l}).out}], " "))] | str join "\n" | $in + "\n" | save -f ($pg_dir | path join "share/extension/plv8.control")
	  open --raw ($pg_dir | path join "share/extension/pljs--\#(pljs.#Version).sql") | str replace -a "\#(pljs.#Language.from)" "\#(pljs.#Language.to)" | save -f ($pg_dir | path join "share/extension/plv8--\#(pljs.#Version).sql")
	} catch {|e|
	  rm -rf $tmp
	  error make { msg: ($e.msg? | default ($e | to text)) }
	}
	rm -rf $tmp
	"""#

_redisScript: #"""
	if $nu.os-info.name != "windows" {
	  let d = $env.MISE_TOOL_INSTALL_PATH
	  ^make -C ($d | path join "src") -j4 BUILD_TLS=no USE_SYSTEMD=no MALLOC=libc INSTALL=/usr/bin/install install $"PREFIX=($d)"
	  ^make -C ($d | path join "src") clean
	}
	"""#

// The host's PostgreSQL, under a name its build recipe derives: mise runs a
// postinstall only when it installs, so a changed recipe names another tool
// and every host builds its extensions again.
_postgresVersion: "18.6.1"
_postgresTool:    "postgres-" + strings.SliceRunes(hex.Encode(sha256.Sum256(_postgresScript)), 0, 12)

#HostToolAliases: {(_postgresTool): "github:theseus-rs/postgresql-binaries"}

#HostVars: {
	postinstall_postgrest: base64.Encode(null, _postgrestScript)
	postinstall_postgres:  base64.Encode(null, _postgresScript)
	postinstall_redis:     base64.Encode(null, _redisScript)
}

#HostTools: {
	...
	"github:xataio/pgroll": {
		version: "v0.16.3"
		bin:     "pgroll"
	}
	"github:dapr/dapr":                             "v1.16.1"
	"github:ConduitIO/conduit":                     "v0.20.4"
	"github:conduitio-labs/conduit-connector-http": "v0.4.0"
	"github:rclone/rclone":                         "v1.71.0"
	"github:axllent/mailpit":                       "v1.32.0"
	"github:PostgREST/postgrest": {
		version:     "v16.5"
		postinstall: (_nuPostinstall & {name: "postgrest"}).out
	}
	(_postgresTool): {
		version:     _postgresVersion
		postinstall: (_nuPostinstall & {name: "postgres"}).out
	}
	// Vector, which takes a host launch's /e for an app that declares
	// meta.events. Vector publishes no Intel macOS build: there mise installs
	// none and a host launch with events refuses.
	"http:vector": {
		version: "0.62.0"
		os: ["linux", "macos/arm64", "windows"]
		platforms: {
			for platform, asset in {
				"linux-x64":   "x86_64-unknown-linux-gnu.tar.gz"
				"linux-arm64": "aarch64-unknown-linux-gnu.tar.gz"
				"macos-arm64": "arm64-apple-darwin.tar.gz"
				"windows-x64": "x86_64-pc-windows-msvc.zip"
			} {
				"\(platform)": url: "https://github.com/vectordotdev/vector/releases/download/v{{ version }}/vector-{{ version }}-\(asset)"
			}
		}
	}
	"http:redis": {
		version:     "8.6.2"
		postinstall: (_nuPostinstall & {name: "redis"}).out
		platforms: {
			for p in ["linux-x64", "linux-arm64", "linux-x64-musl", "linux-arm64-musl", "macos-x64", "macos-arm64"] {
				"\(p)": url: "https://github.com/redis/redis/archive/refs/tags/{{ version }}.tar.gz"
			}
			"windows-x64": url: "https://github.com/redis-windows/redis-windows/releases/download/{{ version }}/Redis-{{ version }}-Windows-x64-msys2.zip"
		}
	}
}

#Version: "0.72.0"

#Tools: {
	...
	for k, v in toolchain.#Tools if k != "github:bonisoft3/mecha" {(k): v}
	"github:bonisoft3/mecha": #Version
}

#Project: {tools: #Tools, hostTools: #HostTools, hostToolAliases: #HostToolAliases, hostVars: #HostVars, ...}

#Cluster: impl.#Cluster
#Runtime: impl.#Runtime
#Static:  impl.#Static

// The dev service token, which crud's dev secret verifies.
#DevServiceJwt: impl.#DevServiceJwt
#DevLakePassword: impl.#DevLakePassword
// The development seal key, the local stack's alone: a release refuses it.
#DevSealKey: impl.#DevSealKey
#TenancySql:    impl.#TenancySql

// What a sink's origin may be: the airlock's daprd dials it.
#Origin: impl.#Origin

// What a computation's or an effect's module may be endowed with.
#CageEndowment: impl.#CageEndowment

// What no effect's secret may be named: the airlock's own environment.
#ReservedSecretName: impl.#ReservedSecretName
#ComputationField: impl.#ComputationField

// A bridge role.
#Bridge: impl.#Bridge
#AppliancePort: impl.#AppliancePort
#AppliancePorts: impl.#AppliancePorts
#DuckdbExtensionsMarker: impl.#DuckdbExtensionsMarker
#RedisImage: impl.#RedisImage
#LakePort: impl.#LakePort
#LakeExtensions: impl.#LakeExtensions
#EventsPort: impl.#EventsPort
#RillExtensions: impl.#RillExtensions
#AppliancePostgres: impl.#AppliancePostgres
#AppliancePgdg: impl.#AppliancePgdg
#PostgresArgs: impl.#PostgresArgs

// Mecha's AI gateway (services/airlock/tsbifrost.ts) and the tiered AI model schema.
#TsBifrostPort:   impl.#TsBifrostPort
#AiProviderKeys:  impl.#AiProviderKeys
#AiHostModels:    impl.#AiHostModels
#AiModality:      impl.#AiModality
#AiTier:          impl.#AiTier
#AiBackendTier:   impl.#AiBackendTier
#AiProvider:      impl.#AiProvider
#AiModelSpec:     impl.#AiModelSpec
#AiTierOverrides: impl.#AiTierOverrides
#AiRouted:        impl.#AiRouted
#AiEdgeOverrides: impl.#AiEdgeOverrides
#AiCapability:    impl.#AiCapability

#ConduitSlot:      impl.#ConduitSlot
#MachineTimersSql: impl.#MachineTimersSql
#UnaccentSql:      impl.#UnaccentSql
#ReachSql:         impl.#ReachSql

// A machine Mecha runs: XState's configuration and the setup beside it.
#Machine: impl.#Machine
#XState:  impl.#XState
#Shape:   impl.#Shape

// The mecha images an app takes by name, as pronto pins them: the consumer
// pins what it builds on, so a pronto release names a mecha release's images
// and an app pinning pronto gets them through it. One per service of
// impl.#Images, from the pin lines a mecha release prints.
// Those whose targets copy mecha's sources, which a build from a checkout
// carries as each one's srcs view.
#Sourced:       impl.#Sourced
#Builds:        impl.#Builds
#PackageImages: impl.#PackageImages
#Images:        impl.#Images
#EventsImages:  impl.#EventsImages

published: impl.#Published & {
	activepieces:     "bonitao/mecha-activepieces:0.72.0@sha256:206b1174d146129ae7d20c2ca26f7f96221dc2d68037c65929d781c51d4e1373"
	airlock:          "bonitao/mecha-airlock:0.72.0@sha256:055b95fc1c50bbb9cf002a91dd352dce8a54b55399fbf5c16cc73b2b586b0e9a"
	auth:             "bonitao/mecha-auth:0.72.0@sha256:2fb66091bf0f3f1cf9a942be2f5989920f6d613512d5e09b9da743452ec643bb"
	clock:            "bonitao/mecha-clock:0.72.0@sha256:d7ed49c3b401ecb103864268a0aaef980ffe39272d042fb01ff70297fc67e919"
	compute:          "bonitao/mecha-compute:0.72.0@sha256:9d2dfd9dd97ffd9307f4b9be5b1cdddb0c3ac1827454cd307617c28da9bbb341"
	conduit:          "bonitao/mecha-conduit:0.72.0@sha256:e3d42fdeaccd2e66c085de180cd414a28916ba23eb4057b4bdd35e7c592ac618"
	database:         "bonitao/mecha-database:0.72.0@sha256:63241f7b6fabfe5fafbf4157ac9d8c00ca590e2391f0f5fac1cd5215a7bedaec"
	"duckdb-workerd": "bonitao/mecha-duckdb-workerd:0.72.0@sha256:ed15ce1a22d31c54ce2e865a67a53647b10c5b2672eb23eff5a3fc0a69e639af"
	extensions:       "bonitao/mecha-extensions:0.72.0@sha256:dc08777f7cd317defa993b53f493f61d8e4056aad0d9df82a35a89a24a839724"
	lake:             "bonitao/mecha-lake:0.72.0@sha256:8e9a0bed609d085e16c592e3c81c1314b0a3a982e1887ddcd350a46e0595101f"
	mesh:             "bonitao/mecha-mesh:0.72.0@sha256:e18ee9c73ab68984d68ce757aad8a40545b72f46fed7553f027aff319f9bbdfb"
	pglite:           "bonitao/mecha-pglite:0.72.0@sha256:f5bcfc949f97d36cbf34b3438e997441da4f76e4a570c13e09ed2bd8af2249f0"
	ticker:           "bonitao/mecha-ticker:0.72.0@sha256:1ecc5151712e719f8009e6b985ba110b86c9fa1bc362bb8913fc22cab10cc84d"
}

#ActivepiecesContainer: impl.#ActivepiecesContainer
#IsolateContainer:      impl.#IsolateContainer
#IsolateDeadlineMs:     impl.#IsolateDeadlineMs
#IsolateBuild:          impl.#IsolateBuild
#BridgePort:            impl.#BridgePort

#FlagdPostgres: flagd.#Postgres
