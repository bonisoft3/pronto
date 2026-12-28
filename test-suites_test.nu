use std/assert

const task = (path self | path dirname | path join "../sayt/task.toml" | path expand)

def check [expected: list<string>] {
    '' | save -f calls
    ^mise tool-stub $task -t .bayt/Taskfile.yml bayt:test-reducer bayt:test-sql
    assert equal (open --raw calls | lines | sort) $expected
}

def main [] {
    let graph = (^cue export ./testdata/emit/checks -e '{
        manifests: _suiteRender.manifest.files
        tasks: _suiteRender.taskfile.files
        root: _suiteRender.taskfile.bayt_root
        shim: _suiteRender.taskfile.root
    }' | from json)
    $env.PATH = ($env.PATH | prepend ("../bayt/bin" | path expand))
    hide-env -i BAYT_INVOCATION SAYT_TASK_ARGS
    let work = (mktemp -d)
    cd $work
    # The temporary project has no mise pin for the nu shim.
    mkdir bin
    ln -s $nu.current-exe bin/nu
    $env.PATH = ($env.PATH | prepend ("bin" | path expand))
    hide-env -i BAYT_CACHE_BATCH BAYT_CACHE_URL BAYT_CACHE_REGISTRY
    $env.BAYT_CACHE_DIR = ($work | path join cache)
    $env.BAYT_CACHE_ENABLED = "true"
    mkdir .bayt tests sql shell/screens
    touch shell/screens/board.css shell/screens/board.html
    touch .mise.toml mise.lock tests/reducer.ts tests/shared.ts sql/a.sql
    $graph.root | to json | save .bayt/Taskfile.bayt.yml
    $graph.shim | to json | save .bayt/Taskfile.yml
    for name in ($graph.tasks | columns) {
        $graph.tasks | get $name | to json | save $".bayt/Taskfile.($name).yaml"
        $graph.manifests | get $name | to json | save $".bayt/bayt.($name).json"
    }
    'def main [name] {
        $"($name)\n" | save -a calls
        if $name == "reducer" and (open --raw tests/reducer.ts) == "fail" { exit 7 }
        if $name == "sql" { $name | save -f sql.out }
    }' | save probe.nu

    $env.BATTERY_SEED = "one"
    check [reducer sql]
    check []
    "unrelated" | save program.cue
    check []
    "private" | save -f tests/reducer.ts
    check [reducer]
    "description" | save shell/index.html
    check []
    "route" | save -f shell/screens/board.html
    check [reducer]
    mkdir .pronto/shell/routes
    '{}' | save .pronto/shell/routes/dashboard.json
    check [reducer]
    "shared" | save -f tests/shared.ts
    check [reducer sql]
    $env.BATTERY_SEED = "two"
    check [reducer]
    $env.CORTEX_FAST_GENERATED_FUEL = "123"
    check []
    rm sql.out
    check []
    assert equal (open --raw sql.out) "sql"
    with-env {BAYT_CACHE_ENABLED: "false"} { check [reducer sql] }
    check [reducer sql]
    # A new checkout has neither Task stamps nor the report.
    let first = (open --raw .task/bayt/test-reducer.hash | str trim)
    assert equal (open --raw ($env.BAYT_CACHE_DIR | path join tests $first passed)) $first
    mkdir other
    cp -r .bayt .mise.toml mise.lock tests sql .pronto shell probe.nu other
    cd other
    check []
    assert equal (open --raw sql.out) "sql"
    "fail" | save -f tests/reducer.ts
    for _ in 1..2 {
        "" | save -f calls
        let result = (do { ^mise tool-stub $task -t .bayt/Taskfile.yml bayt:test-reducer } | complete)
        assert not equal $result.exit_code 0
        assert equal (open --raw calls | lines) [reducer]
    }
    "private" | save -f tests/reducer.ts
    check []
    $env.BATTERY_SEED = "three"
    check [reducer]
    $env.BATTERY_SEED = "two"
    check []
    touch tests/server.ts
    for case in [[port, expected]; ["1234", [server]], ["1234", []], ["2345", [server]]] {
        '' | save -f calls
        with-env {PORT: $case.port} { ^mise tool-stub $task -t .bayt/Taskfile.yml bayt:integrate-server }
        assert equal (open --raw calls | lines) $case.expected
        rm -f .task/bayt/integrate-server.hash
    }
    cd ../..
    rm -r $work
}
