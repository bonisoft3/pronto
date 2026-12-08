//! The effect boundary: one event in, effect rows out (op, u32 length, payload).
use alloc::{string::String, vec::Vec};

pub const START: u8 = 1;
pub const STDIN: u8 = 2;
pub const ENTRIES: u8 = 3;
pub const DONE: u8 = 4;
pub const ERROR: u8 = 5;
pub const CHANGED: u8 = 6;
pub const DATA: u8 = 7;
pub const TICK: u8 = 8;

pub const STDOUT: u8 = 10;
pub const STDERR: u8 = 11;
pub const READ_STDIN: u8 = 12;
pub const LIST: u8 = 13;
pub const STAT: u8 = 14;
pub const UNLINK: u8 = 15;
pub const WATCH: u8 = 16;
pub const NEXT: u8 = 17;
pub const EXIT: u8 = 20;
pub const OPEN_READ: u8 = 21;
pub const READ_FILE: u8 = 22;
pub const CLOSE_FILE: u8 = 23;
pub const STAT_FOLLOW: u8 = 24;
pub const TEMP_CREATE: u8 = 25;
pub const WRITE_FILE: u8 = 26;
pub const SEEK_START: u8 = 27;
pub const COMMIT_TEMP: u8 = 28;
pub const MKDIR: u8 = 29;
/// One arrow a chart took, for coverage: `chart\tstate\tkey\tindex\tto`.
pub const TRACE: u8 = 30;
pub const RENAME: u8 = 31;
pub const SET_META: u8 = 32;
pub const SYMLINK: u8 = 33;
pub const LINK: u8 = 34;
pub const READLINK: u8 = 35;
pub const REALPATH: u8 = 36;
pub const CLOCK: u8 = 37;
/// Non-blocking timer control: `[u8 owner][u64 delay_ms][delay_name]`.
pub const ARM_TIMER: u8 = 38;
/// Non-blocking timer cancel: `[u8 owner]`.
pub const CANCEL_TIMERS: u8 = 39;
pub const AWAIT_TICK: u8 = 40;
pub const CHOWN: u8 = 41;
pub const STATFS: u8 = 42;
pub const SYNC: u8 = 43;
pub const MKFIFO: u8 = 44;
pub const TRUNCATE: u8 = 45;
pub const GET_ENV: u8 = 46;
pub const ENTROPY: u8 = 47;
pub const GET_CWD: u8 = 48;
pub const YIELD: u8 = 49;

pub const FILE: u8 = 1;
pub const DIR: u8 = 2;
pub const SYMLINK_KIND: u8 = 3;
pub const OTHER: u8 = 4;

pub const META_MODE: u8 = 1 << 0;
pub const META_ATIME: u8 = 1 << 1;
pub const META_MTIME: u8 = 1 << 2;
pub const META_ATIME_NOW: u8 = 1 << 3;
pub const META_MTIME_NOW: u8 = 1 << 4;
pub const META_NOFOLLOW: u8 = 1 << 5;
pub const COMMIT_NO_REPLACE: u8 = 0x80;
pub const DONE_EXISTS: u8 = 4;

pub struct Out<'a>(pub &'a mut Vec<u8>);

impl Out<'_> {
    pub fn emit(&mut self, op: u8, data: &[u8]) {
        self.0.push(op);
        self.0.extend_from_slice(&(data.len() as u32).to_le_bytes());
        self.0.extend_from_slice(data);
    }
    pub fn text(&mut self, op: u8, text: &str) { self.emit(op, text.as_bytes()) }
    pub fn exit(&mut self, code: u8) { self.emit(EXIT, &[code]) }
}

pub fn args(data: &[u8]) -> Vec<String> {
    if data.is_empty() { return Vec::new() }
    let trimmed = data.strip_suffix(&[0]).unwrap_or(data);
    trimmed.split(|&b| b == 0).map(|a| String::from_utf8_lossy(a).into_owned()).collect()
}

