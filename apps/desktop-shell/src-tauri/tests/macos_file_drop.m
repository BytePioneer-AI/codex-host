#import <AppKit/AppKit.h>
#import <ImageIO/ImageIO.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <math.h>
#include <string.h>
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <unistd.h>

void codexhost_install_file_drop(void *webview, const char *stage);
void codexhost_sync_home_origin(void *webview, const char *home_origin, const char *sync_script);

// Simulate a filesystem without cloning while keeping the real file and
// WebKit data paths. Pause the first read until the main loop can advance.
static dispatch_semaphore_t copyCanProceed;
static dispatch_semaphore_t conversionCanProceed;

int fixtureCloneFile(int source, int dir, const char *dest, uint32_t flags) {
    const char *name = strrchr(dest, '/');
    if (name && strcmp(name, "/cross-volume.txt") == 0) {
        errno = EXDEV;
        return -1;
    }
    return fclonefileat(source, dir, dest, flags);
}

ssize_t fixtureRead(int fd, void *buffer, size_t size, off_t offset) {
    char path[PATH_MAX];
    if (copyCanProceed && offset == 0 && fcntl(fd, F_GETPATH, path) == 0) {
        const char *name = strrchr(path, '/');
        if (name && strcmp(name, "/cross-volume.txt") == 0) {
            NSCAssert(dispatch_semaphore_wait(copyCanProceed, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) == 0,
                @"chunked copy blocked the main run loop");
            NSCAssert(unlink(path) == 0, @"withdraw the source before reading from its open descriptor");
        }
    }
    return pread(fd, buffer, size, offset);
}

bool fixtureFinalizeImage(CGImageDestinationRef image) {
    if (conversionCanProceed) {
        NSCAssert(dispatch_semaphore_wait(conversionCanProceed, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)) == 0,
            @"TIFF conversion must allow the main run loop to advance");
    }
    return CGImageDestinationFinalize(image);
}

// Wry owns an override on its WKWebView subclass and delegates HTML drops to super.
@interface ShellView : WKWebView
@property BOOL deliver;
@property(nonatomic, strong) NSPasteboard *received;
@property NSInteger concludedSequence;
@property NSUInteger conclusions;
@property NSUInteger exits;
@end
@implementation ShellView
- (BOOL)performDragOperation:(id<NSDraggingInfo>)sender {
    NSCAssert(!sender.draggingSequenceNumber || self.concludedSequence != sender.draggingSequenceNumber,
        @"the native drop must precede its conclusion");
    self.received = sender.draggingPasteboard;
    return self.deliver ? [super performDragOperation:sender] : YES;
}
- (void)concludeDragOperation:(id<NSDraggingInfo>)sender {
    self.concludedSequence = sender.draggingSequenceNumber;
    self.conclusions++;
    [super concludeDragOperation:sender];
}
- (void)draggingExited:(id<NSDraggingInfo>)sender {
    self.exits++;
    [super draggingExited:sender];
}
@end

// Only the drag source is synthetic. AppKit supplies the pasteboard and WebKit reads the Files.
@interface Drag : NSObject
@property(nonatomic, strong) NSWindow *draggingDestinationWindow;
@property(nonatomic, strong) NSPasteboard *draggingPasteboard;
@property(nonatomic, weak) id draggingSource;
@property NSInteger draggingSequenceNumber;
@property NSInteger numberOfValidItemsForDrop;
@property NSDraggingFormation draggingFormation;
@end
@implementation Drag
- (NSPoint)draggingLocation { return NSMakePoint(50, 50); }
- (NSDragOperation)draggingSourceOperationMask { return NSDragOperationCopy; }
- (void)enumerateDraggingItemsWithOptions:(NSDraggingItemEnumerationOptions)options forView:(NSView *)view
    classes:(NSArray<Class> *)classes searchOptions:(NSDictionary *)searchOptions
    usingBlock:(void (^)(NSDraggingItem *, NSInteger, BOOL *))block {
    BOOL stop = NO;
    NSInteger index = 0;
    for (id item in [self.draggingPasteboard readObjectsForClasses:classes options:searchOptions]) {
        block([[NSDraggingItem alloc] initWithPasteboardWriter:item], index++, &stop);
        if (stop) break;
    }
}
@end

@interface Messages : NSObject<WKScriptMessageHandler>
@property(nonatomic, strong) id value;
@end
@implementation Messages
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    self.value = message.body;
}
@end

static void pump(NSTimeInterval seconds) {
    [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:seconds]];
}

