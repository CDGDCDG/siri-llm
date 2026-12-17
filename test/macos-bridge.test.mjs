import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startBridgeServer, loadOrCreateBridgeConfig } from "../macos/bridge/server.mjs";
import { createDiskStore, macEnv } from "../macos/bridge/env-bootstrap.mjs";
import { createSystemProxySync, parseScutilProxy } from "../macos/bridge/system-proxy.mjs";
import { buildBridge } from "../macos/build-bridge.mjs";
import { fakePng, reply, replyBytes, startUpstream } from "./helpers.mjs";

const makeTempDir = t => {
	const dir = mkdtempSync(join(tmpdir(), "siri-llm-macos-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

async function openPanelSession(baseUrl) {
	const res = await fetch(`${baseUrl}/`, { redirect: "manual" });
	assert.equal(res.status, 302);
	const location = res.headers.get("location");
	const token = /(?:^|[?&])t=([0-9a-f]+)/.exec(location ?? "")?.[1];
	assert.ok(token, `Expected redirect token in ${location}`);
	return token;
}

async function readNdjson(response) {
	const raw = await response.text();
	return raw
		.split(/\r?\n/)
		.filter(Boolean)
		.map(line => JSON.parse(line));
}

test("parseScutilProxy 与 createSystemProxySync：解析 Shadowrocket 系统代理并尊重用户环境变量", () => {
	const parsed = parseScutilProxy(`
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 1082
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 1082
  HTTPSProxy : 127.0.0.1
}
`);
	assert.deepEqual(parsed, {
		httpProxy: "http://127.0.0.1:1082",
		httpsProxy: "http://127.0.0.1:1082",
	});

	let scutilOut = "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 1082\nHTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 1082\n";
	const env = { HTTP_PROXY: "http://user-custom:9999" };
	const syncer = createSystemProxySync({
		platform: "darwin",
		execScutil: () => scutilOut,
		env,
		ttlMs: 0,
	});

	const first = syncer.sync({ force: true });
	assert.equal(first.httpProxy, "http://user-custom:9999");
	assert.equal(first.httpsProxy, "http://127.0.0.1:1082");
	assert.ok(env.NO_PROXY.includes("127.0.0.1"));
	assert.ok(env.NO_PROXY.includes("localhost"));

	scutilOut = "HTTPEnable : 0\nHTTPSEnable : 0\n";
	const second = syncer.sync({ force: true });
	assert.equal(second.httpProxy, "http://user-custom:9999");
	assert.equal(second.httpsProxy, null);
	assert.equal(env.HTTPS_PROXY, undefined);
});

test("sendViaHttpProxy：通过系统代理转发请求、剔除 Accept-Encoding 并跟随 302 重定向", async t => {
	const seen = [];
	const proxyServer = createServer((req, res) => {
		seen.push({ url: req.url, acceptEncoding: req.headers["accept-encoding"] });
		if (req.url === "http://proxied.example.test/start") {
			res.writeHead(302, { Location: "http://proxied.example.test/final" });
			res.end();
			return;
		}
		res.writeHead(200, { "Content-Type": "text/plain" });
		res.end("proxied-ok");
	});
	await new Promise(resolve => proxyServer.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise(resolve => proxyServer.close(resolve)));

	const proxyPort = proxyServer.address().port;
	const prevHttp = process.env.HTTP_PROXY;
	const prevHttps = process.env.HTTPS_PROXY;
	const prevNoProxy = process.env.NO_PROXY;
	delete process.env.HTTP_PROXY;
	delete process.env.HTTPS_PROXY;

	macEnv.setAllowExternal(true);
	macEnv.setProxySync(
		createSystemProxySync({
			platform: "darwin",
			execScutil: () => `HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : ${proxyPort}\n`,
			ttlMs: 0,
		}),
	);
	t.after(() => {
		macEnv.setProxySync(null);
		macEnv.setAllowExternal(false);
		if (prevHttp === undefined) delete process.env.HTTP_PROXY;
		else process.env.HTTP_PROXY = prevHttp;
		if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
		else process.env.HTTPS_PROXY = prevHttps;
		if (prevNoProxy === undefined) delete process.env.NO_PROXY;
		else process.env.NO_PROXY = prevNoProxy;
	});

	const result = await new Promise((resolve, reject) => {
		globalThis.$httpClient.get(
			{ url: "http://proxied.example.test/start", headers: { "Accept-Encoding": "gzip, deflate" } },
			(err, response, body) => {
				if (err) reject(new Error(String(err)));
				else resolve({ status: response.status, body });
			},
		);
	});

	assert.equal(result.status, 200);
	assert.equal(result.body, "proxied-ok");
	assert.deepEqual(seen, [
		{ url: "http://proxied.example.test/start", acceptEncoding: undefined },
		{ url: "http://proxied.example.test/final", acceptEncoding: undefined },
	]);
});

test("createDiskStore 与 loadOrCreateBridgeConfig：持久化、0600 权限、删除与 4MB 上限", () => {
	const dir = mkdtempSync(join(tmpdir(), "siri-llm-store-"));
	try {
		const cfgPath = join(dir, "sub", "bridge.json");
		const cfg1 = loadOrCreateBridgeConfig(cfgPath);
		const cfg2 = loadOrCreateBridgeConfig(cfgPath);
		assert.deepEqual(cfg1, cfg2);
		assert.equal(cfg1.port, 17840);
		assert.equal(statSync(cfgPath).mode & 0o777, 0o600);

		const storePath = join(dir, "sub", "store.json");
		const s1 = createDiskStore(storePath);
		assert.equal(s1.write('{"Provider":"claude"}', "SiriLLMSettings"), true);
		assert.equal(s1.write("x".repeat(4_000_001), "TooBig"), false);
		assert.equal(statSync(storePath).mode & 0o777, 0o600);

		const s2 = createDiskStore(storePath);
		assert.equal(s2.read("SiriLLMSettings"), '{"Provider":"claude"}');
		assert.equal(s2.read("TooBig"), null);

		assert.equal(s2.write(null, "SiriLLMSettings"), true);
		assert.equal(createDiskStore(storePath).read("SiriLLMSettings"), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("/bridge/* 安全校验：Bearer 鉴权、拒绝浏览器 Origin、限制超大请求体", async t => {
	const dir = makeTempDir(t);
	const token = "test-bridge-secret-token";
	const bridge = await startBridgeServer({
		port: 0,
		token,
		storePath: join(dir, "store.json"),
		imageOutDir: join(dir, "images"),
		allowExternal: false,
	});
	t.after(() => bridge.close());

	const unauth = await fetch(`${bridge.url}/bridge/health`);
	assert.equal(unauth.status, 401);

	const wrongToken = await fetch(`${bridge.url}/bridge/health`, {
		headers: { Authorization: "Bearer wrong-token" },
	});
	assert.equal(wrongToken.status, 401);

	const withOrigin = await fetch(`${bridge.url}/bridge/health`, {
		headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example" },
	});
	assert.equal(withOrigin.status, 403);

	const tooBig = await fetch(`${bridge.url}/bridge/generate`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify({ text: "a".repeat(4 * 1024 * 1024 + 64) }),
	});
	assert.equal(tooBig.status, 413);
});

test("Web 设置面板保存模型 → /bridge/health → /bridge/test → Siri 对话与 Writing Tools 全链路", async t => {
	const dir = makeTempDir(t);
	const upstream = await startUpstream((req, res) => {
		const path = req.url.split("?")[0];
		if (!path.endsWith("/chat/completions")) return reply(res, { error: { message: `unexpected ${path}` } }, 404);
		const userMsg = req.body.messages.filter(m => m.role === "user").at(-1)?.content ?? "";
		const sysMsg = req.body.messages.find(m => m.role === "system")?.content ?? "";
		if (userMsg.includes("pong")) {
			return reply(res, { choices: [{ message: { content: "pong" } }] });
		}
		if (sysMsg.includes("@@@")) {
			return reply(res, { choices: [{ message: { content: `润色结果：${userMsg}\n@@@\n更简短\n更正式\n更口语` } }] });
		}
		return reply(res, { choices: [{ message: { content: `Siri 收到：${userMsg}` } }] });
	});
	t.after(() => upstream.close());

	const token = "bridge-token-chat";
	const bridge = await startBridgeServer({
		port: 0,
		token,
		storePath: join(dir, "store.json"),
		imageOutDir: join(dir, "images"),
		allowExternal: false,
	});
	t.after(() => bridge.close());

	const panelToken = await openPanelSession(bridge.url);
	const saveRes = await fetch(`${bridge.url}/siri-llm/api/save`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "X-Siri-Token": panelToken },
		body: JSON.stringify({
			set: {
				Provider: "relay",
				RelayURL: `${upstream.url}/v1`,
				RelayModel: "claude-sonnet-4-5",
				RelayKey: "sk-local-test",
			},
		}),
	});
	assert.equal(saveRes.status, 200);
	const savedJson = await saveRes.json();
	assert.equal(savedJson.ok, true);

	const health = await fetch(`${bridge.url}/bridge/health`, {
		headers: { Authorization: `Bearer ${token}` },
	}).then(r => r.json());
	assert.equal(health.configured, true);
	assert.equal(health.provider, "relay");
	assert.equal(health.model, "claude-sonnet-4-5");

	const testRes = await fetch(`${bridge.url}/bridge/test`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
	}).then(r => r.json());
	assert.equal(testRes.ok, true);
	assert.equal(testRes.reply, "pong");

	const chatRes = await fetch(`${bridge.url}/bridge/generate`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			text: "Ask Siri LLM 今天适合学习什么？",
			selectedText: "Swift 并发",
			writingTools: false,
		}),
	});
	assert.equal(chatRes.status, 200);
	const chatEvents = await readNdjson(chatRes);
	const chatText = chatEvents.filter(e => e.text).map(e => e.text).join("");
	assert.equal(chatText, "Siri 收到：今天适合学习什么？\n\nSwift 并发");
	assert.equal(chatEvents.at(-1).done, true);
	assert.ok(chatEvents.at(-1).sessionId?.startsWith("sess_"));

	const writeRes = await fetch(`${bridge.url}/bridge/generate`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			text: "改写得更精炼",
			selectedText: "原文内容",
			writingTools: true,
		}),
	});
	assert.equal(writeRes.status, 200);
	const writeEvents = await readNdjson(writeRes);
	const writeText = writeEvents.filter(e => e.text).map(e => e.text).join("");
	assert.equal(writeText, "润色结果：改写得更精炼\n\n原文内容");
	assert.equal(writeEvents.at(-1).done, true);
});

