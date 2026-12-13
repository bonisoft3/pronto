//! The thin host on libuv: performs the effect rows a utility's step returns
//! and feeds back what each produced, one event per step. Paths stay inside
//! the working directory. A watched directory's changes arrive, batched, as
//! the answer to the next NEXT. --ledger FILE records every event, --replay FILE
//! feeds them back and performs nothing, --resume FILE replays until EOF and
//! continues live, --hold waits for a line on stdin before the first write.
const std = @import("std");

const Stat = extern struct {
    kind: u64 = 0,
    mode: u64 = 0,
    uid: u64 = 0,
    gid: u64 = 0,
    nlink: u64 = 0,
    ino: u64 = 0,
    dev: u64 = 0,
    size: u64 = 0,
    atime: u64 = 0,
    mtime: u64 = 0,
    ctime: u64 = 0,
};

const StatFs = extern struct {
    frsize: u64 = 0,
    blocks: u64 = 0,
    bfree: u64 = 0,
    bavail: u64 = 0,
    files: u64 = 0,
    ffree: u64 = 0,
    favail: u64 = 0,
};

// uv.c: libuv and confined POSIX operations behind plain types.
extern fn pc_init() void;
extern fn pc_strerror(r: c_int) [*:0]const u8;
extern fn pc_not_empty(r: c_int) c_int;
extern fn pc_is_exdev(r: c_int) c_int;
extern fn pc_is_epipe(r: c_int) c_int;
extern fn pc_is_eexist(r: c_int) c_int;
extern fn pc_is_etimedout(r: i64) c_int;
extern fn pc_stat_beneath(path: [*:0]const u8, follow: c_int, out: *Stat) c_int;
extern fn pc_scandir_beneath(path: [*:0]const u8, err: *c_int) ?*anyopaque;
extern fn pc_scandir_next_stat(dir: *anyopaque, name_buf: [*]u8, name_cap: usize, st: *Stat, err: *c_int) c_int;
extern fn pc_scandir_end(dir: *anyopaque) void;
extern fn pc_open_read_beneath(path: [*:0]const u8) c_int;
extern fn pc_close(fd: c_int) c_int;
extern fn pc_seek_start(fd: c_int) c_int;
extern fn pc_seek_to(fd: c_int, offset: u64) c_int;
extern fn pc_temp_create_beneath(dir_path: [*:0]const u8, mode: u32, seq: u64, out_rel: [*]u8, out_cap: usize) c_int;
extern fn pc_unlink_beneath(path: [*:0]const u8, is_dir: c_int) c_int;
extern fn pc_mkdir_beneath(path: [*:0]const u8, mode: u32) c_int;
extern fn pc_rename_beneath(src: [*:0]const u8, dst: [*:0]const u8) c_int;
extern fn pc_rename_noreplace_beneath(src: [*:0]const u8, dst: [*:0]const u8) c_int;
extern fn pc_set_meta_beneath(path: [*:0]const u8, flags: u8, mode: u32, atime_ns: u64, mtime_ns: u64) c_int;
extern fn pc_symlink_beneath(target: [*:0]const u8, link_path: [*:0]const u8) c_int;
extern fn pc_link_beneath(src: [*:0]const u8, dst: [*:0]const u8) c_int;
extern fn pc_readlink_beneath(path: [*:0]const u8, buf: [*]u8, cap: usize) i64;
extern fn pc_realpath_beneath(path: [*:0]const u8, buf: [*]u8, cap: usize) i64;
extern fn pc_watch_beneath(path: [*:0]const u8, callback: *const fn ([*:0]const u8, c_int) callconv(.c) void) c_int;
extern fn pc_open(path: [*:0]const u8, how: c_int) c_int;
extern fn pc_read(fd: c_int, into: [*]u8, n: usize) i64;
extern fn pc_read_timeout(fd: c_int, into: [*]u8, n: usize, timeout_ms: i64) i64;
extern fn pc_write(fd: c_int, data: [*]const u8, n: usize) i64;
extern fn pc_run_once() c_int;
extern fn pc_run_nowait() void;
extern fn pc_sleep(ms: c_uint) void;
extern fn pc_clock_now(realtime_ns: *i64, mono_ns: *u64, tz_offset_sec: *i32) void;
extern fn pc_timer_wait_ms(ms: u64) void;
extern fn pc_chown_beneath(path: [*:0]const u8, nofollow: c_int, uid: i32, gid: i32) c_int;
extern fn pc_statfs_beneath(path: [*:0]const u8, out: *StatFs) c_int;
extern fn pc_sync_beneath(path: [*:0]const u8) c_int;
extern fn pc_mkfifo_beneath(path: [*:0]const u8, mode: u32) c_int;
extern fn pc_truncate_beneath(path: [*:0]const u8, size: u64, create: c_int) c_int;
extern fn pc_get_env(buf: ?[*]u8, cap: usize) usize;
extern fn pc_random_bytes(buf: [*]u8, n: usize) c_int;
extern fn pc_getcwd(buf: [*]u8, cap: usize) i64;
// state.c: the program's entities and duckstreams on SQLite.
extern fn ps_define(data: [*]const u8, len: usize) c_int;
extern fn ps_effect(data: [*]const u8, len: usize) c_int;
extern fn ps_context(data: [*]const u8, len: usize) c_int;
extern fn ps_step(op: u8, data: [*]const u8, len: usize, request: u8, asked: [*]const u8, asked_len: usize) c_int;
extern fn ps_stream(name: [*]const u8, name_len: usize, out: *?[*]u8, out_len: *usize) c_int;
extern fn ps_failure() [*:0]const u8;
extern fn malloc(n: usize) ?*anyopaque;
extern fn realloc(p: ?*anyopaque, n: usize) ?*anyopaque;
extern fn free(p: ?*anyopaque) void;
extern fn exit(code: c_int) noreturn;
extern fn getenv(name: [*:0]const u8) ?[*:0]const u8;

// The program's utilities (plugins/pronto/cli/abi): the one called `name`,
// null for none, and its step.
extern fn pronto_new(name: [*]const u8, len: usize) callconv(.c) ?*anyopaque;
extern fn pronto_step(session: *anyopaque, op: u8, data: [*]const u8, len: usize, rows: *[*]const u8) callconv(.c) usize;

const EV_START = 1;
const EV_STDIN = 2;
const EV_ENTRIES = 3;
const EV_DONE = 4;
const EV_ERROR = 5;
const EV_CHANGED = 6;
const EV_DATA = 7;
const EV_TICK = 8;
const EV_DELTA = 9;

