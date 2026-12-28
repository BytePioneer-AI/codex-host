/*
 * CodexHost macOS native bridge for the Electron desktop shell.
 *
 * Pure C Node-API (NAPI_VERSION 8) wrapper around `macos_notifications.m`
 * (UNUserNotificationCenter permission / delivery / click delegate) and
 * `macos_occlusion.m` (NSWindowDidChangeOcclusionStateNotification).
 *
 * Threading:
 * - Notification completion handlers and click delegates fire on arbitrary GCD
 *   queues; every result is marshalled back to the JS thread through a
 *   `napi_threadsafe_function`.
 * - Window handle APIs touch AppKit and must be called on the main thread,
 *   which is where the Electron main process runs JavaScript on macOS.
 *
 * JS API:
 *   installNotificationDelegate(onClick: ({ sessionId?, roomId? }) => void): void
 *   getNotificationPermission(): Promise<"granted"|"denied"|"prompt"|"unsupported">
 *   requestNotificationPermission(): Promise<"granted"|"denied"|"prompt"|"unsupported">
 *   showNotification({ title, body, tag?, sessionId?, roomId?, silent? }): Promise<void>
 *   isWindowOccluded(handle: Buffer): boolean
 *   observeWindowOcclusion(handle: Buffer, onChange: (occluded: boolean) => void): () => void
 *   isLiveActivitySupported(): boolean
 *   areLiveActivitiesEnabled(): boolean
 *   syncLiveActivity({ hostId, hostName, phase, title, subtitle, runningCount, pendingCount, sessionId, roomId, updatedAt, runningStartedAt }): Promise<void>
 *   endAllLiveActivities(immediate?: boolean): Promise<void>
 */

#ifndef NAPI_VERSION
#define NAPI_VERSION 8
#endif

#include <node_api.h>

#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifndef NAPI_MODULE_EXPORT
#define NAPI_MODULE_EXPORT __attribute__((visibility("default")))
#endif

typedef void (*CHNotificationClickCallback)(const char *session_id, const char *room_id);
typedef void (*CHPermissionCallback)(void *ctx, int32_t permission);
typedef void (*CHRequestPermissionCallback)(void *ctx, int32_t permission, const char *error);
typedef void (*CHShowCallback)(void *ctx, const char *error);
typedef void (*CHWindowOcclusionCallback)(void *ctx, int occluded);
typedef void (*CHLiveActivityCallback)(void *ctx, const char *error);

extern void codexhost_macos_notifications_install(CHNotificationClickCallback on_click);
extern void codexhost_macos_notifications_get_permission(void *ctx, CHPermissionCallback callback);
extern void codexhost_macos_notifications_request_permission(
    void *ctx, CHRequestPermissionCallback callback);
extern void codexhost_macos_notifications_show(
    const char *title, const char *body, const char *tag, const char *session_id,
    const char *room_id, int silent, void *ctx, CHShowCallback callback);
extern void *codexhost_macos_begin_delivery_activity(void);
extern void codexhost_macos_end_delivery_activity(void *token);
extern void *codexhost_macos_window_from_native_handle(void *native_handle);
extern int codexhost_macos_window_is_occluded(void *ns_window);
extern void *codexhost_macos_observe_window_occlusion(
    void *ns_window, void *ctx, CHWindowOcclusionCallback callback);
extern void codexhost_macos_remove_occlusion_observer(void *observer);
extern int32_t codexhost_macos_live_activity_is_supported(void);
extern int32_t codexhost_macos_live_activity_are_enabled(void);
extern void codexhost_macos_live_activity_sync(
    const char *host_id, const char *host_name, const char *phase, const char *title,
    const char *subtitle, int32_t running_count, int32_t pending_count, const char *session_id,
    const char *room_id, int64_t updated_at, int64_t running_started_at, void *ctx,
    CHLiveActivityCallback callback);
