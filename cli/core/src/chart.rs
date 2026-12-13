//! The subset of XState a pronto machine is written in, read as `#Reducer`
//! flattens it (plugins/pronto/mecha-reducer.cue): each state by its path,
//! an event naming one transition taken when all its guards hold, `always`
//! alternatives tried in order, `after` delayed transitions (one-shot per state
//! entry), and final states. Guards, reductions, and named delays are
//! implemented by the utility's rules. An arrow's declared actions — a
//! relational effect, compiled at generation to the statement the host runs,
//! and a stream's refresh — follow its reduction, as a Mecha machine's
//! effects follow its reducer. Database guards and invoked actors are the
//! server tiers'; a chart naming one does not load.
use crate::json::Json;
use crate::proto::{concat, Out, EFFECT, STREAM};
use alloc::{collections::BTreeMap, string::String, vec::Vec};

pub struct Event<'a> {
    pub name: &'a str,
    pub data: &'a [u8],
}

pub trait Rules {
    /// Whether the rules implement this guard or reduction.
    fn implements(&self, name: &str) -> bool;
    fn guard(&mut self, name: &str, event: &Event) -> bool;
    /// A reduction asks the host for what it needs as rows in `rows`.
    fn reduce(&mut self, name: &str, event: &Event);
    /// The rows the reductions have written since the host last took them.
    fn rows(&mut self) -> &mut Vec<u8>;
    /// Resolves a named delay field (`delays: { name: "field" }`) to milliseconds.
    fn delay_ms(&mut self, _field: &str) -> u64 { 0 }
    /// A declared action the arrow ran after its reduction, by name.
    fn declared(&mut self, _name: &str) {}
}

#[derive(Clone, PartialEq, Eq)]
pub enum DelaySpec {
    Fixed(u64),
    Named(String),
}

enum Run {
    Effect(String),
    Refresh(String),
}

/// One item of a declared action: what it runs, and the action it is of.
struct Declared {
    name: String,
    run: Run,
}

struct Arrow {
    target: Option<usize>,
    reenter: bool,
    guards: Vec<String>,
    reduce: Option<String>,
    declared: Vec<Declared>,
}

struct State {
    name: String,
    parent: Option<usize>,
    final_: bool,
    initial: Option<usize>,
    on: BTreeMap<String, Arrow>,
    always: Vec<Arrow>,
    after: BTreeMap<String, Vec<Arrow>>,
}

/// One arrow taken: `key` is the event's name, `always`, or `after:<delay>`,
/// `index` its place among the state's alternatives, as the walker and XState's
/// trace name it.
pub struct Taken<'a> {
    pub state: &'a str,
    pub key: &'a str,
    pub index: usize,
    pub to: &'a str,
}

pub struct Chart {
    pub name: String,
    states: Vec<State>,
    delays: BTreeMap<String, DelaySpec>,
    initial: usize,
    fuel: i64,
}

fn names(value: Option<&Json>) -> Vec<String> {
    value.map(|v| v.array().iter().filter_map(|g| g.str().map(String::from)).collect()).unwrap_or_default()
}

fn is_ascii_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn parse_u64(s: &str) -> Option<u64> {
    let mut v = 0u64;
    for b in s.bytes() {
        if !b.is_ascii_digit() { return None }
        v = v.checked_mul(10)?.checked_add((b - b'0') as u64)?;
    }
    Some(v)
}