const STDOUT_ROW = 10;
const STDERR_ROW = 11;
const READ_STDIN = 12;
const LIST = 13;
const STAT = 14;
const UNLINK = 15;
const WATCH = 16;
const NEXT = 17;
const EXIT = 20;
const OPEN_READ = 21;
const READ_FILE = 22;
const CLOSE_FILE = 23;
const STAT_FOLLOW = 24;
const TEMP_CREATE = 25;
const WRITE_FILE = 26;
const SEEK_START = 27;
const COMMIT_TEMP = 28;
const MKDIR = 29;
const TRACE = 30;
const RENAME = 31;
const SET_META = 32;
const SYMLINK = 33;
const LINK = 34;
const READLINK = 35;
const REALPATH = 36;
const CLOCK = 37;
const ARM_TIMER = 38;
const CANCEL_TIMERS = 39;
const AWAIT_TICK = 40;
const CHOWN = 41;
const STATFS = 42;
const SYNC = 43;
const MKFIFO = 44;
const TRUNCATE = 45;
const GET_ENV = 46;
const ENTROPY = 47;
const GET_CWD = 48;
const YIELD = 49;
const DEFINE = 50;
const EFFECT = 51;
const STREAM = 52;
const CONTEXT = 53;

const KIND_DIR = 2;
const CHUNK = 1 << 20;
const MAX_HANDLES = 64;
const MAX_TIMERS = 16;

const TimerSlot = struct {
    active: bool = false,
    owner: u8 = 0,
    due_at_ms: i64 = 0,
    name_len: usize = 0,
    name: [128]u8 = undefined,
};

const HandleSlot = struct {
    used: bool = false,
    fd: c_int = -1,
    is_temp: bool = false,
    temp_path: ?[*:0]u8 = null,
};

const ShadowHandle = struct {
    used: bool = false,
    is_temp: bool = false,
    mode: u32 = 0o600,
    path: ?[*:0]u8 = null,
    read_offset: u64 = 0,
    temp_data: std.ArrayList(u8) = .empty,
};

var handles: [MAX_HANDLES]HandleSlot = undefined;
var shadow_handles: [MAX_HANDLES]ShadowHandle = undefined;
var timers: [MAX_TIMERS]TimerSlot = undefined;
var temp_seq: u64 = 0;

var ledger: ?c_int = null;
/// Where the arrows a chart takes are appended, one per line, when
/// PRONTO_CHART_TRACE names a file: what a test run's coverage is read from.
var trace: ?c_int = null;
var effect_log: ?c_int = null;
var replay: ?c_int = null;
var resume_fd: ?c_int = null;
var hold = false;
var force_exdev = false;
var clock_pinned = false;
var clock_base_ns: i64 = 0;
var mono_base_ns: u64 = 0;
var fast_time = false;
var virtual_offset_ms: u64 = 0;
var op: u8 = 0;
var payload: [*]u8 = undefined;
var len: usize = 0;
var room: usize = 0;
var first = true;
/// Watched directories changed since the last NEXT, each path ended by a zero.
var changed: std.ArrayList(u8) = .empty;

const STDIN_FD = 0;
const STDOUT_FD = 1;
const STDERR_FD = 2;

fn die(parts: []const []const u8) noreturn {
    _ = writeTo(STDERR_FD, "host: ");
    for (parts) |p| _ = writeTo(STDERR_FD, p);
    _ = writeTo(STDERR_FD, "\n");
    exit(125);
}

/// Writes all of `data`, or returns libuv's error.
fn writeTo(fd: c_int, data: []const u8) c_int {
    var at: usize = 0;
    while (at < data.len) {
        const r = pc_write(fd, data[at..].ptr, data.len - at);
        if (r < 0) return @intCast(r);
        at += @intCast(r);
    }
    return 0;
}
fn writeAll(fd: c_int, data: []const u8, what: []const u8) void {
    const r = writeTo(fd, data);
    if (r < 0) die(&.{ "writing ", what, ": ", uvError(r) });
}
/// Fills `into` from `fd`; false at the end of input.
fn readFull(fd: c_int, into: []u8) bool {
    var at: usize = 0;
    while (at < into.len) {
        const r = pc_read(fd, into[at..].ptr, into.len - at);
        if (r < 0) die(&.{ "reading: ", uvError(@intCast(r)) });
        if (r == 0) return false;
        at += @intCast(r);
    }
    return true;
}
/// how: 0 reads, 1 writes from empty, 2 appends.
fn open(path: [*:0]const u8, how: c_int) c_int {
    const r = pc_open(path, how);
    if (r < 0) die(&.{ "opening ", std.mem.span(path), ": ", uvError(r) });
    return r;
}

fn alloc(n: usize) [*]u8 {
    return @ptrCast(malloc(@max(n, 1)) orelse die(&.{"out of memory"}));
}
fn cstr(slice: []const u8) [*:0]u8 {
    const mem = alloc(slice.len + 1);
    if (slice.len > 0) @memcpy(mem[0..slice.len], slice);
    mem[slice.len] = 0;
    return @ptrCast(mem);
}

fn reserve(n: usize) void {
    if (n <= room) return;
    room = n * 2;
    payload = @ptrCast(realloc(if (len == 0 and first) null else payload, room) orelse die(&.{"out of memory"}));
    first = false;
}
fn put(data: []const u8) void {
    reserve(len + data.len);
    @memcpy(payload[len..][0..data.len], data);
    len += data.len;
}
fn event(kind: u8, data: []const u8) void {
    op = kind;
    len = 0;
    put(data);
}
fn done(status: u8, message: []const u8) void {
    event(EV_DONE, &.{status});
    put(message);
}
fn uvError(r: c_int) []const u8 {
    return std.mem.span(pc_strerror(r));
}

fn maybeHold() void {
    if (!hold) return;
    writeAll(STDERR_FD, "host: holding before the first write\n", "stderr");
    var byte: [1]u8 = undefined;
    while (true) {
        if (!readFull(STDIN_FD, &byte)) die(&.{"no line to release the hold"});
        if (byte[0] == '\n') break;
    }
    hold = false;
}

fn allocHandle(fd: c_int, is_temp: bool, temp_path: ?[*:0]u8) u32 {
    for (&handles, 0..) |*slot, i| {
        if (!slot.used) {
            slot.* = .{ .used = true, .fd = fd, .is_temp = is_temp, .temp_path = temp_path };
            return @intCast(i + 1);
        }
    }
    die(&.{"too many open handles"});
}
fn getHandle(id: u32) *HandleSlot {
    if (id == 0 or id > MAX_HANDLES) die(&.{"invalid handle"});
    const slot = &handles[id - 1];
    if (!slot.used) die(&.{"closed handle"});
    return slot;
}
fn releaseHandle(slot: *HandleSlot, unlink_temp: bool) void {
    if (slot.fd >= 0) {
        _ = pc_close(slot.fd);
        slot.fd = -1;
    }
    if (slot.temp_path) |tp| {
        if (unlink_temp and slot.is_temp) _ = pc_unlink_beneath(tp, 0);
        free(@ptrCast(tp));
        slot.temp_path = null;
    }
    slot.is_temp = false;
    slot.used = false;
}
fn cleanupTemps() void {
    for (&handles) |*slot| {
        if (slot.used) releaseHandle(slot, true);
    }
}

fn entry(st: *const Stat, name: []const u8) void {
    const kind: u8 = @intCast(st.kind);
    const mode: u32 = @intCast(st.mode);
    const uid: u32 = @intCast(st.uid);
    const gid: u32 = @intCast(st.gid);
    const n: u16 = @intCast(name.len);
    put(&.{kind});
    put(std.mem.asBytes(&mode));
    put(std.mem.asBytes(&uid));
    put(std.mem.asBytes(&gid));
    put(std.mem.asBytes(&st.nlink));
    put(std.mem.asBytes(&st.ino));
    put(std.mem.asBytes(&st.dev));
    put(std.mem.asBytes(&st.size));
    put(std.mem.asBytes(&st.atime));
    put(std.mem.asBytes(&st.mtime));
    put(std.mem.asBytes(&st.ctime));
    put(std.mem.asBytes(&n));
    put(name);
}

