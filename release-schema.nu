const sci_scalar = '^[0-9]+[eE][+-]?[0-9]+$'
const yaml_prop_tok = '(?:&[^\s]+|![^\s]*)'
const yaml_props = '(?:' + $yaml_prop_tok + '\s+)*'
const yaml_props_only = '^(?:#.*|(?:' + $yaml_prop_tok + '(?:\s+' + $yaml_prop_tok + ')*)(?:\s+#.*|\s*))?$'

def unclosed-yaml-quote [qtext: string]: nothing -> string {
	if ($qtext | str starts-with "'") {
		let clean = (($qtext | str substring 1..) | str replace -a "''" "")
		if ($clean | str contains "'") { "" } else { "'" }
	} else if ($qtext | str starts-with '"') {
		let clean = (($qtext | str substring 1..) | str replace -a -r '\\.' '')
		if ($clean | str contains '"') { "" } else { '"' }
	} else {
		""
	}
}

def closes-yaml-quote [line: string, q: string]: nothing -> bool {
	if $q == "'" {
		($line | str replace -a "''" "") | str contains "'"
	} else {
		($line | str replace -a -r '\\.' '') | str contains '"'
	}
}

def next-nonblank-line [lines: list<string>, idx: int]: nothing -> string {
	let total = ($lines | length)
	mut j = ($idx + 1)
	while $j < $total {
		let nl = ($lines | get $j)
		if not ($nl =~ '^\s*(?:#.*)?$') {
			return $nl
		}
		$j = $j + 1
	}
	""
}

def has-plain-continuation [lines: list<string>, idx: int, base_indent: int]: nothing -> bool {
	let nl = (next-nonblank-line $lines $idx)
	if ($nl | is-empty) { return false }
	let nindent = (($nl | parse -r '^(?<ws> *)' | get 0.ws | str length))
	($nindent > $base_indent)
}

def flow-token-continues [lines: list<string>, idx: int]: nothing -> bool {
	let nl = ((next-nonblank-line $lines $idx) | str trim --left)
	if ($nl | is-empty) { return false }
	not (($nl =~ '^[,\]\}]') or ($nl =~ '^:(?:$|[\s,\[\]\{\}])'))
}