#[derive(Clone)]
pub struct Entry {
    pub kind: u8,
    pub mode: u32,
    pub uid: u32,
    pub gid: u32,
    pub nlink: u64,
    pub ino: u64,
    pub dev: u64,
    pub size: u64,
    pub atime: u64,
    pub mtime: u64,
    pub ctime: u64,
    pub name: String,
}

const ENTRY_HEADER: usize = 71;

pub fn entries(data: &[u8]) -> Vec<Entry> {
    let mut out = Vec::new();
    let mut p = 0;
    while p + ENTRY_HEADER <= data.len() {
        let u32_at = |at: usize| u32::from_le_bytes(data[at..at + 4].try_into().unwrap_or([0; 4]));
        let u64_at = |at: usize| u64::from_le_bytes(data[at..at + 8].try_into().unwrap_or([0; 8]));
        let n = u16::from_le_bytes([data[p + 69], data[p + 70]]) as usize;
        if p + ENTRY_HEADER + n > data.len() { break }
        let name = String::from_utf8_lossy(&data[p + ENTRY_HEADER..p + ENTRY_HEADER + n]).into_owned();
        out.push(Entry {
            kind: data[p],
            mode: u32_at(p + 1),
            uid: u32_at(p + 5),
            gid: u32_at(p + 9),
            nlink: u64_at(p + 13),
            ino: u64_at(p + 21),
            dev: u64_at(p + 29),
            size: u64_at(p + 37),
            atime: u64_at(p + 45),
            mtime: u64_at(p + 53),
            ctime: u64_at(p + 61),
            name,
        });
        p += ENTRY_HEADER + n;
    }
    out
}

pub fn handle_from(data: &[u8]) -> Option<u32> {
    if data.len() < 5 { return None }
    Some(u32::from_le_bytes([data[1], data[2], data[3], data[4]]))
}

/// Decodes a `TICK` event payload: `[i64 tick_at_ms][u64 mono_ns][delay_name]`.
pub fn decode_tick(data: &[u8]) -> Option<(i64, u64, &str)> {
    if data.len() < 16 { return None }
    let tick_at_ms = i64::from_le_bytes(data[0..8].try_into().ok()?);
    let mono_ns = u64::from_le_bytes(data[8..16].try_into().ok()?);
    let delay = core::str::from_utf8(&data[16..]).ok()?;
    Some((tick_at_ms, mono_ns, delay))
}

/// Decodes a `DONE` payload from `CLOCK`: `[status][i64 realtime_ns][u64 mono_ns][i32 tz_offset_sec]`.
pub fn decode_clock(data: &[u8]) -> Option<(i64, u64, i32)> {
    if data.len() < 21 || data[0] != 0 { return None }
    let realtime_ns = i64::from_le_bytes(data[1..9].try_into().ok()?);
    let mono_ns = u64::from_le_bytes(data[9..17].try_into().ok()?);
    let tz_offset_sec = i32::from_le_bytes(data[17..21].try_into().ok()?);
    Some((realtime_ns, mono_ns, tz_offset_sec))
}

#[derive(Clone, Copy, Debug)]
pub struct StatFs {
    pub frsize: u64,
    pub blocks: u64,
    pub bfree: u64,
    pub bavail: u64,
    pub files: u64,
    pub ffree: u64,
    pub favail: u64,
}

/// Decodes a `DONE` payload from `STATFS`: `[status][7 x u64 LE]`.
pub fn decode_statfs(data: &[u8]) -> Option<StatFs> {
    if data.len() < 57 || data[0] != 0 { return None }
    let u = |at: usize| u64::from_le_bytes(data[at..at + 8].try_into().unwrap_or([0; 8]));
    Some(StatFs {
        frsize: u(1),
        blocks: u(9),
        bfree: u(17),
        bavail: u(25),
        files: u(33),
        ffree: u(41),
        favail: u(49),
    })
}

/// True if `op` is a blocking host request or `EXIT` (vs output/trace/timer control rows).
pub fn is_terminal_or_blocking(op: u8) -> bool {
    !matches!(op, STDOUT | STDERR | TRACE | ARM_TIMER | CANCEL_TIMERS)
}

