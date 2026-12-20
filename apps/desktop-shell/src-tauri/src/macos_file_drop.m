// AppKit may grant the shell access to a dropped file in another app's container
// without allowing WebKit's network process to read that same file. The same
// hook tells the page the absolute paths of dropped folders, which WebKit hides.
#import <AppKit/AppKit.h>
#import <ImageIO/ImageIO.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

typedef BOOL (*DropHandler)(id, SEL, id<NSDraggingInfo>);
typedef void (*DragLifecycleHandler)(id, SEL, id<NSDraggingInfo>);

static const NSUInteger maxImageBytes = 50 * 1024 * 1024;
static const uint64_t maxImagePixels = 64000000;

@class CHDropSnapshot;

@interface CHDropState : NSObject
@property(nonatomic, strong) NSURL *stage;
@property(nonatomic, strong) NSMutableArray<NSPasteboard *> *boards;
@property(nonatomic, strong) CHDropSnapshot *pendingDrop;
@property(nonatomic) NSUInteger dropGeneration;
@property(nonatomic, copy) NSString *homeOrigin;
@end

@implementation CHDropState
- (void)dealloc {
    for (NSPasteboard *board in _boards) [board releaseGlobally];
}
@end

// Keep AppKit's location, operation mask and drag identity. Only the file
// representations change. WebKit may read the named pasteboard asynchronously.
@interface CHDropInfo : NSProxy {
    id<NSDraggingInfo> _sender;
    NSPasteboard *_board;
}
- (instancetype)initWithSender:(id<NSDraggingInfo>)sender board:(NSPasteboard *)board;
@end

@implementation CHDropInfo
- (instancetype)initWithSender:(id<NSDraggingInfo>)sender board:(NSPasteboard *)board {
    _sender = sender;
    _board = board;
    return self;
}
- (NSPasteboard *)draggingPasteboard { return _board; }
- (NSMethodSignature *)methodSignatureForSelector:(SEL)sel {
    return [(NSObject *)_sender methodSignatureForSelector:sel];
}
- (void)forwardInvocation:(NSInvocation *)invocation {
    [invocation invokeWithTarget:_sender];
}
@end

// AppKit's NSDraggingInfo is only valid for the drop callback. WebKit needs
// these values again when we deliver a file that materialized after the callback.
@interface CHDropSnapshot : NSObject
@property(nonatomic, weak) NSWindow *draggingDestinationWindow;
@property(nonatomic, strong) NSPasteboard *draggingPasteboard;
@property(nonatomic) NSPoint draggingLocation;
@property(nonatomic) NSDragOperation draggingSourceOperationMask;
@property(nonatomic) NSInteger draggingSequenceNumber;
@property(nonatomic) NSInteger numberOfValidItemsForDrop;
@property(nonatomic) NSInteger pasteboardChangeCount;
@property(nonatomic) BOOL concludeRequested;
- (instancetype)initWithSender:(id<NSDraggingInfo>)sender;
@end

@implementation CHDropSnapshot
- (instancetype)initWithSender:(id<NSDraggingInfo>)sender {
    self = [super init];
    if (self) {
        _draggingDestinationWindow = sender.draggingDestinationWindow;
        _pasteboardChangeCount = sender.draggingPasteboard.changeCount;
        _draggingLocation = sender.draggingLocation;
        _draggingSourceOperationMask = sender.draggingSourceOperationMask;
        _draggingSequenceNumber = sender.draggingSequenceNumber;
        _numberOfValidItemsForDrop = sender.numberOfValidItemsForDrop;
    }
    return self;
}
- (id)draggingSource { return nil; }
@end

typedef NS_ENUM(NSUInteger, CHDropFailureAction) {
    CHUseOriginal,
    CHRetrySource,
    CHUsePasteboardImage,
    CHRejectPath,
};

typedef struct {
    const char *operation;
    int error;
    CHDropFailureAction action;
} CHDropFailure;

@interface CHDropFile : NSObject
@property(nonatomic, strong) NSURL *source;
@property(nonatomic, copy) NSString *protectedRoot;
@property(nonatomic, strong) NSURL *staged;
@property(nonatomic, copy) NSURL *(^pendingCopy)(CHDropFailure *failure);
@property(nonatomic, strong) NSData *imageData;
@property(nonatomic) BOOL imageIsTIFF;
@end

