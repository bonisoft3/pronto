//! A utility: its chart from the JSON pronto emits, stepped by the host's
//! events, its rules answering the chart's guards and performing its
//! reductions.
use crate::chart::{Chart, DelaySpec, Event, Rules};
use crate::json::{self, Json};
use crate::proto::{
    concat, decimal, decode_tick, event_name, is_terminal_or_blocking, Out, ARM_TIMER, AWAIT_TICK,
    CANCEL_TIMERS, DEFINE, EXIT, STDERR, TICK, TRACE,
};
use alloc::{boxed::Box, string::String, vec::Vec};

/// What the host steps: one event in, rows out.
pub trait Utility {
    fn step(&mut self, op: u8, data: &[u8], out: &mut Out);
}

/// An isolated Wasm guest compiled to C via wasm2c, stepped with raw protocol bytes.
pub trait GuestStep {
    fn step(&mut self, op: u8, data: &[u8]) -> &[u8];
}

pub struct Machine {
    chart: Result<Chart, String>,
    at: usize,
    armed_states: Vec<usize>,
    rules: Box<dyn Rules>,
    /// The `DEFINE` payload, sent ahead of the first step's rows; empty when
    /// the program declares no state.
    define: Vec<u8>,
}

/// The chart named `name` in the JSON `#cliEmit` writes.
pub fn chart(charts: &str, name: &str) -> Result<Chart, String> {
    let all = json::parse(charts).ok_or("the embedded charts are not JSON")?;
    let machine: &Json = all.get("charts").and_then(|c| c.get(name)).ok_or_else(|| concat(&["no chart named ", name]))?;
    Chart::load(machine)
}

/// The program's `state` as `#cliEmit` writes it — each entity's
/// `CREATE TABLE` and each duckstream's sink, key and query — as `DEFINE`
/// carries it: NUL-terminated parts, a statement run once tagged `T` (a
/// table, then its seed rows), a stream `S` with its name, sink, comma-joined
/// key and query, and a declared effect's statement `E`.
pub fn define(charts: &str) -> Result<Vec<u8>, String> {
    let all = json::parse(charts).ok_or("the embedded charts are not JSON")?;
    let Some(state) = all.get("state") else { return Ok(Vec::new()) };
    let bad = |what: &str| concat(&["the embedded state's ", what]);
    let mut out = Vec::new();
    let mut part = |p: &str| { out.extend_from_slice(p.as_bytes()); out.push(0) };
    for t in state.get("tables").map(Json::array).unwrap_or(&[]) {
        part("T");
        part(t.str().ok_or_else(|| bad("tables"))?);
    }
    for (name, s) in state.get("streams").and_then(Json::object).into_iter().flatten() {
        let field = |k: &str| s.get(k).and_then(Json::str).ok_or_else(|| bad(&concat(&["stream ", name, " ", k])));
        let key: Vec<&str> = s.get("key").map(Json::array).unwrap_or(&[]).iter().filter_map(Json::str).collect();
        if key.is_empty() { return Err(bad(&concat(&["stream ", name, " key"]))) }
        part("S");
        part(name);
        part(field("sink")?);
        part(&key.join(","));
        part(field("sql")?);
    }
    for e in state.get("effects").map(Json::array).unwrap_or(&[]) {
        part("E");
        part(e.str().ok_or_else(|| bad("effects"))?);
    }
    Ok(out)
}

impl Machine {
    pub fn new(charts: &str, name: &str, rules: impl Rules + 'static) -> Self {
        let chart = chart(charts, name).and_then(|c| {
            let missing = c.missing(&rules);
            if missing.is_empty() { Ok(c) } else { Err(concat(&["chart ", name, " names what its rules do not implement: ", &missing.join(", ")])) }
        });
        let (chart, define) = match (chart, define(charts)) {
            (Ok(c), Ok(d)) => (Ok(c), d),
            (Err(e), _) | (_, Err(e)) => (Err(e), Vec::new()),
        };
        let at = chart.as_ref().map(Chart::initial).unwrap_or(0);
        Machine { chart, at, armed_states: Vec::new(), rules: Box::new(rules), define }
    }
}

/// A chart and its rules that disagree are the program's bug, not the user's:
/// 70 is sysexits' internal software error.
fn broken(out: &mut Out, message: &str) {
    out.text(STDERR, &concat(&["pronto: ", message, "\n"]));
    out.emit(EXIT, &[70]);
}

