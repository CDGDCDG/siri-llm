import AppIntents
import ExtensionFoundation
import Foundation

@main
struct SiriLLMExtension: AppIntentsExtension {}

@_ModelDelegationIntent
struct SiriLLMIntent {
    static let title: LocalizedStringResource = "Ask Siri LLM"
    static let description = IntentDescription("Answer questions and rewrite text via your configured Siri LLM model (OpenAI, Claude, Gemini, Grok, DeepSeek, custom relays, or Antigravity CLI).")
    static let supportedFeatures: _ModelDelegationFeatures = [.systemAssistant, .writingTools]

    func perform() async throws -> some IntentResult & ReturnsValue<_ModelDelegationResult> {
        let stream = try responseStream
        let hasAttachments = !prompt.files.isEmpty

        var selected: String?
        var writing = false
        switch configuration {
        case .systemAssistant(let context):
            selected = context.selectedText
        case .writingTools(let context):
            selected = context.selectedText
            writing = true
        default:
            break
        }

        guard let configURL = Bundle.main.url(forResource: "bridge", withExtension: "json"),
              let configData = try? Data(contentsOf: configURL),
              let config = try? JSONDecoder().decode(BridgeConfig.self, from: configData) else {
            throw BridgeError.unavailable
        }

        guard let endpoint = URL(string: "http://127.0.0.1:\(config.port)/bridge/generate") else {
            throw BridgeError.unavailable
        }

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.timeoutInterval = 180
        request.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(
            PromptPayload(
                text: prompt.text,
                selectedText: selected,
                writingTools: writing,
                hasAttachments: hasAttachments
            )
        )

        stream.setStatus("Siri LLM 思考中…")

        let (bytes, response): (URLSession.AsyncBytes, URLResponse)
        do {
            (bytes, response) = try await URLSession.shared.bytes(for: request)
        } catch {
            throw BridgeError.unavailable
        }

        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw BridgeError.unavailable
        }

        var completed = false
        for try await line in bytes.lines {
            try Task.checkCancellation()
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            let event = try JSONDecoder().decode(StreamEvent.self, from: Data(trimmed.utf8))
            if let error = event.error {
                throw BridgeError.backend(error)
            }
            if let text = event.text {
                if writing {
                    stream.append(writingToolsOutput: text)
                } else {
                    stream.append(text: text)
                }
            }
            if event.done == true {
                completed = true
            }
        }

        guard completed else {
            throw BridgeError.unavailable
        }
        return .result(value: .complete())
    }
}

private struct BridgeConfig: Decodable, Sendable {
    let port: Int
    let token: String
}

private struct PromptPayload: Encodable, Sendable {
    let text: String
    let selectedText: String?
    let writingTools: Bool
    let hasAttachments: Bool
}

private struct StreamEvent: Decodable, Sendable {
    let text: String?
    let error: String?
    let done: Bool?
}

private enum BridgeError: LocalizedError, Sendable {
    case unavailable
    case backend(String)

    var errorDescription: String? {
        switch self {
        case .unavailable:
            "Siri LLM 本地桥接服务未启动或已断开，请先从菜单栏打开 Siri LLM 应用并检查状态。"
        case .backend(let message):
            message
        }
    }
}