fn onChange(path: [*:0]const u8, status: c_int) callconv(.c) void {
    if (status < 0) die(&.{ "watching: ", uvError(status) });
    changed.appendSlice(std.heap.c_allocator, std.mem.span(path)) catch die(&.{"out of memory"});
    changed.append(std.heap.c_allocator, 0) catch die(&.{"out of memory"});
}

fn checkPrecondition(path: [*:0]const u8, follow: c_int, kind: u8, size: u64, mtime: u64) ?[]const u8 {
    var st: Stat = .{};
    const r = pc_stat_beneath(path, follow, &st);
    if (r != 0) return uvError(r);
    if (st.kind != kind or (kind != KIND_DIR and (st.size != size or st.mtime != mtime))) {
        return "changed since it was observed";
    }
    return null;
}

const ClockSample = struct {
    realtime_ns: i64,
    mono_ns: u64,
    tz_offset_sec: i32,
};

fn hostClockNow() ClockSample {
    var rt: i64 = 0;
    var mn: u64 = 0;
    var tz: i32 = 0;
    pc_clock_now(&rt, &mn, &tz);
    const virt_ns: u64 = virtual_offset_ms * 1_000_000;
    if (clock_pinned) {
        const real_elapsed: u64 = if (fast_time or mn <= mono_base_ns) 0 else mn - mono_base_ns;
        const total_ns = real_elapsed + virt_ns;
        return .{
            .realtime_ns = clock_base_ns + @as(i64, @intCast(total_ns)),
            .mono_ns = total_ns,
            .tz_offset_sec = 0,
        };
    }
    const elapsed_mn: u64 = if (fast_time) virt_ns else (if (mn > mono_base_ns) mn - mono_base_ns else 0) + virt_ns;
    return .{
        .realtime_ns = rt + @as(i64, @intCast(virt_ns)),
        .mono_ns = elapsed_mn,
        .tz_offset_sec = tz,
    };
}

fn hostNowMs() i64 {
    return @divFloor(hostClockNow().realtime_ns, 1_000_000);
}

const ELOG_EFFECT: u8 = 1;
const ELOG_ARM_TIMER: u8 = 2;
const ELOG_CANCEL_TIMERS: u8 = 3;
const ELOG_STDOUT: u8 = 4;
const ELOG_EXIT: u8 = 5;

fn logEffect(request: u8, req_data: []const u8, live: u8) void {
    const fd = effect_log orelse return;
    const now_ms = hostNowMs();
    const req_len: u32 = @intCast(req_data.len);
    const resp_len: u32 = @intCast(len);
    writeAll(fd, &.{ ELOG_EFFECT, request, op, live }, "the effect log");
    writeAll(fd, std.mem.asBytes(&now_ms), "the effect log");
    writeAll(fd, std.mem.asBytes(&req_len), "the effect log");
    if (req_data.len > 0) writeAll(fd, req_data, "the effect log");
    writeAll(fd, std.mem.asBytes(&resp_len), "the effect log");
    if (len > 0) writeAll(fd, payload[0..len], "the effect log");
}

fn logArmTimer(owner: u8, now_ms: i64, delay_ms: u64, tname: []const u8) void {
    const fd = effect_log orelse return;
    const nlen: u16 = @intCast(tname.len);
    writeAll(fd, &.{ ELOG_ARM_TIMER, owner }, "the effect log");
    writeAll(fd, std.mem.asBytes(&now_ms), "the effect log");
    writeAll(fd, std.mem.asBytes(&delay_ms), "the effect log");
    writeAll(fd, std.mem.asBytes(&nlen), "the effect log");
    if (tname.len > 0) writeAll(fd, tname, "the effect log");
}

fn logCancelTimers(owner: u8, now_ms: i64) void {
    const fd = effect_log orelse return;
    writeAll(fd, &.{ ELOG_CANCEL_TIMERS, owner }, "the effect log");
    writeAll(fd, std.mem.asBytes(&now_ms), "the effect log");
}

fn logStdout(data: []const u8) void {
    const fd = effect_log orelse return;
    const n: u32 = @intCast(data.len);
    writeAll(fd, &.{ELOG_STDOUT}, "the effect log");
    writeAll(fd, std.mem.asBytes(&n), "the effect log");
    if (data.len > 0) writeAll(fd, data, "the effect log");
}

fn logExit(code: u8) void {
    const fd = effect_log orelse return;
    writeAll(fd, &.{ ELOG_EXIT, code }, "the effect log");
}

fn armTimer(data: []const u8) void {
    if (replay != null) return;
    if (data.len < 9 or data.len - 9 > 128) die(&.{"malformed ARM_TIMER"});
    const owner = data[0];
    const delay_ms = std.mem.readInt(u64, data[1..9], .little);
    const tname = data[9..];
    const now = hostNowMs();
    const due = now + @as(i64, @intCast(@min(delay_ms, @as(u64, std.math.maxInt(i64) / 2))));
    logArmTimer(owner, now, delay_ms, tname);
    for (&timers) |*slot| {
        if (slot.active and slot.owner == owner and slot.name_len == tname.len and std.mem.eql(u8, slot.name[0..slot.name_len], tname)) {
            slot.due_at_ms = due;
            return;
        }
    }
    for (&timers) |*slot| {
        if (!slot.active) {
            slot.active = true;
            slot.owner = owner;
            slot.due_at_ms = due;
            slot.name_len = tname.len;
            @memcpy(slot.name[0..tname.len], tname);
            return;
        }
    }
    die(&.{"too many active timers"});
}

fn cancelTimers(data: []const u8) void {
    if (data.len < 1) die(&.{"malformed CANCEL_TIMERS"});
    const owner = data[0];
    if (replay == null) logCancelTimers(owner, hostNowMs());
    for (&timers) |*slot| {
        if (slot.active and (owner == 255 or slot.owner == owner)) slot.active = false;
    }
}

fn fireTimerSlot(slot: *TimerSlot) void {
    slot.active = false;
    const c = hostClockNow();
    event(EV_TICK, "");
    put(std.mem.asBytes(&slot.due_at_ms));
    put(std.mem.asBytes(&c.mono_ns));
    put(slot.name[0..slot.name_len]);
}