test("画图全链路：调用 generate_image 落盘到 Pictures 目录并通过 /images/<id>.png 返回字节", async t => {
	const dir = makeTempDir(t);
	const pngBytes = fakePng(320, 200, 12);
	const upstream = await startUpstream((req, res) => {
		const path = req.url.split("?")[0];
		if (path.endsWith("/chat/completions")) {
			return reply(res, {
				choices: [
					{
						message: {
							content: "",
							tool_calls: [
								{
									id: "call_1",
									type: "function",
									function: {
										name: "generate_image",
										arguments: JSON.stringify({ prompt: "a cozy cat on a macbook", caption: "画好了一只猫咪" }),
									},
								},
							],
						},
					},
				],
			});
		}
		if (path.endsWith("/images/generations")) {
			return reply(res, { data: [{ b64_json: Buffer.from(pngBytes).toString("base64") }] });
		}
		return reply(res, { error: { message: `unexpected ${path}` } }, 404);
	});
	t.after(() => upstream.close());

	const token = "bridge-token-image";
	const imageOutDir = join(dir, "Pictures");
	const bridge = await startBridgeServer({
		port: 0,
		token,
		storePath: join(dir, "store.json"),
		imageOutDir,
		allowExternal: false,
	});
	t.after(() => bridge.close());

	const panelToken = await openPanelSession(bridge.url);
	await fetch(`${bridge.url}/siri-llm/api/save`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "X-Siri-Token": panelToken },
		body: JSON.stringify({
			set: {
				Provider: "relay",
				RelayURL: `${upstream.url}/v1`,
				RelayModel: "gpt-4o",
				RelayKey: "sk-img",
				ImageProvider: "relay",
				ImageModel: "gpt-image-1",
			},
		}),
	});

	const genRes = await fetch(`${bridge.url}/bridge/generate`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify({ text: "帮我画一只趴在 MacBook 上的猫", writingTools: false }),
	});
	assert.equal(genRes.status, 200);
	const events = await readNdjson(genRes);
	const text = events.filter(e => e.text).map(e => e.text).join("");
	assert.ok(text.includes("画好了一只猫咪"));
	assert.ok(text.includes("图片已保存："));

	const savedFiles = readdirSync(imageOutDir);
	assert.equal(savedFiles.length, 1);
	assert.deepEqual(new Uint8Array(readFileSync(join(imageOutDir, savedFiles[0]))), pngBytes);

	const previewPath = /\/images\/([0-9a-f]+\.png)/.exec(text)?.[0];
	assert.ok(previewPath, `Expected local preview path in ${text}`);
	const served = await fetch(`${bridge.url}${previewPath}`);
	assert.equal(served.status, 200);
	assert.equal(served.headers.get("content-type"), "image/png");
	assert.deepEqual(new Uint8Array(await served.arrayBuffer()), pngBytes);
});