impl Chart {
    /// A machine as `#Reducer` writes it.
    pub fn load(machine: &Json) -> Result<Chart, String> {
        let name = String::from(machine.get("name").and_then(Json::str).ok_or("a chart without a name")?);
        let fail = |what: &str| -> String { concat(&["chart ", &name, ": ", what]) };
        let states_json = machine.get("states").and_then(Json::object).ok_or_else(|| fail("no states"))?;
        let index: BTreeMap<&str, usize> = states_json.keys().enumerate().map(|(i, k)| (k.as_str(), i)).collect();
        let find = |target: &str| index.get(target).copied().ok_or_else(|| fail(&concat(&["no state ", target])));
        let mut delays = BTreeMap::new();
        if let Some(dmap) = machine.get("delays").and_then(Json::object) {
            for (k, v) in dmap {
                let spec = match v {
                    Json::Number(n) if *n >= 0 => DelaySpec::Fixed(*n as u64),
                    Json::String(s) => DelaySpec::Named(s.clone()),
                    _ => return Err(fail(&concat(&["invalid delay ", k]))),
                };
                delays.insert(k.clone(), spec);
            }
        }
        let arrow = |a: &Json, from: usize| -> Result<Arrow, String> {
            if a.get("requires").is_some() { return Err(fail("a transition with requires runs in the database")) }
            let _ = from;
            let mut declared = Vec::new();
            for d in a.get("actions").map(Json::array).unwrap_or(&[]) {
                let run = match (d.get("effect").and_then(Json::str), d.get("stream").and_then(Json::str)) {
                    (Some(sql), None) => Run::Effect(String::from(sql)),
                    (None, Some(stream)) => Run::Refresh(String::from(stream)),
                    _ => return Err(fail("an action the CLI tier does not run: it runs an effect or refreshes a stream")),
                };
                let name = String::from(d.get("name").and_then(Json::str).ok_or_else(|| fail("a declared action without its name"))?);
                declared.push(Declared { name, run });
            }
            Ok(Arrow {
                target: match a.get("target").and_then(Json::str) { Some(t) => Some(find(t)?), None => None },
                reenter: a.get("reenter").and_then(Json::bool).unwrap_or(false),
                guards: names(a.get("guard")),
                reduce: a.get("reduce").and_then(Json::str).map(String::from),
                declared,
            })
        };
        let mut states = Vec::new();
        for (i, (state_name, s)) in states_json.iter().enumerate() {
            let parent = state_name.rsplit_once('.').and_then(|(p, _)| index.get(p).copied());
            let mut on = BTreeMap::new();
            if let Some(events) = s.get("on").and_then(Json::object) {
                for (event, a) in events { on.insert(event.clone(), arrow(a, i)?); }
            }
            let always = s.get("always").map(|a| a.array().iter().map(|x| arrow(x, i)).collect::<Result<Vec<_>, _>>()).transpose()?.unwrap_or_default();
            // XState checks `always` again only once something it sees has
            // changed, and the context is the rules', which it does not see.
            if always.iter().any(|a| a.target == Some(i)) { return Err(fail(&concat(&["an always arrow of ", state_name, " returns to it: route it through a state of its own"]))) }
            let mut after = BTreeMap::new();
            if let Some(amap) = s.get("after").and_then(Json::object) {
                for (delay, arr) in amap {
                    if !is_ascii_digits(delay) && !delays.contains_key(delay) {
                        return Err(fail(&concat(&["state ", state_name, " names undeclared delay ", delay])));
                    }
                    let parsed = arr.array().iter().map(|x| arrow(x, i)).collect::<Result<Vec<_>, _>>()?;
                    after.insert(delay.clone(), parsed);
                }
            }
            states.push(State {
                name: state_name.clone(),
                parent,
                final_: s.get("final").and_then(Json::bool).unwrap_or(false),
                initial: match s.get("initial").and_then(Json::str) { Some(t) => Some(find(t)?), None => None },
                on,
                always,
                after,
            });
        }
        let initial = find(machine.get("initial").and_then(Json::str).ok_or_else(|| fail("no initial state"))?)?;
        let fuel = match machine.get("fuel") { Some(Json::Number(n)) => *n, _ => 10000 };
        Ok(Chart { name, states, delays, initial, fuel })
    }

