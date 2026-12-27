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
#[derive(Debug, Clone, Copy)]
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

/// Entropy and a clock for a host that can give neither as a *function*: a module that must
/// import nothing (an Exact web data module is instantiated with `{}`). The host hands both in as
/// **data** — ≥ 32 bytes of real entropy once (a relay ticket, a sibling module's
/// `crypto.getRandomValues`), and the clock before every call — and [`hosted::install`] serves
/// them through [`install`].
///
/// The pool is a SHA-256 DRBG: `key = H("seed" ‖ key ‖ entropy)` on every [`hosted::seed`],
/// each draw is `H("out" ‖ key ‖ counter)` blocks, and the key ratchets after every draw, so a
/// later memory read does not give back earlier output. Never seed it from a launch or agent
/// seed: those repeat.
pub mod hosted {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicI64, Ordering};

    use sha2::{Digest, Sha256};

    struct Pool {
        key: [u8; 32],
        seeded: usize,
        counter: u64,
    }

    static POOL: Mutex<Pool> = Mutex::new(Pool {
        key: [0; 32],
        seeded: 0,
        counter: 0,
    });
    static NOW: AtomicI64 = AtomicI64::new(0);

    /// The fewest seed bytes a draw is served from.
    pub const MIN_SEED: usize = 32;

    fn pool() -> std::sync::MutexGuard<'static, Pool> {
        POOL.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Mixes `entropy` into the pool. Call with ≥ [`MIN_SEED`] real bytes before the first draw;
    /// more later only helps.
    pub fn seed(entropy: &[u8]) {
        let mut p = pool();
        let mut h = Sha256::new();
        h.update(b"syncmesh/hosted/seed");
        h.update(p.key);
        h.update(entropy);
        p.key = h.finalize().into();
        p.seeded = p.seeded.saturating_add(entropy.len());
    }

    /// Whether the pool has been given enough to draw from.
    pub fn is_seeded() -> bool {
        pool().seeded >= MIN_SEED
    }

    /// Sets the wall clock, epoch ms. Call before every engine or link call.
    pub fn set_now(ms: i64) {
        NOW.store(ms, Ordering::Relaxed);
    }

    /// Fills `out` from the pool. Panics when it was never seeded: a host wiring mistake.
    pub fn fill(out: &mut [u8]) {
        let mut p = pool();
        assert!(
            p.seeded >= MIN_SEED,
            "syncmesh_client::platform::hosted::seed was not given {MIN_SEED} bytes of entropy"
        );
        for chunk in out.chunks_mut(32) {
            let mut h = Sha256::new();
            h.update(b"syncmesh/hosted/out");
            h.update(p.key);
            h.update(p.counter.to_be_bytes());
            p.counter = p.counter.wrapping_add(1);
            let block: [u8; 32] = h.finalize().into();
            chunk.copy_from_slice(&block[..chunk.len()]);
        }
        let mut h = Sha256::new();
        h.update(b"syncmesh/hosted/next");
        h.update(p.key);
        p.key = h.finalize().into();
    }

    /// The clock [`set_now`] last set.
    pub fn now_ms() -> i64 {
        NOW.load(Ordering::Relaxed)
    }

    /// Installs [`fill`] and [`now_ms`] as the platform. `false` when another was installed first.
    pub fn install() -> bool {
        super::install(super::Platform { fill, now_ms })
    }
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

    #[test]
    fn the_hosted_pool_draws_fresh_bytes_once_seeded() {
        // Not installed (that would change every other test's platform): drawn from directly.
        hosted::seed(&[9; 32]);
        assert!(hosted::is_seeded());
        let mut a = [0u8; 40];
        let mut b = [0u8; 40];
        hosted::fill(&mut a);
        hosted::fill(&mut b);
        assert_ne!(a, b);
        hosted::set_now(1_700_000_000_123);
        assert_eq!(hosted::now_ms(), 1_700_000_000_123);
    }
}
