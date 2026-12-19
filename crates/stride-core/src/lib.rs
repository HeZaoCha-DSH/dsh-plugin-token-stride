#![forbid(unsafe_code)]

pub mod ast;
pub mod batch;
pub mod compact;
pub mod dedup;
pub mod index;
pub mod recover;
pub mod router;
pub mod telemetry;

/// Fast non-cryptographic 64-bit FNV-1a hash for content fingerprinting and revision tags.
pub fn fnv1a_hex(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}
