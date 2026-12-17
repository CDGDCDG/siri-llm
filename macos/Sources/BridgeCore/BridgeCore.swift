import Foundation

public struct BridgeConfiguration: Codable, Sendable, Equatable {
    public let port: Int
    public let token: String

    public init(port: Int, token: String) {
        self.port = port
        self.token = token
    }

    public static func defaultConfigURL() -> URL? {
        if let override = ProcessInfo.processInfo.environment["SIRI_LLM_BRIDGE_CONFIG"], !override.isEmpty {
            return URL(fileURLWithPath: override)
        }
        if let bundled = Bundle.main.url(forResource: "bridge", withExtension: "json") {
            return bundled
        }
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        return appSupport?.appendingPathComponent("com.sirillm.macos/bridge.json")
    }

    public static func load(from url: URL? = nil) throws -> BridgeConfiguration {
        guard let target = url ?? defaultConfigURL() else {
            throw BridgeError.missingConfiguration("未找到 bridge.json 配置文件。")
        }
        let data = try Data(contentsOf: target)
        return try JSONDecoder().decode(BridgeConfiguration.self, from: data)
    }
}

public struct BridgeHealth: Codable, Sendable, Equatable {
    public let ok: Bool
    public let port: Int
    public let configured: Bool
    public let provider: String?
    public let label: String?
    public let model: String?
    public let error: String?
    public let agyPath: String?
    public let agyRelayUrl: String?
}

public struct BridgeTestResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let provider: String?
    public let label: String?
    public let model: String?
    public let ms: Int?
    public let reply: String?
    public let error: String?
}

public enum BridgeError: LocalizedError, Sendable {
    case missingConfiguration(String)
    case nodeNotFound
    case bundleNotFound
    case startupTimeout(String)
    case httpError(Int, String)

    public var errorDescription: String? {
        switch self {
        case .missingConfiguration(let msg):
            msg
        case .nodeNotFound:
            "未找到 Node.js (v20.3+)。请先安装 Node.js（如 brew install node），或点击「选择 Node 路径…」手动指定。"
        case .bundleNotFound:
            "应用内缺少 bridge.bundle.mjs，请重新运行 macos/scripts/build.sh 构建。"
        case .startupTimeout(let detail):
            detail.isEmpty ? "本地桥接服务启动超时。" : "本地桥接服务启动失败：\(detail)"
        case .httpError(let status, let body):
            "桥接服务返回 HTTP \(status)：\(body)"
        }
    }
}

public enum BridgeClient {
    public static func panelURL(configuration: BridgeConfiguration) -> URL {
        URL(string: "http://127.0.0.1:\(configuration.port)/")!
    }

    public static func health(configuration: BridgeConfiguration) async throws -> BridgeHealth {
        let url = URL(string: "http://127.0.0.1:\(configuration.port)/bridge/health")!
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 3
        req.setValue("Bearer \(configuration.token)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await URLSession.shared.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            throw BridgeError.httpError(status, String(data: data, encoding: .utf8) ?? "")
        }
        return try JSONDecoder().decode(BridgeHealth.self, from: data)
    }

    public static func testConnection(configuration: BridgeConfiguration) async throws -> BridgeTestResult {
        let url = URL(string: "http://127.0.0.1:\(configuration.port)/bridge/test")!
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 65
        req.setValue("Bearer \(configuration.token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data("{}".utf8)
        let (data, response) = try await URLSession.shared.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            throw BridgeError.httpError(status, String(data: data, encoding: .utf8) ?? "")
        }
        return try JSONDecoder().decode(BridgeTestResult.self, from: data)
    }
}

public final class NodeDaemon: @unchecked Sendable {
    private let lock = NSLock()
    private var process: Process?
    private var stderrBuffer = Data()

    public init() {}

    public static func isExecutable(_ path: String) -> Bool {
        !path.isEmpty && FileManager.default.isExecutableFile(atPath: path)
    }