static void expect(Messages *messages, id expected) {
    NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:15];
    while (!messages.value && limit.timeIntervalSinceNow > 0) pump(0.01);
    NSCAssert([messages.value isEqual:expected], @"Expected %@, got %@", expected, messages.value);
    messages.value = nil;
}

static void readDrop(ShellView *view, NSString *script) {
    [view evaluateJavaScript:[script stringByAppendingString:@";void 0;"] completionHandler:^(id result, NSError *error) {
        (void)result;
        NSCAssert(!error, @"drop JavaScript: %@", error);
    }];
}

static Drag *makeDrag(ShellView *view, NSPasteboard *board) {
    static NSInteger sequence;
    Drag *drag = [Drag new];
    drag.draggingDestinationWindow = view.window;
    drag.draggingPasteboard = board;
    drag.draggingSequenceNumber = ++sequence;
    view.received = nil;
    return drag;
}

static Drag *beginDrop(ShellView *view, NSPasteboard *board) {
    Drag *drag = makeDrag(view, board);
    id<NSDraggingInfo> info = (id)drag;
    [view draggingEntered:info];
    NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:5];
    while ([view draggingUpdated:info] == NSDragOperationNone && limit.timeIntervalSinceNow > 0) pump(0.02);
    NSCAssert([view prepareForDragOperation:info], @"prepare drop");
    return drag;
}

static void expectConclusion(ShellView *view, Drag *drag, NSUInteger previousCount) {
    NSCAssert(view.conclusions == previousCount + 1 && view.concludedSequence == drag.draggingSequenceNumber,
        @"conclude the same drag exactly once");
}

static void performDrop(ShellView *view, Drag *drag) {
    id<NSDraggingInfo> info = (id)drag;
    NSCAssert([view performDragOperation:info], @"accept drop");
    [view concludeDragOperation:info];
}

static void waitForDrop(ShellView *view) {
    NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:5];
    while (!view.received && limit.timeIntervalSinceNow > 0) pump(0.01);
    NSCAssert(view.received, @"drop delivery");
}

static void expectBatchCount(NSURL *stage, NSUInteger count) {
    NSFileManager *fs = NSFileManager.defaultManager;
    NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:5];
    while ([fs contentsOfDirectoryAtPath:stage.path error:nil].count != count && limit.timeIntervalSinceNow > 0) pump(0.01);
    NSCAssert([fs contentsOfDirectoryAtPath:stage.path error:nil].count == count, @"remove the discarded staging batch");
}

static NSArray<NSURL *> *expectStagedPaths(ShellView *view, NSPasteboard *original, NSUInteger count, NSURL *stage) {
    NSCAssert(view.received && view.received != original, @"expected a staged pasteboard");
    NSArray<NSURL *> *urls = [view.received readObjectsForClasses:@[NSURL.class]
        options:@{NSPasteboardURLReadingFileURLsOnlyKey: @YES}];
    NSCAssert(urls.count == count, @"unexpected staged file count");
    for (NSURL *url in urls) {
        NSCAssert([url.path hasPrefix:[stage.path stringByAppendingString:@"/"]], @"file must be staged");
        struct stat info;
        NSCAssert(stat(url.fileSystemRepresentation, &info) == 0 && (info.st_mode & 0777) == 0400,
            @"staged file mode");
        NSURL *dir = url.URLByDeletingLastPathComponent;
        for (NSUInteger i = 0; i < 2; i++, dir = dir.URLByDeletingLastPathComponent)
            NSCAssert(stat(dir.fileSystemRepresentation, &info) == 0 && (info.st_mode & 0777) == 0700,
                @"private staging directory mode");
    }
    return urls;
}

static NSPasteboard *fileBoard(NSURL *url, NSPasteboardType type, NSData *data) {
    NSPasteboard *board = [NSPasteboard pasteboardWithUniqueName];
    NSPasteboardItem *item = [NSPasteboardItem new];
    NSCAssert([item setString:url.absoluteString forType:NSPasteboardTypeFileURL], @"file URL representation");
    if (type) {
        NSCAssert([item setData:data forType:type], @"image representation");
        NSCAssert([item setString:@"caption" forType:NSPasteboardTypeString], @"image caption");
        NSCAssert([item setString:@"metadata" forType:@"org.example.chat.image-metadata"], @"chat representation");
    }
    NSCAssert([board writeObjects:@[item]], @"file pasteboard");
    return board;
}

