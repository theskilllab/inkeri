//! Minimal WebAssembly ABI for the Inkeri editor.
//!
//! There is no `wasm-bindgen` dependency. The TypeScript side allocates an
//! input buffer with [`inkeri_alloc`], writes UTF-8 JSON into linear memory,
//! calls [`inkeri_dispatch`], and reads the response from the returned pointer
//! and [`inkeri_result_len`]. The input buffer is released with
//! [`inkeri_dealloc`]; the response buffer belongs to the module and is
//! replaced by the next dispatch.
//!
//! The bridge is single-writer. The editor calls it from one webview thread,
//! and the response must be copied before the next call.

use std::sync::Mutex;

static RESULT: Mutex<Vec<u8>> = Mutex::new(Vec::new());

/// Allocates `len` zeroed bytes and returns the pointer. The caller owns the
/// buffer and must release it with [`inkeri_dealloc`].
#[unsafe(no_mangle)]
pub extern "C" fn inkeri_alloc(len: usize) -> *mut u8 {
    let buffer = vec![0u8; len].into_boxed_slice();
    Box::into_raw(buffer) as *mut u8
}

/// Releases an input buffer returned by [`inkeri_alloc`].
///
/// # Safety
///
/// `pointer` and `len` must describe a buffer allocated by [`inkeri_alloc`] and
/// not already released.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn inkeri_dealloc(pointer: *mut u8, len: usize) {
    if !pointer.is_null() && len > 0 {
        let slice = std::ptr::slice_from_raw_parts_mut(pointer, len);
        // SAFETY: the caller contract requires a live boxed slice of this size.
        drop(unsafe { Box::from_raw(slice) });
    }
}

/// Runs one JSON request. Returns a pointer to the response bytes; read
/// [`inkeri_result_len`] for the length.
///
/// # Safety
///
/// `pointer` and `len` must describe a readable UTF-8 buffer allocated by
/// [`inkeri_alloc`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn inkeri_dispatch(pointer: *const u8, len: usize) -> *const u8 {
    // SAFETY: the caller contract requires a readable buffer of this length.
    let bytes = unsafe { std::slice::from_raw_parts(pointer, len) };
    let request = String::from_utf8_lossy(bytes);
    let response = inkeri_core::bridge::dispatch(&request);

    let mut result = RESULT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *result = response.into_bytes();
    result.as_ptr()
}

/// Length of the most recent response buffer.
#[unsafe(no_mangle)]
pub extern "C" fn inkeri_result_len() -> usize {
    RESULT.lock().map(|result| result.len()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alloc_and_dealloc_round_trip() {
        let pointer = inkeri_alloc(4);
        // SAFETY: the buffer was just allocated with this length.
        unsafe {
            std::ptr::copy_nonoverlapping(b"test".as_ptr(), pointer, 4);
            assert_eq!(std::slice::from_raw_parts(pointer, 4), b"test");
            inkeri_dealloc(pointer, 4);
        }
    }

    #[test]
    fn dispatches_a_request_through_the_abi() {
        let request = br#"{"op":"parse","source":"* Hello\n"}"#;
        let pointer = inkeri_alloc(request.len());
        // SAFETY: the buffer was just allocated with this length.
        unsafe {
            std::ptr::copy_nonoverlapping(request.as_ptr(), pointer, request.len());
            let response_pointer = inkeri_dispatch(pointer, request.len());
            inkeri_dealloc(pointer, request.len());

            let response_len = inkeri_result_len();
            let response = std::slice::from_raw_parts(response_pointer, response_len);
            let text = std::str::from_utf8(response).expect("bridge output is UTF-8");
            assert!(text.contains("\"ok\":true"));
            assert!(text.contains("\"title\":\"Hello\""));
        }
    }
}
