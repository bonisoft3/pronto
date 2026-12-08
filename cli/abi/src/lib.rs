//! The binding a pronto CLI binary links: the host's allocator, abort on
//! panic, and `export!`, which gives the host one constructor that finds a
//! utility by name and one step. The only unsafe code a program carries, the
//! same for every program.
#![no_std]

extern crate alloc;

use core::alloc::{GlobalAlloc, Layout};

pub use pronto_cli;

extern "C" {
    fn malloc(size: usize) -> *mut u8;
    fn free(ptr: *mut u8);
    fn abort() -> !;
}

/// The host's malloc, which aligns to 16 bytes: nothing the utilities
/// allocate asks for more.
pub struct Host;
unsafe impl GlobalAlloc for Host {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if layout.align() > 16 { abort() }
        malloc(layout.size())
    }
    unsafe fn dealloc(&self, ptr: *mut u8, _: Layout) { free(ptr) }
}
#[global_allocator]
static ALLOCATOR: Host = Host;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! { unsafe { abort() } }

// A prebuilt core and alloc compiled for unwinding still name these; with
// panics aborting, nothing reaches them.
#[no_mangle]
pub extern "C" fn rust_eh_personality() {}
#[no_mangle]
pub extern "C" fn _Unwind_Resume() -> ! { unsafe { abort() } }

pub struct Session {
    pub utility: alloc::boxed::Box<dyn pronto_cli::machine::Utility>,
    pub rows: alloc::vec::Vec<u8>,
}

/// `export!(path::to::applet)`, where `applet(name)` answers the utility a
/// binary called `name` runs. `pronto-conformance` is every binary's.
#[macro_export]
macro_rules! export {
    ($applet:path) => {
        /// Null for a name that is no utility of this binary.
        #[no_mangle]
        pub extern "C" fn pronto_new(name: *const u8, len: usize) -> *mut core::ffi::c_void {
            let name = unsafe { core::slice::from_raw_parts(name, len) };
            let Ok(name) = core::str::from_utf8(name) else { return core::ptr::null_mut() };
            let utility: Option<$crate::alloc_box::Box<dyn $crate::pronto_cli::machine::Utility>> = if name == "pronto-conformance" {
                Some($crate::alloc_box::Box::new($crate::pronto_cli::conformance::Conformance::default()))
            } else {
                $applet(name)
            };
            match utility {
                Some(utility) => $crate::alloc_box::Box::into_raw($crate::alloc_box::Box::new($crate::Session { utility, rows: $crate::alloc_box::Vec::new() })) as *mut core::ffi::c_void,
                None => core::ptr::null_mut(),
            }
        }
        /// # Safety
        /// `session` comes from `pronto_new`; `data` holds `len` bytes.
        #[no_mangle]
        pub unsafe extern "C" fn pronto_step(session: *mut core::ffi::c_void, op: u8, data: *const u8, len: usize, rows: *mut *const u8) -> usize {
            let s = &mut *(session as *mut $crate::Session);
            s.rows.clear();
            let data = if len == 0 { &[][..] } else { core::slice::from_raw_parts(data, len) };
            s.utility.step(op, data, &mut $crate::pronto_cli::proto::Out(&mut s.rows));
            *rows = s.rows.as_ptr();
            s.rows.len()
        }
    };
}

/// Like `export!`, for programs linking an import-free Wasm guest via `guest.c`.
/// Only apps using `export_with_guest!` reference `pronto_guest_*` C symbols.
#[macro_export]
macro_rules! export_with_guest {
    ($applet:path) => {
        mod pronto_guest_ffi {
            extern "C" {
                fn pronto_guest_new(name: *const u8, len: usize) -> *mut core::ffi::c_void;
                fn pronto_guest_step(
                    handle: *mut core::ffi::c_void,
                    op: u8,
                    data: *const u8,
                    len: usize,
                    rows_out: *mut *const u8,
                ) -> usize;
                fn pronto_guest_free(handle: *mut core::ffi::c_void);
            }

            pub struct WasmGuest(*mut core::ffi::c_void);

            impl $crate::pronto_cli::machine::GuestStep for WasmGuest {
                fn step(&mut self, op: u8, data: &[u8]) -> &[u8] {
                    let mut rows_out: *const u8 = core::ptr::null();
                    let n = unsafe { pronto_guest_step(self.0, op, data.as_ptr(), data.len(), &mut rows_out) };
                    if n == 0 || rows_out.is_null() {
                        &[]
                    } else {
                        unsafe { core::slice::from_raw_parts(rows_out, n) }
                    }
                }
            }

            impl Drop for WasmGuest {
                fn drop(&mut self) {
                    if !self.0.is_null() {
                        unsafe { pronto_guest_free(self.0) };
                        self.0 = core::ptr::null_mut();
                    }
                }
            }

            pub fn open_guest(name: &str) -> Option<$crate::alloc_box::Box<dyn $crate::pronto_cli::machine::GuestStep>> {
                let ptr = unsafe { pronto_guest_new(name.as_ptr(), name.len()) };
                if ptr.is_null() {
                    None
                } else {
                    Some($crate::alloc_box::Box::new(WasmGuest(ptr)))
                }
            }
        }

        /// Null for a name that is no utility of this binary.
        #[no_mangle]
        pub extern "C" fn pronto_new(name: *const u8, len: usize) -> *mut core::ffi::c_void {
            let name = unsafe { core::slice::from_raw_parts(name, len) };
            let Ok(name) = core::str::from_utf8(name) else { return core::ptr::null_mut() };
            let utility: Option<$crate::alloc_box::Box<dyn $crate::pronto_cli::machine::Utility>> = if name == "pronto-conformance" {
                Some($crate::alloc_box::Box::new($crate::pronto_cli::conformance::Conformance::default()))
            } else {
                $applet(name, pronto_guest_ffi::open_guest)
            };
            match utility {
                Some(utility) => $crate::alloc_box::Box::into_raw($crate::alloc_box::Box::new($crate::Session { utility, rows: $crate::alloc_box::Vec::new() })) as *mut core::ffi::c_void,
                None => core::ptr::null_mut(),
            }
        }
        /// # Safety
        /// `session` comes from `pronto_new`; `data` holds `len` bytes.
        #[no_mangle]
        pub unsafe extern "C" fn pronto_step(session: *mut core::ffi::c_void, op: u8, data: *const u8, len: usize, rows: *mut *const u8) -> usize {
            let s = &mut *(session as *mut $crate::Session);
            s.rows.clear();
            let data = if len == 0 { &[][..] } else { core::slice::from_raw_parts(data, len) };
            s.utility.step(op, data, &mut $crate::pronto_cli::proto::Out(&mut s.rows));
            *rows = s.rows.as_ptr();
            s.rows.len()
        }
    };
}

#[doc(hidden)]
pub mod alloc_box {
    pub use alloc::{boxed::Box, vec::Vec};
}
