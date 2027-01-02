/*
 * Fallback stub compiled when the host macOS SDK predates macOS 27.3 native
 * ActivityKit support. Keeps the Node-API bridge symbol surface identical on
 * older SDKs while degrading Live Activities safely to unsupported.
 */

#include <stddef.h>
#include <stdint.h>

typedef void (*CHLiveActivityCallback)(void *ctx, const char *error);

int32_t codexhost_macos_live_activity_is_supported(void) { return 0; }

int32_t codexhost_macos_live_activity_are_enabled(void) { return 0; }

void codexhost_macos_live_activity_sync(
    const char *host_id, const char *host_name, const char *phase, const char *title,
    const char *subtitle, int32_t running_count, int32_t pending_count, const char *session_id,
    const char *room_id, int64_t updated_at, int64_t running_started_at, void *ctx,
    CHLiveActivityCallback callback) {
  (void)host_id;
  (void)host_name;
  (void)phase;
  (void)title;
  (void)subtitle;
  (void)running_count;
  (void)pending_count;
  (void)session_id;
  (void)room_id;
  (void)updated_at;
  (void)running_started_at;
  if (callback != NULL) {
    callback(ctx, NULL);
  }
}

void codexhost_macos_live_activity_end_all(int32_t immediate, void *ctx,
                                           CHLiveActivityCallback callback) {
  (void)immediate;
  if (callback != NULL) {
    callback(ctx, NULL);
  }
}