fn perform(comptime watches: bool, request: u8, data: []const u8) void {
    if (request != AWAIT_TICK) {
        const now = hostNowMs();
        for (&timers) |*slot| {
            if (slot.active and slot.owner == 0 and slot.due_at_ms <= now) {
                fireTimerSlot(slot);
                return;
            }
        }
    }
    if (watches and request == NEXT) {
        while (changed.items.len == 0) {
            if (pc_run_once() == 0 and changed.items.len == 0) die(&.{"waiting for changes with nothing watched"});
        }
        // A change is often several: a batch takes what arrives within 50 ms.
        pc_sleep(50);
        pc_run_nowait();
        event(EV_CHANGED, changed.items);
        changed.clearRetainingCapacity();
        return;
    }
    if (request == READ_STDIN) {
        var best_timer: ?*TimerSlot = null;
        for (&timers) |*slot| {
            if (!slot.active or slot.owner != 0) continue;
            if (best_timer) |cur| {
                if (slot.due_at_ms < cur.due_at_ms) best_timer = slot;
            } else {
                best_timer = slot;
            }
        }
        reserve(CHUNK);
        if (best_timer) |tm| {
            const now = hostNowMs();
            if (tm.due_at_ms <= now) {
                fireTimerSlot(tm);
                return;
            }
            const rem_ms: i64 = tm.due_at_ms - now;
            if (fast_time) {
                const got = pc_read_timeout(STDIN_FD, payload, CHUNK, 0);
                if (pc_is_etimedout(got) != 0) {
                    virtual_offset_ms += @intCast(rem_ms);
                    fireTimerSlot(tm);
                    return;
                }
                if (got < 0) die(&.{ "reading stdin: ", uvError(@intCast(got)) });
                op = EV_STDIN;
                len = @intCast(got);
                return;
            } else {
                const got = pc_read_timeout(STDIN_FD, payload, CHUNK, rem_ms);
                if (pc_is_etimedout(got) != 0) {
                    fireTimerSlot(tm);
                    return;
                }
                if (got < 0) die(&.{ "reading stdin: ", uvError(@intCast(got)) });
                op = EV_STDIN;
                len = @intCast(got);
                return;
            }
        }
        const got = pc_read(STDIN_FD, payload, CHUNK);
        if (got < 0) die(&.{ "reading stdin: ", uvError(@intCast(got)) });
        op = EV_STDIN;
        len = @intCast(got);
        return;
    }
    if (request == READ_FILE) {
        if (data.len < 4) die(&.{"malformed READ_FILE"});
        const slot = getHandle(std.mem.readInt(u32, data[0..4], .little));
        reserve(CHUNK);
        const got = pc_read(slot.fd, payload, CHUNK);
        if (got < 0) die(&.{ "reading file: ", uvError(@intCast(got)) });
        op = EV_DATA;
        len = @intCast(got);
        return;
    }
    if (request == WRITE_FILE) {
        if (data.len < 4) die(&.{"malformed WRITE_FILE"});
        const slot = getHandle(std.mem.readInt(u32, data[0..4], .little));
        const r = writeTo(slot.fd, data[4..]);
        if (r < 0) event(EV_ERROR, uvError(r)) else done(0, "");
        return;
    }
    if (request == CLOSE_FILE) {
        if (data.len < 4) die(&.{"malformed CLOSE_FILE"});
        const slot = getHandle(std.mem.readInt(u32, data[0..4], .little));
        releaseHandle(slot, true);
        done(0, "");
        return;
    }
    if (request == SEEK_START) {
        if (data.len < 4) die(&.{"malformed SEEK_START"});
        const slot = getHandle(std.mem.readInt(u32, data[0..4], .little));
        const r = pc_seek_start(slot.fd);
        if (r < 0) event(EV_ERROR, uvError(r)) else done(0, "");
        return;
    }

    var st: Stat = .{};
    switch (request) {
        STAT, STAT_FOLLOW => {
            const path = cstr(data);
            defer free(@ptrCast(path));
            const r = pc_stat_beneath(path, if (request == STAT_FOLLOW) 1 else 0, &st);
            if (r != 0) event(EV_ERROR, uvError(r)) else {
                event(EV_ENTRIES, "");
                entry(&st, data);
            }
        },
        LIST => {
            const path = cstr(data);
            defer free(@ptrCast(path));
            var r: c_int = 0;
            const dir = pc_scandir_beneath(path, &r) orelse return event(EV_ERROR, uvError(r));
            defer pc_scandir_end(dir);
            event(EV_ENTRIES, "");
            var name_buf: [4096]u8 = undefined;
            while (true) {
                var child_err: c_int = 0;
                const got = pc_scandir_next_stat(dir, &name_buf, name_buf.len, &st, &child_err);
                if (got < 0) die(&.{ "stat: ", uvError(child_err) });
                if (got == 0) {
                    if (child_err != 0) die(&.{ "readdir: ", uvError(child_err) });
                    break;
                }
                const child_name = std.mem.sliceTo(&name_buf, 0);
                entry(&st, child_name);
            }
        },
        WATCH => if (watches) {
            const path = cstr(data);
            defer free(@ptrCast(path));
            const r = pc_watch_beneath(path, &onChange);
            if (r == 0) done(0, "") else event(EV_ERROR, uvError(r));
        } else die(&.{"watch requested without watches"}),
        UNLINK => {
            maybeHold();
            if (data.len < 17) die(&.{"malformed UNLINK"});
            const kind = data[0];
            const size = std.mem.readInt(u64, data[1..9], .little);
            const mtime = std.mem.readInt(u64, data[9..17], .little);
            const path = cstr(data[17..]);
            defer free(@ptrCast(path));
            const r = pc_stat_beneath(path, 0, &st);
            if (r != 0) return done(2, uvError(r));
            if (st.kind != kind or (kind != KIND_DIR and (st.size != size or st.mtime != mtime))) return done(1, "changed since it was observed");
            const u = pc_unlink_beneath(path, if (kind == KIND_DIR) 1 else 0);
            if (u == 0) done(0, "") else if (pc_not_empty(u) != 0) done(1, "no longer empty") else done(2, uvError(u));
        },
        OPEN_READ => {
            const path = cstr(data);
            defer free(@ptrCast(path));
            const fd = pc_open_read_beneath(path);
            if (fd < 0) return event(EV_ERROR, uvError(fd));
            const h = allocHandle(fd, false, null);
            done(0, std.mem.asBytes(&h));
        },
        TEMP_CREATE => {
            if (data.len < 4) die(&.{"malformed TEMP_CREATE"});
            const mode = std.mem.readInt(u32, data[0..4], .little);
            const dir_path = cstr(data[4..]);
            defer free(@ptrCast(dir_path));
            var rel_buf: [4096]u8 = undefined;
            const seq = temp_seq;
            temp_seq += 1;
            const fd = pc_temp_create_beneath(dir_path, mode, seq, &rel_buf, rel_buf.len);
            if (fd < 0) return event(EV_ERROR, uvError(fd));
            const tp = cstr(std.mem.sliceTo(&rel_buf, 0));
            const h = allocHandle(fd, true, tp);
            done(0, std.mem.asBytes(&h));
        },
        COMMIT_TEMP => {
            maybeHold();
            if (data.len < 23) die(&.{"malformed COMMIT_TEMP"});
            const slot = getHandle(std.mem.readInt(u32, data[0..4], .little));
            if (!slot.is_temp or slot.temp_path == null) die(&.{"handle is not a temp file"});
            const src_pre_raw = data[4];
            const no_replace = (src_pre_raw & 0x80) != 0;
            const src_pre = src_pre_raw & 0x7f;
            const src_kind = data[5];
            const src_size = std.mem.readInt(u64, data[6..14], .little);
            const src_mtime = std.mem.readInt(u64, data[14..22], .little);
            const dst_len = std.mem.readInt(u16, data[22..24], .little);
            if (24 + dst_len > data.len) die(&.{"malformed COMMIT_TEMP paths"});
            const dst_path = cstr(data[24 .. 24 + dst_len]);
            defer free(@ptrCast(dst_path));
            const src_path = cstr(data[24 + dst_len ..]);
            defer free(@ptrCast(src_path));
            if (src_pre != 0) {
                if (checkPrecondition(src_path, if (src_pre == 2) 1 else 0, src_kind, src_size, src_mtime)) |why| {
                    releaseHandle(slot, true);
                    return done(1, why);
                }
            }
            const tp = slot.temp_path.?;
            if (slot.fd >= 0) {
                const cr = pc_close(slot.fd);
                slot.fd = -1;
                if (cr != 0) {
                    _ = pc_unlink_beneath(tp, 0);
                    free(@ptrCast(tp));
                    slot.temp_path = null;
                    slot.is_temp = false;
                    slot.used = false;
                    return done(2, uvError(cr));
                }
            }
            const rr = if (no_replace) pc_rename_noreplace_beneath(tp, dst_path) else pc_rename_beneath(tp, dst_path);
            if (rr != 0) _ = pc_unlink_beneath(tp, 0);
            free(@ptrCast(tp));
            slot.temp_path = null;
            slot.is_temp = false;
            slot.used = false;
            if (rr == 0) done(0, "") else if (no_replace and pc_is_eexist(rr) != 0) done(4, uvError(rr)) else done(2, uvError(rr));
        },
        MKDIR => {
            maybeHold();
            if (data.len < 4) die(&.{"malformed MKDIR"});
            const mode = std.mem.readInt(u32, data[0..4], .little);
            const path = cstr(data[4..]);
            defer free(@ptrCast(path));
            const r = pc_mkdir_beneath(path, mode);
            if (r == 0) done(0, "") else event(EV_ERROR, uvError(r));
        },
        RENAME => {
            maybeHold();
            if (data.len < 20) die(&.{"malformed RENAME"});
            const has_pre_raw = data[0];
            const no_replace = (has_pre_raw & 0x80) != 0;
            const has_pre = (has_pre_raw & 0x7f) != 0;
            const kind = data[1];
            const size = std.mem.readInt(u64, data[2..10], .little);
            const mtime = std.mem.readInt(u64, data[10..18], .little);
            const src_len = std.mem.readInt(u16, data[18..20], .little);
            if (20 + src_len > data.len) die(&.{"malformed RENAME paths"});
            const src = cstr(data[20 .. 20 + src_len]);
            defer free(@ptrCast(src));
            const dst = cstr(data[20 + src_len ..]);
            defer free(@ptrCast(dst));
            if (has_pre) {
                const r = pc_stat_beneath(src, 0, &st);
                if (r != 0) return done(2, uvError(r));
                if (st.kind != kind or (kind != KIND_DIR and (st.size != size or st.mtime != mtime))) {
                    return done(1, "changed since it was observed");
                }
            }
            if (force_exdev) return done(3, "cross-device link");
            const rr = if (no_replace) pc_rename_noreplace_beneath(src, dst) else pc_rename_beneath(src, dst);
            if (rr == 0) done(0, "") else if (no_replace and pc_is_eexist(rr) != 0) done(4, uvError(rr)) else if (pc_is_exdev(rr) != 0) done(3, uvError(rr)) else done(2, uvError(rr));
        },
        SET_META => {
            maybeHold();
            if (data.len < 21) die(&.{"malformed SET_META"});
            const flags = data[0];
            const mode = std.mem.readInt(u32, data[1..5], .little);
            const atime_ns = std.mem.readInt(u64, data[5..13], .little);
            const mtime_ns = std.mem.readInt(u64, data[13..21], .little);
            const path = cstr(data[21..]);
            defer free(@ptrCast(path));
            const r = pc_set_meta_beneath(path, flags, mode, atime_ns, mtime_ns);
            if (r == 0) done(0, "") else event(EV_ERROR, uvError(r));
        },
        SYMLINK => {
            maybeHold();
            if (data.len < 2) die(&.{"malformed SYMLINK"});
            const tlen = std.mem.readInt(u16, data[0..2], .little);
            if (2 + tlen > data.len) die(&.{"malformed SYMLINK paths"});
            const target = cstr(data[2 .. 2 + tlen]);
            defer free(@ptrCast(target));
            const link_path = cstr(data[2 + tlen ..]);
            defer free(@ptrCast(link_path));
            const r = pc_symlink_beneath(target, link_path);
            if (r == 0) done(0, "") else event(EV_ERROR, uvError(r));
        },
        LINK => {
            maybeHold();
            if (data.len < 2) die(&.{"malformed LINK"});
            const slen = std.mem.readInt(u16, data[0..2], .little);
            if (2 + slen > data.len) die(&.{"malformed LINK paths"});
            const src = cstr(data[2 .. 2 + slen]);
            defer free(@ptrCast(src));
            const dst = cstr(data[2 + slen ..]);
            defer free(@ptrCast(dst));
            const r = pc_link_beneath(src, dst);
            if (r == 0) done(0, "") else event(EV_ERROR, uvError(r));
        },
        READLINK => {
            const path = cstr(data);
            defer free(@ptrCast(path));
            var buf: [4096]u8 = undefined;
            const n = pc_readlink_beneath(path, &buf, buf.len);
            if (n < 0) event(EV_ERROR, uvError(@intCast(n))) else done(0, buf[0..@intCast(n)]);
        },
        REALPATH => {
            const path = cstr(data);
            defer free(@ptrCast(path));
            var buf: [4096]u8 = undefined;
            const n = pc_realpath_beneath(path, &buf, buf.len);
            if (n < 0) event(EV_ERROR, uvError(@intCast(n))) else done(0, buf[0..@intCast(n)]);
        },
        CLOCK => {
            const c = hostClockNow();
            done(0, "");
            put(std.mem.asBytes(&c.realtime_ns));
            put(std.mem.asBytes(&c.mono_ns));
            put(std.mem.asBytes(&c.tz_offset_sec));
        },
        AWAIT_TICK => {
            var best: ?*TimerSlot = null;
            for (&timers) |*slot| {
                if (!slot.active) continue;
                if (best) |cur| {
                    if (slot.due_at_ms < cur.due_at_ms or (slot.due_at_ms == cur.due_at_ms and slot.owner < cur.owner)) {
                        best = slot;
                    }
                } else {
                    best = slot;
                }
            }
            const slot = best orelse die(&.{"waiting on a tick with no armed timer"});
            const now = hostNowMs();
            if (slot.due_at_ms > now) {
                const wait_ms: u64 = @intCast(slot.due_at_ms - now);
                if (fast_time) {
                    virtual_offset_ms += wait_ms;
                } else {
                    pc_timer_wait_ms(wait_ms);
                }
            }
            fireTimerSlot(slot);
        },
        CHOWN => {
            maybeHold();
            if (data.len < 9) die(&.{"malformed CHOWN"});
            const flags = data[0];
            const uid = std.mem.readInt(i32, data[1..5], .little);
            const gid = std.mem.readInt(i32, data[5..9], .little);
            const path = cstr(data[9..]);
            defer free(@ptrCast(path));
            const r = pc_chown_beneath(path, if ((flags & 1) != 0) 1 else 0, uid, gid);
            if (r == 0) done(0, "") else event(EV_ERROR, uvError(r));
        },
        STATFS => {
            const path = cstr(if (data.len == 0) "." else data);
            defer free(@ptrCast(path));
            var sf: StatFs = .{};
            const r = pc_statfs_beneath(path, &sf);
            if (r != 0) event(EV_ERROR, uvError(r)) else {
                done(0, "");
                put(std.mem.asBytes(&sf.frsize));
                put(std.mem.asBytes(&sf.blocks));
                put(std.mem.asBytes(&sf.bfree));
                put(std.mem.asBytes(&sf.bavail));
                put(std.mem.asBytes(&sf.files));
                put(std.mem.asBytes(&sf.ffree));
                put(std.mem.asBytes(&sf.favail));
            }
        },
        SYNC => {
            maybeHold();
            const path = cstr(data);
            defer free(@ptrCast(path));
            const r = pc_sync_beneath(path);
            if (r == 0) done(0, "") else event(EV_ERROR, uvError(r));
        },
        MKFIFO => {
            maybeHold();
            if (data.len < 4) die(&.{"malformed MKFIFO"});
            const mode = std.mem.readInt(u32, data[0..4], .little);
            const path = cstr(data[4..]);
            defer free(@ptrCast(path));
            const r = pc_mkfifo_beneath(path, mode);
            if (r == 0) done(0, "") else event(EV_ERROR, uvError(r));
        },
        TRUNCATE => {
            maybeHold();
            if (data.len < 9) die(&.{"malformed TRUNCATE"});
            const create: c_int = if (data[0] != 0) 1 else 0;
            const size = std.mem.readInt(u64, data[1..9], .little);
            const path = cstr(data[9..]);
            defer free(@ptrCast(path));
            const r = pc_truncate_beneath(path, size, create);
            if (r == 0) done(0, "") else event(EV_ERROR, uvError(r));
        },
        GET_ENV => {
            const need = pc_get_env(null, 0);
            done(0, "");
            if (need > 0) {
                reserve(len + need);
                _ = pc_get_env(payload + len, need);
                len += need;
            }
        },
        ENTROPY => {
            if (data.len < 4) die(&.{"malformed ENTROPY"});
            const count = std.mem.readInt(u32, data[0..4], .little);
            if (count > 1024) die(&.{"entropy request too large"});
            done(0, "");
            if (count > 0) {
                reserve(len + count);
                const r = pc_random_bytes(payload + len, count);
                if (r != 0) die(&.{ "entropy: ", uvError(r) });
                len += count;
            }
        },
        GET_CWD => {
            var buf: [4096]u8 = undefined;
            const n = pc_getcwd(&buf, buf.len);
            if (n < 0) event(EV_ERROR, uvError(@intCast(n))) else done(0, buf[0..@intCast(n)]);
        },
        YIELD => {
            done(0, "");
        },
        else => die(&.{"unknown request"}),
    }
}

