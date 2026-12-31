use ../stacks/sayt/verdict.nu [rule-keys cached]
use cache.nu [unit-keys restore-results test-passed record-test forget-test]
use fingerprint.nu [resolve-manifest manifest-fingerprint masks-dep-input environment-pairs write-stamp]

def main [] { help main }

def without-env [resolved: record, ...omit: string]: nothing -> list<string> {
    let names = ($resolved.env_names? | default [])
    let kept = ($names | where {|n| $n not-in $omit })
    if $kept == $names { return $resolved.invocation }
    let base = ($resolved.invocation | drop 1)
    if ($kept | is-empty) { return $base }
    let defaults = ($resolved.assignments? | default {})
    let pairs = (environment-pairs $kept $defaults)
    $base ++ [({env: $pairs} | to json -r | hash sha256)]
}

def suite-manifest [target: string, suite: string]: nothing -> string {
    match $suite {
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
    }
}

def suite-inputs [target: string, suite: string, stack_hash: string, seeded: bool, memo: record]: nothing -> record {
    let manifest = (suite-manifest $target $suite)
    let companion = (match [$target $suite] {
        ['integrate' 'replay'] => '.bayt/bayt.ci-replay.json'
        ['integrate-action' 'replay'] => '.bayt/bayt.replay.json'
        ['integrate' 'visual'] => '.bayt/bayt.ci-visual.json'
        ['integrate-action' 'visual'] => '.bayt/bayt.visual.json'
        _ => ''
    })
    let extra = if ($companion | is-not-empty) and ($companion != $manifest) and ($companion | path exists) {
        let comp = (resolve-manifest $companion)
        let comp = if $seeded { $comp } else { $comp | update invocation (without-env $comp BATTERY_SEED) }
        manifest-fingerprint $comp --memo $memo | select inputs hash
    } else { {inputs: {}} }
    let runner = (resolve-manifest $manifest)
    let extra_paths = (match $suite {
        'replay' => ['tests/[r]eplay.json' 'tests/[r]eplay/**']
        'visual' => ['tests/visual*' 'tests/visual*/**']
        _ => []
    })
    let runner = if ($extra_paths | is-not-empty) {
        let extra_group = {paths: $extra_paths, excludes: []}
        ($runner
            | update src_groups ($runner.src_groups | append $extra_group)
            | update paths ($runner.paths | append $extra_paths | uniq))
    } else { $runner }
    let inv = if $seeded { $runner.invocation } else { without-env $runner BATTERY_SEED }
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
    let checks = ($suites | where {|s|
        (($s in ['replay' 'visual']) or ($s | str starts-with 'check-')) and ((suite-manifest $target $s) | path exists)
    })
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
    let stack_base = ($outer | update invocation (without-env $outer SCREEN_GENERATED_FUEL REPLAY_FUEL) | update src_groups $groups | update paths ($groups | get paths | flatten | uniq))
    let snapshot = $".task/bayt/($target).inputs.json"
    let prior = if not $bypass and ($snapshot | path exists) { open --raw $snapshot | from json } else { {} }
    let stack_seeded = (manifest-fingerprint $stack_base | select hash inputs memo)
    let stack_unseeded = (manifest-fingerprint ($stack_base | update invocation (without-env $outer BATTERY_SEED SCREEN_GENERATED_FUEL REPLAY_FUEL)) --memo $stack_seeded.memo).hash
    let meta = if (".bayt/integration-checks.json" | path exists) {
        open --raw .bayt/integration-checks.json | from json
    } else { {} }
    mut memo = $stack_seeded.memo
    mut results = []
    for suite in $checks {
        # Compose carries the environment declared by build.checks on both paths.
        let screen = ($suite == 'visual' or (open (suite-manifest $target $suite) | get -o compose.environment.SCREEN_GENERATED_FUEL) != null)
        let fuel = if $screen { [($env.SCREEN_GENERATED_FUEL? | default '')] } else if $suite == 'replay' and ('tests/replay.json' | path exists) {
            [($env.REPLAY_FUEL? | default '')]
        } else { [] }
        let seeded = (($fuel | is-not-empty) and $fuel.0 not-in ['' 'max' '0']) or ($meta | get -o $suite | get -o seeded | default {
            match $suite {
                replay => ('tests/replay.json' | path exists)
                visual => (glob 'tests/visual*.ts' | is-not-empty)
                _ => true
            }
        })
        let stack_hash = if $seeded { $stack_seeded.hash } else { $stack_unseeded }
        let suite_data = (suite-inputs $target $suite $stack_hash $seeded $memo)
        let fp = (manifest-fingerprint $suite_data.resolved --memo $memo)
        $memo = $fp.memo
        let runner = $fp.hash
        let key = ([$target $suite $runner] ++ $fuel | to json -r | hash sha256)
        if $bypass { forget-test $key }
        $results ++= [{suite: $suite, hash: $key, stack: $stack_hash, inputs: ($fp.inputs | merge $suite_data.inputs)}]
    }
    if $bypass { return ($empty | to json -r) }
    restore-results ($results | get hash)
    $results = ($results | each {|r| $r | insert hit (test-passed $r.hash) })
    # Compare plans only for diagnostics. Only Bayt's passed marker can skip work.
    let misses = ($results | where hit == false)
    let stack_misses = ($misses | where {|r|
        let last = ($prior.checks? | get -o $r.suite)
        $last != null and $last.stack != $r.stack
    } | get -o suite | default [])
    if ($stack_misses | is-not-empty) {
        let reason = if ($prior.unseeded? == $stack_unseeded) { 'BATTERY_SEED changed' } else {
            changes ($prior.inputs? | default {}) $stack_seeded.inputs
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
    # Resolve the default test invocation even when called from integrate.
    let invocation = {manifest: ($manifest | path expand), value: {args: [], platform: $platform}}
    let outer = (with-env {BAYT_INVOCATION: ($invocation | to json -r)} { resolve-manifest $manifest })
    let cache_ok = ($env.BAYT_CACHE_ENABLED? != "false") and (not (masks-dep-input $outer))
    let roots = if $cache_ok {
        let fp = (manifest-fingerprint $outer)
        let request = ($groups | each {|r|
            $r.unit? | default {} | upsert name $r.name
        })
        unit-keys $fp $request
    } else { {} }
    let keys = (rule-keys $roots $targets "test" $platform [] $verb_config)
    for rule in $targets {
        cached $keys "test" $rule {|r|
            for cmd in $r.cmds {
                ^$nu.current-exe --no-config-file -I $sayt_dir -c $"hide-env -i MISE_LOCKED SAYT_PLATFORM; ($cmd.do)"
            }
            0
        } | ignore
    }
}
