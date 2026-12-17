import XCTest
@testable import BridgeCore

final class BridgeCoreTests: XCTestCase {
    func testBridgeConfigurationDecodesAndLoadsFromFile() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let file = dir.appendingPathComponent("bridge.json")
        let payload = #"{"port": 17840, "token": "0123456789abcdef0123456789abcdef"}"#
        try Data(payload.utf8).write(to: file)

        let loaded = try BridgeConfiguration.load(from: file)
        XCTAssertEqual(loaded.port, 17840)
        XCTAssertEqual(loaded.token, "0123456789abcdef0123456789abcdef")
    }

    func testBridgeHealthDecodesFields() throws {
        let json = """
        {
          "ok": true,
          "port": 17840,
          "configured": true,
          "provider": "claude",
          "label": "Claude",
          "model": "claude-sonnet-4-5",
          "error": null,
          "agyPath": "/usr/local/bin/agy",
          "agyRelayUrl": "http://127.0.0.1:17840/agy/v1"
        }
        """
        let health = try JSONDecoder().decode(BridgeHealth.self, from: Data(json.utf8))
        XCTAssertTrue(health.ok)
        XCTAssertTrue(health.configured)
        XCTAssertEqual(health.provider, "claude")
        XCTAssertEqual(health.model, "claude-sonnet-4-5")
        XCTAssertEqual(health.agyRelayUrl, "http://127.0.0.1:17840/agy/v1")
    }

    func testFindNodeExecutableFindsSavedPath() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let fakeNode = dir.appendingPathComponent("node")
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: fakeNode)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fakeNode.path)

        let resolved = NodeDaemon.findNodeExecutable(savedPath: fakeNode.path, environment: [:])
        XCTAssertEqual(resolved?.path, fakeNode.path)
    }
}
