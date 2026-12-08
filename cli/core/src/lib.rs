//! A pronto CLI utility's pure core: the chart interpreter, the JSON it reads
//! the chart from, and the rows it hands the host. `no_std` leaves no I/O,
//! clock or entropy to call, and with `unsafe` forbidden nothing outside the
//! crate is reachable: every effect is a row returned to the host.
#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

pub mod chart;
pub mod conformance;
pub mod json;
pub mod machine;
pub mod proto;