extern void codexhost_macos_live_activity_end_all(int32_t immediate, void *ctx,
                                                  CHLiveActivityCallback callback);

/* Keep in sync with the CH_PERM_* enum in macos_notifications.m. */
static const char *permission_name(int32_t code) {
  switch (code) {
    case 0:
      return "granted";
    case 1:
      return "denied";
    case 2:
      return "prompt";
    default:
      return "unsupported";
  }
}

static char *dup_cstr(const char *value) {
  if (value == NULL) {
    return NULL;
  }
  size_t len = strlen(value);
  char *copy = (char *)malloc(len + 1);
  if (copy != NULL) {
    memcpy(copy, value, len + 1);
  }
  return copy;
}

static napi_value js_undefined(napi_env env) {
  napi_value value = NULL;
  napi_get_undefined(env, &value);
  return value;
}

static napi_value js_string(napi_env env, const char *value) {
  napi_value result = NULL;
  napi_create_string_utf8(env, value != NULL ? value : "", NAPI_AUTO_LENGTH, &result);
  return result;
}

static napi_value js_error(napi_env env, const char *message) {
  napi_value error = NULL;
  napi_create_error(env, NULL, js_string(env, message), &error);
  return error;
}

static int value_is(napi_env env, napi_value value, napi_valuetype expected) {
  napi_valuetype actual = napi_undefined;
  return value != NULL && napi_typeof(env, value, &actual) == napi_ok && actual == expected;
}

/* Returns a malloc'd UTF-8 copy of a JS string, or NULL for non-strings/empty strings. */
static char *read_js_string(napi_env env, napi_value value) {
  if (!value_is(env, value, napi_string)) {
    return NULL;
  }
  size_t len = 0;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &len) != napi_ok || len == 0) {
    return NULL;
  }
  char *buffer = (char *)malloc(len + 1);
  if (buffer == NULL) {
    return NULL;
  }
  if (napi_get_value_string_utf8(env, value, buffer, len + 1, &len) != napi_ok) {
    free(buffer);
    return NULL;
  }
  return buffer;
}

static char *read_string_property(napi_env env, napi_value object, const char *name) {
  napi_value value = NULL;
  if (napi_get_named_property(env, object, name, &value) != napi_ok) {
    return NULL;
  }
  return read_js_string(env, value);
}

static int read_bool_property(napi_env env, napi_value object, const char *name, int fallback) {
  napi_value value = NULL;
  if (napi_get_named_property(env, object, name, &value) != napi_ok ||
      !value_is(env, value, napi_boolean)) {
    return fallback;
  }
  bool result = false;
  if (napi_get_value_bool(env, value, &result) != napi_ok) {
    return fallback;
  }
  return result ? 1 : 0;
}

static int32_t read_int32_property(napi_env env, napi_value object, const char *name,
                                   int32_t fallback) {
  napi_value value = NULL;
  if (napi_get_named_property(env, object, name, &value) != napi_ok ||
      !value_is(env, value, napi_number)) {
    return fallback;
  }
  int32_t result = fallback;
  if (napi_get_value_int32(env, value, &result) != napi_ok) {
    return fallback;
  }
  return result;
}

static int64_t read_int64_property(napi_env env, napi_value object, const char *name,
                                   int64_t fallback) {
  napi_value value = NULL;
  if (napi_get_named_property(env, object, name, &value) != napi_ok ||
      !value_is(env, value, napi_number)) {
    return fallback;
  }
  int64_t result = fallback;
  if (napi_get_value_int64(env, value, &result) != napi_ok) {
    return fallback;
  }
  return result;
}

static size_t read_args(napi_env env, napi_callback_info info, napi_value *argv, size_t max,
                        void **data) {
  size_t argc = max;
  for (size_t i = 0; i < max; i++) {
    argv[i] = NULL;
  }
  if (napi_get_cb_info(env, info, &argc, argv, NULL, data) != napi_ok) {
    return 0;
  }
  return argc;
}