def rewrite-flow-segment [text: string, lines: list<string>, idx: int, quote_if: closure, keys: bool, state: record]: nothing -> record {
	let chars = ($text | split chars)
	let n = ($chars | length)
	mut i = 0
	mut flow = $state.flow
	mut q = $state.quote
	mut in_plain = $state.in_plain
	mut out = ""
	while $i < $n {
		let c = ($chars | get $i)
		if $q == "'" {
			if $c == "'" and ($i + 1) < $n and (($chars | get ($i + 1)) == "'") {
				$out = $out + "''"
				$i = $i + 2
			} else if $c == "'" {
				$out = $out + "'"
				$q = ""
				$i = $i + 1
			} else {
				$out = $out + $c
				$i = $i + 1
			}
		} else if $q == '"' {
			if $c == '\' and ($i + 1) < $n {
				$out = $out + $c + ($chars | get ($i + 1))
				$i = $i + 2
			} else if $c == '"' {
				$out = $out + '"'
				$q = ""
				$i = $i + 1
			} else {
				$out = $out + $c
				$i = $i + 1
			}
		} else if $c == "#" and ($i == 0 or (($chars | get ($i - 1)) =~ '\s')) {
			$out = $out + ($chars | skip $i | str join "")
			$in_plain = ($in_plain and (flow-token-continues $lines $idx))
			break
		} else if $in_plain {
			if ($c =~ '[,\]\}\[\{]') or ($c == ":" and (($i + 1) == $n or (($chars | get ($i + 1)) =~ '[\s,\[\]\{\}]'))) {
				$in_plain = false
			} else {
				$out = $out + $c
				$i = $i + 1
				if $i == $n {
					$in_plain = (flow-token-continues $lines $idx)
				}
			}
		} else if $c == "'" or $c == '"' {
			$q = $c
			$out = $out + $c
			$i = $i + 1
		} else if $c == "[" or $c == "{" {
			$flow = $flow + 1
			$out = $out + $c
			$i = $i + 1
		} else if $c == "]" or $c == "}" {
			if $flow > 0 { $flow = $flow - 1 }
			$out = $out + $c
			$i = $i + 1
		} else if ($c =~ '[\s,]') or ($c == ":" and (($i + 1) == $n or (($chars | get ($i + 1)) =~ '[\s,\[\]\{\}]'))) {
			$out = $out + $c
			$i = $i + 1
		} else {
			mut j = $i
			while $j < $n {
				let jc = ($chars | get $j)
				if ($jc =~ '[,\]\}\[\{]') { break }
				if $jc == ":" and (($j + 1) == $n or (($chars | get ($j + 1)) =~ '[\s,\[\]\{\}]')) { break }
				if $jc == "#" and $j > 0 and (($chars | get ($j - 1)) =~ '\s') { break }
				$j = $j + 1
			}
			let span = ($chars | skip $i | take ($j - $i) | str join "")
			let trimmed_r = ($span | str trim --right)
			let trail_ws = ($span | str substring ($trimmed_r | str length)..)
			let after_txt = (($chars | skip $j | str join "") | str trim --left)
			let reached_eol = ($after_txt | is-empty) or ($after_txt | str starts-with "#")
			let continues = ($reached_eol and $flow > 0 and (flow-token-continues $lines $idx))
			if $continues {
				$in_plain = true
				$out = $out + $span
			} else {
				let next_nonblank = if $reached_eol { (next-nonblank-line $lines $idx) | str trim --left } else { $after_txt }
				let is_map_key = ($next_nonblank =~ '^:(?:$|[\s,\[\]\{\}])')
				let prop_m = ($trimmed_r | parse -r ('^(?<props>' + $yaml_props + ')(?<core>.*)$') | first)
				let rendered_core = if ($prop_m.core | is-empty) or ($is_map_key and (not $keys)) {
					$prop_m.core
				} else {
					do $quote_if $prop_m.core
				}
				$out = $out + $prop_m.props + $rendered_core + $trail_ws
			}
			$i = $j
		}
	}
	{text: $out, flow: $flow, quote: $q, in_plain: $in_plain}
}

