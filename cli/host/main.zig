//! A pronto CLI binary's entry: the host, built with the program's options.
pub export fn main(argc: c_int, argv: [*][*:0]u8) c_int {
    return @import("host.zig").run(@import("options").watches, argc, argv);
}