/* Reads a pointer-sized native handle (NSView* / NSWindow*) out of a Buffer. */
static int read_native_handle(napi_env env, napi_value value, void **out) {
  bool is_buffer = false;
  if (value == NULL || napi_is_buffer(env, value, &is_buffer) != napi_ok || !is_buffer) {
    napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Native window handle must be a Buffer");
    return 0;
  }
  void *data = NULL;
  size_t length = 0;
  if (napi_get_buffer_info(env, value, &data, &length) != napi_ok || length < sizeof(void *)) {
    napi_throw_type_error(env, "ERR_INVALID_ARG_VALUE",
                          "Native window handle Buffer is shorter than a pointer");
    return 0;
  }
  void *handle = NULL;
  memcpy(&handle, data, sizeof(void *));
  *out = handle;
  return 1;
}

/* ------------------------------------------------------------------------- */
/* Async notification operations (permission query/request, delivery).        */
/* ------------------------------------------------------------------------- */

typedef enum { OP_PERMISSION, OP_SHOW } op_kind;

typedef struct {
  op_kind kind;
  napi_deferred deferred;
  napi_threadsafe_function tsfn;
  int32_t permission;
  char *error;
  void *activity;
} async_op;

static void free_async_op(async_op *op) {
  if (op == NULL) {
    return;
  }
  if (op->activity != NULL) {
    codexhost_macos_end_delivery_activity(op->activity);
  }
  free(op->error);
  free(op);
}

/* Runs on the JS thread; `env` is NULL when the environment is tearing down. */
static void async_op_complete_js(napi_env env, napi_value js_callback, void *context, void *data) {
  (void)js_callback;
  (void)context;
  async_op *op = (async_op *)data;
  if (op == NULL) {
    return;
  }
  if (env != NULL) {
    if (op->kind == OP_PERMISSION) {
      if (op->error != NULL) {
        napi_reject_deferred(env, op->deferred, js_error(env, op->error));
      } else {
        napi_resolve_deferred(env, op->deferred, js_string(env, permission_name(op->permission)));
      }
    } else if (op->error != NULL) {
      napi_reject_deferred(env, op->deferred, js_error(env, op->error));
    } else {
      napi_resolve_deferred(env, op->deferred, js_undefined(env));
    }
  }
  free_async_op(op);
}

/* Native completion from any thread: queue the result back to JS exactly once. */
static void async_op_finish(async_op *op, int32_t permission, const char *error) {
  if (op == NULL) {
    return;
  }
  op->permission = permission;
  op->error = dup_cstr(error);
  napi_threadsafe_function tsfn = op->tsfn;
  if (napi_call_threadsafe_function(tsfn, op, napi_tsfn_blocking) != napi_ok) {
    free_async_op(op);
  }
  napi_release_threadsafe_function(tsfn, napi_tsfn_release);
}

static void on_native_permission(void *ctx, int32_t permission) {
  async_op_finish((async_op *)ctx, permission, NULL);
}

static void on_native_request_permission(void *ctx, int32_t permission, const char *error) {
  async_op_finish((async_op *)ctx, permission, error);
}

static void on_native_show(void *ctx, const char *error) {
  async_op_finish((async_op *)ctx, 0, error);
}

static async_op *create_async_op(napi_env env, op_kind kind, const char *name,
                                 napi_value *promise) {
  async_op *op = (async_op *)calloc(1, sizeof(async_op));
  if (op == NULL) {
    napi_throw_error(env, NULL, "Out of memory");
    return NULL;
  }
  op->kind = kind;
  if (napi_create_promise(env, &op->deferred, promise) != napi_ok) {
    free(op);
    napi_throw_error(env, NULL, "Could not create promise");
    return NULL;
  }
  if (napi_create_threadsafe_function(env, NULL, NULL, js_string(env, name), 0, 1, NULL, NULL,
                                      NULL, async_op_complete_js, &op->tsfn) != napi_ok) {
    napi_reject_deferred(env, op->deferred, js_error(env, "Could not create native callback"));
    free(op);
    return NULL;
  }
  return op;
}

