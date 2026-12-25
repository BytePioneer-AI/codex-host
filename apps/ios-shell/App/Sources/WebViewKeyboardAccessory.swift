import ObjectiveC
import UIKit
import WebKit

/// Removes WebKit's form assistant bar (previous / next / Done) from the software keyboard.
///
/// The bar is Safari chrome: the composer is the only field users type into, so the arrows
/// have nothing to step through, and native iOS apps never show it. WebKit exposes no public
/// switch, so the web view's content view is moved onto a runtime subclass whose
/// `inputAccessoryView` is `nil` (the same approach Cordova and Capacitor ship).
@MainActor
enum WebViewKeyboardAccessory {
    private static let subclassSuffix = "_CodexHostNoInputAccessory"

    static func hide(in webView: WKWebView) {
        guard let contentView = webView.scrollView.subviews.first(where: {
            NSStringFromClass(type(of: $0)).hasPrefix("WKContent")
        }) else {
            return
        }
        // Read the real isa: `type(of:)` reports the class KVO masks, and replacing a
        // KVO-installed isa would break the observer.
        guard let baseClass = object_getClass(contentView), baseClass === type(of: contentView) else {
            return
        }
        let baseName = NSStringFromClass(baseClass)
        guard !baseName.hasSuffix(subclassSuffix),
              let subclass = subclass(of: baseClass, named: baseName + subclassSuffix) else {
            return
        }
        object_setClass(contentView, subclass)
    }

    private static func subclass(of baseClass: AnyClass, named name: String) -> AnyClass? {
        if let existing = NSClassFromString(name) {
            return existing
        }
        let selector = #selector(getter: UIResponder.inputAccessoryView)
        guard let method = class_getInstanceMethod(baseClass, selector),
              let subclass = objc_allocateClassPair(baseClass, name, 0) else {
            return nil
        }
        let noAccessory: @convention(block) (AnyObject) -> UIView? = { _ in nil }
        class_addMethod(
            subclass,
            selector,
            imp_implementationWithBlock(noAccessory),
            method_getTypeEncoding(method)
        )
        objc_registerClassPair(subclass)
        return subclass
    }
}