test("Antigravity CLI (agy) 本地 OpenAI 中转：列出模型并调用 Claude 模型回答 Siri 请求", async t => {
	const dir = makeTempDir(t);
	const mockAgy = join(dir, "agy");
	writeFileSync(
		mockAgy,
		`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "models") {
  console.log("claude-sonnet-5-5\\nclaude-sonnet-4-5\\ngemini-4-neon");
  process.exit(0);
}
const modelIdx = args.indexOf("--model");
const promptIdx = args.indexOf("-p");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "default";
const prompt = promptIdx >= 0 ? args[promptIdx + 1] : "";
console.log("AGY[" + model + "] -> " + prompt.split("\\n").pop());
`,
		"utf8",
	);
	chmodSync(mockAgy, 0o755);

	const token = "bridge-token-agy";
	const bridge = await startBridgeServer({
		port: 0,
		token,
		storePath: join(dir, "store.json"),
		imageOutDir: join(dir, "images"),
		agyPath: mockAgy,
		allowExternal: false,
	});
	t.after(() => bridge.close());

	const modelsRes = await fetch(`${bridge.url}/agy/v1/models`).then(r => r.json());
	assert.equal(modelsRes.object, "list");
	assert.ok(modelsRes.data.some(item => item.id === "claude-sonnet-5-5"));

	const panelToken = await openPanelSession(bridge.url);
	const saveRes = await fetch(`${bridge.url}/siri-llm/api/save`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "X-Siri-Token": panelToken },
		body: JSON.stringify({
			set: {
				Provider: "relay",
				RelayURL: `${bridge.url}/agy/v1`,
				RelayModel: "claude-sonnet-5-5",
			},
		}),
	});
	assert.equal(saveRes.status, 200);

	const genRes = await fetch(`${bridge.url}/bridge/generate`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify({ text: "用一句话解释 Swift Actor", writingTools: false }),
	});
	assert.equal(genRes.status, 200);
	const events = await readNdjson(genRes);
	const text = events.filter(e => e.text).map(e => e.text).join("");
	assert.ok(text.includes("AGY[claude-sonnet-5-5] -> 用一句话解释 Swift Actor"));
});