// Text is built by concatenation: `core::fmt` alone would be a sizable part
// of a utility.
pub fn concat(parts: &[&str]) -> String {
    let mut s = String::with_capacity(parts.iter().map(|p| p.len()).sum());
    for p in parts { s.push_str(p) }
    s
}

pub fn decimal(mut n: u64) -> String {
    let mut digits = [0u8; 20];
    let mut at = digits.len();
    loop {
        at -= 1;
        digits[at] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 { break }
    }
    String::from_utf8_lossy(&digits[at..]).into_owned()
}

pub fn right(text: &str, width: usize) -> String {
    let mut s = String::with_capacity(width.max(text.len()));
    for _ in text.len()..width { s.push(' ') }
    s.push_str(text);
    s
}

/// The event a host operation delivers, by the name a chart's `on` uses.
pub fn event_name(op: u8) -> Option<&'static str> {
    Some(match op {
        START => "start",
        STDIN => "stdin",
        ENTRIES => "entries",
        DONE => "done",
        ERROR => "error",
        CHANGED => "changed",
        DATA => "data",
        TICK => "tick",
        _ => return None,
    })
}

/// Inverse of `event_name`: maps a chart event label back to its protocol byte.
pub fn event_op(name: &str) -> Option<u8> {
    Some(match name {
        "start" => START,
        "stdin" => STDIN,
        "entries" => ENTRIES,
        "done" => DONE,
        "error" => ERROR,
        "changed" => CHANGED,
        "data" => DATA,
        "tick" => TICK,
        _ => return None,
    })
}

/// A JSON string literal.
pub fn quoted(text: &str) -> String {
    let mut s = String::with_capacity(text.len() + 2);
    s.push('"');
    for c in text.chars() {
        match c {
            '"' => s.push_str("\\\""),
            '\\' => s.push_str("\\\\"),
            '\n' => s.push_str("\\n"),
            '\t' => s.push_str("\\t"),
            '\r' => s.push_str("\\r"),
            c if (c as u32) < 0x20 => { s.push_str("\\u00"); s.push(char::from(b"0123456789abcdef"[(c as usize) >> 4])); s.push(char::from(b"0123456789abcdef"[(c as usize) & 15])); }
            c => s.push(c),
        }
    }
    s.push('"');
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    #[test]
    fn entries_decodes_extended_header() {
        let mut buf = Vec::new();
        buf.push(SYMLINK_KIND);
        buf.extend_from_slice(&0o120777u32.to_le_bytes());
        buf.extend_from_slice(&1000u32.to_le_bytes());
        buf.extend_from_slice(&2000u32.to_le_bytes());
        buf.extend_from_slice(&3u64.to_le_bytes());
        buf.extend_from_slice(&42u64.to_le_bytes());
        buf.extend_from_slice(&99u64.to_le_bytes());
        buf.extend_from_slice(&1234u64.to_le_bytes());
        buf.extend_from_slice(&111u64.to_le_bytes());
        buf.extend_from_slice(&222u64.to_le_bytes());
        buf.extend_from_slice(&333u64.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(b"link");
        let parsed = entries(&buf);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].kind, SYMLINK_KIND);
        assert_eq!(parsed[0].mode, 0o120777);
        assert_eq!(parsed[0].uid, 1000);
        assert_eq!(parsed[0].gid, 2000);
        assert_eq!(parsed[0].nlink, 3);
        assert_eq!(parsed[0].ino, 42);
        assert_eq!(parsed[0].dev, 99);
        assert_eq!(parsed[0].size, 1234);
        assert_eq!(parsed[0].atime, 111);
        assert_eq!(parsed[0].mtime, 222);
        assert_eq!(parsed[0].ctime, 333);
        assert_eq!(parsed[0].name, "link");
    }

    #[test]
    fn args_distinguishes_empty_list_and_empty_arg() {
        assert!(args(b"").is_empty());
        assert_eq!(args(b"\0"), vec![""]);
        assert_eq!(args(b"printf\0\0"), vec!["printf", ""]);
        assert_eq!(args(b"a\0b\0"), vec!["a", "b"]);
    }
}
