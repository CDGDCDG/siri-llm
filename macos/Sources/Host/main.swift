import AppKit
import BridgeCore
import ServiceManagement

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let daemon = NodeDaemon()
    private var configuration: BridgeConfiguration?
    private var configURL: URL?
    private var statusItem: NSStatusItem!
    private var window: NSWindow!

    private let bridgeStatusLabel = NSTextField(labelWithString: "正在启动本地桥接服务…")
    private let modelStatusLabel = NSTextField(wrappingLabelWithString: "")
    private let agyStatusLabel = NSTextField(wrappingLabelWithString: "")
    private let nodeLabel = NSTextField(wrappingLabelWithString: "")
    private let feedbackLabel = NSTextField(wrappingLabelWithString: "")
    private var loginCheckbox: NSButton!

    private static let savedNodeKey = "nodeExecutable"

    func applicationDidFinishLaunching(_ notification: Notification) {
        if CommandLine.arguments.contains("--smoke-test") {
            runSmokeTest()
            return
        }

        makeMenus()
        makeWindow()
        refreshNodeLabel()
        Task { await startAndRefresh() }
        if !CommandLine.arguments.contains("--background") {
            showWindow()
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        daemon.stop()
        return .terminateNow
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWindow()
        return true
    }

    private func runSmokeTest() {
        Task {
            do {
                let url = BridgeConfiguration.defaultConfigURL()
                let config = try BridgeConfiguration.load(from: url)
                let bundleURL = Bundle.main.url(forResource: "bridge.bundle", withExtension: "mjs")
                    ?? Bundle.main.resourceURL?.appendingPathComponent("bridge.bundle.mjs")
                let health = try await daemon.ensureRunning(
                    configuration: config,
                    configURL: url,
                    bundleScriptURL: bundleURL,
                    savedNodePath: UserDefaults.standard.string(forKey: Self.savedNodeKey)
                )
                print("SiriLLM bridge OK on 127.0.0.1:\(health.port) (configured=\(health.configured))")
                if health.configured {
                    let test = try await BridgeClient.testConnection(configuration: config)
                    print("Model test ok=\(test.ok) provider=\(test.provider ?? "-") model=\(test.model ?? "-")")
                }
                daemon.stop()
                exit(0)
            } catch {
                print("Smoke test failed: \(error.localizedDescription)")
                daemon.stop()
                exit(1)
            }
        }
    }

    private func makeMenus() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem.button?.image = NSImage(systemSymbolName: "waveform.circle", accessibilityDescription: "Siri LLM")

        let menu = NSMenu()
        menu.addItem(withTitle: "打开网页设置面板…", action: #selector(openWebPanel), keyEquivalent: ",")
        menu.addItem(withTitle: "测试当前模型连接", action: #selector(testModelConnection), keyEquivalent: "t")
        menu.addItem(withTitle: "Siri LLM 控制台…", action: #selector(showWindow), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出 Siri LLM", action: #selector(quitApp), keyEquivalent: "q")
        for item in menu.items { item.target = self }
        statusItem.menu = menu

        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "退出 Siri LLM", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)
        NSApp.mainMenu = mainMenu
    }

    private func makeWindow() {
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 580, height: 610),
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Siri LLM"
        window.isReleasedWhenClosed = false
        window.center()

        let title = NSTextField(labelWithString: "Siri LLM · macOS 原生 Siri AI")
        title.font = .systemFont(ofSize: 24, weight: .semibold)

        let subtitle = NSTextField(wrappingLabelWithString: "通过 macOS 27 原生 AgentIntent 扩展将 Spotlight / Siri 与写作工具接入多模型引擎；自动同步 Shadowrocket 系统代理并信任系统根证书。")
        subtitle.textColor = .secondaryLabelColor

        bridgeStatusLabel.font = .systemFont(ofSize: 13, weight: .medium)
        modelStatusLabel.font = .systemFont(ofSize: 12)
        agyStatusLabel.font = .systemFont(ofSize: 12)
        agyStatusLabel.textColor = .secondaryLabelColor
        agyStatusLabel.isSelectable = true

        nodeLabel.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        nodeLabel.textColor = .secondaryLabelColor
        nodeLabel.isSelectable = true

        let openPanelBtn = button("打开网页设置面板…", #selector(openWebPanel))
        let testBtn = button("刷新 / 测试连接", #selector(testModelConnection))
        let chooseNodeBtn = button("选择 Node 路径…", #selector(chooseNodeExecutable))
        let row1 = NSStackView(views: [openPanelBtn, testBtn, chooseNodeBtn])
        row1.spacing = 10

        let enableBtn = button("在 Spotlight / Siri 中启用…", #selector(enableDiscovery))
        let restoreBtn = button("恢复系统默认发现", #selector(restoreDiscovery))
        let row2 = NSStackView(views: [enableBtn, restoreBtn])
        row2.spacing = 10

        let caution = NSTextField(wrappingLabelWithString: "实验性功能：需要关闭 SIP 与 AMFI 的 macOS 27 测试机。点击启用会请求管理员权限并重启 Siri/Spotlight（重启电脑后需再点一次）。请勿对 *.apple.com 或 apple-relay.* 开启 Shadowrocket MITM。")
        caution.font = .systemFont(ofSize: 12)
        caution.textColor = .secondaryLabelColor

        let usage = NSTextField(wrappingLabelWithString: "用法：在设置面板选好模型并保存后，按 ⌘Space 打开 Spotlight（或 Siri）→ 右键输入框 → Ask… → Siri LLM；选中文本后也可在写作工具中调用。")
        usage.font = .systemFont(ofSize: 12)

        loginCheckbox = NSButton(checkboxWithTitle: "登录时自动启动 Siri LLM", target: self, action: #selector(toggleLoginItem))
        loginCheckbox.state = SMAppService.mainApp.status == .enabled ? .on : .off

        feedbackLabel.font = .systemFont(ofSize: 12)
        feedbackLabel.isSelectable = true

        let stack = NSStackView(views: [
            title,
            subtitle,
            bridgeStatusLabel,
            modelStatusLabel,
            agyStatusLabel,
            nodeLabel,
            row1,
            caution,
            row2,
            usage,
            loginCheckbox,
            feedbackLabel,
        ])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 13
        stack.translatesAutoresizingMaskIntoConstraints = false

        let contentView = window.contentView!
        contentView.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 26),
            stack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -26),
            stack.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 24),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: contentView.bottomAnchor, constant: -20),
        ])
        for label in [subtitle, modelStatusLabel, agyStatusLabel, nodeLabel, caution, usage, feedbackLabel] {
            label.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        }
    }

    private func button(_ title: String, _ action: Selector) -> NSButton {
        NSButton(title: title, target: self, action: action)
    }

    private func refreshNodeLabel() {
        let saved = UserDefaults.standard.string(forKey: Self.savedNodeKey)
        let resolved = NodeDaemon.findNodeExecutable(savedPath: saved)
        nodeLabel.stringValue = "Node.js: \(resolved?.path ?? "未检测到（请安装 Node >= 20.3 或手动选择）")"
    }

    private func startAndRefresh() async {
        do {
            let url = BridgeConfiguration.defaultConfigURL()
            let config = try BridgeConfiguration.load(from: url)
            self.configURL = url
            self.configuration = config
            let bundleURL = Bundle.main.url(forResource: "bridge.bundle", withExtension: "mjs")
                ?? Bundle.main.resourceURL?.appendingPathComponent("bridge.bundle.mjs")
            let health = try await daemon.ensureRunning(
                configuration: config,
                configURL: url,
                bundleScriptURL: bundleURL,
                savedNodePath: UserDefaults.standard.string(forKey: Self.savedNodeKey)
            )
            applyHealth(health)
        } catch {
            bridgeStatusLabel.stringValue = "桥接服务未就绪"
            modelStatusLabel.stringValue = error.localizedDescription
        }
    }

    private func applyHealth(_ health: BridgeHealth) {
        bridgeStatusLabel.stringValue = "桥接服务运行中 · 127.0.0.1:\(health.port)"
        if health.configured {
            modelStatusLabel.stringValue = "当前模型：\(health.label ?? "-") · \(health.model ?? "-")"
        } else {
            modelStatusLabel.stringValue = "尚未配置模型：\(health.error ?? "请点击「打开网页设置面板…」完成配置")"
        }
        if let agyPath = health.agyPath, let relayUrl = health.agyRelayUrl {
            agyStatusLabel.stringValue = "已检测到 Antigravity CLI (\(agyPath))：可在设置面板选「中转」，URL 填 \(relayUrl) 直接调用 agy Claude 模型（无需 API 密钥）。"
        } else {
            agyStatusLabel.stringValue = "未检测到本机 agy CLI（如需直接调用 Antigravity CLI 的 Claude 模型，可先安装并执行 agy login）。"
        }
    }

    @objc private func showWindow() {
        NSApp.activate()
        window?.makeKeyAndOrderFront(nil)
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }

    @objc private func openWebPanel() {
        Task {
            if configuration == nil {
                await startAndRefresh()
            }
            guard let configuration else {
                feedbackLabel.stringValue = "桥接配置未加载，无法打开面板。"
                return
            }
            NSWorkspace.shared.open(BridgeClient.panelURL(configuration: configuration))
        }
    }

    @objc private func testModelConnection() {
        feedbackLabel.stringValue = "正在检查状态并测试模型连通性…"
        Task {
            await startAndRefresh()
            guard let configuration else { return }
            do {
                let res = try await BridgeClient.testConnection(configuration: configuration)
                if res.ok {
                    feedbackLabel.stringValue = "模型连接成功（\(res.ms ?? 0) ms）：\(res.reply ?? "pong")"
                } else {
                    feedbackLabel.stringValue = "测试失败：\(res.error ?? "未知错误")"
                }
            } catch {
                feedbackLabel.stringValue = "测试请求出错：\(error.localizedDescription)"
            }
        }
    }

    @objc private func chooseNodeExecutable() {
        let panel = NSOpenPanel()
        panel.title = "选择 Node.js 可执行文件"
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        if panel.runModal() == .OK, let url = panel.url {
            UserDefaults.standard.set(url.path, forKey: Self.savedNodeKey)
            refreshNodeLabel()
            daemon.stop()
            Task { await startAndRefresh() }
        }
    }

    @objc private func enableDiscovery() {
        runDiscoveryScript(action: "start")
    }

    @objc private func restoreDiscovery() {
        runDiscoveryScript(action: "stop")
    }

    private func runDiscoveryScript(action: String) {
        guard let script = Bundle.main.url(forResource: "discovery-control", withExtension: "sh"),
              let dylib = Bundle.main.url(forResource: "DiscoveryOverride", withExtension: "dylib") else {
            feedbackLabel.stringValue = "缺少发现扩展脚本或 DiscoveryOverride.dylib，请重新构建应用。"
            return
        }
        feedbackLabel.stringValue = action == "start" ? "正在请求管理员权限并启用扩展发现…" : "正在恢复系统默认发现…"
        Task.detached { [weak self] in
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/bin/bash")
            proc.arguments = [script.path, action, dylib.path]
            let pipe = Pipe()
            proc.standardOutput = pipe
            proc.standardError = pipe
            do {
                try proc.run()
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                proc.waitUntilExit()
                let output = String(data: data, encoding: .utf8)?
                    .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                await MainActor.run {
                    self?.feedbackLabel.stringValue = proc.terminationStatus == 0
                        ? (output.isEmpty ? "操作完成。" : output)
                        : "执行失败（退出码 \(proc.terminationStatus)）：\(output)"
                }
            } catch {
                await MainActor.run {
                    self?.feedbackLabel.stringValue = "无法运行脚本：\(error.localizedDescription)"
                }
            }
        }
    }

    @objc private func toggleLoginItem() {
        do {
            if loginCheckbox.state == .on {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
        } catch {
            loginCheckbox.state = SMAppService.mainApp.status == .enabled ? .on : .off
            feedbackLabel.stringValue = "设置开机自启失败：\(error.localizedDescription)"
        }
    }
}

let delegate = AppDelegate()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.delegate = delegate
app.run()
