use cache.nu [test-passed record-test forget-test]
use fingerprint.nu [resolve-manifest manifest-fingerprint masks-dep-input test-inputs write-stamp]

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

def suite-inputs [target: string, suite: string, stack_hash: string, seeded: bool]: nothing -> record {
    let manifest = (match $suite {
        'replay' => {
            if $target == 'integrate-action' and ('.bayt/bayt.ci-replay.json' | path exists) {
                '.bayt/bayt.ci-replay.json'
            } else { '.bayt/bayt.replay.json' }
        }
        'visual' => {
            if $target == 'integrate-action' and ('.bayt/bayt.ci-visual.json' | path exists) {
                '.bayt/bayt.ci-visual.json'
            } else { '.bayt/bayt.visual.json' }
        }
        _ => $".bayt/bayt.($suite).json"
    })
    let companion = (match [$target $suite] {
        ['integrate' 'replay'] => '.bayt/bayt.ci-replay.json'
        ['integrate-action' 'replay'] => '.bayt/bayt.replay.json'
        ['integrate' 'visual'] => '.bayt/bayt.ci-visual.json'
        ['integrate-action' 'visual'] => '.bayt/bayt.visual.json'
        _ => ''
    })
    let extra = if ($companion | is-not-empty) and ($companion != $manifest) and ($companion | path exists) {
        let comp = (resolve-manifest $companion)
        let comp = if $seeded { $comp } else { $comp | update invocation (unseeded-invocation $comp) }
        manifest-fingerprint $comp | select inputs hash
    } else { {inputs: {}} }
    let runner = (resolve-manifest $manifest)
    let runner = if $suite == 'visual' {
        let extra_group = {paths: ['tests/visual*' 'tests/visual*/**'], excludes: []}
        ($runner
            | update src_groups ($runner.src_groups | append $extra_group)
            | update paths ($runner.paths | append $extra_group.paths | uniq))
    } else { $runner }
    let inv = if $seeded { $runner.invocation } else { unseeded-invocation $runner }
    let companion_hash = if $extra.hash? != null { [$extra.hash] } else { [] }
    {
        resolved: ($runner | update invocation ($inv | append $stack_hash | append $companion_hash))
        inputs: $extra.inputs
    }
}

def changes [old: record, current: record]: nothing -> string {
    let paths = (($old | transpose path digest) ++ ($current | transpose path digest)
        | uniq --unique | get -o path | default [] | uniq)
    let count = ($paths | length)
    if $count == 0 { return 'dependency or invocation changed' }
    let files = ($paths | first 6 | str join ', ')
    if $count <= 6 { $files } else { $"($files) and ($count - 6) more" }
}

# Keep the stack, environment and invocation in one Bayt fingerprint. Only
# test-tree inputs narrow from the aggregate sweep to the runner's sources.
def "main plan" [target: string, ...suites: string] {
    let manifest = $".bayt/bayt.($target).json"
    let call = ($env.BAYT_INVOCATION? | default '{}' | from json)
    let checks = ($suites | where {|s| ($s in ['replay' 'visual']) or ($s | str starts-with 'check-') })
    let empty = {hits: [], stamps: []}
    if ($checks | is-empty) or $call.manifest? != ($manifest | path expand) {
        return ($empty | to json -r)
    }
    let bypass = ($env.BAYT_CACHE_ENABLED? == 'false' or '--no-cache' in $call.value.args)
    if not $bypass and ($call.value.args | is-not-empty) { return ($empty | to json -r) }
    # Discard the normal run's result when a forced rerun could disprove it.
    let normal = ($call | update value.args [] | to json -r)
    let outer = (with-env {BAYT_INVOCATION: $normal} { resolve-manifest $manifest })
    if not $outer.incremental or (masks-dep-input $outer) {
        return ($empty | to json -r)
    }
    let groups = ($outer.src_groups | each {|g|
        $g | update paths ($g.paths | where {|p| $p != '[t]ests/**' and not ($p | str starts-with 'tests/') and not ($p | str starts-with './tests/') })
    })
    let stack_base = ($outer | update src_groups $groups | update paths ($groups | get paths | flatten | uniq))
    let snapshot = $".task/bayt/($target).inputs.json"
    let prior = if not $bypass and ($snapshot | path exists) { open --raw $snapshot | from json } else { {} }
    let stack_seeded = (manifest-fingerprint $stack_base | select hash inputs)
    let stack_unseeded = (manifest-fingerprint ($stack_base | update invocation (unseeded-invocation $outer))).hash
    let meta = if (".bayt/integration-checks.json" | path exists) {
        open --raw .bayt/integration-checks.json | from json
    } else { {} }
    let results = ($checks | each {|suite|
        let seeded = ($meta | get -o $suite | get -o seeded | default true)
        let stack_hash = if $seeded { $stack_seeded.hash } else { $stack_unseeded }
        let suite_data = (suite-inputs $target $suite $stack_hash $seeded)
        let fp = (manifest-fingerprint $suite_data.resolved)
        let runner = $fp.hash
        let key = ([$target $suite $runner] | to json -r | hash sha256)
        if $bypass { forget-test $key }
        {suite: $suite, hash: $key, hit: (not $bypass and (test-passed $key)), stack: $stack_hash, inputs: ($fp.inputs | merge $suite_data.inputs)}
    })
    if $bypass { return ($empty | to json -r) }
    # Compare plans only for diagnostics. Only Bayt's passed marker can skip work.
    let misses = ($results | where hit == false)
    let stack_misses = ($misses | where {|r|
        let last = ($prior.checks? | get -o $r.suite)
        $last != null and $last.stack != $r.stack
    } | get -o suite | default [])
    if ($stack_misses | is-not-empty) {
        let reason = if $prior.unseeded == $stack_unseeded { 'BATTERY_SEED changed' } else {
            changes $prior.inputs $stack_seeded.inputs
        }
        print -e $"Bayt integration stack changed for ($stack_misses | str join ', '): ($reason)"
    }
    for r in $misses {
        let last = ($prior.checks? | get -o $r.suite)
        let reason = if $last == null { 'no prior plan' } else if $last.hash == $r.hash {
            'unchanged inputs, no passing result'
        } else if $r.suite in $stack_misses and $last.inputs == $r.inputs {
            continue
        } else { changes $last.inputs $r.inputs }
        print -e $"Bayt integration cache miss ($r.suite): ($reason)"
    }
    let checks = ($results | each {|r| {$r.suite: ($r | select inputs hash stack)} } | into record)
    write-stamp $snapshot ({inputs: $stack_seeded.inputs, checks: $checks, unseeded: $stack_unseeded} | to json -r)
    let hits = ($results | where hit | get suite)
    if ($hits | is-not-empty) { print -e $"Bayt integration cache hit: ($hits | str join ', ')" }
    {hits: $hits, stamps: ($misses | select hash)} | to json -r
}

