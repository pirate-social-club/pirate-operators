// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "PirateCommunityApp",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "PirateListenerCore",
            targets: ["PirateListenerCore"]
        ),
    ],
    targets: [
        .target(
            name: "PirateListenerCore",
            path: "Sources/PirateListenerCore"
        ),
        .testTarget(
            name: "PirateCommunityAppTests",
            dependencies: ["PirateListenerCore"],
            path: "PirateCommunityAppTests",
            resources: [
                .copy("Fixtures"),
            ]
        ),
    ]
)
