//! Fixed-capacity linear-memory staging buffers for zero-GC JS <-> WASM elemental surface
//! rendering deltas, transient burst visuals, and batched static-ground height sampling.

#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]

use std::cell::UnsafeCell;

/// Maximum cell delta records per commit (`4,096` cells = 64 KiB).
pub const SURFACE_DELTA_CAPACITY: usize = 4_096;
/// Words per cell delta record (`[packed_gx_gz, ground_y_bits, packed_mask_normal_flags, packed_rgba]`).
pub const SURFACE_DELTA_WORDS_PER_RECORD: usize = 4;
pub const SURFACE_DELTA_TOTAL_WORDS: usize =
    SURFACE_DELTA_CAPACITY * SURFACE_DELTA_WORDS_PER_RECORD;

/// Maximum transient visual burst records per commit (`512` bursts = 16 KiB).
pub const SURFACE_BURST_CAPACITY: usize = 512;
/// Words per burst record (`[kind, x, y, z, x2, y2, z2, param]`).
pub const SURFACE_BURST_WORDS_PER_RECORD: usize = 8;
pub const SURFACE_BURST_TOTAL_WORDS: usize =
    SURFACE_BURST_CAPACITY * SURFACE_BURST_WORDS_PER_RECORD;

/// Maximum batched ground-sample requests per call (`1,024` points = 16 KiB).
/// In-place IO buffer:
/// - Input per record:  `[x_bits, ref_y_bits, z_bits, max_step_height_bits]`
/// - Output per record: `[ground_y_bits, nx_bits, nz_bits, valid_u32]`
pub const SURFACE_GROUND_CAPACITY: usize = 1_024;
pub const SURFACE_GROUND_WORDS_PER_RECORD: usize = 4;
pub const SURFACE_GROUND_TOTAL_WORDS: usize =
    SURFACE_GROUND_CAPACITY * SURFACE_GROUND_WORDS_PER_RECORD;

thread_local! {
    static DELTA_STAGING: UnsafeCell<Box<[u32; SURFACE_DELTA_TOTAL_WORDS]>> = {
        let boxed: Box<[u32; SURFACE_DELTA_TOTAL_WORDS]> = vec![0u32; SURFACE_DELTA_TOTAL_WORDS]
            .into_boxed_slice()
            .try_into()
            .expect("exact delta staging length");
        UnsafeCell::new(boxed)
    };

    static BURST_STAGING: UnsafeCell<Box<[u32; SURFACE_BURST_TOTAL_WORDS]>> = {
        let boxed: Box<[u32; SURFACE_BURST_TOTAL_WORDS]> = vec![0u32; SURFACE_BURST_TOTAL_WORDS]
            .into_boxed_slice()
            .try_into()
            .expect("exact burst staging length");
        UnsafeCell::new(boxed)
    };

    static GROUND_STAGING: UnsafeCell<Box<[u32; SURFACE_GROUND_TOTAL_WORDS]>> = {
        let boxed: Box<[u32; SURFACE_GROUND_TOTAL_WORDS]> = vec![0u32; SURFACE_GROUND_TOTAL_WORDS]
            .into_boxed_slice()
            .try_into()
            .expect("exact ground staging length");
        UnsafeCell::new(boxed)
    };
}

pub fn delta_staging_ptr() -> *mut u32 {
    DELTA_STAGING.with(|cell| unsafe { (*cell.get()).as_mut_ptr() })
}

pub const fn delta_staging_cap() -> u32 {
    SURFACE_DELTA_CAPACITY as u32
}

pub fn for_each_staged_delta(
    count: u32,
    mut f: impl FnMut(&[u32; SURFACE_DELTA_WORDS_PER_RECORD]),
) -> usize {
    let clamped = (count as usize).min(SURFACE_DELTA_CAPACITY);
    if clamped == 0 {
        return 0;
    }
    DELTA_STAGING.with(|cell| {
        let words: &[u32; SURFACE_DELTA_TOTAL_WORDS] = unsafe { &*cell.get() };
        for i in 0..clamped {
            let base = i * SURFACE_DELTA_WORDS_PER_RECORD;
            let rec: &[u32; SURFACE_DELTA_WORDS_PER_RECORD] = words
                [base..base + SURFACE_DELTA_WORDS_PER_RECORD]
                .try_into()
                .expect("4-word delta slice");
            f(rec);
        }
    });
    clamped
}

pub fn burst_staging_ptr() -> *mut u32 {
    BURST_STAGING.with(|cell| unsafe { (*cell.get()).as_mut_ptr() })
}