static napi_value get_notification_permission(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value promise = NULL;
  async_op *op = create_async_op(env, OP_PERMISSION, "codexhost.getNotificationPermission",
                                 &promise);
  if (op != NULL) {
    codexhost_macos_notifications_get_permission(op, on_native_permission);
  }
  return promise;
}

static napi_value request_notification_permission(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value promise = NULL;
  async_op *op = create_async_op(env, OP_PERMISSION, "codexhost.requestNotificationPermission",
                                 &promise);
  if (op != NULL) {
    codexhost_macos_notifications_request_permission(op, on_native_request_permission);
  }
  return promise;
}

static napi_value show_notification(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  read_args(env, info, argv, 1, NULL);
  if (!value_is(env, argv[0], napi_object)) {
    napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Notification payload must be an object");
    return NULL;
  }
  char *title = read_string_property(env, argv[0], "title");
  char *body = read_string_property(env, argv[0], "body");
  char *tag = read_string_property(env, argv[0], "tag");
  char *session_id = read_string_property(env, argv[0], "sessionId");
  char *room_id = read_string_property(env, argv[0], "roomId");
  int silent = read_bool_property(env, argv[0], "silent", 0);

  napi_value promise = NULL;
  async_op *op = create_async_op(env, OP_SHOW, "codexhost.showNotification", &promise);
  if (op != NULL) {
    op->activity = codexhost_macos_begin_delivery_activity();
    /* The Objective-C side copies every string into NSString before returning. */
    codexhost_macos_notifications_show(title != NULL ? title : "", body != NULL ? body : "", tag,
                                       session_id, room_id, silent, op, on_native_show);
  }
  free(title);
  free(body);
  free(tag);
  free(session_id);
  free(room_id);
  return promise;
}

/* ------------------------------------------------------------------------- */
/* Notification click delegate.                                               */
/* ------------------------------------------------------------------------- */

typedef struct {
  char *session_id;
  char *room_id;
} click_event;

static pthread_mutex_t g_click_mutex = PTHREAD_MUTEX_INITIALIZER;
static napi_threadsafe_function g_click_tsfn = NULL;

static void free_click_event(click_event *event) {
  if (event == NULL) {
    return;
  }
  free(event->session_id);
  free(event->room_id);
  free(event);
}

static void click_call_js(napi_env env, napi_value js_callback, void *context, void *data) {
  (void)context;
  click_event *event = (click_event *)data;
  if (env != NULL && js_callback != NULL && event != NULL) {
    napi_value payload = NULL;
    if (napi_create_object(env, &payload) == napi_ok) {
      if (event->session_id != NULL) {
        napi_set_named_property(env, payload, "sessionId", js_string(env, event->session_id));
      }
      if (event->room_id != NULL) {
        napi_set_named_property(env, payload, "roomId", js_string(env, event->room_id));
      }
      napi_call_function(env, js_undefined(env), js_callback, 1, &payload, NULL);
    }
  }
  free_click_event(event);
}

/* Invoked by the UN/NSUserNotification delegate on an arbitrary thread. */
static void on_native_click(const char *session_id, const char *room_id) {
  pthread_mutex_lock(&g_click_mutex);
  if (g_click_tsfn != NULL) {
    click_event *event = (click_event *)calloc(1, sizeof(click_event));
    if (event != NULL) {
      event->session_id = dup_cstr(session_id);
      event->room_id = dup_cstr(room_id);
      if (napi_call_threadsafe_function(g_click_tsfn, event, napi_tsfn_nonblocking) != napi_ok) {
        free_click_event(event);
      }
    }
  }
  pthread_mutex_unlock(&g_click_mutex);
}

