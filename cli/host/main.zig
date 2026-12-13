//! A pronto CLI binary's entry: the host, built with the program's options.
pub export fn main(argc: c_int, argv: [*][*:0]u8) c_int {
    const opts = @import("options");
    return @import("host.zig").run(opts.watches, opts.state, opts.app_name, opts.utilities, argc, argv);
}