@implementation CHDropFile
@end

static char stateKey;
static DropHandler originalDrop;
static NSDragOperation (*originalDragEntered)(id, SEL, id<NSDraggingInfo>);
static DragLifecycleHandler originalDragExited;
static DragLifecycleHandler originalConclude;
static Class hookedClass;

static NSString *protectedRoot(NSString *path) {
    for (NSString *root in @[@"Library/Containers", @"Library/Group Containers", @"Library/Messages/Attachments"]) {
        NSString *prefix = [NSHomeDirectory() stringByAppendingPathComponent:root];
        if (![path hasPrefix:[prefix stringByAppendingString:@"/"]]) continue;
        if ([root isEqualToString:@"Library/Messages/Attachments"]) return root;
        NSArray<NSString *> *components = path.pathComponents;
        NSUInteger depth = prefix.pathComponents.count;
        if (components.count > depth + 1) return [root stringByAppendingPathComponent:components[depth]];
        return root;
    }
    return nil;
}

static int openProtectedFile(NSURL *url, NSString *root) {
    int flags = O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW_ANY;
    int fd = open(url.fileSystemRepresentation, flags);
    if (fd >= 0 || errno != ELOOP) return fd;

    // Resolve only ancestors, and open the result with O_NOFOLLOW_ANY again.
    // A parent alias is safe within the same protected directory. The second open
    // still refuses a final symlink or a symlink swapped in after realpath.
    char homePath[PATH_MAX];
    char parentPath[PATH_MAX];
    if (!realpath(NSHomeDirectory().fileSystemRepresentation, homePath) ||
        !realpath(url.URLByDeletingLastPathComponent.fileSystemRepresentation, parentPath)) return -1;
    NSString *parent = [NSFileManager.defaultManager stringWithFileSystemRepresentation:parentPath
        length:strlen(parentPath)];
    NSString *home = [NSFileManager.defaultManager stringWithFileSystemRepresentation:homePath
        length:strlen(homePath)];
    NSString *boundary = [home stringByAppendingPathComponent:root];
    if (![parent isEqualToString:boundary] && ![parent hasPrefix:[boundary stringByAppendingString:@"/"]]) {
        errno = ELOOP;
        return -1;
    }
    NSString *resolved = [parent stringByAppendingPathComponent:url.lastPathComponent];
    return open(resolved.fileSystemRepresentation, flags);
}

static int writeAll(int fd, const uint8_t *bytes, size_t length) {
    while (length) {
        ssize_t written = write(fd, bytes, length);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) return written < 0 ? errno : EIO;
        bytes += written;
        length -= (size_t)written;
    }
    return 0;
}

static int copyOpenedFile(int source, NSURL *destination, off_t size) {
    int fd = open(destination.fileSystemRepresentation, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0) return errno;
    uint8_t buffer[64 * 1024];
    off_t copied = 0;
    int error = 0;
    while (copied < size) {
        size_t length = (size_t)MIN(size - copied, (off_t)sizeof(buffer));
        ssize_t count = pread(source, buffer, length, copied);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) {
            error = count < 0 ? errno : EAGAIN;
            break;
        }
        error = writeAll(fd, buffer, (size_t)count);
        if (error) break;
        copied += count;
    }
    if (close(fd) < 0 && !error) error = errno;
    return error;
}

static NSURL *privateDirectory(NSURL *parent) {
    NSURL *dir = [parent URLByAppendingPathComponent:NSUUID.UUID.UUIDString isDirectory:YES];
    return mkdir(dir.fileSystemRepresentation, 0700) == 0 ? dir : nil;
}

static CHDropFailureAction actionForSourceError(int error) {
    switch (error) {
        case ENOENT: case EINTR: case ESTALE: case EAGAIN: return CHRetrySource;
        case EACCES: case EPERM: return CHUsePasteboardImage;
        case ELOOP: return CHRejectPath;
        default: return CHUseOriginal;
    }
}