fn record(request: u8) void {
    const n: u32 = @intCast(len);
    writeAll(ledger.?, &.{ request, op }, "the ledger");
    writeAll(ledger.?, std.mem.asBytes(&n), "the ledger");
    writeAll(ledger.?, payload[0..len], "the ledger");
}
fn read(into: []u8) void {
    if (!readFull(replay.?, into)) die(&.{"the ledger ends before the run does"});
}
fn recall(request: u8) void {
    var head: [6]u8 = undefined;
    read(&head);
    if (head[0] != request) die(&.{"replay diverged: the utility asked for another request than the ledger recorded"});
    op = head[1];
    const n = std.mem.readInt(u32, head[2..6], .little);
    reserve(n);
    len = n;
    read(payload[0..n]);
}
fn resetShadowSlot(slot: *ShadowHandle) void {
    if (slot.path) |p| free(@ptrCast(p));
    slot.temp_data.deinit(std.heap.c_allocator);
    slot.* = .{};
}

fn cleanupShadowHandles() void {
    for (&shadow_handles) |*sh| {
        if (sh.used) resetShadowSlot(sh);
    }
}

fn materializeShadowHandles() void {
    for (&shadow_handles, 0..) |*sh, idx| {
        if (!sh.used) continue;
        if (!sh.is_temp) {
            const fd = pc_open_read_beneath(sh.path.?);
            if (fd < 0) die(&.{ "resuming read handle: ", uvError(fd) });
            if (sh.read_offset > 0) {
                const sr = pc_seek_to(fd, sh.read_offset);
                if (sr < 0) die(&.{ "seeking resumed read handle: ", uvError(sr) });
            }
            handles[idx] = .{ .used = true, .fd = fd, .is_temp = false, .temp_path = null };
        } else {
            var rel_buf: [4096]u8 = undefined;
            const seq = temp_seq;
            temp_seq += 1;
            const fd = pc_temp_create_beneath(sh.path.?, sh.mode, seq, &rel_buf, rel_buf.len);
            if (fd < 0) die(&.{ "resuming temp handle: ", uvError(fd) });
            if (sh.temp_data.items.len > 0) writeAll(fd, sh.temp_data.items, "resumed temp file");
            const tp = cstr(std.mem.sliceTo(&rel_buf, 0));
            handles[idx] = .{ .used = true, .fd = fd, .is_temp = true, .temp_path = tp };
        }
        resetShadowSlot(sh);
    }
}

