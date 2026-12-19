use fingerprint.nu [resolve-manifest manifest-fingerprint masks-dep-input write-stamp]

def main [] { help main }

def unseeded-invocation [resolved: record]: nothing -> list<string> {
    let names = ($resolved.env_names? | default [])
    if 'BATTERY_SEED' not-in $names { return $resolved.invocation }
    let kept = ($names | where {|n| $n != 'BATTERY_SEED' })
    let base = ($resolved.invocation | drop 1)
    if ($kept | is-empty) { return $base }
    let defaults = ($resolved.assignments? | default {})
    let pairs = ($kept | each {|name|
        let value = if $nu.os-info.name == "windows" {
            $env | get -o --ignore-case $name | default ($defaults | get -o --ignore-case $name)
        } else {
            $env | get -o $name | default ($defaults | get -o $name)
        }
        [$name $value]
    })
    $base ++ [({env: $pairs} | to json -r | hash sha256)]
}

# Keep the stack, environment and invocation in one Bayt fingerprint. Only
# test-tree inputs narrow from the aggregate sweep to the runner's sources.
def "main plan" [target: string, ...suites: string] {
    let manifest = $".bayt/bayt.($target).json"
    let call = ($env.BAYT_INVOCATION? | default '{}' | from json)
    let checks = ($suites | where {|s| $s | str starts-with 'check-' })
    let empty = {hits: [], stamps: []}
    if ($checks | is-empty) or $call.manifest? != ($manifest | path expand) {
        return ($empty | to json -r)
    }
    let directory = $".task/bayt/($target).checks"
    if $env.BAYT_CACHE_ENABLED? == 'false' or '--no-cache' in ($call.value.args) {
        for suite in $checks { rm -f ($directory | path join $"($suite).hash") }
        return ($empty | to json -r)
    }
    if ($call.value.args | is-not-empty) { return ($empty | to json -r) }
    let outer = (resolve-manifest $manifest)
    if not $outer.incremental or (masks-dep-input $outer) {
        return ($empty | to json -r)
    }
    let groups = ($outer.src_groups | each {|g|
        $g | update paths ($g.paths | where {|p| $p != '[t]ests/**' and not ($p | str starts-with 'tests/') and not ($p | str starts-with './tests/') })
    })
    let stack_base = ($outer | update src_groups $groups | update paths ($groups | get paths | flatten | uniq))
    let stack_seeded = (manifest-fingerprint $stack_base).hash
    let stack_unseeded = (manifest-fingerprint ($stack_base | update invocation (unseeded-invocation $outer))).hash
    let meta = if (".bayt/integration-checks.json" | path exists) {
        open --raw .bayt/integration-checks.json | from json
    } else { {} }
    let results = ($checks | each {|suite|
        let runner = (resolve-manifest $".bayt/bayt.($suite).json")
        let seeded = ($meta | get -o $suite | get -o seeded | default true)
        let stack_hash = if $seeded { $stack_seeded } else { $stack_unseeded }
        let runner_inv = if $seeded { $runner.invocation } else { unseeded-invocation $runner }
        let inputs = ($runner | update invocation ($runner_inv | append $stack_hash))
        let key = (manifest-fingerprint $inputs).hash
        let stamp = ($directory | path join $"($suite).hash")
        let hit = (($stamp | path exists) and (open --raw $stamp | str trim) == $key)
        if not $hit { rm -f $stamp }
        {suite: $suite, stamp: $stamp, hash: $key, hit: $hit}
    })
    let hits = ($results | where hit | get suite)
    if ($hits | is-not-empty) { print -e $"Bayt integration cache hit: ($hits | str join ', ')" }
    {hits: $hits, stamps: ($results | where hit == false | select stamp hash)} | to json -r
}

def "main record" [stamps: string] {
    for entry in ($stamps | from json) { write-stamp $entry.stamp $entry.hash }
}