static NSURL *finishSnapshot(int source, const struct stat *before, NSURL *dest, int error, CHDropFailure *failure) {
    struct stat after;
    if (!error && fstat(source, &after) < 0) error = errno;
    if (!error && (after.st_size != before->st_size ||
        after.st_mtimespec.tv_sec != before->st_mtimespec.tv_sec ||
        after.st_mtimespec.tv_nsec != before->st_mtimespec.tv_nsec)) error = EAGAIN;
    if (!error && chmod(dest.fileSystemRepresentation, 0400) < 0) error = errno;
    if (!error) return dest;
    *failure = (CHDropFailure){"snapshot source", error, actionForSourceError(error)};
    [NSFileManager.defaultManager removeItemAtURL:dest.URLByDeletingLastPathComponent error:nil];
    return nil;
}

static NSURL *stageFile(CHDropFile *file, NSURL *batch, BOOL allowEmpty, CHDropFailure *failure) {
    NSURL *url = file.source;
    NSArray<NSString *> *components = url.path.pathComponents;
    if ([components containsObject:@".."] || [components containsObject:@"."]) {
        *failure = (CHDropFailure){"validate source path", EINVAL, CHRejectPath};
        return nil;
    }
    int fd = openProtectedFile(url, file.protectedRoot);
    NSURL *staged = nil;
    if (fd < 0) {
        int error = errno;
        *failure = (CHDropFailure){"open source", error, actionForSourceError(error)};
    } else {
        struct stat before;
        if (fstat(fd, &before) < 0) {
            *failure = (CHDropFailure){"stat source", errno, CHUseOriginal};
        } else if (!S_ISREG(before.st_mode)) {
            *failure = (CHDropFailure){"validate file type", EINVAL, CHUseOriginal};
        } else if (!before.st_size && !allowEmpty) {
            *failure = (CHDropFailure){"wait for source bytes", EAGAIN, CHRetrySource};
        } else {
            NSURL *dir = privateDirectory(batch);
            if (dir) {
                NSURL *dest = [dir URLByAppendingPathComponent:url.lastPathComponent isDirectory:NO];
                // Prefer an APFS clone before deferring the byte copy.
                if (fclonefileat(fd, AT_FDCWD, dest.fileSystemRepresentation, CLONE_NOOWNERCOPY) == 0) {
                    staged = finishSnapshot(fd, &before, dest, 0, failure);
                } else {
                    // Keep the opened file across the AppKit callback so a
                    // background copy still works if the source withdraws its URL.
                    NSFileHandle *source = [[NSFileHandle alloc] initWithFileDescriptor:fd closeOnDealloc:YES];
                    file.pendingCopy = ^NSURL *(CHDropFailure *copyFailure) {
                        int sourceFD = source.fileDescriptor;
                        int error = copyOpenedFile(sourceFD, dest, before.st_size);
                        return finishSnapshot(sourceFD, &before, dest, error, copyFailure);
                    };
                    return nil;
                }
            } else {
                *failure = (CHDropFailure){"create file directory", errno, CHUseOriginal};
            }
        }
        close(fd);
    }
    return staged;
}

static void readPasteboardImage(CHDropFile *file, NSPasteboardItem *item, NSUInteger *imageBudget) {
    if (*imageBudget < 8) return;
    for (NSPasteboardType type in @[NSPasteboardTypePNG, NSPasteboardTypeTIFF]) {
        if (![item.types containsObject:type]) continue;
        NSData *data = [item dataForType:type];
        if (data.length < 8 || data.length > *imageBudget) continue;
        BOOL png = [type isEqualToString:NSPasteboardTypePNG];
        BOOL validSignature = png ? memcmp(data.bytes, "\x89PNG\r\n\x1a\n", 8) == 0
            : memcmp(data.bytes, "II\x2a\0", 4) == 0 || memcmp(data.bytes, "MM\0\x2a", 4) == 0;
        if (!validSignature) continue;
        file.imageData = data;
        file.imageIsTIFF = !png;
        *imageBudget -= data.length;
        return;
    }
}

