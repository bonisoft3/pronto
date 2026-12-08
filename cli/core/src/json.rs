//! JSON as `cue export` writes it, for the chart a binary embeds.
use alloc::{collections::BTreeMap, string::String, vec::Vec};

pub enum Json {
    Null,
    Bool(bool),
    Number(i64),
    String(String),
    Array(Vec<Json>),
    Object(BTreeMap<String, Json>),
}

impl Json {
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self { Json::Object(m) => m.get(key), _ => None }
    }
    pub fn str(&self) -> Option<&str> {
        match self { Json::String(s) => Some(s), _ => None }
    }
    pub fn bool(&self) -> Option<bool> {
        match self { Json::Bool(b) => Some(*b), _ => None }
    }
    pub fn array(&self) -> &[Json] {
        match self { Json::Array(a) => a, _ => &[] }
    }
    pub fn object(&self) -> Option<&BTreeMap<String, Json>> {
        match self { Json::Object(m) => Some(m), _ => None }
    }
}

/// None for anything that is not one JSON value: the text is generated, so
/// malformed text is a build that went wrong, not input to recover from.
pub fn parse(text: &str) -> Option<Json> {
    let mut p = Parser { s: text.as_bytes(), at: 0 };
    let v = p.value()?;
    p.space();
    if p.at == p.s.len() { Some(v) } else { None }
}

struct Parser<'a> { s: &'a [u8], at: usize }

impl Parser<'_> {
    fn space(&mut self) {
        while self.at < self.s.len() && matches!(self.s[self.at], b' ' | b'\n' | b'\r' | b'\t') { self.at += 1 }
    }
    fn eat(&mut self, b: u8) -> Option<()> {
        self.space();
        if self.s.get(self.at) == Some(&b) { self.at += 1; Some(()) } else { None }
    }
    fn word(&mut self, w: &[u8]) -> Option<()> {
        if self.s[self.at..].starts_with(w) { self.at += w.len(); Some(()) } else { None }
    }
    fn value(&mut self) -> Option<Json> {
        self.space();
        match *self.s.get(self.at)? {
            b'n' => { self.word(b"null")?; Some(Json::Null) }
            b't' => { self.word(b"true")?; Some(Json::Bool(true)) }
            b'f' => { self.word(b"false")?; Some(Json::Bool(false)) }
            b'"' => Some(Json::String(self.string()?)),
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                if self.eat(b']').is_some() { return Some(Json::Array(items)) }
                loop {
                    items.push(self.value()?);
                    if self.eat(b',').is_some() { continue }
                    self.eat(b']')?;
                    return Some(Json::Array(items));
                }
            }
            b'{' => {
                self.at += 1;
                let mut fields = BTreeMap::new();
                if self.eat(b'}').is_some() { return Some(Json::Object(fields)) }
                loop {
                    self.space();
                    let k = self.string()?;
                    self.eat(b':')?;
                    fields.insert(k, self.value()?);
                    if self.eat(b',').is_some() { continue }
                    self.eat(b'}')?;
                    return Some(Json::Object(fields));
                }
            }
            _ => self.number(),
        }
    }
    fn number(&mut self) -> Option<Json> {
        let start = self.at;
        if self.s.get(self.at) == Some(&b'-') { self.at += 1 }
        while self.at < self.s.len() && self.s[self.at].is_ascii_digit() { self.at += 1 }
        // A chart's numbers are integers: delays, versions, fuel.
        let text = core::str::from_utf8(&self.s[start..self.at]).ok()?;
        text.parse().ok().map(Json::Number)
    }
    fn string(&mut self) -> Option<String> {
        if self.s.get(self.at) != Some(&b'"') { return None }
        self.at += 1;
        let mut out = String::new();
        loop {
            let c = *self.s.get(self.at)?;
            self.at += 1;
            match c {
                b'"' => return Some(out),
                b'\\' => {
                    let e = *self.s.get(self.at)?;
                    self.at += 1;
                    match e {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'n' => out.push('\n'),
                        b't' => out.push('\t'),
                        b'r' => out.push('\r'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'u' => {
                            let hex = core::str::from_utf8(self.s.get(self.at..self.at + 4)?).ok()?;
                            self.at += 4;
                            out.push(char::from_u32(u32::from_str_radix(hex, 16).ok()?)?);
                        }
                        _ => return None,
                    }
                }
                _ => {
                    // Multi-byte UTF-8 passes through whole.
                    let len = match c { 0..=0x7f => 1, 0xc0..=0xdf => 2, 0xe0..=0xef => 3, _ => 4 };
                    let bytes = self.s.get(self.at - 1..self.at - 1 + len)?;
                    out.push_str(core::str::from_utf8(bytes).ok()?);
                    self.at += len - 1;
                }
            }
        }
    }
}

