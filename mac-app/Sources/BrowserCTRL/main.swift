import Foundation
import AppKit
import SwiftUI

/// Reads a BrowserCTRL environment variable, falling back to the pre-rename
/// WEBCTRL_* name. Mirrors broker/src/env.js so the Swift launcher and the
/// Node runtime agree on which names are honoured.
func browserctrlEnv(_ suffix: String) -> String? {
    let env = ProcessInfo.processInfo.environment
    if let value = env["BROWSERCTRL_" + suffix] { return value }
    if let legacy = env["WEBCTRL_" + suffix] {
        FileHandle.standardError.write(
            "[browserctrl] DEPRECATED: WEBCTRL_\(suffix) is set; BrowserCTRL now uses BROWSERCTRL_\(suffix).\n"
                .data(using: .utf8)!
        )
        return legacy
    }
    return nil
}


@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let appVersion = "2.41.0"
    private let menu = NSMenu()
    private var statusItem: NSStatusItem?

    private lazy var statusMenuItem: NSMenuItem = {
        let item = NSMenuItem(title: "BrowserCTRL 2.41.0", action: nil, keyEquivalent: "")
        item.isEnabled = false
        return item
    }()

    private var startItem: NSMenuItem!
    private var stopItem: NSMenuItem!
    private var restartItem: NSMenuItem!

    private var serverProcess: Process?
    private var projectRoot: URL?
    private var logFileHandle: FileHandle?
    private var stdinPipe: Pipe?
    private var isStopping = false
    private let wsPort = 8081

    private var serverLogPath: URL {
        let logsDirectory = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library")
            .appendingPathComponent("Caches")
            .appendingPathComponent("BrowserCTRL")

        try? FileManager.default.createDirectory(at: logsDirectory, withIntermediateDirectories: true)
        return logsDirectory.appendingPathComponent("browserctrl-bridge.log")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        projectRoot = detectProjectRoot()
        setupMenu()
        startServer()
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopServer()
    }

    private func setupMenu() {
        let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        self.statusItem = statusItem
        statusItem.isVisible = true

        if let button = statusItem.button {
            if let icon = NSImage(systemSymbolName: "desktopcomputer", accessibilityDescription: "BrowserCTRL") {
                icon.size = NSSize(width: 16, height: 16)
                button.image = icon
                button.image?.isTemplate = true
                button.toolTip = "BrowserCTRL"
            } else {
                button.title = "HC"
                button.toolTip = "BrowserCTRL"
            }
        }

        let start = NSMenuItem(title: "Start server", action: #selector(startServerAction), keyEquivalent: "s")
        start.target = self
        startItem = start

        let stop = NSMenuItem(title: "Stop server", action: #selector(stopServerAction), keyEquivalent: "k")
        stop.target = self
        stopItem = stop

        let restart = NSMenuItem(title: "Restart server", action: #selector(restartServerAction), keyEquivalent: "r")
        restart.target = self
        restartItem = restart

        let installChrome = NSMenuItem(title: "Open Chrome with extension", action: #selector(installChromeAction), keyEquivalent: "c")
        installChrome.target = self

        let installBrave = NSMenuItem(title: "Open Brave with extension", action: #selector(installBraveAction), keyEquivalent: "b")
        installBrave.target = self

        let copyHelp = NSMenuItem(title: "Copy install instructions", action: #selector(copyHelpAction), keyEquivalent: "h")
        copyHelp.target = self

        let openProject = NSMenuItem(title: "Open project folder", action: #selector(openProjectFolderAction), keyEquivalent: "o")
        openProject.target = self

        let openLog = NSMenuItem(title: "Open server log", action: #selector(openLogAction), keyEquivalent: "l")
        openLog.target = self

        let quit = NSMenuItem(title: "Quit", action: #selector(quitAction), keyEquivalent: "q")
        quit.target = self

        menu.removeAllItems()
        menu.addItem(statusMenuItem)
        menu.addItem(NSMenuItem.separator())
        menu.addItem(start)
        menu.addItem(stop)
        menu.addItem(restart)
        menu.addItem(NSMenuItem.separator())
        menu.addItem(installChrome)
        menu.addItem(installBrave)
        menu.addItem(NSMenuItem.separator())
        menu.addItem(copyHelp)
        menu.addItem(openProject)
        menu.addItem(openLog)
        menu.addItem(NSMenuItem.separator())
        menu.addItem(quit)

        statusItem.menu = menu
        updateMenuState(isRunning: false)
    }

    private func updateMenuState(isRunning: Bool, errorText: String? = nil) {
        statusMenuItem.title = if let errorText {
            "⚠️ BrowserCTRL \(appVersion): \(errorText)"
        } else {
            isRunning
                ? "✅ BrowserCTRL \(appVersion): ws://127.0.0.1:\(wsPort)"
                : "⏹ BrowserCTRL \(appVersion): Stopped"
        }

        startItem.isEnabled = !isRunning
        stopItem.isEnabled = isRunning
        restartItem.isEnabled = isRunning
    }

    @objc private func startServerAction() {
        startServer()
    }

    @objc private func stopServerAction() {
        stopServer()
    }

    @objc private func restartServerAction() {
        stopServer()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
            self.startServer()
        }
    }

    @objc private func installChromeAction() {
        launchBrowserForExtension(name: "Google Chrome")
    }

    @objc private func installBraveAction() {
        launchBrowserForExtension(name: "Brave Browser")
    }

    @objc private func copyHelpAction() {
        let instructions = """
        Install instructions:

        1) Open chrome://extensions/ in your browser
        2) Enable Developer mode
        3) Click Load unpacked
        4) Select: \(extensionPath.path)
        5) Open the extension's Options page
        6) Copy extensionToken from ~/.browserctrl/broker.json into Pairing token
        7) Confirm the bridge endpoint is ws://127.0.0.1:\(wsPort), then click Save
        """

        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(instructions.trimmingCharacters(in: .whitespacesAndNewlines), forType: .string)
        showInfo("Installation steps copied", info: "Steps copied to clipboard.")
    }

    @objc private func openProjectFolderAction() {
        guard let root = projectRoot else {
            showError("Project folder not found", info: "Set BROWSERCTRL_PROJECT_ROOT and restart the app.")
            return
        }
        NSWorkspace.shared.open(root)
    }

    @objc private func openLogAction() {
        if FileManager.default.fileExists(atPath: serverLogPath.path) {
            NSWorkspace.shared.open(serverLogPath)
        } else {
            showError("Log file missing", info: "No log exists yet. Start the server first.")
        }
    }

    @objc private func quitAction() {
        stopServer()
        NSApp.terminate(nil)
    }

    private func launchBrowserForExtension(name: String) {
        guard let root = projectRoot else {
            showError("Project not found", info: "Could not locate project root")
            return
        }

        let extPath = root.appendingPathComponent("extension").path
        let launched = runProcess(
            path: "/usr/bin/open",
            args: [
                "-na",
                name,
                "--args",
                "--load-extension=\(extPath)",
                "--disable-extensions-except=\(extPath)",
                "chrome://extensions"
            ]
        )

        if launched {
            appendLog("Launched \(name) with temporary extension from \(extPath)")
            showInfo(
                "Launch sent",
                info: "Opened \(name) with extension args. If it does not appear, open chrome://extensions and click 'Load unpacked' manually."
            )
        } else {
            showError("Could not launch \(name)", info: "Make sure \(name) is installed.")
        }
    }

    private func startServer() {
        if serverProcess != nil && serverProcess?.isRunning == true {
            appendLog("Start requested but server already running")
            return
        }

        guard let projectRoot else {
            let reason = "Could not find project root. Set BROWSERCTRL_PROJECT_ROOT and restart."
            updateMenuState(isRunning: false, errorText: reason)
            return
        }

        let scriptPath = projectRoot.appendingPathComponent("broker/index.js")
        guard FileManager.default.fileExists(atPath: scriptPath.path) else {
            let reason = "Missing broker/index.js at \(scriptPath.path)"
            updateMenuState(isRunning: false, errorText: reason)
            return
        }

        guard let nodePath = resolveNodePath() else {
            let reason = "Node.js executable not found. Set BROWSERCTRL_NODE_PATH."
            updateMenuState(isRunning: false, errorText: reason)
            return
        }

        guard ensureServerDependencies() else {
            updateMenuState(isRunning: false, errorText: "Server dependency setup failed")
            return
        }

        clearLog()

        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        process.currentDirectoryURL = projectRoot
        process.arguments = [scriptPath.path]

        guard let handle = makeLogHandle() else {
            updateMenuState(isRunning: false, errorText: "Could not open log file")
            return
        }

        process.standardOutput = handle
        process.standardError = handle
        let stdinPipe = Pipe()
        process.standardInput = stdinPipe

        do {
            try process.run()
            self.stdinPipe = stdinPipe
            serverProcess = process
            logFileHandle = handle
            isStopping = false
            updateMenuState(isRunning: true)
            appendLog("Server started with pid \(process.processIdentifier) using \(nodePath)")
            waitForServerExit(process)
        } catch {
            logFileHandle = nil
            updateMenuState(isRunning: false, errorText: "Failed to start: \(error.localizedDescription)")
            appendLog("Failed to start server: \(error)")
        }
    }

    private func stopServer() {
        guard let process = serverProcess else {
            serverProcess = nil
            logFileHandle = nil
            stdinPipe = nil
            updateMenuState(isRunning: false)
            return
        }

        guard process.isRunning else {
            serverProcess = nil
            logFileHandle = nil
            stdinPipe = nil
            updateMenuState(isRunning: false)
            return
        }

        isStopping = true
        process.terminate()
        appendLog("Stop requested")

        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
            guard let self else { return }
            if let proc = self.serverProcess, proc.isRunning {
                proc.terminate()
                self.appendLog("Second terminate sent")
            }

            self.serverProcess = nil
            self.logFileHandle = nil
            self.stdinPipe = nil
            self.updateMenuState(isRunning: false)
            self.isStopping = false
        }
    }

    private func waitForServerExit(_ process: Process) {
        DispatchQueue.global(qos: .utility).async { [weak self, process] in
            process.waitUntilExit()
            DispatchQueue.main.async { [weak self] in
                guard let self else {
                    return
                }
                guard self.serverProcess === process else {
                    return
                }

                let status = process.terminationStatus
                self.serverProcess = nil
                self.logFileHandle = nil
                self.stdinPipe = nil

                if self.isStopping {
                    self.isStopping = false
                    self.updateMenuState(isRunning: false)
                    self.appendLog("Server exited intentionally with code \(status)")
                } else {
                    self.updateMenuState(isRunning: false, errorText: "Stopped unexpectedly (code \(status))")
                    self.appendLog("Process exited unexpectedly with code \(status)")
                }
            }
        }
    }

    private func ensureServerDependencies() -> Bool {
        guard let root = projectRoot else { return false }

        let brokerModules = root.appendingPathComponent("broker").appendingPathComponent("node_modules")
        let mcpModules = root.appendingPathComponent("mcp-server").appendingPathComponent("node_modules")

        var needsBroker = !FileManager.default.fileExists(atPath: brokerModules.path)
        var needsMcp = !FileManager.default.fileExists(atPath: mcpModules.path)

        if !needsBroker && !needsMcp {
            appendLog("Server dependencies already installed")
            return true
        }

        guard let npmPath = resolveBinaryPath("npm") else {
            appendLog("Could not resolve npm executable")
            return false
        }

        for dir in ["broker", "mcp-server"] where (dir == "broker" ? needsBroker : needsMcp) {
            appendLog("Installing \(dir) dependencies using \(npmPath)")
            if !runNpmInstall(npmPath: npmPath, in: root.appendingPathComponent(dir)) {
                return false
            }
            if dir == "broker" { needsBroker = false } else { needsMcp = false }
        }
        return true
    }

    private func runNpmInstall(npmPath: String, in directory: URL) -> Bool {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: npmPath)
        task.currentDirectoryURL = directory
        task.arguments = ["install", "--no-audit", "--no-fund"]

        let outputPipe = Pipe()
        let errorPipe = Pipe()
        task.standardOutput = outputPipe
        task.standardError = errorPipe

        do {
            try task.run()
            task.waitUntilExit()

            if task.terminationStatus != 0 {
                let errData = errorPipe.fileHandleForReading.readDataToEndOfFile()
                let errText = String(data: errData, encoding: .utf8) ?? "(no stderr output)"
                appendLog("npm install failed (code \(task.terminationStatus)): \(errText.trimmingCharacters(in: .whitespacesAndNewlines))")
                return false
            }

            let outData = outputPipe.fileHandleForReading.readDataToEndOfFile()
            let outText = String(data: outData, encoding: .utf8) ?? ""
            if !outText.isEmpty {
                appendLog("npm install output: \(outText.trimmingCharacters(in: .whitespacesAndNewlines))")
            }
            return true
        } catch {
            appendLog("npm install execution failed: \(error)")
            return false
        }
    }

    private func detectProjectRoot() -> URL? {
        var candidates = [URL]()

        if let env = browserctrlEnv("PROJECT_ROOT") {
            candidates.append(URL(fileURLWithPath: env))
        }

        // Packaged builds carry a complete bridge runtime so the app remains
        // functional when moved out of the source checkout.
        if let resources = Bundle.main.resourceURL {
            candidates.append(resources.appendingPathComponent("browserctrl", isDirectory: true))
        }

        candidates.append(URL(fileURLWithPath: FileManager.default.currentDirectoryPath))

        if let exe = Bundle.main.executableURL {
            candidates.append(exe)
        }

        // Keep both as candidates so the app keeps working whether the user has renamed the checkout yet or not.
        candidates.append(FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Dev/BrowserCTRL"))
        candidates.append(FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Dev/Gemma-Control"))
        candidates.append(FileManager.default.homeDirectoryForCurrentUser)

        for seed in candidates {
            var current = seed
            if current.hasDirectoryPath == false {
                current = current.deletingLastPathComponent()
            }

            for _ in 0..<10 {
                let mcpMarker = current.appendingPathComponent("mcp-server/index.js")
                let brokerMarker = current.appendingPathComponent("broker/index.js")
                if FileManager.default.fileExists(atPath: mcpMarker.path),
                   FileManager.default.fileExists(atPath: brokerMarker.path) {
                    return current.standardizedFileURL
                }

                let parent = current.deletingLastPathComponent()
                if parent.path == current.path {
                    break
                }
                current = parent
            }
        }

        return nil
    }

    private var extensionPath: URL {
        if let root = projectRoot {
            return root.appendingPathComponent("extension")
        }

        return URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
    }

    private func resolveBinaryPath(_ binary: String) -> String? {
        if binary == "node" {
            if let override = browserctrlEnv("NODE_PATH"),
               FileManager.default.fileExists(atPath: override) {
                return override
            }
        }

        if binary == "npm" {
            if let npmOverride = browserctrlEnv("NPM_PATH"),
               FileManager.default.fileExists(atPath: npmOverride) {
                return npmOverride
            }
        }

        if let nodePath = browserctrlEnv("NODE_PATH"),
           FileManager.default.fileExists(atPath: nodePath) {
            let sibling = (nodePath as NSString).deletingLastPathComponent as NSString
            let candidate = sibling.appendingPathComponent(binary)
            if FileManager.default.fileExists(atPath: candidate) {
                return candidate
            }
        }

        let knownPaths: [String]
        switch binary {
        case "node":
            knownPaths = [
                "/opt/homebrew/bin/node",
                "/usr/local/bin/node",
                "\(FileManager.default.homeDirectoryForCurrentUser.path)/.local/bin/node",
                "/usr/bin/node"
            ]
        default:
            knownPaths = [
                "/opt/homebrew/bin/\(binary)",
                "/usr/local/bin/\(binary)",
                "\(FileManager.default.homeDirectoryForCurrentUser.path)/.local/bin/\(binary)",
                "\(FileManager.default.homeDirectoryForCurrentUser.path)/.hermes/node/bin/\(binary)",
                "/usr/bin/\(binary)"
            ]
        }

        if let found = knownPaths.first(where: { FileManager.default.fileExists(atPath: $0) }) {
            return found
        }

        return runShellWhich(binary)
    }

    private func resolveNodePath() -> String? {
        resolveBinaryPath("node")
    }

    private func runShellWhich(_ binary: String) -> String? {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/which")
        task.arguments = [binary]

        let outputPipe = Pipe()
        task.standardOutput = outputPipe

        do {
            try task.run()
            task.waitUntilExit()
            guard task.terminationStatus == 0 else {
                return nil
            }

            let data = outputPipe.fileHandleForReading.readDataToEndOfFile()
            guard let text = String(data: data, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines),
                  !text.isEmpty else {
                return nil
            }
            return text
        } catch {
            return nil
        }
    }

    private func makeLogHandle() -> FileHandle? {
        let path = serverLogPath
        do {
            if !FileManager.default.fileExists(atPath: path.path) {
                let created = FileManager.default.createFile(atPath: path.path, contents: Data())
                if !created {
                    appendLog("Could not create log file at \(path.path)")
                    return nil
                }
            }

            let handle = try FileHandle(forWritingTo: path)
            _ = try handle.seekToEnd()
            return handle
        } catch {
            appendLog("Failed opening log file: \(error)")
            return nil
        }
    }

    private func clearLog() {
        try? FileManager.default.removeItem(at: serverLogPath)
        FileManager.default.createFile(atPath: serverLogPath.path, contents: nil)
    }

    private func appendLog(_ message: String) {
        guard let handle = logFileHandle else {
            return
        }

        let now = DateFormatter.localizedString(from: Date(), dateStyle: .short, timeStyle: .short)
        let line = "[\(now)] \(message)\n"

        if let data = line.data(using: .utf8) {
            do {
                let seekOffset = try handle.seekToEnd()
                try handle.seek(toOffset: seekOffset)
                try handle.write(contentsOf: data)
            } catch {
                // best-effort logging
            }
        }
    }

    private func runProcess(path: String, args: [String]) -> Bool {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: path)
        task.arguments = args

        do {
            try task.run()
            return true
        } catch {
            appendLog("Failed launch: \(path) \(args.joined(separator: " ")) -> \(error)")
            return false
        }
    }

    private func showInfo(_ title: String, info: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = info
        alert.alertStyle = .informational
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    private func showError(_ title: String, info: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = info
        alert.alertStyle = .warning
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }
}

@main
struct BrowserCTRLMenuApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    var body: some Scene {
        Settings {
            EmptyView()
        }
    }
}