// The Composer accepts PNG images. Inspect TIFF dimensions before decoding,
// and stream the encoded PNG into the private staging directory.
static int convertTIFFToPNG(NSData *data, NSURL *destination) {
    CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
    if (!source) return EINVAL;
    NSDictionary *properties = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(source, 0, NULL));
    uint64_t width = [properties[(__bridge NSString *)kCGImagePropertyPixelWidth] unsignedLongLongValue];
    uint64_t height = [properties[(__bridge NSString *)kCGImagePropertyPixelHeight] unsignedLongLongValue];
    CGImageRef image = width && height && width <= maxImagePixels / height ? CGImageSourceCreateImageAtIndex(source, 0, NULL) : NULL;
    CFRelease(source);
    if (!image) return EINVAL;
    CGImageDestinationRef encoder = CGImageDestinationCreateWithURL((__bridge CFURLRef)destination, CFSTR("public.png"), 1, NULL);
    if (!encoder) {
        CGImageRelease(image);
        return EIO;
    }
    CGImageDestinationAddImage(encoder, image, NULL);
    BOOL written = CGImageDestinationFinalize(encoder);
    CGImageRelease(image);
    CFRelease(encoder);
    if (!written) return EIO;
    struct stat info;
    if (stat(destination.fileSystemRepresentation, &info) < 0) return errno;
    if (!info.st_size || info.st_size > (off_t)maxImageBytes) return EFBIG;
    return chmod(destination.fileSystemRepresentation, 0400) == 0 ? 0 : errno;
}

static NSURL *stagePasteboardImage(CHDropFile *file, NSURL *batch, CHDropFailure *failure) {
    if (!file.imageData) return nil;
    NSString *stem = file.source.lastPathComponent.stringByDeletingPathExtension;
    if (!stem.length || [stem hasPrefix:@"."]) stem = @"image";
    NSString *name = [stem stringByAppendingPathExtension:@"png"];
    NSURL *dir = privateDirectory(batch);
    if (!dir) {
        *failure = (CHDropFailure){"create image directory", errno, CHUseOriginal};
        return nil;
    }
    NSURL *dest = [dir URLByAppendingPathComponent:name isDirectory:NO];
    int error;
    if (file.imageIsTIFF) {
        error = convertTIFFToPNG(file.imageData, dest);
    } else {
        int fd = open(dest.fileSystemRepresentation, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0400);
        error = fd < 0 ? errno : writeAll(fd, file.imageData.bytes, file.imageData.length);
        if (fd >= 0 && close(fd) < 0 && !error) error = errno;
    }
    if (!error) return dest;
    *failure = (CHDropFailure){"write pasteboard image", error, CHUseOriginal};
    [NSFileManager.defaultManager removeItemAtURL:dir error:nil];
    return nil;
}

static NSString *canonicalOriginString(NSURL *url) {
    if (!url) return nil;
    NSString *scheme = url.scheme.lowercaseString;
    if (![scheme isEqualToString:@"http"] && ![scheme isEqualToString:@"https"]) return nil;
    if (url.user.length > 0 || url.password.length > 0) return nil;
    NSString *host = url.host.lowercaseString;
    if (!host.length) return nil;
    if ([host containsString:@":"] && ![host hasPrefix:@"["]) {
        host = [NSString stringWithFormat:@"[%@]", host];
    }
    NSNumber *port = url.port;
    BOOL omitPort = !port ||
        ([scheme isEqualToString:@"http"] && port.integerValue == 80) ||
        ([scheme isEqualToString:@"https"] && port.integerValue == 443);
    if (omitPort) {
        return [NSString stringWithFormat:@"%@://%@", scheme, host];
    }
    return [NSString stringWithFormat:@"%@://%@:%@", scheme, host, port];
}

static BOOL isHomeOriginPage(NSURL *url, NSString *homeOrigin) {
    if (!homeOrigin.length) return NO;
    NSString *origin = canonicalOriginString(url);
    return origin != nil && [origin isEqualToString:homeOrigin];
}

