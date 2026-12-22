#import <UIKit/UIKit.h>

void unimuxOpenLink(const char *value) {
    NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:value]];
    if (!url) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
    });
}
