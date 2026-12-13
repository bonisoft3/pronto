//! The interpreter checked against XState: each case stands a chart in a
//! state, scripts the answers to the guards it asks, in the order it asks
//! them, false once the script runs out, and delivers one event. What comes
//! back, per case, is the guards asked, the reductions run, the arrows taken
//! and where the chart came to rest, which plugins/pronto/cli/conformance.ts
//! compares with XState's own on the same chart and script.
//!
//! stdin: {"charts": {name: chart}, "cases": [{"chart", "state", "event", "answers": [bool]}]}
//! stdout: one JSON object per case: {"taken", "state", "asked": [name], "reduced": [name], "trace": [[state, key, index, to]]}
use crate::chart::{Chart, Event, Rules};
use crate::json::{self, Json};
use crate::machine::Utility;
use crate::proto::{concat, decimal, quoted, Out, EXIT, READ_STDIN, START, STDERR, STDIN, STDOUT};
use alloc::{collections::BTreeMap, string::String, vec::Vec};

#[derive(Default)]
pub struct Conformance {
    input: Vec<u8>,
}

struct Scripted<'a> {
    answers: core::slice::Iter<'a, Json>,
    asked: Vec<String>,
    reduced: Vec<String>,
    rows: Vec<u8>,
}

impl Rules for Scripted<'_> {
    fn implements(&self, _: &str) -> bool { true }
    fn guard(&mut self, name: &str, _: &Event) -> bool {
        self.asked.push(String::from(name));
        self.answers.next().and_then(Json::bool).unwrap_or(false)
    }
    fn reduce(&mut self, name: &str, _: &Event) { self.reduced.push(String::from(name)) }
    fn declared(&mut self, name: &str) { self.reduced.push(String::from(name)) }
    fn rows(&mut self) -> &mut Vec<u8> { &mut self.rows }
}

fn run(input: &[u8]) -> Result<String, String> {
    let text = core::str::from_utf8(input).map_err(|_| String::from("stdin is not UTF-8"))?;
    let all = json::parse(text).ok_or("stdin is not JSON")?;
    let charts = all.get("charts").and_then(Json::object).ok_or("no charts")?;
    let mut loaded: BTreeMap<&str, Chart> = BTreeMap::new();
    for (name, c) in charts { loaded.insert(name, Chart::load(c)?); }
    let mut out = String::new();
    for case in all.get("cases").map(Json::array).unwrap_or(&[]) {
        let field = |k: &str| case.get(k).and_then(Json::str).ok_or_else(|| concat(&["a case without ", k]));
        let chart = loaded.get(field("chart")?).ok_or("a case names no loaded chart")?;
        let mut at = chart.find(field("state")?).ok_or("a case stands in no state of its chart")?;
        let mut rules = Scripted { answers: case.get("answers").map(Json::array).unwrap_or(&[]).iter(), asked: Vec::new(), reduced: Vec::new(), rows: Vec::new() };
        let mut trace: Vec<String> = Vec::new();
        let event = Event { name: field("event")?, data: &[] };
        let mut trace_cb = |t: crate::chart::Taken| {
            trace.push(concat(&["[", &quoted(t.state), ",", &quoted(t.key), ",", &decimal(t.index as u64), ",", &quoted(t.to), "]"]));
        };
        let mut stepped = chart.step(&mut at, &event, &mut rules, &mut trace_cb);
        if let (Ok(true), Some(delay)) = (&stepped, case.get("after").and_then(Json::str)) {
            let tick_ev = Event { name: "tick", data: &[] };
            stepped = chart.step_after(&mut at, delay, &tick_ev, &mut rules, &mut trace_cb).map(|(t, _)| t);
        }
        let line = match stepped {
            Ok(taken) => concat(&[
                "{\"taken\":", if taken { "true" } else { "false" },
                ",\"state\":", &quoted(chart.state(at)),
                ",\"asked\":[", &rules.asked.iter().map(|r| quoted(r)).collect::<Vec<_>>().join(","), "]",
                ",\"reduced\":[", &rules.reduced.iter().map(|r| quoted(r)).collect::<Vec<_>>().join(","), "]",
                ",\"trace\":[", &trace.join(","), "]}\n",
            ]),
            Err(e) => concat(&["{\"error\":", &quoted(&e), "}\n"]),
        };
        out.push_str(&line);
    }
    Ok(out)
}

impl Utility for Conformance {
    fn step(&mut self, op: u8, data: &[u8], out: &mut Out) {
        match op {
            START => out.emit(READ_STDIN, &[]),
            STDIN if !data.is_empty() => { self.input.extend_from_slice(data); out.emit(READ_STDIN, &[]) }
            STDIN => match run(&self.input) {
                Ok(text) => { out.text(STDOUT, &text); out.emit(EXIT, &[0]) }
                Err(e) => { out.text(STDERR, &concat(&["pronto-conformance: ", &e, "\n"])); out.emit(EXIT, &[70]) }
            },
            _ => { out.text(STDERR, "pronto-conformance: unexpected event\n"); out.emit(EXIT, &[70]) }
        }
    }
}