fn tryRecall(fd: c_int, request: u8, req_data: []const u8) bool {
    var head: [6]u8 = undefined;
    if (!readFull(fd, &head)) return false;
    if (head[0] != request) die(&.{"replay diverged: the utility asked for another request than the ledger recorded"});
    const saved_op = head[1];
    const n = std.mem.readInt(u32, head[2..6], .little);
    reserve(n);
    if (!readFull(fd, payload[0..n])) return false;
    op = saved_op;
    len = n;
    if (op == EV_TICK and n >= 16) {
        const delay_name = payload[16..n];
        for (&timers) |*slot| {
            if (slot.active and slot.name_len == delay_name.len and std.mem.eql(u8, slot.name[0..slot.name_len], delay_name)) {
                slot.active = false;
                break;
            }
        }
    }
    switch (request) {
        OPEN_READ => if (op == EV_DONE and n >= 5 and payload[0] == 0) {
            const h = std.mem.readInt(u32, payload[1..5], .little);
            if (h > 0 and h <= MAX_HANDLES) {
                resetShadowSlot(&shadow_handles[h - 1]);
                shadow_handles[h - 1] = .{ .used = true, .is_temp = false, .path = cstr(req_data) };
            }
        },
        READ_FILE => if (req_data.len >= 4 and op == EV_DATA) {
            const h = std.mem.readInt(u32, req_data[0..4], .little);
            if (h > 0 and h <= MAX_HANDLES and shadow_handles[h - 1].used) {
                shadow_handles[h - 1].read_offset += n;
            }
        },
        SEEK_START => if (req_data.len >= 4 and op == EV_DONE and n >= 1 and payload[0] == 0) {
            const h = std.mem.readInt(u32, req_data[0..4], .little);
            if (h > 0 and h <= MAX_HANDLES and shadow_handles[h - 1].used) {
                shadow_handles[h - 1].read_offset = 0;
            }
        },
        TEMP_CREATE => if (req_data.len >= 4 and op == EV_DONE and n >= 5 and payload[0] == 0) {
            const h = std.mem.readInt(u32, payload[1..5], .little);
            if (h > 0 and h <= MAX_HANDLES) {
                resetShadowSlot(&shadow_handles[h - 1]);
                shadow_handles[h - 1] = .{
                    .used = true,
                    .is_temp = true,
                    .mode = std.mem.readInt(u32, req_data[0..4], .little),
                    .path = cstr(req_data[4..]),
                };
            }
        },
        WRITE_FILE => if (req_data.len >= 4 and op == EV_DONE and n >= 1 and payload[0] == 0) {
            const h = std.mem.readInt(u32, req_data[0..4], .little);
            if (h > 0 and h <= MAX_HANDLES and shadow_handles[h - 1].used and shadow_handles[h - 1].is_temp) {
                shadow_handles[h - 1].temp_data.appendSlice(std.heap.c_allocator, req_data[4..]) catch die(&.{"out of memory"});
            }
        },
        CLOSE_FILE, COMMIT_TEMP => if (req_data.len >= 4) {
            const h = std.mem.readInt(u32, req_data[0..4], .little);
            if (h > 0 and h <= MAX_HANDLES and shadow_handles[h - 1].used) {
                resetShadowSlot(&shadow_handles[h - 1]);
            }
        },
        else => {},
    }
    return true;
}