@interface UnusedDragImage : NSObject<NSPasteboardItemDataProvider>
@property(nonatomic) BOOL requested;
@end

@implementation UnusedDragImage
- (void)pasteboard:(NSPasteboard *)board item:(NSPasteboardItem *)item provideDataForType:(NSPasteboardType)type {
    self.requested = YES;
    [item setData:NSData.data forType:type];
}
@end

static NSPasteboard *lazyImageBoard(NSURL *url, UnusedDragImage *image) {
    NSPasteboard *board = [NSPasteboard pasteboardWithUniqueName];
    NSPasteboardItem *item = [NSPasteboardItem new];
    NSCAssert([item setString:url.absoluteString forType:NSPasteboardTypeFileURL] &&
        [item setDataProvider:image forTypes:@[NSPasteboardTypePNG]] && [board writeObjects:@[item]], @"lazy drag image");
    return board;
}

static NSURL *fixtureFile(NSURL *base, NSString *path, NSData *data) {
    NSURL *url = [base URLByAppendingPathComponent:path isDirectory:NO];
    NSCAssert([NSFileManager.defaultManager createDirectoryAtURL:url.URLByDeletingLastPathComponent
        withIntermediateDirectories:YES attributes:nil error:nil], @"source directory");
    if (data) NSCAssert([data writeToURL:url atomically:YES], @"source bytes");
    return url;
}

static NSArray<NSNumber *> *bytesInPage(NSData *data) {
    NSMutableArray<NSNumber *> *bytes = [NSMutableArray arrayWithCapacity:data.length];
    const uint8_t *raw = data.bytes;
    for (NSUInteger i = 0; i < data.length; i++) [bytes addObject:@(raw[i])];
    return bytes;
}

