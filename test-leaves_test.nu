use std/assert

const task = (path self | path dirname | path join "../sayt/task.toml" | path expand)

def check [expected: list<string>] {
    '' | save -f calls
    ^mise tool-stub $task -t .bayt/Taskfile.yml bayt:test-reducer bayt:test-sql
    assert equal (open --raw calls | lines | sort) $expected
}

def main [] {
    let graph = (^cue export ./testdata/emit/checks -e '{
        manifests: _leafRender.manifest.files
        tasks: _leafRender.taskfile.files
        root: _leafRender.taskfile.bayt_root
        shim: _leafRender.taskfile.root
    }' | from json)
    $env.PATH = ($env.PATH | prepend ("../bayt/bin" | path expand))
    hide-env -i BAYT_INVOCATION SAYT_TASK_ARGS
    let work = (mktemp -d)
    cd $work
    # The temporary project has no mise pin for the nu shim.
    mkdir bin
    ln -s $nu.current-exe bin/nu
    $env.PATH = ($env.PATH | prepend ("bin" | path expand))
    # Exercise Task status without restoring outputs from Bayt’s artifact cache.
    $env.BAYT_CACHE_ENABLED = "false"
    mkdir .bayt tests sql
    touch .mise.toml mise.lock tests/reducer.ts tests/shared.ts sql/a.sql
    $graph.root | to json | save .bayt/Taskfile.bayt.yml
    $graph.shim | to json | save .bayt/Taskfile.yml
    for name in ($graph.tasks | columns) {
        $graph.tasks | get $name | to json | save $".bayt/Taskfile.($name).yaml"
        $graph.manifests | get $name | to json | save $".bayt/bayt.($name).json"
    }
    'def main [name] {
        $"($name)\n" | save -a calls
        $name | save -f $"($name).out"
    }' | save probe.nu

    $env.BATTERY_SEED = "one"
    check [reducer sql]
    check []
    "unrelated" | save program.cue
    check []
    "private" | save -f tests/reducer.ts
    check [reducer]
    "shared" | save -f tests/shared.ts
    check [reducer sql]
    $env.BATTERY_SEED = "two"
    check [reducer]
    $env.CORTEX_FAST_GENERATED_FUEL = "123"
    check []
    rm sql.out
    check [sql]
    cd ..
    rm -r $work
}