// Hand the page this drop's file entries before WebKit dispatches its drop
// event; both messages travel in order to the same web content process.
static void reportDroppedPaths(WKWebView *view, NSArray<NSURL *> *urls) {
    // The characters the Host's resolve request rejects in a path.
    NSMutableCharacterSet *asciiControls = [NSMutableCharacterSet characterSetWithRange:NSMakeRange(0, 0x20)];
    [asciiControls addCharactersInRange:NSMakeRange(0x7f, 1)];
    NSMutableArray<NSDictionary *> *entries = [NSMutableArray array];
    for (NSURL *url in urls) {
        if (entries.count >= 256) break;
        NSString *path = url.path;
        // The Host checks each path, so nothing here touches the disk.
        if (!url.isFileURL || !path.length || path.length > 4096 || !url.lastPathComponent.length ||
            [path rangeOfCharacterFromSet:asciiControls].location != NSNotFound)
            continue;
        [entries addObject:@{@"name": url.lastPathComponent, @"path": path}];
    }
    NSData *json = [NSJSONSerialization dataWithJSONObject:entries options:0 error:nil];
    NSString *text = json ? [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] : nil;
    if (!text) return;
    NSString *script = [NSString stringWithFormat:@"window.__codexhostReportDroppedPaths?.(%@);", text];
    [view evaluateJavaScript:script completionHandler:nil];
}

static BOOL stagingCandidate(NSPasteboardItem *item) {
    NSArray<NSPasteboardType> *types = item.types;
    BOOL containsImage = [types containsObject:NSPasteboardTypePNG] || [types containsObject:NSPasteboardTypeTIFF];
    // A source may include a plain caption with its image. Leave rich content,
    // text-only alternatives and file promises with WebKit.
    return [types containsObject:NSPasteboardTypeFileURL] &&
        (containsImage || ![types containsObject:NSPasteboardTypeString]) &&
        ![types containsObject:NSPasteboardTypeHTML] &&
        ![types containsObject:NSPasteboardTypeRTF] &&
        ![types containsObject:NSPasteboardTypeRTFD] &&
        ![types containsObject:@"com.apple.webarchive"] &&
        ![types containsObject:@"com.apple.pasteboard.promised-file-url"] &&
        ![types containsObject:@"NSFilesPromisePboardType"] &&
        ![types firstObjectCommonWithArray:NSFilePromiseReceiver.readableDraggedTypes];
}