fn writeStdout(data: []const u8) void {
    const r = writeTo(STDOUT_FD, data);
    if (r < 0 and pc_is_epipe(r) == 0) die(&.{ "writing stdout: ", uvError(r) });
}

fn printMulticallHelp(app_name: []const u8, utilities: []const []const u8) void {
    writeStdout(app_name);
    writeStdout(" — CWD-confined BusyBox-style multicall binary\n\nUsage:\n  ");
    writeStdout(app_name);
    writeStdout(" <utility> [pronto-flags] [args...]\n  <utility> [pronto-flags] [args...]        (when invoked via symlink)\n  ");
    writeStdout(app_name);
    writeStdout(" --list                           list all supported utilities\n  ");
    writeStdout(app_name);
    writeStdout(" --help [utility]                 show this help or help for a utility\n  ");
    writeStdout(app_name);
    writeStdout(" help [utility]                   show help for any utility\n  ");
    writeStdout(app_name);
    writeStdout(" --version                        show binary version summary\n\nPronto runtime flags (after <utility>, before '--'):\n" ++
        "  --ledger=FILE, --ledger FILE      record effect ledger for deterministic replay\n" ++
        "  --replay=FILE, --replay FILE      replay a recorded ledger without performing host I/O\n" ++
        "  --resume=FILE, --resume FILE      replay until EOF then continue live\n" ++
        "  --clock=MS,    --clock MS         pin starting UTC epoch in milliseconds\n" ++
        "  --fast-time                       advance virtual timers without sleeping\n" ++
        "  --hold                            wait for newline on stdin before first mutation\n" ++
        "  --exdev                           simulate EXDEV on rename for testing fallback\n\nUtilities (");
    var nbuf: [24]u8 = undefined;
    const count_str = std.fmt.bufPrint(&nbuf, "{d}", .{utilities.len}) catch "many";
    writeStdout(count_str);
    writeStdout("):\n  ");
    var col: usize = 2;
    for (utilities, 0..) |u, idx| {
        const extra: usize = if (idx + 1 < utilities.len) 2 else 0;
        if (col > 2 and col + u.len + extra > 78) {
            writeStdout("\n  ");
            col = 2;
        }
        writeStdout(u);
        if (idx + 1 < utilities.len) writeStdout(", ");
        col += u.len + extra;
    }
    writeStdout("\n");
}

fn parseHostFlagVal(a: []const u8, flag: []const u8, args: [][*:0]u8, i: *usize) ?[:0]const u8 {
    if (std.mem.eql(u8, a, flag)) {
        if (i.* + 1 >= args.len) die(&.{ "option '", a, "' requires an argument" });
        i.* += 1;
        return std.mem.span(args[i.*]);
    }
    if (a.len > flag.len and std.mem.startsWith(u8, a, flag) and a[flag.len] == '=') {
        const val = a[flag.len + 1 ..];
        if (val.len == 0) die(&.{ "option '", a, "' requires an argument" });
        return cstr(val)[0..val.len :0];
    }
    return null;
}

fn stateFailed() noreturn {
    die(&.{ "state: ", std.mem.span(ps_failure()) });
}

/// A stream's refresh, which every mode computes, replay included: the
/// entities it reads are the rules' effects, which replay applies as well.
fn refresh(name: []const u8) []const u8 {
    var out: ?[*]u8 = null;
    var n: usize = 0;
    if (ps_stream(name.ptr, name.len, &out, &n) != 0) stateFailed();
    return if (out) |o| o[0..n] else "";
}

/// What the ledger recorded for a refresh has to be what it computes again.
fn checkRecalled(computed: []const u8) void {
    if (op != EV_DELTA or len != computed.len or !std.mem.eql(u8, payload[0..len], computed))
        die(&.{"replay diverged: a stream answered other rows than the ledger recorded"});
}

