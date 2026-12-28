/*
 * Minimal self-contained subset of the Node-API (N-API) function declarations
 * used by codexhost_macos_bridge.c. Signatures mirror Node.js
 * `js_native_api.h` / `node_api.h` (MIT License, Copyright Node.js contributors).
 *
 * Symbols are resolved at load time from the hosting process (Node.js or the
 * Electron framework) via `-undefined dynamic_lookup`, so the resulting addon
 * carries no NODE_MODULE_VERSION binding.
 */
#ifndef CODEXHOST_VENDORED_NODE_API_H_
#define CODEXHOST_VENDORED_NODE_API_H_

#include "node_api_types.h"

#ifndef NAPI_EXTERN
#define NAPI_EXTERN __attribute__((visibility("default")))
#endif

#ifndef NAPI_MODULE_EXPORT
#define NAPI_MODULE_EXPORT __attribute__((visibility("default")))
#endif

#define NAPI_AUTO_LENGTH SIZE_MAX

#ifdef __cplusplus
extern "C" {
#endif

NAPI_EXTERN napi_status NAPI_CDECL napi_get_undefined(napi_env env, napi_value *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_get_boolean(napi_env env, bool value, napi_value *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_create_object(napi_env env, napi_value *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_create_string_utf8(
    napi_env env, const char *str, size_t length, napi_value *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_create_function(
    napi_env env, const char *utf8name, size_t length, napi_callback cb, void *data,
    napi_value *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_create_error(
    napi_env env, napi_value code, napi_value msg, napi_value *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_throw_error(napi_env env, const char *code, const char *msg);
NAPI_EXTERN napi_status NAPI_CDECL napi_throw_type_error(
    napi_env env, const char *code, const char *msg);
NAPI_EXTERN napi_status NAPI_CDECL napi_typeof(napi_env env, napi_value value, napi_valuetype *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_bool(
    napi_env env, napi_value value, bool *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_int32(
    napi_env env, napi_value value, int32_t *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_int64(
    napi_env env, napi_value value, int64_t *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_string_utf8(
    napi_env env, napi_value value, char *buf, size_t bufsize, size_t *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_set_named_property(
    napi_env env, napi_value object, const char *utf8name, napi_value value);
NAPI_EXTERN napi_status NAPI_CDECL napi_get_named_property(
    napi_env env, napi_value object, const char *utf8name, napi_value *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_call_function(
    napi_env env, napi_value recv, napi_value func, size_t argc, const napi_value *argv,
    napi_value *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_get_cb_info(
    napi_env env, napi_callback_info cbinfo, size_t *argc, napi_value *argv,
    napi_value *this_arg, void **data);
NAPI_EXTERN napi_status NAPI_CDECL napi_create_promise(
    napi_env env, napi_deferred *deferred, napi_value *promise);
NAPI_EXTERN napi_status NAPI_CDECL napi_resolve_deferred(
    napi_env env, napi_deferred deferred, napi_value resolution);
NAPI_EXTERN napi_status NAPI_CDECL napi_reject_deferred(
    napi_env env, napi_deferred deferred, napi_value rejection);
NAPI_EXTERN napi_status NAPI_CDECL napi_is_buffer(napi_env env, napi_value value, bool *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_get_buffer_info(
    napi_env env, napi_value value, void **data, size_t *length);
NAPI_EXTERN napi_status NAPI_CDECL napi_add_finalizer(
    napi_env env, napi_value js_object, void *finalize_data, napi_finalize finalize_cb,
    void *finalize_hint, napi_ref *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_add_env_cleanup_hook(
    node_api_basic_env env, napi_cleanup_hook fun, void *arg);
NAPI_EXTERN napi_status NAPI_CDECL napi_create_threadsafe_function(
    napi_env env, napi_value func, napi_value async_resource, napi_value async_resource_name,
    size_t max_queue_size, size_t initial_thread_count, void *thread_finalize_data,
    napi_finalize thread_finalize_cb, void *context, napi_threadsafe_function_call_js call_js_cb,
    napi_threadsafe_function *result);
NAPI_EXTERN napi_status NAPI_CDECL napi_call_threadsafe_function(
    napi_threadsafe_function func, void *data, napi_threadsafe_function_call_mode is_blocking);
NAPI_EXTERN napi_status NAPI_CDECL napi_release_threadsafe_function(
    napi_threadsafe_function func, napi_threadsafe_function_release_mode mode);
NAPI_EXTERN napi_status NAPI_CDECL napi_unref_threadsafe_function(
    node_api_basic_env env, napi_threadsafe_function func);

#ifdef __cplusplus
}
#endif

#endif /* CODEXHOST_VENDORED_NODE_API_H_ */