fn has_blocking_row(rows: &[u8]) -> bool {
    let mut p = 0;
    while p + 5 <= rows.len() {
        let row_op = rows[p];
        let n = u32::from_le_bytes([rows[p + 1], rows[p + 2], rows[p + 3], rows[p + 4]]) as usize;
        if p + 5 + n > rows.len() { break }
        if is_terminal_or_blocking(row_op) { return true }
        p += 5 + n;
    }
    false
}

impl Utility for Machine {
    fn step(&mut self, op: u8, data: &[u8], out: &mut Out) {
        let chart = match &self.chart { Ok(c) => c, Err(e) => return broken(out, e) };
        let Some(name) = event_name(op) else { return broken(out, &concat(&["the host sent operation ", &decimal(op.into())])) };
        let event = Event { name, data };
        // Ahead of every rule's row: the host takes a definition only first.
        if !self.define.is_empty() { out.emit(DEFINE, &core::mem::take(&mut self.define)) }
        let mut taken: Vec<String> = Vec::new();
        let prev_at = self.at;
        let from = String::from(chart.state(prev_at));
        let mut trace_cb = |t: crate::chart::Taken| {
            taken.push(concat(&[&chart.name, "\t", t.state, "\t", t.key, "\t", &decimal(t.index as u64), "\t", t.to]));
        };
        let is_after_tick = op == TICK
            && decode_tick(data).map(|(_, _, delay)| chart.has_after_delay(prev_at, delay)).unwrap_or(false);
        let stepped = if is_after_tick {
            let (_, _, delay) = decode_tick(data).unwrap();
            chart.step_after(&mut self.at, delay, &event, &mut *self.rules, &mut trace_cb)
        } else {
            chart.step_with_reenter(&mut self.at, &event, &mut *self.rules, &mut trace_cb)
        };
        for t in &taken { out.text(TRACE, t) }
        let rule_rows = self.rules.rows();
        let blocked = has_blocking_row(rule_rows);
        out.0.append(rule_rows);
        match stepped {
            Ok((true, reentered)) => {
                let new_active = chart.ancestors(self.at);
                let exited_or_reentered = reentered || self.armed_states.iter().any(|s| !new_active.contains(s));
                if exited_or_reentered && !self.armed_states.is_empty() {
                    out.emit(CANCEL_TIMERS, &[0]);
                    if reentered {
                        self.armed_states.clear();
                    } else {
                        self.armed_states.retain(|s| new_active.contains(s));
                    }
                }
                if !chart.is_final(self.at) {
                    for &s in &new_active {
                        if self.armed_states.contains(&s) { continue }
                        let delays = chart.state_delays(s);
                        if delays.is_empty() { continue }
                        for (delay_key, spec) in delays {
                            let ms = match spec {
                                DelaySpec::Fixed(n) => n,
                                DelaySpec::Named(field) => self.rules.delay_ms(&field),
                            };
                            let mut payload = Vec::with_capacity(9 + delay_key.len());
                            payload.push(0);
                            payload.extend_from_slice(&ms.to_le_bytes());
                            payload.extend_from_slice(delay_key.as_bytes());
                            out.emit(ARM_TIMER, &payload);
                        }
                        self.armed_states.push(s);
                    }
                }
                if !blocked && !self.armed_states.is_empty() {
                    out.emit(AWAIT_TICK, &[]);
                }
            }
            Ok((false, _)) => broken(out, &concat(&["chart ", &chart.name, " in ", &from, " takes no ", name])),
            Err(e) => broken(out, &e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn define_carries_tables_then_streams_then_effects() {
        let charts = r#"{"charts":{},"state":{"tables":["CREATE TABLE \"entry\"(\"path\" TEXT)"],"streams":{"totals":{"sink":"total","key":["path"],"sql":"SELECT 1"}},"effects":["DELETE FROM \"entry\""]}}"#;
        let got = define(charts).unwrap();
        let parts: Vec<&[u8]> = got.split(|b| *b == 0).collect();
        assert_eq!(parts[..9], [&b"T"[..], b"CREATE TABLE \"entry\"(\"path\" TEXT)", b"S", b"totals", b"total", b"path", b"SELECT 1", b"E", b"DELETE FROM \"entry\""]);
        assert!(define(r#"{"charts":{}}"#).unwrap().is_empty());
    }
}