test("打包产物 bridge.bundle.mjs 子进程冒烟测试：独立启动并响应 /bridge/health 与网页设置面板", async t => {
	const dir = makeTempDir(t);
	const bundleFile = join(dir, "bridge.bundle.mjs");
	await buildBridge({ outfile: bundleFile, logLevel: "silent" });
	assert.ok(existsSync(bundleFile));

	const cfgPath = join(dir, "bridge.json");
	const storePath = join(dir, "store.json");
	writeFileSync(cfgPath, JSON.stringify({ port: 0, token: "smoke-test-token-123456" }));

	const child = spawn(process.execPath, [bundleFile], {
		env: {
			...process.env,
			SIRI_LLM_BRIDGE_CONFIG: cfgPath,
			SIRI_LLM_STORE: storePath,
			SIRI_LLM_IMAGES: join(dir, "images"),
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	t.after(() => {
		if (!child.killed) child.kill("SIGTERM");
	});

	const listenUrl = await new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => reject(new Error(`Timeout waiting for bridge startup. stderr=${stderr}`)), 8000);
		child.stdout.on("data", chunk => {
			stdout += chunk.toString("utf8");
			const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
			if (match) {
				clearTimeout(timer);
				resolve(match[1]);
			}
		});
		child.stderr.on("data", chunk => {
			stderr += chunk.toString("utf8");
		});
		child.on("exit", code => {
			clearTimeout(timer);
			reject(new Error(`Child exited early with code ${code}: ${stderr}`));
		});
	});

	const health = await fetch(`${listenUrl}/bridge/health`, {
		headers: { Authorization: "Bearer smoke-test-token-123456" },
	}).then(r => r.json());
	assert.equal(health.ok, true);

	const panelToken = await openPanelSession(listenUrl);
	const view = await fetch(`${listenUrl}/siri-llm/api/state`, {
		method: "POST",
		headers: { "X-Siri-Token": panelToken },
		body: "{}",
	}).then(r => r.json());
	assert.equal(view.ok, true);
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.equal(view.version, pkg.version);
});
