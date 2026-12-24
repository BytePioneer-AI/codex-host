// Native macOS WKWebView provisional navigation failure observer.
// Wraps Wry's WKNavigationDelegate with a lightweight forwarding proxy so the
// desktop shell receives `webView:didFailProvisionalNavigation:withError:`
// (which Wry does not expose) without altering any existing delegate behavior.

#import <Foundation/Foundation.h>
#import <WebKit/WebKit.h>

typedef void (*CHNavigationFailureCallback)(
    void *ctx,
    const char *failing_url,
    const char *reason
);
typedef void (*CHNavigationFailureDropCtx)(void *ctx);

@interface CHNavigationDelegateProxy : NSObject <WKNavigationDelegate>
@property(nonatomic, weak) id<WKNavigationDelegate> upstream;
@property(nonatomic, weak) WKWebView *webView;
@property(nonatomic) void *ctx;
@property(nonatomic) CHNavigationFailureCallback onFailure;
@property(nonatomic) CHNavigationFailureDropCtx dropCtx;
@end

static void teardownProxyOnMainThread(CHNavigationDelegateProxy *proxy) {
    proxy.onFailure = NULL;
    void *ctx = proxy.ctx;
    CHNavigationFailureDropCtx dropCtx = proxy.dropCtx;
    proxy.ctx = NULL;
    proxy.dropCtx = NULL;
    WKWebView *view = proxy.webView;
    id<WKNavigationDelegate> upstream = proxy.upstream;
    if (view != nil && view.navigationDelegate == proxy) {
        view.navigationDelegate = upstream;
    }
    proxy.webView = nil;
    proxy.upstream = nil;
    if (ctx != NULL && dropCtx != NULL) {
        dropCtx(ctx);
    }
}

@implementation CHNavigationDelegateProxy

- (void)dealloc {
    if (_ctx != NULL && _dropCtx != NULL) {
        _dropCtx(_ctx);
        _ctx = NULL;
        _dropCtx = NULL;
    }
}

- (BOOL)respondsToSelector:(SEL)aSelector {
    if (aSelector == @selector(webView:didFailProvisionalNavigation:withError:)) {
        return YES;
    }
    id<WKNavigationDelegate> upstream = self.upstream;
    return upstream ? [upstream respondsToSelector:aSelector] : [super respondsToSelector:aSelector];
}

- (id)forwardingTargetForSelector:(SEL)aSelector {
    if (aSelector == @selector(webView:didFailProvisionalNavigation:withError:)) {
        return self;
    }
    return self.upstream;
}

- (void)webView:(WKWebView *)webView
    didFailProvisionalNavigation:(WKNavigation *)navigation
                       withError:(NSError *)error {
    id<WKNavigationDelegate> upstream = self.upstream;
    if (upstream && [upstream respondsToSelector:_cmd]) {
        [upstream webView:webView didFailProvisionalNavigation:navigation withError:error];
    }
    if (![NSThread isMainThread] || self.ctx == NULL || self.onFailure == NULL || error == nil) {
        return;
    }
    if ([error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) {
        return;
    }
    NSURL *failingURL = error.userInfo[NSURLErrorFailingURLErrorKey];
    NSString *failingURLStr = nil;
    if ([failingURL isKindOfClass:[NSURL class]]) {
        failingURLStr = failingURL.absoluteString;
    }
    NSString *reason = error.localizedDescription.length > 0
        ? error.localizedDescription
        : @"Navigation failed";
    self.onFailure(
        self.ctx,
        failingURLStr.length > 0 ? failingURLStr.UTF8String : NULL,
        reason.UTF8String
    );
}

@end

void *codexhost_macos_observe_navigation_failure(
    void *wkview_ptr,
    void *ctx,
    CHNavigationFailureCallback callback,
    CHNavigationFailureDropCtx drop_ctx
) {
    if (wkview_ptr == NULL || callback == NULL || drop_ctx == NULL || ![NSThread isMainThread]) {
        return NULL;
    }
    WKWebView *view = (__bridge WKWebView *)wkview_ptr;
    id<WKNavigationDelegate> upstream = view.navigationDelegate;
    if (upstream == nil || [upstream isKindOfClass:[CHNavigationDelegateProxy class]]) {
        return NULL;
    }
    CHNavigationDelegateProxy *proxy = [CHNavigationDelegateProxy new];
    proxy.upstream = upstream;
    proxy.webView = view;
    proxy.ctx = ctx;
    proxy.onFailure = callback;
    proxy.dropCtx = drop_ctx;
    view.navigationDelegate = proxy;
    return (void *)CFBridgingRetain(proxy);
}

void codexhost_macos_remove_navigation_failure_observer(void *observer_ptr) {
    if (observer_ptr == NULL) {
        return;
    }
    CHNavigationDelegateProxy *proxy = CFBridgingRelease(observer_ptr);
    if ([NSThread isMainThread]) {
        teardownProxyOnMainThread(proxy);
    } else {
        dispatch_async(dispatch_get_main_queue(), ^{
            teardownProxyOnMainThread(proxy);
        });
    }
}
