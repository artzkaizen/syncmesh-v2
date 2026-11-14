//! The two things a device takes from the machine it runs on: fresh bytes and the wall clock.
//!
//! Natively both come from the operating system (`getrandom`, `SystemTime`) and nothing here
//! needs calling. On **bare wasm** (`wasm32-unknown-unknown`, the target a browser page loads)
//! there is no operating system: `SystemTime::now()` panics and `getrandom` has no backend unless
//! the build drags in `wasm-bindgen`. Hosts there already have both — an Exact data module gets
//! them from its page's `exact_data` imports, a plain page from `crypto.getRandomValues` and
//! `Date.now()` — so the crate asks the host for them instead of choosing a JS binding for it.
//!
//! [`install`] is the seam. It may be called on any target (a native host that wants a
//! deterministic clock or entropy for a test harness can use it too); once installed, the host's
//! functions win for the life of the process. On bare wasm without an install, the first draw or
//! clock read panics with a message naming this function — a host wiring mistake, not something
//! a peer can cause.

use std::sync::OnceLock;

/// Fills the buffer with cryptographically secure random bytes. Must fill all of it.
pub type FillFn = fn(&mut [u8]);
/// The wall clock in epoch milliseconds.
pub type NowFn = fn() -> i64;

/// What a host supplies.
#[derive(Clone, Copy)]
pub struct Platform {
    pub fill: FillFn,
    pub now_ms: NowFn,
}

static INSTALLED: OnceLock<Platform> = OnceLock::new();

/// Installs the host's entropy and clock. The first install wins; a second returns `false` and
/// changes nothing, so two modules in one page cannot swap each other's clock.
pub fn install(platform: Platform) -> bool {
    INSTALLED.set(platform).is_ok()
}

/// Whether a host has installed its own entropy and clock.
pub fn is_installed() -> bool {
    INSTALLED.get().is_some()
}

/// `out.len()` secure random bytes, from the host if it installed a source, else the OS.
pub fn fill(out: &mut [u8]) {
    match INSTALLED.get() {
        Some(p) => (p.fill)(out),
        None => os::fill(out),
    }
}

/// Epoch milliseconds, from the host if it installed a clock, else the system clock.
pub fn now_ms() -> i64 {
    match INSTALLED.get() {
        Some(p) => (p.now_ms)(),
        None => os::now_ms(),
    }
}

/// Bare wasm built with `--cfg getrandom_backend="custom"`: getrandom 0.3 (which jsonschema's
/// hashing draws from) takes its bytes from [`fill`] instead of a wasm-bindgen `crypto` import.
#[cfg(all(
    target_arch = "wasm32",
    target_os = "unknown",
    getrandom_backend = "custom"
))]
#[unsafe(no_mangle)]
unsafe extern "Rust" fn __getrandom_v03_custom(
    dest: *mut u8,
    len: usize,
) -> Result<(), getrandom::Error> {
    // SAFETY: getrandom hands a writable buffer of `len` bytes.
    let out = unsafe { std::slice::from_raw_parts_mut(dest, len) };
    fill(out);
    Ok(())
}

/// The operating system, where there is one.
#[cfg(not(all(target_arch = "wasm32", target_os = "unknown")))]
mod os {
    use std::time::{SystemTime, UNIX_EPOCH};

    pub fn fill(out: &mut [u8]) {
        getrandom::fill(out).expect("the operating system has no randomness to give");
    }

    pub fn now_ms() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }
}

/// Bare wasm: no operating system, so nothing to fall back to.
#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
mod os {
    const MISSING: &str = "bare wasm has no OS entropy or clock: call \
        syncmesh_client::platform::install before opening an engine or a link";

    pub fn fill(_out: &mut [u8]) {
        panic!("{MISSING}");
    }

    pub fn now_ms() -> i64 {
        panic!("{MISSING}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn falls_back_to_the_os_until_a_host_installs() {
        // No test in this crate installs, so this sees the OS path.
        assert!(!is_installed());
        let mut a = [0u8; 32];
        let mut b = [0u8; 32];
        fill(&mut a);
        fill(&mut b);
        assert_ne!(a, b, "two draws of 32 bytes differ");
        assert!(now_ms() > 1_600_000_000_000, "an epoch-ms clock");
    }
}
