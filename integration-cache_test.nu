use std/assert

def fixture [name: string, globs: list<string>] {
    let outer = ($name in [integrate integrate-action])
    let cmds = if $outer {
        [{name: builtin, srcs: {globs: ['[t]ests/**' 'tests/first.ts' './tests/second.ts'], exclude: [], env: [PRONTO_HOST_PROFILE]}}
         {name: setup, srcs: {globs: [], exclude: []}}]
    } else { [] }
    {
        name: $name, dir: ".", cmds: $cmds
        compose: {environment: (if $name == 'check-first' { {SCREEN_GENERATED_FUEL: '${SCREEN_GENERATED_FUEL:-}'} } else { {} })}
        chainedDeps: (if $name == 'check-first' { [{name: browser, dir: "."}] } else { [] })
        srcs: {globs: $globs, exclude: [], env: (if $outer { [BATTERY_SEED SCREEN_GENERATED_FUEL REPLAY_FUEL] } else { [] })}
        outs: {globs: []}
    } | to json | save -f $".bayt/bayt.($name).json"
}

def main [] {
    hide-env -i SCREEN_GENERATED_FUEL REPLAY_FUEL BAYT_CACHE_BATCH BAYT_CACHE_URL BAYT_CACHE_TOKEN
    let runtime = ("../bayt/runtime" | path expand)
    let script = ("integration-cache.nu" | path expand)
    let work = (mktemp -d)
    cd $work
    $env.BAYT_CACHE_DIR = ($work | path join cache)
    mkdir .bayt tests
    for name in [first second] {
        fixture $"check-($name)" [$"tests/($name).ts" 'tests/[s]eed.sql']
        'initial' | save $"tests/($name).ts"
    }
    let plan = {|target|
        ^nu -I $runtime $script plan $target replay check-first check-second visual | from json
    }
    let diagnose = {|target, reason|
        let result = (do { ^nu -I $runtime $script plan $target replay check-first check-second visual } | complete)
        assert equal $result.exit_code 0
        assert ($result.stderr | str contains $reason) $result.stderr
        $result.stdout | from json
    }
    let record = {|result| ^nu -I $runtime $script record ($result.stamps | to json -r) }
    for target in [integrate integrate-action] {
        fixture $target ['.bayt/**' stack]
        fixture browser [binary]
        fixture replay []
        fixture ci-replay ['tests/[r]eplay.json' 'tests/[r]eplay/**']
        fixture visual []
        fixture ci-visual []
        'v1' | save -f binary
        '{"cases": []}' | save -f tests/replay.json
        $target | save -f stack
        $env.BAYT_INVOCATION = ({manifest: ($".bayt/bayt.($target).json" | path expand), value: {args: []}} | to json -r)
        $env.BAYT_CACHE_ENABLED = 'true'
        $env.BATTERY_SEED = '42'
        $env.PRONTO_HOST_PROFILE = 'default'
        let cold = (do $plan $target)
        assert equal ($cold.stamps | length) 4
        assert equal (do $plan $target) $cold
        do $record $cold
        assert equal (do $plan $target).hits [replay check-first check-second visual]
        let narrowed = ($env.BAYT_INVOCATION | from json | update value.args ['--target' 'ci-first'] | to json -r)
        with-env {BAYT_INVOCATION: $narrowed} { assert equal (do $plan $target) {hits: [], stamps: []} }
        with-env {BAYT_INVOCATION: '{}'} { assert equal (do $plan $target) {hits: [], stamps: []} }
        # Visual test edits invalidate visual only, never replay or check-* checks.
        $target | save -f tests/visual.ts
        let visual_miss = (do $diagnose $target 'cache miss visual: tests/visual.ts')
        assert equal $visual_miss.hits [replay check-first check-second]
        do $record $visual_miss
        'fixture-v1' | save -f tests/visual-fixture.ts
        let fixture_add = (do $diagnose $target 'cache miss visual: tests/visual-fixture.ts')
        assert equal $fixture_add.hits [replay check-first check-second]
        do $record $fixture_add
        'fixture-v2' | save -f tests/visual-fixture.ts
        let fixture_edit = (do $diagnose $target 'cache miss visual: tests/visual-fixture.ts')
        assert equal $fixture_edit.hits [replay check-first check-second]
        do $record $fixture_edit
        $"{\"writes\": [\"($target)\"]}" | save -f tests/visual-fixtures.json
        let fixtures_add = (do $diagnose $target 'cache miss visual: tests/visual-fixtures.json')
        assert equal $fixtures_add.hits [replay check-first check-second]
        do $record $fixtures_add
        rm -f tests/visual-fixture.ts
        let fixture_rm = (do $diagnose $target 'cache miss visual: tests/visual-fixture.ts')
        assert equal $fixture_rm.hits [replay check-first check-second]
        do $record $fixture_rm
        # Replay test edits invalidate replay only.
        $"{\"cases\": [\"($target)\"]}" | save -f tests/replay.json
        let replay_miss = (do $diagnose $target 'cache miss replay: tests/replay.json')
        assert equal $replay_miss.hits [check-first check-second visual]
        do $record $replay_miss
        mkdir tests/replay
        $"-- ($target)\nSELECT 1;" | save -f tests/replay/case.sql
        let replay_sql = (do $diagnose $target 'cache miss replay: tests/replay/case.sql')
        assert equal $replay_sql.hits [check-first check-second visual]
        do $record $replay_sql
        'v2' | save -f binary
        let changed = (do $plan $target)
        assert equal $changed.hits [replay check-second visual]
        assert not ($env.BAYT_CACHE_DIR | path join tests $changed.stamps.0.hash passed | path exists)
        do $record $changed
        let previous = (open --raw tests/first.ts)
        $target | save -f tests/first.ts
        let partial = (do $diagnose $target 'cache miss check-first: tests/first.ts')
        assert equal $partial.hits [replay check-second visual]
        assert equal (do $plan $target) $partial
        do $record $partial
        $previous | save -f tests/first.ts
        assert equal (do $plan $target).hits [replay check-first check-second visual]
        $target | save -f tests/first.ts
        with-env {BAYT_CACHE_ENABLED: 'false'} { assert equal (do $plan $target) {hits: [], stamps: []} }
        assert equal (do $plan $target).hits []
        do $record (do $plan $target)
        let forced = ($env.BAYT_INVOCATION | from json | update value.args ['--no-cache'] | to json -r)
        with-env {BAYT_INVOCATION: $forced} { assert equal (do $plan $target) {hits: [], stamps: []} }
        assert equal (do $plan $target).hits []
        do $record (do $plan $target)
        with-env {BATTERY_SEED: '17'} { assert equal (do $plan $target).hits [] }
        rm tests/visual.ts
        do $record (do $plan $target)
        with-env {BATTERY_SEED: '17'} { assert equal (do $plan $target).hits [visual] }
        rm tests/replay.json
        do $record (do $plan $target)
        with-env {BATTERY_SEED: '17'} { assert equal (do $plan $target).hits [replay visual] }
        'fixture' | save tests/visual-fixture.ts
        do $record (do $plan $target)
        with-env {BATTERY_SEED: '17'} { assert equal (do $plan $target).hits [replay] }
        '{}' | save tests/replay.json
        do $record (do $plan $target)
        # Unseeded suites ignore BATTERY_SEED while keeping other ambient env vars in their key.
        {replay: {seeded: false}, visual: {seeded: false}, "check-first": {seeded: true}, "check-second": {seeded: false}} | to json | save -f .bayt/integration-checks.json
        do $record (do $plan $target)
        assert equal (do $plan $target).hits [replay check-first check-second visual]
        with-env {REPLAY_FUEL: '1'} {
            let sampled = (do $plan $target)
            assert equal $sampled.hits [check-first check-second visual]
            do $record $sampled
            with-env {BATTERY_SEED: '99'} { assert equal (do $plan $target).hits [check-second visual] }
            with-env {REPLAY_FUEL: 'max'} { assert equal (do $plan $target).hits [check-first check-second visual] }
        }
        do $record (do $plan $target)
        with-env {SCREEN_GENERATED_FUEL: '3'} {
            let bounded = (do $plan $target)
            assert equal $bounded.hits [replay check-second]
            do $record $bounded
            with-env {BATTERY_SEED: '99'} { assert equal (do $plan $target).hits [replay check-second] }
            with-env {SCREEN_GENERATED_FUEL: 'max'} { assert equal (do $plan $target).hits [replay check-second] }
        }
        do $record (do $plan $target)
        with-env {BATTERY_SEED: '99'} {
            let unseeded = (do $diagnose $target 'BATTERY_SEED changed')
            assert equal $unseeded.hits [replay check-second visual]
            do $record $unseeded
        }
        with-env {PRONTO_HOST_PROFILE: 'isolated'} { assert equal (do $plan $target).hits [] }
        rm -f .bayt/integration-checks.json tests/visual-fixture.ts
        do $record (do $plan $target)
        with-env {PRONTO_HOST_PROFILE: 'isolated'} { assert equal (do $plan $target).hits [] }
        do $record (do $plan $target)
        'changed' | save -f stack
        assert equal (do $diagnose $target 'visual: stack').hits []
        do $record (do $plan $target)
        $target | save -f tests/seed.sql
        assert equal (do $plan $target).hits [replay visual]
    }
    cd ..
    rm -r $work
    test-missing-suite-manifest
    test-ensure-local-coverage
}

