//! Fixed-capacity linear-memory staging buffer for zero-GC JS -> WASM burst damage-number commits.

#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]

use std::cell::UnsafeCell;

/// Maximum number of damage-number records per commit (`16,384`).
pub const DAMAGE_STAGING_CAPACITY: usize = 16_384;
/// Number of 32-bit words per record (`32 bytes`).
pub const DAMAGE_STAGING_WORDS_PER_RECORD: usize = 8;
/// Total `u32` words in the staging buffer (`512 KiB`).
pub const DAMAGE_STAGING_TOTAL_WORDS: usize =
    DAMAGE_STAGING_CAPACITY * DAMAGE_STAGING_WORDS_PER_RECORD;

thread_local! {
    /// Heap-backed fixed-size buffer so its address in linear memory never moves and it never
    /// consumes stack space. Accessed via `UnsafeCell` so JS typed-array writes to WASM linear
    /// memory respect Rust's aliasing rules.
    static DAMAGE_STAGING: UnsafeCell<Box<[u32; DAMAGE_STAGING_TOTAL_WORDS]>> = {
        let boxed: Box<[u32; DAMAGE_STAGING_TOTAL_WORDS]> = vec![0u32; DAMAGE_STAGING_TOTAL_WORDS]
            .into_boxed_slice()
            .try_into()
            .expect("exact staging buffer length");
        UnsafeCell::new(boxed)
    };
}

/// Returns the stable mutable pointer to the first word of the staging buffer.
pub fn staging_ptr() -> *mut u32 {
    DAMAGE_STAGING.with(|cell| {
        // SAFETY: Single-threaded thread-local access; the Box's backing allocation never moves.
        unsafe { (*cell.get()).as_mut_ptr() }
    })
}

/// Returns the maximum number of records that fit in the staging buffer (`16,384`).
pub const fn staging_cap() -> u32 {
    DAMAGE_STAGING_CAPACITY as u32
}

/// Iterates over the first `count.min(DAMAGE_STAGING_CAPACITY)` staged 8-word records.
pub fn for_each_staged_record(
    count: u32,
    mut f: impl FnMut(&[u32; DAMAGE_STAGING_WORDS_PER_RECORD]),
) -> usize {
    let clamped = (count as usize).min(DAMAGE_STAGING_CAPACITY);
    if clamped == 0 {
        return 0;
    }
    DAMAGE_STAGING.with(|cell| {
        // SAFETY: Single-threaded thread-local access; JS is not mutating linear memory while
        // `dojo_wasm_damage_commit` executes synchronously.
        let words: &[u32; DAMAGE_STAGING_TOTAL_WORDS] = unsafe { &*cell.get() };
        for i in 0..clamped {
            let base = i * DAMAGE_STAGING_WORDS_PER_RECORD;
            let record: &[u32; DAMAGE_STAGING_WORDS_PER_RECORD] = words
                [base..base + DAMAGE_STAGING_WORDS_PER_RECORD]
                .try_into()
                .expect("8-word slice");
            f(record);
        }
    });
    clamped
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staging_buffer_pointer_is_stable_aligned_and_round_trips_records() {
        let ptr1 = staging_ptr();
        let ptr2 = staging_ptr();
        assert_eq!(ptr1, ptr2);
        assert_eq!((ptr1 as usize) % std::mem::align_of::<u32>(), 0);
        assert_eq!(staging_cap(), 16_384);

        // Simulate JS writing 2 packed records directly into linear memory.
        unsafe {
            let slice = std::slice::from_raw_parts_mut(ptr1, 16);
            slice[0] = 1.5_f32.to_bits();
            slice[1] = 2.0_f32.to_bits();
            slice[2] = (-3.5_f32).to_bits();
            slice[3] = 9999;
            slice[4] = 0xFFAA2BFF;
            slice[5] = 0x0A0A0FF2;
            slice[6] = 1.25_f32.to_bits();
            slice[7] = (4u32 << 16) | 950;

            slice[8] = 0.0_f32.to_bits();
            slice[9] = 3.0_f32.to_bits();
            slice[10] = 4.0_f32.to_bits();
            slice[11] = (-42_i32) as u32;
            slice[12] = 0;
            slice[13] = 0;
            slice[14] = 0;
            slice[15] = 1u32 << 16;
        }

        let mut drained = Vec::new();
        let n = for_each_staged_record(2, |rec| drained.push(*rec));
        assert_eq!(n, 2);
        assert_eq!(drained[0][3], 9999);
        assert_eq!(drained[0][4], 0xFFAA2BFF);
        assert_eq!(drained[1][3] as i32, -42);
        assert_eq!(drained[1][7] >> 16, 1);

        // Oversized counts are clamped cleanly to capacity.
        let mut seen = 0usize;
        let clamped = for_each_staged_record(u32::MAX, |_| seen += 1);
        assert_eq!(clamped, DAMAGE_STAGING_CAPACITY);
        assert_eq!(seen, DAMAGE_STAGING_CAPACITY);
    }
}