    /// Every guard and reduction the chart names that the rules do not implement.
    pub fn missing(&self, rules: &dyn Rules) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for s in &self.states {
            let after_arrows = s.after.values().flat_map(|v| v.iter());
            for a in s.on.values().chain(s.always.iter()).chain(after_arrows) {
                for n in a.guards.iter().chain(a.reduce.iter()) {
                    if !rules.implements(n) && !out.contains(n) { out.push(n.clone()) }
                }
            }
        }
        out
    }

    pub fn initial(&self) -> usize { self.enter(self.initial) }
    pub fn state(&self, at: usize) -> &str { &self.states[at].name }
    pub fn is_final(&self, at: usize) -> bool { self.states[at].final_ }
    pub fn find(&self, name: &str) -> Option<usize> { self.states.iter().position(|s| s.name == name) }

    /// Ancestors of `at` from outer parent down to `at`.
    pub fn ancestors(&self, at: usize) -> Vec<usize> {
        let mut out = Vec::new();
        if let Some(p) = self.states[at].parent { out.push(p); }
        out.push(at);
        out
    }

    /// The state (`at` or its parent) owning `after[delay]`, if any.
    pub fn after_owner(&self, at: usize, delay: &str) -> Option<usize> {
        if self.states[at].after.contains_key(delay) { return Some(at) }
        if let Some(p) = self.states[at].parent {
            if self.states[p].after.contains_key(delay) { return Some(p) }
        }
        None
    }

    pub fn has_after_delay(&self, at: usize, delay: &str) -> bool {
        self.after_owner(at, delay).is_some()
    }

    pub fn state_delays(&self, state_idx: usize) -> Vec<(&str, DelaySpec)> {
        self.states[state_idx].after.keys().filter_map(|k| {
            let spec = if is_ascii_digits(k) {
                DelaySpec::Fixed(parse_u64(k)?)
            } else {
                self.delays.get(k)?.clone()
            };
            Some((k.as_str(), spec))
        }).collect()
    }

    /// A compound state is entered at its initial child.
    fn enter(&self, mut at: usize) -> usize {
        while let Some(child) = self.states[at].initial { at = child }
        at
    }

    fn holds(arrow: &Arrow, rules: &mut dyn Rules, event: &Event) -> bool {
        arrow.guards.iter().all(|g| rules.guard(g, event))
    }

    fn take(&self, at: &mut usize, arrow: &Arrow, key: &str, index: usize, rules: &mut dyn Rules, event: &Event, trace: &mut dyn FnMut(Taken)) {
        self.take_from(*at, at, arrow, key, index, rules, event, trace);
    }

    fn take_from(&self, owner: usize, at: &mut usize, arrow: &Arrow, key: &str, index: usize, rules: &mut dyn Rules, event: &Event, trace: &mut dyn FnMut(Taken)) {
        if let Some(r) = &arrow.reduce { rules.reduce(r, event) }
        for (i, d) in arrow.declared.iter().enumerate() {
            if i == 0 || arrow.declared[i - 1].name != d.name { rules.declared(&d.name) }
            let (op, text) = match &d.run { Run::Effect(sql) => (EFFECT, sql), Run::Refresh(stream) => (STREAM, stream) };
            Out(rules.rows()).text(op, text);
        }
        if let Some(t) = arrow.target { *at = self.enter(t) }
        trace(Taken { state: &self.states[owner].name, key, index, to: &self.states[*at].name });
    }

    /// Steps the chart standing in `at` by `event`, then by every `always`
    /// that holds, as XState's microsteps do. False: the state takes no such
    /// event, or its transition's guards refused it. Err: the `always` arrows
    /// did not settle within the chart's fuel.
    pub fn step(&self, at: &mut usize, event: &Event, rules: &mut dyn Rules, trace: &mut dyn FnMut(Taken)) -> Result<bool, String> {
        let (taken, _) = self.step_with_reenter(at, event, rules, trace)?;
        Ok(taken)
    }

    /// Like `step`, also reporting whether any taken arrow had `reenter: true`.
    pub fn step_with_reenter(&self, at: &mut usize, event: &Event, rules: &mut dyn Rules, trace: &mut dyn FnMut(Taken)) -> Result<(bool, bool), String> {
        let mut reentered = false;
        let arrow_and_owner = self.states[*at]
            .on
            .get(event.name)
            .map(|a| (*at, a))
            .or_else(|| self.states[*at].parent.and_then(|p| self.states[p].on.get(event.name).map(|a| (p, a))));
        let taken = match arrow_and_owner {
            Some((owner, arrow)) if Self::holds(arrow, rules, event) => {
                reentered |= arrow.reenter;
                self.take_from(owner, at, arrow, event.name, 0, rules, event, trace);
                true
            }
            _ => false,
        };
        if taken {
            reentered |= self.settle_with_reenter(at, rules, event, trace)?;
        }
        Ok((taken, reentered))
    }

    /// Steps the chart standing in `at` by a fired `after` delay on `at` or its parent.
    pub fn step_after(&self, at: &mut usize, delay: &str, event: &Event, rules: &mut dyn Rules, trace: &mut dyn FnMut(Taken)) -> Result<(bool, bool), String> {
        let Some(owner) = self.after_owner(*at, delay) else { return Ok((false, false)) };
        let Some(arrows) = self.states[owner].after.get(delay) else { return Ok((false, false)) };
        let Some(index) = arrows.iter().position(|a| Self::holds(a, rules, event)) else {
            return Ok((false, false));
        };
        let arrow = &arrows[index];
        let mut reentered = arrow.reenter;
        let key = concat(&["after:", delay]);
        self.take_from(owner, at, arrow, &key, index, rules, event, trace);
        reentered |= self.settle_with_reenter(at, rules, event, trace)?;
        Ok((true, reentered))
    }

    /// Takes `always` arrows until none holds: what entering the chart does too.
    pub fn settle(&self, at: &mut usize, rules: &mut dyn Rules, event: &Event, trace: &mut dyn FnMut(Taken)) -> Result<(), String> {
        let _ = self.settle_with_reenter(at, rules, event, trace)?;
        Ok(())
    }

    fn settle_with_reenter(&self, at: &mut usize, rules: &mut dyn Rules, event: &Event, trace: &mut dyn FnMut(Taken)) -> Result<bool, String> {
        let mut fuel = self.fuel;
        let mut reentered = false;
        loop {
            let state = &self.states[*at];
            let Some(index) = state.always.iter().position(|a| Self::holds(a, rules, event)) else { return Ok(reentered) };
            fuel -= 1;
            if fuel < 0 { return Err(concat(&["chart ", &self.name, ": always did not settle in ", &state.name])) }
            reentered |= state.always[index].reenter;
            self.take(at, &state.always[index], "always", index, rules, event, trace);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::parse;

    struct TestRules(u64);
    impl Rules for TestRules {
        fn implements(&self, _: &str) -> bool { true }
        fn guard(&mut self, name: &str, _: &Event) -> bool { name == "ok" }
        fn reduce(&mut self, _: &str, _: &Event) {}
        fn rows(&mut self) -> &mut Vec<u8> { panic!("unused") }
        fn delay_ms(&mut self, field: &str) -> u64 { if field == "wait_ms" { self.0 } else { 0 } }
    }

    struct Recording { log: Vec<String>, rows: Vec<u8> }
    impl Rules for Recording {
        fn implements(&self, _: &str) -> bool { true }
        fn guard(&mut self, _: &str, _: &Event) -> bool { true }
        fn reduce(&mut self, name: &str, _: &Event) { self.log.push(concat(&["reduce ", name])) }
        fn rows(&mut self) -> &mut Vec<u8> { &mut self.rows }
        fn declared(&mut self, name: &str) { self.log.push(concat(&["declared ", name])) }
    }

    // A Mecha machine's effects read what its reducer wrote: a declared
    // effect that ran before the reduction would read the last step's records.
    #[test]
    fn declared_actions_follow_the_reduction_in_order() {
        let machine = parse(r#"{"name":"m","initial":"a","states":{"a":{"final":false,"on":{"go":{"target":"b","reduce":"note","actions":[{"name":"write","effect":"DELETE FROM t"},{"name":"write","effect":"INSERT INTO t SELECT 1"},{"name":"refresh","stream":"totals"}]}}},"b":{"final":true}}}"#).unwrap();
        let chart = Chart::load(&machine).unwrap();
        let mut rules = Recording { log: Vec::new(), rows: Vec::new() };
        let mut at = chart.initial();
        assert!(chart.step(&mut at, &Event { name: "go", data: &[] }, &mut rules, &mut |_| {}).unwrap());
        assert_eq!(rules.log, ["reduce note", "declared write", "declared refresh"]);
        let mut expected = Vec::new();
        for (op, text) in [(EFFECT, "DELETE FROM t"), (EFFECT, "INSERT INTO t SELECT 1"), (STREAM, "totals")] { Out(&mut expected).text(op, text) }
        assert_eq!(rules.rows, expected);
    }

    #[test]
    fn an_action_neither_an_effect_nor_a_refresh_does_not_load() {
        let machine = parse(r#"{"name":"m","initial":"a","states":{"a":{"final":false,"on":{"go":{"target":"a","actions":[{"name":"x","hatch":"h"}]}}}}}"#).unwrap();
        assert!(Chart::load(&machine).err().unwrap().contains("does not run"));
    }

    // A self-loop like `deciding -> deciding` running `plan` re-checked its
    // `always` arrows here but settled in XState, whose snapshot had not
    // changed: the interpreter and XState disagreed on where rm came to rest.
    #[test]
    fn an_always_arrow_back_to_its_own_state_does_not_load() {
        let machine = parse(r#"{"name":"m","initial":"a","states":{"a":{"final":false,"always":[{"target":"a","guard":["g"]},{"target":"b"}]},"b":{"final":true}}}"#).unwrap();
        let error = Chart::load(&machine).err().unwrap();
        assert!(error.contains("returns to it"), "{error}");
    }

    #[test]
    fn after_transitions_and_compound_parent_delays_load_and_step() {
        let machine = parse(r#"{
            "name":"t",
            "initial":"idle",
            "delays":{"deadline":"wait_ms","fixed":250},
            "states":{
                "idle":{"final":false,"on":{"start":{"target":"running"}}},
                "running":{"final":false,"initial":"running.stepping","on":{},"after":{"deadline":[{"target":"done","guard":["ok"]},{"target":"done"}]}},
                "running.stepping":{"final":false,"on":{"done":{"target":"running.waiting"}}},
                "running.waiting":{"final":false,"on":{"data":{"target":"running.stepping"}}},
                "done":{"final":true,"on":{}}
            }
        }"#).unwrap();
        let chart = Chart::load(&machine).unwrap();
        let mut at = chart.initial();
        let mut rules = TestRules(500);
        let mut trace = Vec::new();
        assert!(chart.step(&mut at, &Event { name: "start", data: &[] }, &mut rules, &mut |t| trace.push(String::from(t.to))).unwrap());
        assert_eq!(chart.state(at), "running.stepping");
        assert!(chart.has_after_delay(at, "deadline"));
        assert!(chart.step(&mut at, &Event { name: "done", data: &[] }, &mut rules, &mut |_| {}).unwrap());
        assert_eq!(chart.state(at), "running.waiting");
        assert!(chart.has_after_delay(at, "deadline"));
        let mut after_keys = Vec::new();
        let (taken, _) = chart.step_after(&mut at, "deadline", &Event { name: "tick", data: &[] }, &mut rules, &mut |t| after_keys.push((String::from(t.state), String::from(t.key), t.index))).unwrap();
        assert!(taken);
        assert_eq!(chart.state(at), "done");
        assert_eq!(after_keys, [(String::from("running"), String::from("after:deadline"), 0)]);
    }
}