static int verifyDrop(BOOL mixedOnly, BOOL copyOnly) API_AVAILABLE(macos(12.0));
static int verifyDrop(BOOL mixedOnly, BOOL copyOnly) {
    @autoreleasepool {
        NSString *home = NSHomeDirectory();
        NSCAssert([home.lastPathComponent hasPrefix:@"codexhost-drop-test-"], @"Requires an isolated HOME");
        NSFileManager *fs = NSFileManager.defaultManager;
        NSURL *base = [NSURL fileURLWithPath:home isDirectory:YES];
        NSURL *stage = [base URLByAppendingPathComponent:@"stage"];
        NSCAssert([fs createDirectoryAtURL:stage withIntermediateDirectories:YES
            attributes:@{NSFilePosixPermissions: @0700} error:nil], @"stage");
        NSMutableArray *files = [NSMutableArray array];
        for (NSString *name in @[@"first", @"second"]) {
            NSString *path = [@"Library/Containers/org.example.drop/Data" stringByAppendingPathComponent:name];
            NSURL *dir = [base URLByAppendingPathComponent:path];
            NSCAssert([fs createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil], @"source");
            NSURL *file = [dir URLByAppendingPathComponent:@"clip.mp4"];
            NSCAssert([name writeToURL:file atomically:YES encoding:NSUTF8StringEncoding error:nil], @"write");
            [files addObject:file];
        }

        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        WKWebViewConfiguration *config = [WKWebViewConfiguration new];
        config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
        Messages *messages = [Messages new];
        [config.userContentController addScriptMessageHandler:messages name:@"result"];
        NSRect frame = NSMakeRect(0, 0, 200, 200);
        ShellView *view = [[ShellView alloc] initWithFrame:frame configuration:config];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskBorderless
                                                        backing:NSBackingStoreBuffered defer:NO];
        window.releasedWhenClosed = NO;
        window.contentView = view;
        Class observedClass = object_getClass(view);
        codexhost_install_file_drop((__bridge void *)view, stage.fileSystemRepresentation);
        codexhost_sync_home_origin((__bridge void *)view, "http://127.0.0.1", NULL);
        NSCAssert(object_getClass(view) == observedClass, @"preserve AppKit's KVO subclass");
        NSURLRequest *request = [NSURLRequest requestWithURL:[NSURL URLWithString:@"http://127.0.0.1/"]];
        [view loadSimulatedRequest:request responseHTMLString:
            @"<body style='height:100vh'><script>const report=x=>webkit.messageHandlers.result.postMessage(x);"
             "const results=[],waiters=[];let paths=[];"
             "window.__codexhostReportDroppedPaths=entries=>{paths=entries.map(entry=>entry.path)};"
             "window.takeDrop=async()=>results.length?results.shift():new Promise(resolve=>waiters.push(resolve));"
             "ondragover=e=>e.preventDefault();ondrop=e=>{e.preventDefault();"
             "const drop={files:[...e.dataTransfer.files],paths,html:e.dataTransfer.getData('text/html')};"
             "paths=[];if(waiters.length)waiters.shift()(drop);else results.push(drop)};"
             "report('ready')</script>"];
        expect(messages, @"ready");

        Drag *drag = [Drag new];
        drag.draggingDestinationWindow = window;
        NSPasteboard *board = [NSPasteboard pasteboardWithUniqueName];
        NSCAssert([board writeObjects:files], @"pasteboard");
        drag.draggingPasteboard = board;
        id<NSDraggingInfo> info = (id)drag;
        ShellView *sibling = [[ShellView alloc] initWithFrame:frame configuration:config];
        NSCAssert([sibling performDragOperation:info] && sibling.received == board, @"uninstalled view");
        drag.draggingSource = view;
        NSCAssert([view performDragOperation:info] && view.received == board, @"internal drag");
        drag.draggingSource = nil;
        view.deliver = YES;

        NSData *original = [@"original file" dataUsingEncoding:NSUTF8StringEncoding];
        NSString *container = @"Library/Containers/org.example.drop/Data";
        if (!mixedOnly) {
            fprintf(stderr, "macOS drop fixture: cross-volume copy leaves the main run loop responsive\n");
            NSMutableData *payload = [NSMutableData dataWithLength:3 * 64 * 1024 + 11];
            uint8_t *bytes = payload.mutableBytes;
            for (NSUInteger i = 0; i < payload.length; i++) bytes[i] = i % 251;
            NSURL *plain = fixtureFile(base, [container stringByAppendingPathComponent:@"cloned.txt"], original);
            NSURL *crossVolume = fixtureFile(base, [container stringByAppendingPathComponent:@"cross-volume.txt"], payload);
            UnusedDragImage *cloneImage = [UnusedDragImage new];
            UnusedDragImage *copyImage = [UnusedDragImage new];
            NSPasteboard *cloneBoard = lazyImageBoard(plain, cloneImage);
            NSPasteboard *copyBoard = lazyImageBoard(crossVolume, copyImage);
            // Exercise the fast path without asking WebKit to inspect the
            // original board's lazy PNG during drag-enter handling.
            Drag *copyDrag = makeDrag(view, cloneBoard);
            view.deliver = NO;
            NSUInteger conclusions = view.conclusions;
            performDrop(view, copyDrag);
            waitForDrop(view);
            expectConclusion(view, copyDrag, conclusions);
            NSCAssert(!cloneImage.requested, @"a readable original must not fetch the lazy image");
            [cloneBoard releaseGlobally];

            view.deliver = YES;
            NSPasteboard *previewBoard = fileBoard(crossVolume, nil, nil);
            copyDrag = beginDrop(view, previewBoard);
            copyDrag.draggingPasteboard = copyBoard;
            copyCanProceed = dispatch_semaphore_create(0);
            conclusions = view.conclusions;
            performDrop(view, copyDrag);
            NSCAssert(!view.received, @"drop callback must return while copying is pending");
            [copyBoard clearContents];
            pump(0.10);
            NSCAssert(view.conclusions == conclusions, @"AppKit requests conclusion while the copy is still pending");
            dispatch_semaphore_signal(copyCanProceed);
            waitForDrop(view);
            expectConclusion(view, copyDrag, conclusions);
            copyCanProceed = nil;
            NSCAssert(!copyImage.requested, @"block copy must not fetch the lazy image");
            NSCAssert(![fs fileExistsAtPath:crossVolume.path], @"WebKit receives the file after its source disappears");
            readDrop(view,
                @"takeDrop().then(async d=>{const f=d.files[0],b=new Uint8Array(await f.arrayBuffer());"
                 "report([f.name,b.length,b.every((value,index)=>value===index%251)])}).catch(e=>report(String(e)))");
            expect(messages, (@[@"cross-volume.txt", @(payload.length), @YES]));
            expectStagedPaths(view, copyBoard, 1, stage);
            [previewBoard releaseGlobally];
            [copyBoard releaseGlobally];
        }
        if (copyOnly) return 0;
        if (!mixedOnly) {
            fprintf(stderr, "macOS drop fixture: external file order and lifetime\n");
            performDrop(view, beginDrop(view, board));
            for (NSURL *file in files) NSCAssert([fs removeItemAtURL:file error:nil], @"withdraw original");
            readDrop(view,
                @"takeDrop().then(async d=>report(await Promise.all(d.files.map(async f=>f.name+':'+await f.text()))))"
                 ".catch(e=>report(String(e)))");
            expect(messages, (@[@"clip.mp4:first", @"clip.mp4:second"]));
            expectStagedPaths(view, board, 2, stage);
        }
        [board releaseGlobally];

        NSBitmapImageRep *pixel = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:1 pixelsHigh:1
            bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace
            bytesPerRow:0 bitsPerPixel:0];
        const unsigned char red[] = {255, 0, 0, 255};
        memcpy(pixel.bitmapData, red, sizeof(red));
        NSData *png = [pixel representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        NSData *tiff = pixel.TIFFRepresentation;
        NSCAssert(png.length && tiff.length, @"image fixtures");

        fprintf(stderr, "macOS drop fixture: file URL with PNG, TIFF and chat metadata\n");
        for (NSDictionary *image in @[@{@"type": NSPasteboardTypePNG, @"data": png},
            @{@"type": NSPasteboardTypeTIFF, @"data": tiff}]) {
            NSURL *url = fixtureFile(base, [container stringByAppendingPathComponent:@"original.jpg"], original);
            NSPasteboard *mixedImage = fileBoard(url, image[@"type"], image[@"data"]);
            performDrop(view, beginDrop(view, mixedImage));
            NSCAssert([fs removeItemAtURL:url error:nil], @"withdraw image original");
            readDrop(view,
                @"takeDrop().then(async d=>report([d.paths,await Promise.all(d.files.map(async f=>[f.name,await f.text()]))])).catch(e=>report(String(e)))");
            expect(messages, (@[@[url.path], @[@[@"original.jpg", @"original file"]]]));
            expectStagedPaths(view, mixedImage, 1, stage);
            [mixedImage releaseGlobally];
        }
        if (mixedOnly) return 0;

        fprintf(stderr, "macOS drop fixture: delayed file creation and writes\n");
        for (NSNumber *containsEmptyFile in @[@NO, @YES]) {
            NSURL *url = fixtureFile(base, [container stringByAppendingPathComponent:@"delayed.txt"],
                containsEmptyFile.boolValue ? NSData.data : nil);
            NSPasteboard *delayed = fileBoard(url, nil, nil);
            Drag *delayedDrag = beginDrop(view, delayed);
            NSUInteger conclusions = view.conclusions;
            performDrop(view, delayedDrag);
            NSCAssert(!view.received, @"the drop callback must return before retrying");
            NSCAssert(view.conclusions == conclusions, @"leave the drag pending while the source is still exporting");
            [delayed clearContents];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 35 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
                NSCAssert([original writeToURL:url atomically:NO], @"complete the drag export");
            });
            readDrop(view,
                @"takeDrop().then(async d=>report([d.paths,await Promise.all(d.files.map(async f=>f.name+':'+await f.text()))])).catch(e=>report(String(e)))");
            expect(messages, (@[@[url.path], @[@"delayed.txt:original file"]]));
            expectConclusion(view, delayedDrag, conclusions);
            expectStagedPaths(view, delayed, 1, stage);
            NSCAssert([fs removeItemAtURL:url error:nil], @"remove delayed source");
            [delayed releaseGlobally];
        }

        fprintf(stderr, "macOS drop fixture: missing source falls back after the retry window\n");
        NSURL *missing = fixtureFile(base, [container stringByAppendingPathComponent:@"missing.jpg"], nil);
        NSPasteboard *missingImage = fileBoard(missing, NSPasteboardTypePNG, png);
        Drag *missingDrag = beginDrop(view, missingImage);
        performDrop(view, missingDrag);
        NSCAssert(!view.received, @"give the original a chance to appear");
        [missingImage clearContents];
        readDrop(view,
                @"takeDrop().then(async d=>report(await Promise.all(d.files.map(async f=>[f.name,[...new Uint8Array(await f.arrayBuffer())]])))).catch(e=>report(String(e)))");
        expect(messages, (@[@[@"missing.png", bytesInPage(png)]]));
        expectStagedPaths(view, missingImage, 1, stage);
        [missingImage releaseGlobally];

        fprintf(stderr, "macOS drop fixture: failed and cancelled drops conclude and clean up\n");
        for (NSNumber *cancel in @[@NO, @YES]) {
            NSURL *unavailable = fixtureFile(base, [container stringByAppendingPathComponent:@"unavailable.txt"], nil);
            NSPasteboard *unavailableBoard = fileBoard(unavailable, nil, nil);
            NSUInteger batchCount = [fs contentsOfDirectoryAtPath:stage.path error:nil].count;
            NSUInteger previousConclusions = view.conclusions;
            NSUInteger previousExits = view.exits;
            Drag *unavailableDrag = beginDrop(view, unavailableBoard);
            performDrop(view, unavailableDrag);
            if (cancel.boolValue) [view draggingExited:(id)unavailableDrag];
            [unavailableBoard clearContents];
            expectBatchCount(stage, batchCount);
            expectConclusion(view, unavailableDrag, previousConclusions);
            NSCAssert(!view.received && view.exits == previousExits + 1, @"leave the failed or cancelled drop once");
            [unavailableBoard releaseGlobally];
        }

        fprintf(stderr, "macOS drop fixture: an unfinished drop cannot replace the next drop\n");
        NSURL *later = fixtureFile(base, [container stringByAppendingPathComponent:@"later.txt"], nil);
        NSPasteboard *laterBoard = fileBoard(later, nil, nil);
        NSPasteboard *nextBoard = fileBoard(fixtureFile(base, @"next.txt", original), nil, nil);
        NSUInteger batchesBefore = [fs contentsOfDirectoryAtPath:stage.path error:nil].count;
        NSUInteger conclusions = view.conclusions;
        NSUInteger exits = view.exits;
        Drag *laterDrag = beginDrop(view, laterBoard);
        performDrop(view, laterDrag);
        NSCAssert(!view.received, @"the first file is still missing");
        Drag *nextDrag = beginDrop(view, nextBoard);
        expectConclusion(view, laterDrag, conclusions);
        NSCAssert(view.exits == exits + 1, @"exit the superseded drag before entering the next one");
        performDrop(view, nextDrag);
        NSCAssert([original writeToURL:later atomically:YES], @"finish the first file after the next drop");
        readDrop(view,
                @"takeDrop().then(async d=>report(await Promise.all(d.files.map(f=>f.text())))).catch(e=>report(String(e)))");
        expect(messages, (@[@"original file"]));
        expectBatchCount(stage, batchesBefore);
        NSCAssert(view.received == nextBoard, @"discard the superseded drop");
        expectConclusion(view, nextDrag, conclusions + 1);
        [laterBoard releaseGlobally];
        [nextBoard releaseGlobally];

        fprintf(stderr, "macOS drop fixture: image data when the source cannot be opened\n");
        for (NSDictionary *image in @[
            @{@"type": NSPasteboardTypePNG, @"data": png, @"sourceName": @"denied.dat", @"stagedName": @"denied.png"},
            @{@"type": NSPasteboardTypePNG, @"data": png, @"sourceName": @".png", @"stagedName": @"image.png"},
            @{@"type": NSPasteboardTypePNG, @"data": png, @"sourceName": @".hidden.png", @"stagedName": @"image.png"},
            @{@"type": NSPasteboardTypeTIFF, @"data": tiff, @"sourceName": @"denied.dat", @"stagedName": @"denied.png"}]) {
            NSString *sourceName = image[@"sourceName"];
            NSURL *url = fixtureFile(base, [container stringByAppendingPathComponent:sourceName], original);
            NSCAssert(chmod(url.fileSystemRepresentation, 0000) == 0, @"deny source reads");
            int fd = open(url.fileSystemRepresentation, O_RDONLY | O_CLOEXEC);
            NSCAssert(fd < 0 && errno == EACCES, @"fixture must make the original unreadable");
            NSPasteboard *fallback = fileBoard(url, image[@"type"], image[@"data"]);
            if ([sourceName hasPrefix:@"."]) {
                // Check the replacement name at the pasteboard boundary.
                Drag *hiddenDrag = makeDrag(view, fallback);
                view.deliver = NO;
                conclusions = view.conclusions;
                performDrop(view, hiddenDrag);
                waitForDrop(view);
                expectConclusion(view, hiddenDrag, conclusions);
                NSURL *stagedImage = expectStagedPaths(view, fallback, 1, stage).firstObject;
                NSCAssert([stagedImage.lastPathComponent isEqualToString:image[@"stagedName"]] &&
                    [[NSData dataWithContentsOfURL:stagedImage] isEqual:png], @"hidden image gets a usable name and PNG bytes");
                view.deliver = YES;
                [fallback releaseGlobally];
                continue;
            }
            Drag *fallbackDrag = beginDrop(view, fallback);
            BOOL isTIFF = [image[@"type"] isEqualToString:NSPasteboardTypeTIFF];
            if (isTIFF) conversionCanProceed = dispatch_semaphore_create(0);
            conclusions = view.conclusions;
            performDrop(view, fallbackDrag);
            if (isTIFF) {
                [fallback clearContents];
                pump(0.10);
                NSCAssert(!view.received && view.conclusions == conclusions, @"keep the drag open while TIFF conversion is pending");
                dispatch_semaphore_signal(conversionCanProceed);
            }
            waitForDrop(view);
            conversionCanProceed = nil;
            expectConclusion(view, fallbackDrag, conclusions);
            NSCAssert([fs removeItemAtURL:url error:nil], @"withdraw unreadable original");
            NSArray<NSURL *> *received = expectStagedPaths(view, fallback, 1, stage);
            NSData *data = [NSData dataWithContentsOfURL:received.firstObject];
            if ([image[@"type"] isEqualToString:NSPasteboardTypePNG]) {
                NSCAssert([data isEqual:png], @"preserve original PNG bytes");
            } else {
                NSCAssert(data.length >= 8 && memcmp(data.bytes, "\x89PNG\r\n\x1a\n", 8) == 0, @"TIFF encoded as PNG");
                NSBitmapImageRep *input = [NSBitmapImageRep imageRepWithData:tiff];
                NSBitmapImageRep *converted = [NSBitmapImageRep imageRepWithData:data];
                NSColorSpace *colorSpace = NSColorSpace.sRGBColorSpace;
                NSColor *sourceColor = [[input colorAtX:0 y:0] colorUsingColorSpace:colorSpace];
                NSColor *outputColor = [[converted colorAtX:0 y:0] colorUsingColorSpace:colorSpace];
                NSCAssert(converted.pixelsWide == 1 && converted.pixelsHigh == 1 && sourceColor && outputColor &&
                    fabs(sourceColor.redComponent - outputColor.redComponent) < 0.02 &&
                    fabs(sourceColor.greenComponent - outputColor.greenComponent) < 0.02 &&
                    fabs(sourceColor.blueComponent - outputColor.blueComponent) < 0.02 &&
                    fabs(sourceColor.alphaComponent - outputColor.alphaComponent) < 0.02,
                    @"preserve the color-managed TIFF pixel: %@ became %@", sourceColor, outputColor);
            }
            // Ensure ondrop can run before asking for its result, too.
            pump(0.10);
            readDrop(view,
                @"takeDrop().then(async d=>report(await Promise.all(d.files.map(async f=>[f.name,[...new Uint8Array(await f.arrayBuffer())]])))).catch(e=>report(String(e)))");
            expect(messages, (@[@[image[@"stagedName"], bytesInPage(data)]]));
            [fallback releaseGlobally];
        }

        fprintf(stderr, "macOS drop fixture: protected Messages attachments and ancestor aliases\n");
        NSURL *message = fixtureFile(base, @"Library/Messages/Attachments/attachment.txt", original);
        NSURL *actual = fixtureFile(base, [container stringByAppendingPathComponent:@"actual/aliased.txt"], original);
        NSURL *alias = [base URLByAppendingPathComponent:[container stringByAppendingPathComponent:@"alias"]];
        NSCAssert([fs createSymbolicLinkAtURL:alias withDestinationURL:actual.URLByDeletingLastPathComponent error:nil],
            @"safe ancestor symlink");
        NSPasteboard *protected = [NSPasteboard pasteboardWithUniqueName];
        NSArray *protectedFiles = @[message, [alias URLByAppendingPathComponent:actual.lastPathComponent]];
        NSCAssert([protected writeObjects:protectedFiles], @"protected URLs");
        performDrop(view, beginDrop(view, protected));
        NSCAssert([fs removeItemAtURL:message error:nil] && [fs removeItemAtURL:actual error:nil], @"withdraw protected originals");
        readDrop(view,
                @"takeDrop().then(async d=>report(await Promise.all(d.files.map(async f=>f.name+':'+await f.text())))).catch(e=>report(String(e)))");
        expect(messages, (@[@"attachment.txt:original file", @"aliased.txt:original file"]));
        expectStagedPaths(view, protected, 2, stage);
        [protected releaseGlobally];

        fprintf(stderr, "macOS drop fixture: reject final links and path escapes\n");
        NSURL *outside = fixtureFile(base, @"outside/target.dat", original);
        NSURL *finalLink = [base URLByAppendingPathComponent:[container stringByAppendingPathComponent:@"final.dat"]];
        NSURL *escapingAlias = [base URLByAppendingPathComponent:[container stringByAppendingPathComponent:@"escape"]];
        NSCAssert([fs createSymbolicLinkAtURL:finalLink withDestinationURL:outside error:nil] &&
            [fs createSymbolicLinkAtURL:escapingAlias withDestinationURL:outside.URLByDeletingLastPathComponent error:nil], @"unsafe links");
        NSURL *traversal = [NSURL URLWithString:[NSString stringWithFormat:@"%@%@/../../../../outside/target.dat", base.absoluteString, container]];
        NSURL *otherApp = fixtureFile(base, @"Library/Containers/org.example.other/Data/target.dat", original);
        NSURL *otherAppAlias = [base URLByAppendingPathComponent:[container stringByAppendingPathComponent:@"other"]];
        NSCAssert([fs createSymbolicLinkAtURL:otherAppAlias withDestinationURL:otherApp.URLByDeletingLastPathComponent error:nil],
            @"another app's container");
        NSArray *batches = [fs contentsOfDirectoryAtPath:stage.path error:nil];
        for (NSURL *url in @[finalLink, [escapingAlias URLByAppendingPathComponent:outside.lastPathComponent],
            [otherAppAlias URLByAppendingPathComponent:otherApp.lastPathComponent], traversal]) {
            NSPasteboard *unsafe = fileBoard(url, NSPasteboardTypePNG, png);
            Drag *unsafeDrag = beginDrop(view, unsafe);
            NSCAssert(![view performDragOperation:(id)unsafeDrag] && !view.received, @"reject unsafe source before handing it to WebKit");
            [view draggingExited:(id)unsafeDrag];
            [unsafe releaseGlobally];
        }
        NSCAssert([[NSSet setWithArray:[fs contentsOfDirectoryAtPath:stage.path error:nil]]
            isEqualToSet:[NSSet setWithArray:batches]], @"failed stages were removed");

        fprintf(stderr, "macOS drop fixture: preserve mixed HTML and ordinary files\n");
        NSURL *rich = fixtureFile(base, [container stringByAppendingPathComponent:@"rich.txt"], original);
        NSPasteboard *mixed = [NSPasteboard pasteboardWithUniqueName];
        NSPasteboardItem *item = [NSPasteboardItem new];
        [item setString:rich.absoluteString forType:NSPasteboardTypeFileURL];
        [item setString:@"<b>label</b>" forType:NSPasteboardTypeHTML];
        NSCAssert([mixed writeObjects:@[item]], @"mixed pasteboard");
        performDrop(view, beginDrop(view, mixed));
        NSCAssert(view.received == mixed, @"preserve alternate representation");
        readDrop(view,
                @"takeDrop().then(d=>report(d.html.includes('label'))).catch(e=>report(String(e)))");
        expect(messages, @YES);
        [mixed releaseGlobally];

        NSPasteboard *ordinary = fileBoard(outside, nil, nil);
        performDrop(view, beginDrop(view, ordinary));
        NSCAssert(view.received == ordinary, @"ordinary URLs use the native drop");
        readDrop(view,
                @"takeDrop().then(async d=>report([d.paths,await Promise.all(d.files.map(f=>f.text()))])).catch(e=>report(String(e)))");
        expect(messages, (@[@[outside.path], @[@"original file"]]));

        // A mismatched loopback port (such as an SSH tunnel) must never receive local paths.
        codexhost_sync_home_origin((__bridge void *)view, "http://127.0.0.1:4400", NULL);
        performDrop(view, beginDrop(view, ordinary));
        readDrop(view,
                @"takeDrop().then(async d=>report([d.paths,await Promise.all(d.files.map(f=>f.text()))])).catch(e=>report(String(e)))");
        expect(messages, (@[@[], @[@"original file"]]));
        [ordinary releaseGlobally];
        window.contentView = nil;
        [window close];
    }
    return 0;
}

int main(int argc, const char *argv[]) {
    if (@available(macOS 12.0, *)) return verifyDrop(argc == 2 && strcmp(argv[1], "--mixed-only") == 0,
        argc == 2 && strcmp(argv[1], "--copy-only") == 0);
    fprintf(stderr, "Skipping native drop fixture: simulated WK requests require macOS 12.\n");
    return 0;
}
