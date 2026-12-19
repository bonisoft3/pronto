use std/assert

def fixture [name: string, globs: list<string>] {
    let outer = ($name in [integrate integrate-action])
    let cmds = if $outer {
        [{name: builtin, srcs: {globs: ['[t]ests/**' 'tests/first.ts' './tests/second.ts'], exclude: [], env: [PRONTO_HOST_PROFILE]}}
         {name: setup, srcs: {globs: [], exclude: []}}]
    } else { [] }
    {
        name: $name, dir: ".", cmds: $cmds
        chainedDeps: (if $name == 'check-first' { [{name: browser, dir: "."}] } else { [] })
        srcs: {globs: $globs, exclude: [], env: (if $outer { [BATTERY_SEED] } else { [] })}
        outs: {globs: []}
    } | to json | save -f $".bayt/bayt.($name).json"
}

def main [] {
    let runtime = ("../bayt/runtime" | path expand)
    let script = ("integration-cache.nu" | path expand)
    let work = (mktemp -d)
    cd $work
    mkdir .bayt tests
    for name in [first second] {
        fixture $"check-($name)" [$"tests/($name).ts" 'tests/[s]eed.sql']
        'initial' | save $"tests/($name).ts"
    }
    let plan = {|target|
        ^nu -I $runtime $script plan $target replay check-first check-second visual | from json
    }
    let record = {|result| ^nu -I $runtime $script record ($result.stamps | to json -r) }
    for target in [integrate integrate-action] {
        fixture $target ['.bayt/**' stack]
        fixture browser [binary]
        'v1' | save -f binary
        $target | save -f stack
        $env.BAYT_INVOCATION = ({manifest: ($".bayt/bayt.($target).json" | path expand), value: {args: []}} | to json -r)
        $env.BAYT_CACHE_ENABLED = 'true'
        $env.BATTERY_SEED = '42'
        $env.PRONTO_HOST_PROFILE = 'default'
        let cold = (do $plan $target)
        assert equal ($cold.stamps | length) 2
        assert equal (do $plan $target) $cold
        do $record $cold
        assert equal (do $plan $target).hits [check-first check-second]
        let narrowed = ($env.BAYT_INVOCATION | from json | update value.args ['--target' 'ci-first'] | to json -r)
        with-env {BAYT_INVOCATION: $narrowed} { assert equal (do $plan $target) {hits: [], stamps: []} }
        with-env {BAYT_INVOCATION: '{}'} { assert equal (do $plan $target) {hits: [], stamps: []} }
        $target | save -f tests/visual.ts
        assert equal (do $plan $target).hits [check-first check-second]
        'v2' | save -f binary
        let changed = (do $plan $target)
        assert equal $changed.hits [check-second]
        assert not ($changed.stamps.0.stamp | path exists)
        do $record $changed
        $target | save -f tests/first.ts
        let partial = (do $plan $target)
        assert equal $partial.hits [check-second]
        assert equal (do $plan $target) $partial
        do $record $partial
        with-env {BAYT_CACHE_ENABLED: 'false'} { assert equal (do $plan $target) {hits: [], stamps: []} }
        assert equal (do $plan $target).hits []
        do $record (do $plan $target)
        let forced = ($env.BAYT_INVOCATION | from json | update value.args ['--no-cache'] | to json -r)
        with-env {BAYT_INVOCATION: $forced} { assert equal (do $plan $target) {hits: [], stamps: []} }
        assert equal (do $plan $target).hits []
        do $record (do $plan $target)
        with-env {BATTERY_SEED: '17'} { assert equal (do $plan $target).hits [] }
        do $record (do $plan $target)
        # Unseeded suites ignore BATTERY_SEED while keeping other ambient env vars in their key.
        {"check-first": {seeded: true}, "check-second": {seeded: false}} | to json | save -f .bayt/integration-checks.json
        do $record (do $plan $target)
        assert equal (do $plan $target).hits [check-first check-second]
        with-env {BATTERY_SEED: '99'} {
            let unseeded = (do $plan $target)
            assert equal $unseeded.hits [check-second]
            do $record $unseeded
        }
        with-env {PRONTO_HOST_PROFILE: 'isolated'} { assert equal (do $plan $target).hits [] }
        rm -f .bayt/integration-checks.json
        do $record (do $plan $target)
        with-env {PRONTO_HOST_PROFILE: 'isolated'} { assert equal (do $plan $target).hits [] }
        do $record (do $plan $target)
        'changed' | save -f stack
        assert equal (do $plan $target).hits []
        do $record (do $plan $target)
        $target | save -f tests/seed.sql
        assert equal (do $plan $target).hits []
    }
    cd ..
    rm -r $work
}
