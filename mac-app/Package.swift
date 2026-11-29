// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "BrowserCTRL",
    platforms: [
        .macOS(.v13)
    ],
    products: [
        .executable(name: "BrowserCTRL", targets: ["BrowserCTRL"])
    ],
    targets: [
        .executableTarget(
            name: "BrowserCTRL",
            path: "Sources/BrowserCTRL"
        )
    ]
)