const _here = (path self | path dirname)

def test-missing-suite-manifest [] {
    let runtime = ($_here | path join ../bayt/runtime | path expand)
    let script = ($_here | path join integration-cache.nu | path expand)
    let work = (mktemp -d)
    cd $work
    $env.BAYT_CACHE_DIR = ($work | path join cache)
    $env.BAYT_CACHE_ENABLED = 'true'
    $env.BATTERY_SEED = '42'
    $env.PRONTO_HOST_PROFILE = 'default'
    mkdir .bayt tests
    fixture integrate ['.bayt/**' stack]
    fixture visual []
    'v1' | save -f stack
    $env.BAYT_INVOCATION = ({manifest: ('.bayt/bayt.integrate.json' | path expand), value: {args: []}} | to json -r)
    let cold = (^nu -I $runtime $script plan integrate replay visual check-missing | from json)
    assert equal $cold.hits []
    assert equal ($cold.stamps | length) 1
    ^nu -I $runtime $script record ($cold.stamps | to json -r)
    let warm = (^nu -I $runtime $script plan integrate replay visual check-missing | from json)
    assert equal $warm.hits [visual]
    assert equal $warm.stamps []
    # Standalone replay without ci-replay still tracks tests/replay.json.
    fixture replay []
    '{"cases": ["a"]}' | save -f tests/replay.json
    let replay_cold = (^nu -I $runtime $script plan integrate replay visual | from json)
    assert equal $replay_cold.hits []
    ^nu -I $runtime $script record ($replay_cold.stamps | to json -r)
    '{"cases": ["b"]}' | save -f tests/replay.json
    let replay_miss = (^nu -I $runtime $script plan integrate replay visual | from json)
    assert equal $replay_miss.hits [visual]
    cd ..
    rm -r $work
}