static NSArray<CHDropFile *> *filesToStage(NSArray<NSURL *> *urls, NSArray<NSPasteboardItem *> *items) {
    if (!urls.count || items.count != urls.count) return nil;
    NSMutableArray<CHDropFile *> *files = [NSMutableArray arrayWithCapacity:urls.count];
    BOOL needsStage = NO;
    for (NSUInteger i = 0; i < items.count; i++) {
        NSURL *url = urls[i];
        if (!stagingCandidate(items[i]) || !url.isFileURL ||
            (url.host.length && ![url.host.lowercaseString isEqualToString:@"localhost"]) ||
            [url.path rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound)
            return nil;
        CHDropFile *file = [CHDropFile new];
        file.source = url;
        file.protectedRoot = protectedRoot(url.path);
        if (file.protectedRoot) needsStage = YES;
        [files addObject:file];
    }
    return needsStage ? files : nil;
}

static BOOL prepareDrop(NSArray<CHDropFile *> *files, NSArray<NSPasteboardItem *> *items, NSURL *batch,
    uint64_t *deadline, CHDropFailure *failure) {
    NSUInteger imageBudget = maxImageBytes;
    for (NSUInteger i = 0; i < files.count; i++) {
        CHDropFile *file = files[i];
        if (!file.protectedRoot) continue;
        file.staged = stageFile(file, batch, NO, failure);
        if (file.staged || file.pendingCopy) continue;
        if (failure->action != CHRetrySource && failure->action != CHUsePasteboardImage) return NO;
        if (failure->action == CHRetrySource && !*deadline)
            *deadline = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + 150 * NSEC_PER_MSEC;
        // Acquire lazy pixels only while the original drag pasteboard is live.
        readPasteboardImage(file, items[i], &imageBudget);
        if (failure->action == CHUsePasteboardImage && !file.imageData) return NO;
    }
    return YES;
}

static NSArray<NSURL *> *stagedURLs(NSArray<CHDropFile *> *files) {
    NSMutableArray<NSURL *> *urls = [NSMutableArray arrayWithCapacity:files.count];
    for (CHDropFile *file in files) {
        NSURL *url = file.protectedRoot ? file.staged : file.source;
        if (!url) return nil;
        [urls addObject:url];
    }
    return urls;
}

static NSArray<NSURL *> *stageDrop(NSArray<CHDropFile *> *files, NSURL *batch, BOOL finalAttempt, CHDropFailure *failure) {
    for (CHDropFile *file in files) {
        if (!file.protectedRoot || file.staged) continue;
        if (!file.pendingCopy)
            file.staged = stageFile(file, batch, finalAttempt && !file.imageData, failure);
        if (file.pendingCopy) {
            file.staged = file.pendingCopy(failure);
            file.pendingCopy = nil;
        }
        if (!file.staged && (failure->action == CHUsePasteboardImage || (finalAttempt && failure->action == CHRetrySource)))
            file.staged = stagePasteboardImage(file, batch, failure);
        if (!file.staged) return nil;
    }
    return stagedURLs(files);
}

static void logFailure(CHDropFailure failure) {
    fprintf(stderr, "CodexHost: macOS file drop staging failed at %s (errno=%d)\n", failure.operation, failure.error);
}

static BOOL forwardDrop(WKWebView *view, id<NSDraggingInfo> sender, NSArray<NSURL *> *originalURLs) {
    CHDropState *state = objc_getAssociatedObject(view, &stateKey);
    if (isHomeOriginPage(view.URL, state.homeOrigin)) reportDroppedPaths(view, originalURLs);
    return originalDrop(view, @selector(performDragOperation:), sender);
}

static BOOL finishDrop(WKWebView *view, CHDropState *state, id<NSDraggingInfo> sender,
    NSArray<NSURL *> *originalURLs, NSURL *batch, NSArray<NSURL *> *staged, CHDropFailure failure) {
    if (staged) {
        NSPasteboard *board = [NSPasteboard pasteboardWithUniqueName];
        if ([board writeObjects:staged]) {
            CHDropInfo *info = [[CHDropInfo alloc] initWithSender:sender board:board];
            if (forwardDrop(view, (id<NSDraggingInfo>)info, originalURLs)) {
                [state.boards addObject:board];
                if (sender == (id)state.pendingDrop) state.pendingDrop.draggingPasteboard = board;
                return YES;
            }
            [board releaseGlobally];
            [NSFileManager.defaultManager removeItemAtURL:batch error:nil];
            return NO;
        }
        [board releaseGlobally];
        failure = (CHDropFailure){"write staged pasteboard", EIO, CHUseOriginal};
    }
    logFailure(failure);
    [NSFileManager.defaultManager removeItemAtURL:batch error:nil];
    if (failure.action == CHRejectPath || !sender.draggingPasteboard) return NO;
    return forwardDrop(view, sender, originalURLs);
}

static void endPendingDrop(WKWebView *view, CHDropState *state, BOOL delivered, id<NSDraggingInfo> exitSender) {
    CHDropSnapshot *snapshot = state.pendingDrop;
    if (!snapshot) return;
    state.pendingDrop = nil;
    if (!view) return;

    id<NSDraggingInfo> info = (id<NSDraggingInfo>)snapshot;
    NSPasteboard *exitBoard = nil;
    if (!delivered) {
        // Cancel with a live, empty pasteboard if AppKit has already released the drag.
        if (exitSender) {
            snapshot.draggingPasteboard = exitSender.draggingPasteboard;
        } else {
            exitBoard = [NSPasteboard pasteboardWithUniqueName];
            [exitBoard clearContents];
            snapshot.draggingPasteboard = exitBoard;
        }
        if (view.window) originalDragExited(view, @selector(draggingExited:), exitSender ?: info);
    }
    if (snapshot.concludeRequested) originalConclude(view, @selector(concludeDragOperation:), info);
    [exitBoard releaseGlobally];
}

static BOOL performDrop(WKWebView *view, SEL selector, id<NSDraggingInfo> sender) {
    CHDropState *state = objc_getAssociatedObject(view, &stateKey);
    NSUInteger generation = ++state.dropGeneration;
    endPendingDrop(view, state, NO, nil);
    NSURL *page = view.URL;
    NSString *scheme = page.scheme;
    if (!state || sender.draggingSource || !([scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"]))
        return originalDrop(view, selector, sender);

    NSPasteboard *source = sender.draggingPasteboard;
    NSArray<NSPasteboardItem *> *items = source.pasteboardItems;
    NSArray<NSURL *> *urls = [source readObjectsForClasses:@[NSURL.class]
        options:@{NSPasteboardURLReadingFileURLsOnlyKey: @YES}];
    NSArray<CHDropFile *> *files = filesToStage(urls, items);
    if (state.dropGeneration != generation || ![view.URL isEqual:page]) return NO;
    if (!files) return forwardDrop(view, sender, urls);

    NSURL *batch = privateDirectory(state.stage);
    if (!batch) {
        logFailure((CHDropFailure){"create batch directory", errno, CHUseOriginal});
        return forwardDrop(view, sender, urls);
    }
    // Keep the drag's security scopes active through background copies and retries.
    NSMutableArray<NSURL *> *scopedURLs = [NSMutableArray array];
    for (CHDropFile *file in files) {
        if (file.protectedRoot && [file.source startAccessingSecurityScopedResource]) [scopedURLs addObject:file.source];
    }
    CHDropFailure failure = {0};
    uint64_t deadline = 0;
    BOOL prepared = prepareDrop(files, items, batch, &deadline, &failure);
    NSArray<NSURL *> *staged = prepared ? stagedURLs(files) : nil;
    BOOL stale = state.dropGeneration != generation || ![view.URL isEqual:page];
    if (!prepared || staged || stale) {
        for (CHDropFile *file in files) file.pendingCopy = nil;
        for (NSURL *url in scopedURLs) [url stopAccessingSecurityScopedResource];
        if (stale) {
            [NSFileManager.defaultManager removeItemAtURL:batch error:nil];
            return NO;
        }
        return finishDrop(view, state, sender, urls, batch, staged, failure);
    }

    // Copy files, retry missing sources and convert images off the UI thread.
    const uint64_t interval = 20 * NSEC_PER_MSEC;
    CHDropSnapshot *snapshot = [[CHDropSnapshot alloc] initWithSender:sender];
    state.pendingDrop = snapshot;
    __weak WKWebView *pendingView = view;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        CHDropFailure retryFailure = {0};
        NSArray<NSURL *> *retryFiles;
        uint64_t retryDeadline = deadline;
        for (;;) {
            BOOL finalAttempt = retryDeadline && clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + interval >= retryDeadline;
            @autoreleasepool {
                retryFiles = stageDrop(files, batch, finalAttempt, &retryFailure);
            }
            if (retryFiles || finalAttempt || retryFailure.action != CHRetrySource) break;
            if (!retryDeadline) retryDeadline = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + 150 * NSEC_PER_MSEC;
            if (clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + interval < retryDeadline) {
                struct timespec pause = {0, (long)interval};
                nanosleep(&pause, NULL);
            }
        }
        for (CHDropFile *file in files) file.pendingCopy = nil;
        for (NSURL *url in scopedURLs) [url stopAccessingSecurityScopedResource];

        dispatch_async(dispatch_get_main_queue(), ^{
            WKWebView *liveView = pendingView;
            if (!liveView || !liveView.window || liveView.window != snapshot.draggingDestinationWindow ||
                ![liveView.URL isEqual:page] || state.dropGeneration != generation || state.pendingDrop != snapshot) {
                [NSFileManager.defaultManager removeItemAtURL:batch error:nil];
                if (state.pendingDrop == snapshot) endPendingDrop(liveView, state, NO, nil);
                return;
            }
            if (source.changeCount == snapshot.pasteboardChangeCount) snapshot.draggingPasteboard = source;
            BOOL delivered = finishDrop(liveView, state, (id<NSDraggingInfo>)snapshot, urls, batch, retryFiles, retryFailure);
            if (state.pendingDrop == snapshot) endPendingDrop(liveView, state, delivered, nil);
        });
    });
    return YES;
}

static NSDragOperation dragEntered(WKWebView *view, SEL selector, id<NSDraggingInfo> sender) {
    CHDropState *state = objc_getAssociatedObject(view, &stateKey);
    state.dropGeneration++;
    endPendingDrop(view, state, NO, nil);
    return originalDragEntered(view, selector, sender);
}

static void dragExited(WKWebView *view, SEL selector, id<NSDraggingInfo> sender) {
    CHDropState *state = objc_getAssociatedObject(view, &stateKey);
    CHDropSnapshot *snapshot = state.pendingDrop;
    if (snapshot && sender && sender.draggingSequenceNumber != snapshot.draggingSequenceNumber) return;
    state.dropGeneration++;
    if (snapshot) endPendingDrop(view, state, NO, sender);
    else originalDragExited(view, selector, sender);
}

static void concludeDrop(WKWebView *view, SEL selector, id<NSDraggingInfo> sender) {
    CHDropState *state = objc_getAssociatedObject(view, &stateKey);
    CHDropSnapshot *snapshot = state.pendingDrop;
    if (snapshot && (!sender || sender.draggingSequenceNumber == snapshot.draggingSequenceNumber)) {
        // AppKit has accepted the drop. Keep the destination session alive
        // until WebKit receives the replacement pasteboard or the drop fails.
        snapshot.concludeRequested = YES;
    } else {
        originalConclude(view, selector, sender);
    }
}

// The caller supplies Wry's app-owned WKWebView subclass. Install hooks there,
// leaving WebKit's class and the instance's KVO isa untouched.
void codexhost_install_file_drop(void *wkview, const char *stage_dir) {
    WKWebView *view = (__bridge WKWebView *)wkview;
    if (!view || !stage_dir || !NSThread.isMainThread || objc_getAssociatedObject(view, &stateKey)) return;
    Class owned = view.class;
    SEL selector = @selector(performDragOperation:);
    if (class_getSuperclass(owned) != WKWebView.class) return;
    Method method = class_getInstanceMethod(owned, selector);
    if (!method || method == class_getInstanceMethod(WKWebView.class, selector)) return;
    if (!hookedClass) {
        SEL enterSelector = @selector(draggingEntered:);
        SEL exitSelector = @selector(draggingExited:);
        SEL concludeSelector = @selector(concludeDragOperation:);
        Method enter = class_getInstanceMethod(owned, enterSelector);
        Method exit = class_getInstanceMethod(owned, exitSelector);
        Method conclude = class_getInstanceMethod(owned, concludeSelector);
        if (!enter || !exit || !conclude) return;
        originalDrop = (DropHandler)method_setImplementation(method, (IMP)performDrop);
        originalDragEntered = (typeof(originalDragEntered))method_getImplementation(enter);
        originalDragExited = (DragLifecycleHandler)method_getImplementation(exit);
        originalConclude = (DragLifecycleHandler)method_getImplementation(conclude);
        class_replaceMethod(owned, enterSelector, (IMP)dragEntered, method_getTypeEncoding(enter));
        class_replaceMethod(owned, exitSelector, (IMP)dragExited, method_getTypeEncoding(exit));
        class_replaceMethod(owned, concludeSelector, (IMP)concludeDrop, method_getTypeEncoding(conclude));
        hookedClass = owned;
    }
    if (owned != hookedClass) return;
    CHDropState *state = [CHDropState new];
    state.stage = [NSURL fileURLWithFileSystemRepresentation:stage_dir isDirectory:YES relativeToURL:nil];
    state.boards = [NSMutableArray array];
    objc_setAssociatedObject(view, &stateKey, state, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

void codexhost_sync_home_origin(void *wkview, const char *home_origin, const char *sync_script) {
    WKWebView *view = (__bridge WKWebView *)wkview;
    if (!view || !NSThread.isMainThread) return;
    CHDropState *state = objc_getAssociatedObject(view, &stateKey);
    if (state) {
        state.homeOrigin = home_origin ? [NSString stringWithUTF8String:home_origin] : nil;
    }
    if (sync_script && sync_script[0] != '\0') {
        NSString *source = [NSString stringWithUTF8String:sync_script];
        if (source.length > 0) {
            WKUserScript *userScript = [[WKUserScript alloc]
                initWithSource:source
                 injectionTime:WKUserScriptInjectionTimeAtDocumentStart
              forMainFrameOnly:YES];
            [view.configuration.userContentController addUserScript:userScript];
        }
    }
}