/// The utility the binary is called as, or, called by its own name, the one
/// its first argument names, as busybox's are. `watches`: whether any asks
/// for WATCH and NEXT, which bring libuv's event loop and watchers into the
/// binary. `state`: whether the program declares entities, which links
/// SQLite.
pub fn run(comptime watches: bool, comptime state: bool, app_name: []const u8, utilities: []const []const u8, argc: c_int, argv: [*][*:0]u8) c_int {
    pc_init();
    for (&handles) |*slot| slot.* = .{};
    for (&shadow_handles) |*slot| slot.* = .{};
    for (&timers) |*slot| slot.* = .{};
    const args = argv[0..@intCast(argc)];
    const called = std.mem.span(args[0]);
    var name: []const u8 = called[if (std.mem.lastIndexOfAny(u8, called, "/\\")) |at| at + 1 else 0..];
    if (std.mem.endsWith(u8, name, ".exe")) name = name[0 .. name.len - 4];
    var i: usize = 1;
    var synth_help = false;
    const session = pronto_new(name.ptr, name.len) orelse found: {
        if (args.len < 2) {
            printMulticallHelp(app_name, utilities);
            return 0;
        }
        const asked = std.mem.span(args[1]);
        if (std.mem.eql(u8, asked, "--list")) {
            for (utilities) |u| {
                writeStdout(u);
                writeStdout("\n");
            }
            return 0;
        }
        if (std.mem.eql(u8, asked, "--version") or std.mem.eql(u8, asked, "-V")) {
            var nbuf: [24]u8 = undefined;
            const count_str = std.fmt.bufPrint(&nbuf, "{d}", .{utilities.len}) catch "";
            writeStdout(app_name);
            writeStdout(" (pronto CLI multicall binary, ");
            writeStdout(count_str);
            writeStdout(" utilities)\n");
            return 0;
        }
        if (std.mem.eql(u8, asked, "--help") or std.mem.eql(u8, asked, "-h") or std.mem.eql(u8, asked, "help")) {
            if (args.len < 3) {
                printMulticallHelp(app_name, utilities);
                return 0;
            }
            if (pronto_new("help", 4)) |help_sess| {
                i = 2;
                break :found help_sess;
            }
            const sub = std.mem.span(args[2]);
            i = 3;
            synth_help = true;
            break :found pronto_new(sub.ptr, sub.len) orelse die(&.{
                name, ": unknown utility '", sub, "'\nRun '", name, " --list' to see available utilities or '", name, " --help' for usage.",
            });
        }
        i = 2;
        break :found pronto_new(asked.ptr, asked.len) orelse die(&.{
            name, ": unknown utility '", asked, "'\nRun '", name, " --list' to see available utilities or '", name, " --help' for usage.",
        });
    };
    if (getenv("PRONTO_CHART_TRACE")) |file| trace = open(file, 2);
    if (getenv("PRONTO_EFFECT_LOG")) |file| effect_log = open(file, 2);
    while (i < args.len) : (i += 1) {
        const a = std.mem.span(args[i]);
        if (parseHostFlagVal(a, "--ledger", args, &i)) |v| {
            ledger = open(v.ptr, 1);
        } else if (parseHostFlagVal(a, "--replay", args, &i)) |v| {
            replay = open(v.ptr, 0);
        } else if (parseHostFlagVal(a, "--resume", args, &i)) |v| {
            resume_fd = open(v.ptr, 0);
        } else if (parseHostFlagVal(a, "--clock", args, &i)) |v| {
            const ms = std.fmt.parseInt(i64, v, 10) catch die(&.{ "invalid --clock epoch ms '", v, "'" });
            clock_pinned = true;
            clock_base_ns = ms * 1_000_000;
        } else if (std.mem.eql(u8, a, "--fast-time")) {
            fast_time = true;
        } else if (std.mem.eql(u8, a, "--hold")) {
            hold = true;
        } else if (std.mem.eql(u8, a, "--exdev")) {
            force_exdev = true;
        } else break;
    }
    if (replay != null and resume_fd != null) die(&.{"--replay and --resume cannot be used together"});
    {
        var rt: i64 = 0;
        var mn: u64 = 0;
        var tz: i32 = 0;
        pc_clock_now(&rt, &mn, &tz);
        mono_base_ns = mn;
    }
    reserve(CHUNK);
    var start_live: u8 = 0;
    if (replay != null) recall(0) else if (resume_fd != null and tryRecall(resume_fd.?, 0, "")) {} else {
        if (resume_fd) |fd| {
            _ = pc_close(fd);
            resume_fd = null;
        }
        start_live = 1;
        event(EV_START, "");
        if (synth_help) {
            put("--help");
            put(&.{0});
        } else {
            for (args[i..]) |a| {
                put(std.mem.span(a));
                put(&.{0});
            }
        }
    }
    if (ledger != null) record(0);
    logEffect(0, "", start_live);
    var copy_room: usize = 0;
    var copy: [*]u8 = alloc(0);
    var steps: usize = 0;
    var answered: u8 = 0;
    var answered_len: usize = 0;
    while (true) : (steps += 1) {
        // The request this step's event answers is still in `copy`.
        if (state and ps_step(op, payload, len, answered, copy, answered_len) != 0) stateFailed();
        var rows: [*]const u8 = undefined;
        const produced = pronto_step(session, op, payload, len, &rows);
        var request: u8 = 0;
        var asked: []const u8 = "";
        var p: usize = 0;
        while (p < produced) {
            const row = rows[p];
            const n = std.mem.readInt(u32, rows[p + 1 ..][0..4], .little);
            const data = rows[p + 5 ..][0..n];
            switch (row) {
                STDOUT_ROW => {
                    const wr = writeTo(STDOUT_FD, data);
                    if (wr < 0) {
                        if (pc_is_epipe(wr) != 0) {
                            cleanupShadowHandles();
                            cleanupTemps();
                            return 0;
                        }
                        die(&.{ "writing stdout: ", uvError(wr) });
                    }
                    logStdout(data);
                },
                STDERR_ROW => writeAll(STDERR_FD, data, "stderr"),
                EXIT => {
                    logExit(data[0]);
                    cleanupShadowHandles();
                    cleanupTemps();
                    return data[0];
                },
                TRACE => if (trace) |t| {
                    writeAll(t, data, "the chart trace");
                    writeAll(t, "\n", "the chart trace");
                },
                ARM_TIMER => armTimer(data),
                CANCEL_TIMERS => cancelTimers(data),
                DEFINE => {
                    if (!state) die(&.{"a definition from a program that declares no state"});
                    if (steps != 0 or p != 0) die(&.{"a definition after the first row"});
                    if (ps_define(data.ptr, data.len) != 0) stateFailed();
                },
                EFFECT => {
                    if (!state) die(&.{"an effect from a program that declares no state"});
                    if (ps_effect(data.ptr, data.len) != 0) stateFailed();
                },
                CONTEXT => {
                    if (!state) die(&.{"a record from a program that declares no state"});
                    if (ps_context(data.ptr, data.len) != 0) stateFailed();
                },
                else => {
                    if (request != 0) die(&.{"two requests in one step"});
                    request = row;
                    asked = data;
                },
            }
            p += 5 + n;
        }
        if (request == 0) die(&.{"the utility stopped without a request or an exit"});
        // The rows live in the session until its next step: copy the request out.
        if (asked.len > copy_room) {
            free(copy);
            copy_room = asked.len;
            copy = alloc(copy_room);
        }
        @memcpy(copy[0..asked.len], asked);
        var req_live: u8 = 0;
        if (state and request == STREAM) {
            const computed = refresh(copy[0..asked.len]);
            if (replay != null) {
                recall(request);
                checkRecalled(computed);
            } else if (resume_fd != null and tryRecall(resume_fd.?, request, copy[0..asked.len])) {
                checkRecalled(computed);
            } else {
                if (resume_fd) |fd| {
                    _ = pc_close(fd);
                    resume_fd = null;
                    materializeShadowHandles();
                }
                req_live = 1;
                event(EV_DELTA, computed);
            }
            if (computed.len > 0) free(@ptrCast(@constCast(computed.ptr)));
        } else if (replay != null) {
            recall(request);
        } else if (resume_fd != null and tryRecall(resume_fd.?, request, copy[0..asked.len])) {} else {
            if (resume_fd) |fd| {
                _ = pc_close(fd);
                resume_fd = null;
                materializeShadowHandles();
            }
            req_live = 1;
            perform(watches, request, copy[0..asked.len]);
        }
        if (ledger != null) record(request);
        logEffect(request, copy[0..asked.len], req_live);
        answered = request;
        answered_len = asked.len;
    }
}
