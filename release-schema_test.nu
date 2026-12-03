use std/assert
use release-schema.nu [fresh-schema-runtime]

def main [] {
	# A schema-only release leaves the runtime image and configuration identical:
	# each release still needs new processes, including a second release in the
	# same second. Existing annotations and every container setting must survive.
	for kind in [Deployment Service] {
		let original = {
			kind: $kind
			metadata: {name: sample}
			spec: {template: {
				metadata: {annotations: {"existing.example/setting": "kept"}}
				spec: {containers: [{name: crud, image: "unchanged@sha256:123", env: [{name: PGRST_DB_URI, value: "unchanged"}]}]}
			}}
		}
		let first = (fresh-schema-runtime ($original | to yaml) | from yaml)
		let second = (fresh-schema-runtime ($original | to yaml) | from yaml)
		let again = (fresh-schema-runtime ($first | to yaml) | from yaml)
		assert (($first.spec.template.metadata.annotations | get "pronto.dev/schema-release") != ($second.spec.template.metadata.annotations | get "pronto.dev/schema-release"))
		assert (($first.spec.template.metadata.annotations | get "pronto.dev/schema-release") != ($again.spec.template.metadata.annotations | get "pronto.dev/schema-release"))
		assert equal ($first | update spec.template.metadata.annotations {|o| $o.spec.template.metadata.annotations | reject "pronto.dev/schema-release" }) $original
	}
	let bare = {spec: {template: {spec: {containers: [{name: crud}]}}}}
	assert ((fresh-schema-runtime ($bare | to yaml) | from yaml | get spec.template.metadata.annotations | get "pronto.dev/schema-release") | is-not-empty)
	assert error { fresh-schema-runtime ({spec: {template: {spec: {containers: [{name: auth}]}}}} | to yaml) }

	# CUE emits float64-overflowing hex digests unquoted (`from yaml` read them as
	# `.inf`), and Nushell `to yaml` strips quotes from YAML 1.1 booleans and ISO
	# dates that kubectl and gcloud then reject on string fields.
	let digest = "123456789012345678901234567890123456789012345678901234567890e999"
	let cue_yaml = ([
		"apiVersion: apps/v1"
		"kind: Deployment"
		"metadata:"
		"  name: \"on\""
		"spec:"
		"  replicas: 1e2"
		"  template:"
		"    metadata:"
		"      annotations:"
		"        pronto.dev/description: holiday note"
		"          'tis the season"
		$"        pronto.dev/trusted-keys-digest: ($digest)"
		"        \"on\": \"yes\""
		"        pronto.dev/release-date: \"2026-12-02\""
		"        pronto.dev/notes: |-"
		"          on: yes"
		"          2026-12-02"
		"    spec:"
		"      containers:"
		"        -"
		"          name: crud"
		"          args:"
		"            - &script |-"
		"              count: 1e999"
		"          env:"
		"            - name: A"
		"              value: \"on\""
		"            - name: B"
		"              value: \"off\""
		"            - name: C"
		"              value: \"yes\""
		"            - name: D"
		"              value: \"no\""
		"            - name: E"
		"              value: \"2026-12-02\""
		"            - name: F"
		"              value: 'first"
		"                count: 1e999"
		"                last'"
		"            - name: G"
		"              value: # multiline quoted value on next line"
		"                'head"
		"                count: 1e999"
		"                tail'"
		"            - name: H"
		"              value: 1e999"
		"                - extra"
		"                requests remain"
		"            - name: I"
		"              value: &anc"
		"                |-"
		"                  count: 1e999"
		"            - name: J"
		"              value: &a#b 1e999"
		"          command: [ \"first"
		"          count: 1e999"
		"          end\", 1e999 ]"
	] | str join "\n")
	let rendered = (fresh-schema-runtime $cue_yaml)
	assert not ($rendered | str contains ".inf") $rendered
	for expected in [
		'name: "on"'
		$'pronto.dev/trusted-keys-digest: "($digest)"'
		'"on": "yes"'
		'pronto.dev/release-date: "2026-12-02"'
		'value: "on"'
		'value: "off"'
		'value: "yes"'
		'value: "no"'
		'value: "2026-12-02"'
	] {
		assert ($rendered | str contains $expected) $"missing ($expected) in:\n($rendered)"
	}
	let parsed = ($rendered | from yaml)
	assert (($parsed.spec.replicas | describe) != "string") $"numeric exponent turned into string: ($rendered)"
	assert equal $parsed.spec.replicas 100.0
	assert equal ($parsed.spec.template.metadata.annotations | get "pronto.dev/trusted-keys-digest") $digest
	assert equal ($parsed.spec.template.metadata.annotations | get "pronto.dev/notes") "on: yes\n2026-12-02"
	assert equal ($parsed.spec.template.spec.containers.0.env | where name == "F" | first | get value) "first count: 1e999 last"
	assert equal ($parsed.spec.template.spec.containers.0.args.0) "count: 1e999"
	assert equal ($parsed.spec.template.spec.containers.0.env | where name == "G" | first | get value) "head count: 1e999 tail"
	assert equal ($parsed.spec.template.spec.containers.0.env | where name == "H" | first | get value) "1e999 - extra requests remain"
	assert equal ($parsed.spec.template.spec.containers.0.env | where name == "I" | first | get value) "count: 1e999"
	assert equal ($parsed.spec.template.spec.containers.0.env | where name == "J" | first | get value) "1e999"
	assert equal $parsed.spec.template.spec.containers.0.command.0 "first count: 1e999 end"
	assert equal $parsed.spec.template.spec.containers.0.command.1 "1e999"

	print "Schema runtime release tests passed"
}
