// Native macOS NSWindow occlusion detection via NSWindowDidChangeOcclusionStateNotification.
// Allows the desktop shell to detect when the window is completely covered by other windows
// or moved to an inactive Space, without misclassifying unfocused secondary-display windows.

#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>

typedef void (*CHWindowOcclusionCallback)(void *ctx, int occluded);

static int isWindowOccluded(NSWindow *window) {
    if (window == nil) {
        return 0;
    }
    return ((window.occlusionState & NSWindowOcclusionStateVisible) == 0) ? 1 : 0;
}

// Electron's `BrowserWindow.getNativeWindowHandle()` returns the content `NSView*`;
// resolve its hosting `NSWindow*`. An `NSWindow*` handle is accepted as-is.
void *codexhost_macos_window_from_native_handle(void *native_handle_ptr) {
    if (native_handle_ptr == NULL) {
        return NULL;
    }
    id object = (__bridge id)native_handle_ptr;
    if ([object isKindOfClass:[NSView class]]) {
        return (__bridge void *)[(NSView *)object window];
    }
    if ([object isKindOfClass:[NSWindow class]]) {
        return native_handle_ptr;
    }
    return NULL;
}

int codexhost_macos_window_is_occluded(void *ns_window_ptr) {
    if (ns_window_ptr == NULL) {
        return 0;
    }
    NSWindow *window = (__bridge NSWindow *)ns_window_ptr;
    return isWindowOccluded(window);
}

void *codexhost_macos_observe_window_occlusion(
    void *ns_window_ptr,
    void *ctx,
    CHWindowOcclusionCallback callback
) {
    if (ns_window_ptr == NULL || callback == NULL) {
        return NULL;
    }
    NSWindow *window = (__bridge NSWindow *)ns_window_ptr;
    __weak NSWindow *weakWindow = window;
    // Use queue:nil so AppKit delivers NSWindowDidChangeOcclusionStateNotification
    // synchronously on the main thread; removeObserver: then guarantees no queued
    // block can outlive the bridge `ctx` allocation during window teardown.
    id<NSObject> observer = [[NSNotificationCenter defaultCenter]
        addObserverForName:NSWindowDidChangeOcclusionStateNotification
                    object:window
                     queue:nil
                usingBlock:^(__unused NSNotification *note) {
                    if (![NSThread isMainThread]) {
                        return;
                    }
                    NSWindow *strongWindow = weakWindow;
                    if (strongWindow == nil) {
                        return;
                    }
                    callback(ctx, isWindowOccluded(strongWindow));
                }];
    return (void *)CFBridgingRetain(observer);
}

void codexhost_macos_remove_occlusion_observer(void *observer_ptr) {
    if (observer_ptr == NULL) {
        return;
    }
    id<NSObject> observer = CFBridgingRelease(observer_ptr);
    [[NSNotificationCenter defaultCenter] removeObserver:observer];
}
