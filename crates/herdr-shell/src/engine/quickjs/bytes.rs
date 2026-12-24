//! Reading a `Uint8Array` argument as bytes.
//!
//! `rquickjs`'s `TypedArray::as_bytes` reaches the bytes through
//! `JS_GetTypedArrayBuffer`, whose `size_t *` out-parameters are declared in
//! the bundled `quickjs-jit-sys` bindings as `c_ulong`. That is 32 bits on
//! 64-bit Windows while C's `size_t` is 64 bits, so the C library writes eight
//! bytes into a four-byte slot and the length reads back as zero: a
//! `Uint8Array` handed to the host arrived as an empty slice, and binary file
//! writes and binary request bodies landed empty with no error. Text was never
//! affected, because the string path passes its length by value.
//!
//! [`copy_uint8_array`] calls `JS_GetUint8Array` through a declaration of its
//! own that spells `size_t` as `usize`, which agrees with C on every target
//! the runtime builds for. The function resolves the view's offset itself and
//! reports the view's length in bytes.

use std::slice;

use rquickjs::{Ctx, Exception, Result as JsResult, Value, qjs};

unsafe extern "C" {
    /// `uint8_t *JS_GetUint8Array(JSContext *ctx, size_t *psize, JSValueConst obj)`
    ///
    /// Answers `NULL` with an exception pending when `obj` is not a
    /// `Uint8Array` or its buffer has been detached, and zeroes `*psize`.
    #[link_name = "JS_GetUint8Array"]
    fn js_get_uint8_array(
        ctx: *mut qjs::JSContext,
        size: *mut usize,
        value: qjs::JSValue,
    ) -> *mut u8;
}

/// Copies a `Uint8Array` argument into a `Vec<u8>`.
///
/// `what` names the call for the error messages, for example
/// `"fs.writeFile(path, contents)"`. A value that is not a `Uint8Array` and
/// one whose buffer has been detached are both type errors.
pub(super) fn copy_uint8_array<'js>(
    ctx: &Ctx<'js>,
    value: Value<'js>,
    what: &str,
) -> JsResult<Vec<u8>> {
    let is_uint8_array = value
        .as_object()
        .is_some_and(|object| object.is_typed_array::<u8>());
    if !is_uint8_array {
        return Err(Exception::throw_type(
            ctx,
            &format!("{what} expects a string or Uint8Array"),
        ));
    }

    let mut len = 0usize;
    let ptr = unsafe { js_get_uint8_array(ctx.as_raw().as_ptr(), &mut len, value.as_raw()) };
    if ptr.is_null() {
        // The buffer is detached: QuickJS raised a TypeError, which is cleared
        // here because the caller reports the detachment in its own words.
        ctx.catch();
        return Err(Exception::throw_type(
            ctx,
            &format!("{what} received a detached Uint8Array"),
        ));
    }
    if len == 0 {
        return Ok(Vec::new());
    }
    // SAFETY: QuickJS reported `len` readable bytes at `ptr`, and the copy
    // happens before any script runs, so nothing can detach the buffer here.
    Ok(unsafe { slice::from_raw_parts(ptr, len) }.to_vec())
}
