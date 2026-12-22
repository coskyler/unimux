#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>

static UIImpactFeedbackGenerator *refreshFeedback;

void unimuxLayoutWebView(void *nativeView) {
    WKWebView *web = (__bridge WKWebView *)nativeView;
    refreshFeedback = [UIImpactFeedbackGenerator feedbackGeneratorWithStyle:UIImpactFeedbackStyleLight forView:web];
    // The page already pads its controls with CSS safe-area insets.
    web.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
}

void unimuxRefreshFeedback(bool prepare) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (prepare) [refreshFeedback prepare];
        else [refreshFeedback impactOccurred];
    });
}

void unimuxOpenLink(const char *value) {
    NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:value]];
    if (!url) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
    });
}