def "main record" [stamps: string] {
    for entry in ($stamps | from json) { record-test $entry.hash }
}

# Produce/validate .pronto/development/mecha-local-coverage.json before replay-mode
# check-mecha-native runs, reusing sayt test's .task/bayt/units stamps when fresh.
def "main ensure-local-coverage" [sayt_dir: string] {
    if ($env.MECHA_GENERATED_FUEL? | default '') == 'max' { return }
    let cfg = (^$nu.current-exe --no-config-file -I $sayt_dir -c 'use config.nu [load-config]; load-config --config .bayt/checks.yaml | to json -r' | from json)
    let verb_config = ($cfg.say? | default {} | get -o test | default {})
    let rules = ($verb_config.rules? | default [])
    let platform = ($verb_config.platform? | default "host")
    let groups = ($rules | where {|r| $r.cmds? | is-not-empty })
    let targets = ($groups | where {|r| $r.name in [mechaCoverage mechaLocalCoverage] } | sort-by {|r| $r.priority? | default 0 })
    if ($targets | is-empty) { return }
    let manifest = ".bayt/bayt.test.json"
    let outer = (resolve-manifest $manifest)
    let cache_ok = ($env.BAYT_CACHE_ENABLED? != "false") and (not (masks-dep-input $outer))
    let roots = if $cache_ok {
        let fp = (manifest-fingerprint $outer)
        let request = ($groups | each {|r|
            {name: $r.name, seeded: ($r.unit?.seeded? | default true), files: ($r.unit?.files? | default [])}
        })
        let private = ($request | each {|g| $g.files } | flatten)
        let shared = ($fp.inputs | transpose path digest | where {|row| $row.path not-in $private } | to json -r | hash sha256)
        let settings = (test-inputs)
        $request | each {|g|
            let own = ($g.files | each {|path| [$path ($fp.inputs | get ([$path] | into cell-path))] })
            let inputs = if $g.seeded { $settings } else { $settings.options }
            {$g.name: ([$shared $fp.hash_context $inputs $own] | to json -r | hash sha256)}
        } | into record
    } else { {} }
    let unit_dir = ($env.PWD | path join .task bayt units)
    for rule in $targets {
        let out_file = if $rule.name == "mechaCoverage" {
            ".pronto/development/mecha-coverage.json"
        } else {
            ".pronto/development/mecha-local-coverage.json"
        }
        let stamp = ($unit_dir | path join ($rule.name | hash sha256))
        let key = if $cache_ok and ($rule.name in $roots) {
            [($roots | get $rule.name) $platform [] $verb_config.args? $rule] | to json -r | hash sha256
        } else { "" }
        if $env.BAYT_CACHE_ENABLED? == "false" { rm -f $stamp }
        if ($key | is-not-empty) and ($stamp | path exists) and ((open --raw $stamp) == $key) and ($out_file | path exists) {
            print -e $"BAYT_CACHE HIT test/($rule.name)"
            continue
        }
        for cmd in $rule.cmds {
            ^$nu.current-exe --no-config-file -I $sayt_dir -c $"hide-env -i MISE_LOCKED SAYT_PLATFORM; ($cmd.do)"
        }
        if not ($out_file | path exists) {
            error make { msg: $"ensure-local-coverage: ($rule.name) did not produce ($out_file)" }
        }
        if ($key | is-not-empty) {
            mkdir $unit_dir
            let tmp = (mktemp --tmpdir-path $unit_dir "unit.XXXXXX")
            $key | save -f $tmp
            mv -f $tmp $stamp
        }
    }
}