static void replace_click_tsfn(napi_threadsafe_function next) {
  pthread_mutex_lock(&g_click_mutex);
  napi_threadsafe_function previous = g_click_tsfn;
  g_click_tsfn = next;
  pthread_mutex_unlock(&g_click_mutex);
  if (previous != NULL) {
    napi_release_threadsafe_function(previous, napi_tsfn_release);
  }
}

static napi_value install_notification_delegate(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  read_args(env, info, argv, 1, NULL);
  if (!value_is(env, argv[0], napi_function)) {
    napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "onClick must be a function");
    return NULL;
  }
  napi_threadsafe_function tsfn = NULL;
  if (napi_create_threadsafe_function(env, argv[0], NULL,
                                      js_string(env, "codexhost.notificationClick"), 0, 1, NULL,
                                      NULL, NULL, click_call_js, &tsfn) != napi_ok) {
    napi_throw_error(env, NULL, "Could not create notification click callback");
    return NULL;
  }
  /* A registered click handler must never keep the event loop alive on its own. */
  napi_unref_threadsafe_function(env, tsfn);
  replace_click_tsfn(tsfn);
  codexhost_macos_notifications_install(on_native_click);
  return js_undefined(env);
}

/* ------------------------------------------------------------------------- */
/* Window occlusion.                                                          */
/* ------------------------------------------------------------------------- */

typedef struct occlusion_observer {
  napi_threadsafe_function tsfn;
  void *observer;
  int active;
  int owner_alive;
  struct occlusion_observer *next;
} occlusion_observer;

/* Main-thread only. */
static occlusion_observer *g_observers = NULL;

static void occlusion_call_js(napi_env env, napi_value js_callback, void *context, void *data) {
  (void)context;
  if (env == NULL || js_callback == NULL) {
    return;
  }
  napi_value occluded = NULL;
  napi_get_boolean(env, (intptr_t)data == 2, &occluded);
  napi_call_function(env, js_undefined(env), js_callback, 1, &occluded, NULL);
}

/* AppKit delivers occlusion notifications synchronously on the main thread. */
static void on_native_occlusion(void *ctx, int occluded) {
  occlusion_observer *entry = (occlusion_observer *)ctx;
  if (entry == NULL || !entry->active) {
    return;
  }
  napi_call_threadsafe_function(entry->tsfn, (void *)(intptr_t)(occluded ? 2 : 1),
                                napi_tsfn_nonblocking);
}

static void unlink_observer(occlusion_observer *entry) {
  occlusion_observer **cursor = &g_observers;
  while (*cursor != NULL) {
    if (*cursor == entry) {
      *cursor = entry->next;
      entry->next = NULL;
      return;
    }
    cursor = &(*cursor)->next;
  }
}

static void stop_observer(occlusion_observer *entry) {
  if (entry == NULL || !entry->active) {
    return;
  }
  entry->active = 0;
  unlink_observer(entry);
  if (entry->observer != NULL) {
    codexhost_macos_remove_occlusion_observer(entry->observer);
    entry->observer = NULL;
  }
  if (entry->tsfn != NULL) {
    napi_release_threadsafe_function(entry->tsfn, napi_tsfn_release);
    entry->tsfn = NULL;
  }
}

static napi_value dispose_occlusion_observer(napi_env env, napi_callback_info info) {
  void *data = NULL;
  napi_value argv[1];
  read_args(env, info, argv, 0, &data);
  stop_observer((occlusion_observer *)data);
  return js_undefined(env);
}

/* Dropping the disposer keeps observing; the entry is freed by dispose or env cleanup. */
static void finalize_occlusion_disposer(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  occlusion_observer *entry = (occlusion_observer *)data;
  if (entry == NULL) {
    return;
  }
  entry->owner_alive = 0;
  if (!entry->active) {
    free(entry);
  }
}

