#import <Foundation/Foundation.h>
#import <Security/Security.h>

static NSDictionary *item(void) {
    return @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
             (__bridge id)kSecAttrService: NSBundle.mainBundle.bundleIdentifier,
             (__bridge id)kSecAttrAccount: @"tailnet"};
}

int profileKey(int create, void *buffer) {
    @autoreleasepool {
        NSMutableDictionary *query = [NSMutableDictionary dictionaryWithDictionary:item()];
        query[(__bridge id)kSecReturnData] = @YES;
        CFTypeRef result = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        if (status == errSecItemNotFound && create) {
            [query removeObjectForKey:(__bridge id)kSecReturnData];
            query[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly;
            query[(__bridge id)kSecValueData] = [NSData dataWithBytes:buffer length:32];
            return SecItemAdd((__bridge CFDictionaryRef)query, NULL);
        }
        if (status != errSecSuccess) return status;
        NSData *data = (__bridge NSData *)result;
        if (data.length == 32) [data getBytes:buffer length:32];
        else status = errSecDecode;
        CFRelease(result);
        return status;
    }
}

int removeProfileKey(void) {
    @autoreleasepool {
        OSStatus status = SecItemDelete((__bridge CFDictionaryRef)item());
        return status == errSecItemNotFound ? errSecSuccess : status;
    }
}
