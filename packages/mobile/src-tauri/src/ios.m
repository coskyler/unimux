#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>

static UIImpactFeedbackGenerator *refreshFeedback;

@interface UnimuxKeyboardContainer : UIScrollView <UIScrollViewDelegate, UIGestureRecognizerDelegate>
@end

@implementation UnimuxKeyboardContainer
- (BOOL)gestureRecognizer:(UIGestureRecognizer *)gesture
        shouldRecognizeSimultaneouslyWithGestureRecognizer:(UIGestureRecognizer *)other {
    // A long transcript has its own WebKit scroll view. Let the same pan
    // continue into the keyboard without taking over selection or navigation.
    return gesture == self.panGestureRecognizer && [other.view isKindOfClass:UIScrollView.class] &&
        other == ((UIScrollView *)other.view).panGestureRecognizer && [other.view isDescendantOfView:self];
}

- (void)scrollViewDidScroll:(UIScrollView *)scroll {
    // WebKit can animate the page to reveal a focused field even with scrolling
    // disabled. The keyboard guide already keeps the entire web view visible.
    [scroll.layer removeAnimationForKey:@"bounds.origin"];
}
@end

void unimuxLayoutWebView(void *nativeView) {
    WKWebView *web = (__bridge WKWebView *)nativeView;
    refreshFeedback = [UIImpactFeedbackGenerator feedbackGeneratorWithStyle:UIImpactFeedbackStyleLight forView:web];
    // The page already pads its controls with CSS safe-area insets.
    web.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    web.scrollView.scrollEnabled = NO;

    // Let UIKit track the drag even on a short transcript. Pin the web view to
    // the host, so only the keyboard and the page's CSS scroll regions can move.
    UIView *host = web.superview;
    UnimuxKeyboardContainer *dismissal = [[UnimuxKeyboardContainer alloc] initWithFrame:host.bounds];
    web.scrollView.delegate = dismissal;
    dismissal.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    dismissal.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    dismissal.alwaysBounceVertical = YES;
    dismissal.showsVerticalScrollIndicator = NO;
    dismissal.delaysContentTouches = NO;
    dismissal.keyboardDismissMode = UIScrollViewKeyboardDismissModeInteractive;
    [host insertSubview:dismissal belowSubview:web];
    [dismissal addSubview:web];
    UIKeyboardLayoutGuide *keyboard = host.keyboardLayoutGuide;
    keyboard.keyboardDismissPadding = 96; // Include the single-line composer and its toolbar.
    keyboard.usesBottomSafeArea = NO;
    web.translatesAutoresizingMaskIntoConstraints = NO;
    [NSLayoutConstraint activateConstraints:@[
        [web.topAnchor constraintEqualToAnchor:host.topAnchor],
        [web.leadingAnchor constraintEqualToAnchor:host.leadingAnchor],
        [web.trailingAnchor constraintEqualToAnchor:host.trailingAnchor],
        [web.bottomAnchor constraintEqualToAnchor:keyboard.topAnchor],
    ]];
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
