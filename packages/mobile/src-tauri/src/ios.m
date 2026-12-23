#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>

static UIImpactFeedbackGenerator *refreshFeedback;

// The guide follows the finger even while WebKit's visual viewport stays fixed.
// Measure the covered area without changing the web view's backing surface.
@interface UnimuxKeyboardInset : UIView
@property(nonatomic, weak) WKWebView *web;
@end

@implementation UnimuxKeyboardInset {
    CGFloat _lastHeight;
}
- (void)layoutSubviews {
    [super layoutSubviews];
    CGFloat height = self.bounds.size.height;
    if (height == _lastHeight) return;
    _lastHeight = height;
    // During a drag UIKit supplies zero duration. On release the guide can jump
    // straight to zero while the keyboard is still sliding off screen.
    NSTimeInterval duration = height == 0 ? 0.32 : UIView.inheritedAnimationDuration;
    [self.web callAsyncJavaScript:
        @"const style = document.body.style;"
         "style.setProperty('--keyboard-height', height + 'px');"
         "style.setProperty('--keyboard-duration', duration + 's');"
        arguments:@{@"height": @(height), @"duration": @(duration)}
        inFrame:nil inContentWorld:WKContentWorld.defaultClientWorld completionHandler:nil];
}
@end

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
    // WebKit can still pan to reveal a focused field. Pin both the page offset
    // and its presentation, leaving nested transcript and editor scrolls alone.
    if (!CGPointEqualToPoint(scroll.contentOffset, CGPointZero)) {
        [UIView performWithoutAnimation:^{ scroll.contentOffset = CGPointZero; }];
    }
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
    UnimuxKeyboardInset *inset = [[UnimuxKeyboardInset alloc] init];
    inset.web = web;
    inset.userInteractionEnabled = NO;
    inset.translatesAutoresizingMaskIntoConstraints = NO;
    [host insertSubview:inset belowSubview:dismissal];
    web.translatesAutoresizingMaskIntoConstraints = NO;
    [NSLayoutConstraint activateConstraints:@[
        [web.topAnchor constraintEqualToAnchor:host.topAnchor],
        [web.leadingAnchor constraintEqualToAnchor:host.leadingAnchor],
        [web.trailingAnchor constraintEqualToAnchor:host.trailingAnchor],
        [web.bottomAnchor constraintEqualToAnchor:host.bottomAnchor],
        [inset.topAnchor constraintEqualToAnchor:keyboard.topAnchor],
        [inset.bottomAnchor constraintEqualToAnchor:host.bottomAnchor],
        [inset.leadingAnchor constraintEqualToAnchor:host.leadingAnchor],
        [inset.trailingAnchor constraintEqualToAnchor:host.trailingAnchor],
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
