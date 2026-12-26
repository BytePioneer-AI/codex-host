/*
 * Minimal self-contained subset of the Node-API (N-API) ABI types used by
 * codexhost_macos_bridge.c. Declarations mirror Node.js `js_native_api_types.h`
 * and `node_api_types.h` (MIT License, Copyright Node.js contributors) so the
 * bridge builds offline without a Node.js header install or node-gyp.
 *
 * Node-API is ABI-stable: these layouts and enum values are frozen by the
 * Node-API contract for NAPI_VERSION <= 8.
 */
#ifndef CODEXHOST_VENDORED_NODE_API_TYPES_H_
#define CODEXHOST_VENDORED_NODE_API_TYPES_H_

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifndef NAPI_CDECL
#define NAPI_CDECL
#endif

typedef struct napi_env__ *napi_env;
typedef napi_env node_api_basic_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_ref__ *napi_ref;
typedef struct napi_handle_scope__ *napi_handle_scope;
typedef struct napi_callback_info__ *napi_callback_info;
typedef struct napi_deferred__ *napi_deferred;
typedef struct napi_threadsafe_function__ *napi_threadsafe_function;

typedef enum {
  napi_undefined,
  napi_null,
  napi_boolean,
  napi_number,
  napi_string,
  napi_symbol,
  napi_object,
  napi_function,
  napi_external,
  napi_bigint,
} napi_valuetype;

typedef enum {
  napi_ok,
  napi_invalid_arg,
  napi_object_expected,
  napi_string_expected,
  napi_name_expected,
  napi_function_expected,
  napi_number_expected,
  napi_boolean_expected,
  napi_array_expected,
  napi_generic_failure,
  napi_pending_exception,
  napi_cancelled,
  napi_escape_called_twice,
  napi_handle_scope_mismatch,
  napi_callback_scope_mismatch,
  napi_queue_full,
  napi_closing,
  napi_bigint_expected,
  napi_date_expected,
  napi_arraybuffer_expected,
  napi_detachable_arraybuffer_expected,
  napi_would_deadlock,
  napi_no_external_buffers_allowed,
  napi_cannot_run_js,
} napi_status;

typedef enum {
  napi_tsfn_release,
  napi_tsfn_abort
} napi_threadsafe_function_release_mode;

typedef enum {
  napi_tsfn_nonblocking,
  napi_tsfn_blocking
} napi_threadsafe_function_call_mode;

typedef napi_value(NAPI_CDECL *napi_callback)(napi_env env, napi_callback_info info);
typedef void(NAPI_CDECL *napi_finalize)(napi_env env, void *finalize_data, void *finalize_hint);
typedef void(NAPI_CDECL *napi_cleanup_hook)(void *arg);
typedef void(NAPI_CDECL *napi_threadsafe_function_call_js)(
    napi_env env, napi_value js_callback, void *context, void *data);

#endif /* CODEXHOST_VENDORED_NODE_API_TYPES_H_ */