static napi_value is_window_occluded(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  read_args(env, info, argv, 1, NULL);
  void *handle = NULL;
  if (!read_native_handle(env, argv[0], &handle)) {
    return NULL;
  }
  napi_value result = NULL;
  int occluded = 0;
  if (handle != NULL) {
    void *window = codexhost_macos_window_from_native_handle(handle);
    occluded = window != NULL ? codexhost_macos_window_is_occluded(window) : 0;
  }
  napi_get_boolean(env, occluded != 0, &result);
  return result;
}

static napi_value observe_window_occlusion(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  read_args(env, info, argv, 2, NULL);
  void *handle = NULL;
  if (!read_native_handle(env, argv[0], &handle)) {
    return NULL;
  }
  if (!value_is(env, argv[1], napi_function)) {
    napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "onChange must be a function");
    return NULL;
  }
  void *window = handle != NULL ? codexhost_macos_window_from_native_handle(handle) : NULL;
  if (window == NULL) {
    napi_throw_error(env, NULL, "Native window handle is not attached to an NSWindow");
    return NULL;
  }

  occlusion_observer *entry = (occlusion_observer *)calloc(1, sizeof(occlusion_observer));
  if (entry == NULL) {
    napi_throw_error(env, NULL, "Out of memory");
    return NULL;
  }
  if (napi_create_threadsafe_function(env, argv[1], NULL,
                                      js_string(env, "codexhost.windowOcclusion"), 0, 1, NULL,
                                      NULL, NULL, occlusion_call_js, &entry->tsfn) != napi_ok) {
    free(entry);
    napi_throw_error(env, NULL, "Could not create occlusion callback");
    return NULL;
  }
  napi_unref_threadsafe_function(env, entry->tsfn);

  napi_value disposer = NULL;
  if (napi_create_function(env, "disposeWindowOcclusionObserver", NAPI_AUTO_LENGTH,
                           dispose_occlusion_observer, entry, &disposer) != napi_ok) {
    napi_release_threadsafe_function(entry->tsfn, napi_tsfn_release);
    free(entry);
    napi_throw_error(env, NULL, "Could not create occlusion disposer");
    return NULL;
  }

  entry->observer = codexhost_macos_observe_window_occlusion(window, entry, on_native_occlusion);
  if (entry->observer == NULL) {
    napi_release_threadsafe_function(entry->tsfn, napi_tsfn_release);
    free(entry);
    napi_throw_error(env, NULL, "Could not observe NSWindow occlusion");
    return NULL;
  }
  entry->active = 1;
  entry->owner_alive = 1;
  entry->next = g_observers;
  g_observers = entry;

  if (napi_add_finalizer(env, disposer, entry, finalize_occlusion_disposer, NULL, NULL) !=
      napi_ok) {
    entry->owner_alive = 0;
  }
  return disposer;
}

/* ------------------------------------------------------------------------- */
/* Live Activities (macOS 27.3+ ActivityKit).                                 */
/* ------------------------------------------------------------------------- */

static void on_native_live_activity(void *ctx, const char *error) {
  async_op_finish((async_op *)ctx, 0, error);
}

static napi_value is_live_activity_supported(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result = NULL;
  napi_get_boolean(env, codexhost_macos_live_activity_is_supported() != 0, &result);
  return result;
}

static napi_value are_live_activities_enabled(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result = NULL;
  napi_get_boolean(env, codexhost_macos_live_activity_are_enabled() != 0, &result);
  return result;
}