# CUE leaves float64-overflowing hex digests (e.g. `1234...e999`) unquoted, which
# `from yaml` turns into `.inf`; `to yaml` (YAML 1.2) drops quotes from YAML 1.1
# booleans and ISO-8601 dates, which kubectl and gcloud coerce out of string.
def quote-yaml-scalars [yaml: string, should_quote: closure, --keys]: nothing -> string {
	let quote_if = {|s| if (do $should_quote $s) { $"\"($s)\"" } else { $s } }
	let lines = ($yaml | lines)
	mut block_indent = -1
	mut plain_indent = -1
	mut awaiting_indent = -1
	mut in_quote = ""
	mut flow_state = {flow: 0, quote: "", in_plain: false}
	mut out = []
	for item in ($lines | enumerate) {
		let idx = $item.index
		let line = $item.item
		if $flow_state.flow > 0 {
			let step = (rewrite-flow-segment $line $lines $idx $quote_if $keys $flow_state)
			$flow_state = {flow: $step.flow, quote: $step.quote, in_plain: $step.in_plain}
			$out = ($out | append $step.text)
			continue
		}
		if $in_quote != "" {
			$out = ($out | append $line)
			if (closes-yaml-quote $line $in_quote) { $in_quote = "" }
			continue
		}
		if $block_indent >= 0 {
			if ($line =~ '^\s*$') {
				$out = ($out | append $line)
				continue
			}
			let indent = (($line | parse -r '^(?<ws> *)' | get 0.ws | str length))
			if $indent > $block_indent {
				$out = ($out | append $line)
				continue
			}
			$block_indent = -1
		}
		if $plain_indent >= 0 {
			if ($line =~ '^\s*(?:#.*)?$') {
				$out = ($out | append $line)
				continue
			}
			let indent = (($line | parse -r '^(?<ws> *)' | get 0.ws | str length))
			if $indent > $plain_indent {
				$out = ($out | append $line)
				continue
			}
			$plain_indent = -1
		}
		let seq_block = ($line | parse -r ('^(?<ws> *)-\s+' + $yaml_props + '[|>][0-9+-]*\s*(?:#.*)?$'))
		if ($seq_block | is-not-empty) {
			$awaiting_indent = -1
			$block_indent = ($seq_block.0.ws | str length)
			$out = ($out | append $line)
			continue
		}
		let map = ($line | parse -r '^(?<ws> *)(?<list>-\s+)?(?<key>(?:"(?:\\.|[^"\\])*"|\x27(?:\x27\x27|[^\x27])*\x27|[^#:"\x27\s\n](?:[^#:"\x27\n]|:[^\s#\n])*)):(?<rest>\s+.*|\s*)$')
		if ($map | is-not-empty) {
			let m = $map.0
			let list_part = ($m.list? | default "")
			let map_indent = (($m.ws + $list_part) | str length)
			let k = if $keys { do $quote_if $m.key } else { $m.key }
			let rest_trimmed = ($m.rest | str trim --left)
			let rest_body = ($rest_trimmed | str replace -r ('^' + $yaml_props) "")
			$awaiting_indent = -1
			if ($m.rest =~ ('^\s+' + $yaml_props + '[|>][0-9+-]*\s*(?:#.*)?$')) {
				$block_indent = $map_indent
				$out = ($out | append $"($m.ws)($list_part)($k):($m.rest)")
			} else if ($rest_body | str starts-with "[") or ($rest_body | str starts-with "{") {
				let fm = ($m.rest | parse -r ('^(?<sep>\s+' + $yaml_props + ')(?<fbody>[\[{].*)$') | first)
				let step = (rewrite-flow-segment $fm.fbody $lines $idx $quote_if $keys {flow: 0, quote: "", in_plain: false})
				$flow_state = {flow: $step.flow, quote: $step.quote, in_plain: $step.in_plain}
				$out = ($out | append $"($m.ws)($list_part)($k):($fm.sep)($step.text)")
			} else if ($rest_body | str starts-with "'") or ($rest_body | str starts-with '"') {
				$in_quote = (unclosed-yaml-quote $rest_body)
				$out = ($out | append $"($m.ws)($list_part)($k):($m.rest)")
			} else if ($rest_trimmed =~ $yaml_props_only) {
				$awaiting_indent = $map_indent
				$out = ($out | append $"($m.ws)($list_part)($k):($m.rest)")
			} else {
				let val_match = ($m.rest | parse -r ('^(?<sep>\s+' + $yaml_props + ')(?<val>[^#\s&!](?:.*?\S)?)(?<trail>\s*(?:\s#.*)?)$'))
				if ($val_match | is-not-empty) {
					$plain_indent = $map_indent
					if (has-plain-continuation $lines $idx $map_indent) {
						$out = ($out | append $"($m.ws)($list_part)($k):($m.rest)")
					} else {
						let vm = $val_match.0
						$out = ($out | append $"($m.ws)($list_part)($k):($vm.sep)(do $quote_if $vm.val)($vm.trail)")
					}
				} else {
					$out = ($out | append $"($m.ws)($list_part)($k):($m.rest)")
				}
			}
			continue
		}
		let bare_seq = ($line | parse -r ('^(?<ws> *)-(?:\s+(?:' + $yaml_prop_tok + '(?:\s+' + $yaml_prop_tok + ')*)?)?\s*(?:#.*)?$'))
		if ($bare_seq | is-not-empty) {
			$awaiting_indent = ($bare_seq.0.ws | str length)
			$out = ($out | append $line)
			continue
		}
		let seq_trimmed = (($line | str replace -r '^ *-\s+' '') | str replace -r ('^' + $yaml_props) "")
		if ($line =~ '^ *-\s+') and (($seq_trimmed | str starts-with "[") or ($seq_trimmed | str starts-with "{")) {
			$awaiting_indent = -1
			let sm = ($line | parse -r ('^(?<head> *-\s+' + $yaml_props + ')(?<fbody>[\[{].*)$') | first)
			let step = (rewrite-flow-segment $sm.fbody $lines $idx $quote_if $keys {flow: 0, quote: "", in_plain: false})
			$flow_state = {flow: $step.flow, quote: $step.quote, in_plain: $step.in_plain}
			$out = ($out | append $"($sm.head)($step.text)")
			continue
		}
		if ($line =~ '^ *-\s+') and (($seq_trimmed | str starts-with "'") or ($seq_trimmed | str starts-with '"')) {
			$awaiting_indent = -1
			$in_quote = (unclosed-yaml-quote $seq_trimmed)
			$out = ($out | append $line)
			continue
		}
		let seq = ($line | parse -r ('^(?<head> *-\s+' + $yaml_props + ')(?<val>[^#\s&!](?:.*?\S)?)(?<trail>\s*(?:\s#.*)?)$'))
		if ($seq | is-not-empty) {
			$awaiting_indent = -1
			let s = $seq.0
			let seq_indent = (($s.head | parse -r '^(?<ws> *)' | get 0.ws | str length))
			$plain_indent = $seq_indent
			let rendered_val = if (has-plain-continuation $lines $idx $seq_indent) { $s.val } else { do $quote_if $s.val }
			$out = ($out | append $"($s.head)($rendered_val)($s.trail)")
			continue
		}
		if not ($line =~ '^\s*(?:#.*)?$') {
			let line_trimmed = (($line | str trim --left) | str replace -r ('^' + $yaml_props) "")
			let indent = (($line | parse -r '^(?<ws> *)' | get 0.ws | str length))
			if $awaiting_indent >= 0 and $indent > $awaiting_indent {
				$awaiting_indent = -1
				if ($line_trimmed =~ '^[|>][0-9+-]*\s*(?:#.*)?$') {
					$block_indent = $indent - 1
				} else if ($line_trimmed | str starts-with "[") or ($line_trimmed | str starts-with "{") {
					let lm = ($line | parse -r ('^(?<head>\s*' + $yaml_props + ')(?<fbody>[\[{].*)$') | first)
					let step = (rewrite-flow-segment $lm.fbody $lines $idx $quote_if $keys {flow: 0, quote: "", in_plain: false})
					$flow_state = {flow: $step.flow, quote: $step.quote, in_plain: $step.in_plain}
					$out = ($out | append $"($lm.head)($step.text)")
					continue
				} else if ($line_trimmed | str starts-with "'") or ($line_trimmed | str starts-with '"') {
					$in_quote = (unclosed-yaml-quote $line_trimmed)
				} else {
					$plain_indent = $indent - 1
				}
			} else if ($out | is-empty) and (($line_trimmed | str starts-with "[") or ($line_trimmed | str starts-with "{")) {
				let lm = ($line | parse -r ('^(?<head>\s*' + $yaml_props + ')(?<fbody>[\[{].*)$') | first)
				let step = (rewrite-flow-segment $lm.fbody $lines $idx $quote_if $keys {flow: 0, quote: "", in_plain: false})
				$flow_state = {flow: $step.flow, quote: $step.quote, in_plain: $step.in_plain}
				$out = ($out | append $"($lm.head)($step.text)")
				continue
			} else if ($out | is-empty) and (($line_trimmed | str starts-with "'") or ($line_trimmed | str starts-with '"')) {
				$in_quote = (unclosed-yaml-quote $line_trimmed)
			}
			$awaiting_indent = -1
		}
		$out = ($out | append $line)
	}
	($out | str join "\n") + "\n"
}

# PostgREST must load its cache after this release's schema jobs, even when
# its image and configuration did not change. Both targets wait for /ready
# on the fresh process; accepting a NOTIFY does not acknowledge a reload.
export def fresh-schema-runtime [manifest: string]: nothing -> string {
	let overflow_sci = {|s| ($s =~ $sci_scalar) and ((($s | from yaml) | into string) in ["inf" "-inf"]) }
	let object = ((quote-yaml-scalars $manifest $overflow_sci) | from yaml)
	if not ($object.spec.template.spec.containers | any {|c| $c.name == "crud" }) {
		error make {msg: "the schema runtime has no crud container"}
	}
	let metadata = ($object.spec.template.metadata? | default {})
	let annotations = ($metadata.annotations? | default {} | upsert "pronto.dev/schema-release" (random uuid))
	$object | upsert spec.template.metadata ($metadata | upsert annotations $annotations) | to yaml --spec 1.1
}