pub const fn burst_staging_cap() -> u32 {
    SURFACE_BURST_CAPACITY as u32
}

pub fn for_each_staged_burst(
    count: u32,
    mut f: impl FnMut(&[u32; SURFACE_BURST_WORDS_PER_RECORD]),
) -> usize {
    let clamped = (count as usize).min(SURFACE_BURST_CAPACITY);
    if clamped == 0 {
        return 0;
    }
    BURST_STAGING.with(|cell| {
        let words: &[u32; SURFACE_BURST_TOTAL_WORDS] = unsafe { &*cell.get() };
        for i in 0..clamped {
            let base = i * SURFACE_BURST_WORDS_PER_RECORD;
            let rec: &[u32; SURFACE_BURST_WORDS_PER_RECORD] = words
                [base..base + SURFACE_BURST_WORDS_PER_RECORD]
                .try_into()
                .expect("8-word burst slice");
            f(rec);
        }
    });
    clamped
}

pub fn ground_staging_ptr() -> *mut u32 {
    GROUND_STAGING.with(|cell| unsafe { (*cell.get()).as_mut_ptr() })
}

pub const fn ground_staging_cap() -> u32 {
    SURFACE_GROUND_CAPACITY as u32
}

pub fn map_staged_ground_in_place(
    count: u32,
    mut f: impl FnMut(&mut [u32; SURFACE_GROUND_WORDS_PER_RECORD]),
) -> usize {
    let clamped = (count as usize).min(SURFACE_GROUND_CAPACITY);
    if clamped == 0 {
        return 0;
    }
    GROUND_STAGING.with(|cell| {
        let words: &mut [u32; SURFACE_GROUND_TOTAL_WORDS] = unsafe { &mut *cell.get() };
        for i in 0..clamped {
            let base = i * SURFACE_GROUND_WORDS_PER_RECORD;
            let rec: &mut [u32; SURFACE_GROUND_WORDS_PER_RECORD] = (&mut words
                [base..base + SURFACE_GROUND_WORDS_PER_RECORD])
                .try_into()
                .expect("4-word ground slice");
            f(rec);
        }
    });
    clamped
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn surface_staging_buffers_are_stable_and_round_trip() {
        let d_ptr = delta_staging_ptr();
        assert_eq!(d_ptr, delta_staging_ptr());
        assert_eq!((d_ptr as usize) % std::mem::align_of::<u32>(), 0);

        unsafe {
            let slice = std::slice::from_raw_parts_mut(d_ptr, 8);
            slice[0] = ((-3i16 as u16) as u32) | (((7i16 as u16) as u32) << 16);
            slice[1] = 1.25f32.to_bits();
            slice[2] = 0x03_00_00_05;
            slice[3] = 0x80_FF_00_FF;
        }
        let mut seen = Vec::new();
        assert_eq!(for_each_staged_delta(1, |r| seen.push(*r)), 1);
        assert_eq!(seen[0][1], 1.25f32.to_bits());
        assert_eq!(seen[0][3], 0x80_FF_00_FF);

        let b_ptr = burst_staging_ptr();
        unsafe {
            let slice = std::slice::from_raw_parts_mut(b_ptr, 8);
            slice[0] = 5;
            slice[1] = 2.0f32.to_bits();
            slice[7] = 1.5f32.to_bits();
        }
        let mut bursts = Vec::new();
        assert_eq!(for_each_staged_burst(1, |r| bursts.push(*r)), 1);
        assert_eq!(bursts[0][0], 5);
        assert_eq!(bursts[0][7], 1.5f32.to_bits());

        let g_ptr = ground_staging_ptr();
        unsafe {
            let slice = std::slice::from_raw_parts_mut(g_ptr, 4);
            slice[0] = 4.0f32.to_bits();
            slice[1] = 0.5f32.to_bits();
            slice[2] = (-2.0f32).to_bits();
            slice[3] = 1.8f32.to_bits();
        }
        let n = map_staged_ground_in_place(1, |rec| {
            let x = f32::from_bits(rec[0]);
            rec[0] = (x * 0.25).to_bits();
            rec[1] = 0.0f32.to_bits();
            rec[2] = 0.0f32.to_bits();
            rec[3] = 1;
        });
        assert_eq!(n, 1);
        unsafe {
            let slice = std::slice::from_raw_parts(g_ptr, 4);
            assert_eq!(f32::from_bits(slice[0]), 1.0);
            assert_eq!(slice[3], 1);
        }
    }
}
