// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "CodexHostCore",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "CodexHostCore",
            targets: ["CodexHostCore"]
        ),
    ],
    targets: [
        .target(
            name: "CodexHostCore"
        ),
        .testTarget(
            name: "CodexHostCoreTests",
            dependencies: ["CodexHostCore"]
        ),
    ]
)
