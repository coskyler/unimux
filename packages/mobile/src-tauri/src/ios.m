#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>

void unimuxLayoutWebView(void *nativeView) {
    WKWebView *web = (__bridge WKWebView *)nativeView;
    // The page already pads its controls with CSS safe-area insets.
    web.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
}

void unimuxOpenLink(const char *value) {
    NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:value]];
    if (!url) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
    });
}