static napi_value sync_live_activity(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  read_args(env, info, argv, 1, NULL);
  if (!value_is(env, argv[0], napi_object)) {
    napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Live Activity payload must be an object");
    return NULL;
  }

  char *host_id = read_string_property(env, argv[0], "hostId");
  char *host_name = read_string_property(env, argv[0], "hostName");
  char *phase = read_string_property(env, argv[0], "phase");
  char *title = read_string_property(env, argv[0], "title");
  char *subtitle = read_string_property(env, argv[0], "subtitle");
  int32_t running_count = read_int32_property(env, argv[0], "runningCount", 0);
  int32_t pending_count = read_int32_property(env, argv[0], "pendingCount", 0);
  char *session_id = read_string_property(env, argv[0], "sessionId");
  char *room_id = read_string_property(env, argv[0], "roomId");
  int64_t updated_at = read_int64_property(env, argv[0], "updatedAt", 0);
  int64_t running_started_at = read_int64_property(env, argv[0], "runningStartedAt", 0);

  napi_value promise = NULL;
  async_op *op = create_async_op(env, OP_SHOW, "codexhost.syncLiveActivity", &promise);
  if (op != NULL) {
    codexhost_macos_live_activity_sync(
        host_id != NULL ? host_id : "", host_name != NULL ? host_name : "",
        phase != NULL ? phase : "idle", title != NULL ? title : "",
        subtitle != NULL ? subtitle : "", running_count, pending_count,
        session_id != NULL ? session_id : "", room_id != NULL ? room_id : "", updated_at,
        running_started_at, op, on_native_live_activity);
  }
  free(host_id);
  free(host_name);
  free(phase);
  free(title);
  free(subtitle);
  free(session_id);
  free(room_id);
  return promise;
}

static napi_value end_all_live_activities(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  size_t argc = read_args(env, info, argv, 1, NULL);
  int32_t immediate = 1;
  if (argc >= 1 && value_is(env, argv[0], napi_boolean)) {
    bool value = true;
    if (napi_get_value_bool(env, argv[0], &value) == napi_ok) {
      immediate = value ? 1 : 0;
    }
  }
  napi_value promise = NULL;
  async_op *op = create_async_op(env, OP_SHOW, "codexhost.endAllLiveActivities", &promise);
  if (op != NULL) {
    codexhost_macos_live_activity_end_all(immediate, op, on_native_live_activity);
  }
  return promise;
}

/* ------------------------------------------------------------------------- */
/* Module lifecycle.                                                          */
/* ------------------------------------------------------------------------- */

static void cleanup_env(void *arg) {
  (void)arg;
  replace_click_tsfn(NULL);
  while (g_observers != NULL) {
    occlusion_observer *entry = g_observers;
    stop_observer(entry);
    if (!entry->owner_alive) {
      free(entry);
    }
  }
}

static int export_function(napi_env env, napi_value exports, const char *name, napi_callback cb) {
  napi_value fn = NULL;
  return napi_create_function(env, name, NAPI_AUTO_LENGTH, cb, NULL, &fn) == napi_ok &&
         napi_set_named_property(env, exports, name, fn) == napi_ok;
}

NAPI_MODULE_EXPORT int32_t node_api_module_get_api_version_v1(void) { return NAPI_VERSION; }

NAPI_MODULE_EXPORT napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  if (!export_function(env, exports, "installNotificationDelegate", install_notification_delegate) ||
      !export_function(env, exports, "getNotificationPermission", get_notification_permission) ||
      !export_function(env, exports, "requestNotificationPermission",
                       request_notification_permission) ||
      !export_function(env, exports, "showNotification", show_notification) ||
      !export_function(env, exports, "isWindowOccluded", is_window_occluded) ||
      !export_function(env, exports, "observeWindowOcclusion", observe_window_occlusion) ||
      !export_function(env, exports, "isLiveActivitySupported", is_live_activity_supported) ||
      !export_function(env, exports, "areLiveActivitiesEnabled", are_live_activities_enabled) ||
      !export_function(env, exports, "syncLiveActivity", sync_live_activity) ||
      !export_function(env, exports, "endAllLiveActivities", end_all_live_activities)) {
    napi_throw_error(env, NULL, "Could not initialize codexhost_macos_bridge");
    return NULL;
  }
  napi_add_env_cleanup_hook(env, cleanup_env, NULL);
  return exports;
}
