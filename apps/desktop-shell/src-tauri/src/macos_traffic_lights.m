// Native macOS NSWindow traffic light positioning for Overlay titlebars.
// Under Tauri's `unstable` multi-webview mode, WebviewWindowBuilder::traffic_light_position
// is skipped because the main WKWebView attaches as a child view.

#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <math.h>

static void applyTrafficLights(NSWindow *window, CGFloat x, CGFloat centerY, BOOL *applying) {
    if (window == nil || *applying || ![NSThread isMainThread] ||
        (window.styleMask & NSWindowStyleMaskFullScreen) != 0) {
        return;
    }
    NSButton *close = [window standardWindowButton:NSWindowCloseButton];
    NSButton *mini = [window standardWindowButton:NSWindowMiniaturizeButton];
    NSButton *zoom = [window standardWindowButton:NSWindowZoomButton];
    NSView *titlebar = close.superview;
    NSView *container = titlebar.superview;
    if (close == nil || mini == nil || titlebar == nil || container == nil) {
        return;
    }

    NSRect closeFrame = close.frame;
    CGFloat spacing = mini.frame.origin.x - closeFrame.origin.x;
    if (spacing <= 0.0) {
        spacing = 20.0;
    }
    CGFloat height = fmax(centerY * 2.0, closeFrame.size.height + 12.0);
    CGFloat containerY = window.frame.size.height - height;
    CGFloat closeX = round(x);
    CGFloat closeY = round((height - closeFrame.size.height) * 0.5);
    CGFloat miniX = round(x + spacing);
    CGFloat miniY = round((height - mini.frame.size.height) * 0.5);
    BOOL zoomMatches = (zoom == nil) ||
        (fabs(zoom.frame.origin.x - round(x + 2.0 * spacing)) < 0.5 &&
         fabs(zoom.frame.origin.y - round((height - zoom.frame.size.height) * 0.5)) < 0.5);
    if (fabs(container.frame.size.height - height) < 0.5 &&
        fabs(container.frame.origin.y - containerY) < 0.5 &&
        fabs(titlebar.frame.size.height - height) < 0.5 &&
        fabs(titlebar.frame.origin.y) < 0.5 &&
        fabs(closeFrame.origin.x - closeX) < 0.5 &&
        fabs(closeFrame.origin.y - closeY) < 0.5 &&
        fabs(mini.frame.origin.x - miniX) < 0.5 &&
        fabs(mini.frame.origin.y - miniY) < 0.5 &&
        zoomMatches) {
        return;
    }

    *applying = YES;
    NSRect containerFrame = container.frame;
    containerFrame.size.height = height;
    containerFrame.origin.y = containerY;
    container.frame = containerFrame;

    NSRect titlebarFrame = titlebar.frame;
    titlebarFrame.origin.y = 0.0;
    titlebarFrame.size.height = height;
    titlebar.frame = titlebarFrame;

    NSArray<NSButton *> *buttons = zoom != nil ? @[close, mini, zoom] : @[close, mini];
    for (NSUInteger i = 0; i < buttons.count; i++) {
        NSRect frame = buttons[i].frame;
        frame.origin.x = round(x + (CGFloat)i * spacing);
        frame.origin.y = round((height - frame.size.height) * 0.5);
        [buttons[i] setFrameOrigin:frame.origin];
    }
    *applying = NO;
}

void *codexhost_macos_install_traffic_lights(void *ns_window_ptr, double x, double center_y) {
    if (ns_window_ptr == NULL) {
        return NULL;
    }
    NSWindow *window = (__bridge NSWindow *)ns_window_ptr;
    NSButton *close = [window standardWindowButton:NSWindowCloseButton];
    NSView *titlebar = close.superview;
    NSView *container = titlebar.superview;

    __weak NSWindow *weakWindow = window;
    __block BOOL applying = NO;
    void (^reapply)(void) = ^{
        if (applying) {
            return;
        }
        applyTrafficLights(weakWindow, (CGFloat)x, (CGFloat)center_y, &applying);
        dispatch_async(dispatch_get_main_queue(), ^{
            applyTrafficLights(weakWindow, (CGFloat)x, (CGFloat)center_y, &applying);
        });
    };
    reapply();

    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    NSMutableArray<id<NSObject>> *observers = [NSMutableArray arrayWithCapacity:7];
    for (NSNotificationName name in @[
        NSWindowDidResizeNotification,
        NSWindowDidExitFullScreenNotification,
        NSWindowDidDeminiaturizeNotification,
        NSWindowDidChangeBackingPropertiesNotification,
    ]) {
        [observers addObject:[center addObserverForName:name
                                                 object:window
                                                  queue:nil
                                             usingBlock:^(__unused NSNotification *note) {
            reapply();
        }]];
    }
    NSView *observedViews[] = { close, titlebar, container };
    for (size_t i = 0; i < sizeof(observedViews) / sizeof(observedViews[0]); i++) {
        NSView *view = observedViews[i];
        if (view == nil) {
            continue;
        }
        view.postsFrameChangedNotifications = YES;
        [observers addObject:[center addObserverForName:NSViewFrameDidChangeNotification
                                                 object:view
                                                  queue:nil
                                             usingBlock:^(__unused NSNotification *note) {
            reapply();
        }]];
    }
    return (void *)CFBridgingRetain([observers copy]);
}

void codexhost_macos_remove_traffic_lights(void *guard_ptr) {
    if (guard_ptr == NULL) {
        return;
    }
    NSArray<id<NSObject>> *observers = CFBridgingRelease(guard_ptr);
    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    for (id<NSObject> observer in observers) {
        [center removeObserver:observer];
    }
}