    public static func findNodeExecutable(savedPath: String? = nil, environment: [String: String] = ProcessInfo.processInfo.environment) -> URL? {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        var candidates: [String] = []
        if let savedPath, !savedPath.isEmpty {
            candidates.append(savedPath)
        }
        candidates.append(contentsOf: [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/opt/local/bin/node",
            "\(home)/.volta/bin/node",
            "\(home)/.fnm/aliases/default/bin/node",
        ])

        let nvmDir = "\(home)/.nvm/versions/node"
        if let versions = try? FileManager.default.contentsOfDirectory(atPath: nvmDir) {
            for version in versions.sorted(by: { $0.compare($1, options: .numeric) == .orderedDescending }) {
                candidates.append("\(nvmDir)/\(version)/bin/node")
            }
        }

        if let pathEnv = environment["PATH"] {
            for dir in pathEnv.split(separator: ":") {
                candidates.append("\(dir)/node")
            }
        }

        for candidate in candidates where isExecutable(candidate) {
            return URL(fileURLWithPath: candidate)
        }
        return nil
    }

    public var isManagedProcessRunning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return process?.isRunning == true
    }

    public func ensureRunning(
        configuration: BridgeConfiguration,
        configURL: URL?,
        bundleScriptURL: URL?,
        savedNodePath: String? = nil
    ) async throws -> BridgeHealth {
        if let existing = try? await BridgeClient.health(configuration: configuration) {
            return existing
        }
        guard let scriptURL = bundleScriptURL, FileManager.default.fileExists(atPath: scriptURL.path) else {
            throw BridgeError.bundleNotFound
        }
        guard let nodeURL = Self.findNodeExecutable(savedPath: savedNodePath) else {
            throw BridgeError.nodeNotFound
        }

        try startProcess(nodeURL: nodeURL, scriptURL: scriptURL, configURL: configURL)

        let deadline = Date().addingTimeInterval(6.0)
        while Date() < deadline {
            try Task.checkCancellation()
            if let health = try? await BridgeClient.health(configuration: configuration) {
                return health
            }
            if !isManagedProcessRunning {
                break
            }
            try await Task.sleep(for: .milliseconds(150))
        }

        let detail = recentStderr()
        stop()
        throw BridgeError.startupTimeout(detail)
    }

    private func startProcess(nodeURL: URL, scriptURL: URL, configURL: URL?) throws {
        stop()

        let proc = Process()
        proc.executableURL = nodeURL
        proc.arguments = [
            "--use-system-ca",
            "--use-env-proxy",
            "--no-warnings",
            scriptURL.path,
        ]

        let home = FileManager.default.homeDirectoryForCurrentUser.path
        var env = ProcessInfo.processInfo.environment
        let extraPath = ["/opt/homebrew/bin", "/usr/local/bin", "\(home)/.local/bin", "/usr/bin", "/bin"]
        let currentPath = env["PATH"] ?? ""
        env["PATH"] = (extraPath + [currentPath]).filter { !$0.isEmpty }.joined(separator: ":")

        if let configURL {
            env["SIRI_LLM_BRIDGE_CONFIG"] = configURL.path
        }
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        if env["SIRI_LLM_STORE"] == nil, let appSupport {
            env["SIRI_LLM_STORE"] = appSupport.appendingPathComponent("com.sirillm.macos/store.json").path
        }
        if env["SIRI_LLM_IMAGES"] == nil {
            env["SIRI_LLM_IMAGES"] = "\(home)/Pictures/SiriLLM"
        }
        proc.environment = env

        let stderrPipe = Pipe()
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = stderrPipe
        stderrPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let chunk = handle.availableData
            guard !chunk.isEmpty, let self else { return }
            self.lock.lock()
            self.stderrBuffer.append(chunk)
            if self.stderrBuffer.count > 8192 {
                self.stderrBuffer.removeFirst(self.stderrBuffer.count - 8192)
            }
            self.lock.unlock()
        }

        lock.lock()
        stderrBuffer.removeAll(keepingCapacity: false)
        self.process = proc
        lock.unlock()

        try proc.run()
    }

    private func recentStderr() -> String {
        lock.lock()
        defer { lock.unlock() }
        return String(data: stderrBuffer, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    public func stop() {
        lock.lock()
        let running = process
        process = nil
        lock.unlock()
        guard let running else { return }
        if let pipe = running.standardError as? Pipe {
            pipe.fileHandleForReading.readabilityHandler = nil
        }
        if running.isRunning {
            running.terminate()
            running.waitUntilExit()
        }
    }
}