def test-ensure-local-coverage [] {
    let runtime = ($_here | path join ../bayt/runtime | path expand)
    let sayt = ($_here | path join ../sayt | path expand)
    let script = ($_here | path join integration-cache.nu | path expand)
    let work = (mktemp -d)
    cd $work
    mkdir .bayt .pronto/development
    "init" | save -f input.txt
    {
        name: test, project: app, dir: ".", srcs: {globs: ["input.txt" ".bayt/checks.yaml"], exclude: []}
        outs: {globs: [], exclude: []}, state: {globs: []}, chainedDeps: [], cmds: []
    } | to json | save -f .bayt/bayt.test.json
    let rules = {
        builtin: {stop: false, cmds: []}
        mechaCoverage: {unit: {env: [MECHA_GENERATED_FUEL], outputs: [".pronto/development/mecha-coverage.json"]}, priority: -2, cmds: [{do: "'reducer' | save -f .pronto/development/mecha-coverage.json; \"ran\\n\" | save --append runs.log"}]}
        mechaLocalCoverage: {unit: {env: [MECHA_GENERATED_FUEL], outputs: [".pronto/development/mecha-local-coverage.json"]}, priority: -1, cmds: [{do: "'local' | save -f .pronto/development/mecha-local-coverage.json; \"local\\n\" | save --append runs.log"}]}
    }
    {say: {test: {platform: host, rulemap: $rules}}} | to yaml | save -f .bayt/checks.yaml
    $env.BAYT_CACHE_ENABLED = 'true'
    $env.BATTERY_SEED = '42'
    # MECHA_GENERATED_FUEL=max skips local coverage prerequisites cleanly.
    with-env {MECHA_GENERATED_FUEL: 'max'} {
        ^nu -I $runtime $script ensure-local-coverage $sayt
    }
    assert (not ('.pronto/development/mecha-local-coverage.json' | path exists))
    # Integration must reuse the real test gate's stamps across invocations.
    let manifest = (".bayt/bayt.test.json" | path expand)
    let groups = ($rules | transpose name rule | each {|r|
        {name: $r.name, env: $r.rule.unit?.env?, seeded: true, files: []}
    })
    let leaf = ($runtime | path join ../stacks/sayt/task-leaf.nu | path expand)
    with-env {
        BAYT_INVOCATION: ({manifest: $manifest, value: {args: [], platform: host}} | to json -r)
        BAYT_UNIT_GROUPS: ($groups | to json -r)
        SAYT_PLATFORM: host
    } {
        ^nu ($runtime | path join cache.nu) run --manifest $manifest -- nu -I $sayt -c $"use '($leaf)'; task-leaf test"
    }
    assert equal (open --raw .pronto/development/mecha-coverage.json) "reducer"
    assert equal (open --raw .pronto/development/mecha-local-coverage.json) "local"
    assert equal (open --raw runs.log | lines | length) 2
    # Warm run hits stamps and does not re-execute commands.
    ^nu -I $runtime $script ensure-local-coverage $sayt
    assert equal (open --raw runs.log | lines | length) 2
    with-env {CORTEX_FAST_GENERATED_FUEL: "81"} {
        ^nu -I $runtime $script ensure-local-coverage $sayt
    }
    assert equal (open --raw runs.log | lines | length) 2
    # Deleting the local coverage report forces re-execution despite warm stamp.
    rm -f .pronto/development/mecha-local-coverage.json
    ^nu -I $runtime $script ensure-local-coverage $sayt
    assert equal (open --raw runs.log | lines | length) 3
    assert ('.pronto/development/mecha-local-coverage.json' | path exists)
    # Changing an input invalidates both rules cleanly.
    "changed" | save -f input.txt
    ^nu -I $runtime $script ensure-local-coverage $sayt
    assert equal (open --raw runs.log | lines | length) 5
    with-env {MECHA_GENERATED_FUEL: "83"} {
        ^nu -I $runtime $script ensure-local-coverage $sayt
    }
    assert equal (open --raw runs.log | lines | length) 7
    # Even without verdicts, a successful command must leave its declared report.
    rm .pronto/development/mecha-local-coverage.json
    let broken = ($rules | update mechaLocalCoverage.cmds [{do: "null"}])
    {say: {test: {platform: host, rulemap: $broken}}} | to yaml | save -f .bayt/checks.yaml
    let result = (with-env {BAYT_CACHE_ENABLED: "false"} {
        do { ^nu -I $runtime $script ensure-local-coverage $sayt } | complete
    })
    assert not equal $result.exit_code 0
    assert ($result.stderr | str contains "mechaLocalCoverage did not produce") $result.stderr
    cd ..
    rm -r $work
}
