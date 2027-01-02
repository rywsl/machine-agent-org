//! Read-only frame difference. No callbacks, allocator exchange or retained pointers.
const MAX_PIXELS: u32 = 16 * 1024 * 1024;

#[no_mangle]
pub extern "C" fn motion_abi() -> u32 { 1 }

/// Safety: callers own both byte slices for the duration of this synchronous call.
/// A zero-length pair accepts null. Even the maximum valid sum is below u32::MAX.
#[no_mangle]
pub unsafe extern "C" fn motion_sad(
    a: *const u8, a_len: u32, b: *const u8, b_len: u32,
) -> u32 {
    if a_len != b_len || a_len > MAX_PIXELS { return u32::MAX; }
    if a_len == 0 { return 0; }
    if a.is_null() || b.is_null() { return u32::MAX; }
    let first = std::slice::from_raw_parts(a, a_len as usize);
    let second = std::slice::from_raw_parts(b, b_len as usize);
    first.iter().zip(second).map(|(&x, &y)| x.abs_diff(y) as u32).sum()
}
