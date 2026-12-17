import { macEnv } from "./env-bootstrap.mjs";

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { ENTRY_PATH, IMAGE_HOST, IMAGE_PATH, OAUTH_HOST, SIRI_HOST } from "../../src/constants.mjs";
import { resolveConfig } from "../../src/config.mjs";
import { run as runMain } from "../../src/main.mjs";
import { run as runImage } from "../../src/serve-image.mjs";
import { loadArgs } from "../../src/settings.mjs";
import { splitText } from "../../src/siri.mjs";
import { recordTest } from "../../src/state.mjs";
import { testModel } from "../../src/test-model.mjs";
import { run as runWeb } from "../../src/web.mjs";
import { findAgyExecutable, handleAgyRelay } from "./agy-relay.mjs";
import { extractSiriOutcome } from "./sse-extract.mjs";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_PORT = 17840;
const WEB_ORIGIN = `https://${OAUTH_HOST}`;
const SIRI_NEW_URL = `https://${SIRI_HOST}/v1/sessions/responses`;
const WAKE_RE = new RegExp(`^\\s*(?:ask|hey|\\u95ee|\\u8ba9)\\s*siri\\s*llm[,\\uff0c:\\uff1a\\s]*`, "i");

/**
 * Loads `{ port, token }` from disk or generates a fresh random token with 0600 permissions.
 * @param {string} configPath
 * @returns {{port: number, token: string}}
 */
export function loadOrCreateBridgeConfig(configPath) {
	if (configPath && existsSync(configPath)) {
		const parsed = JSON.parse(readFileSync(configPath, "utf8"));
		if (typeof parsed?.port === "number" && typeof parsed?.token === "string" && parsed.token.length >= 16) {
			return { port: parsed.port, token: parsed.token };
		}
	}
	const created = { port: DEFAULT_PORT, token: randomBytes(32).toString("hex") };
	if (configPath) {
		mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
		writeFileSync(configPath, `${JSON.stringify(created, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		chmodSync(configPath, 0o600);
	}
	return created;
}

function verifyBearer(authHeader, expectedToken) {
	if (typeof authHeader !== "string" || !expectedToken) return false;
	const prefix = "Bearer ";
	if (!authHeader.startsWith(prefix)) return false;
	const provided = Buffer.from(authHeader.slice(prefix.length), "utf8");
	const expected = Buffer.from(expectedToken, "utf8");
	if (provided.length !== expected.length) return false;
	return timingSafeEqual(provided, expected);
}

class PayloadTooLargeError extends Error {}

function readRequestBody(req, limit = MAX_BODY_BYTES) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let total = 0;
		let tooLarge = false;
		req.on("data", chunk => {
			if (tooLarge) return;
			total += chunk.length;
			if (total > limit) {
				tooLarge = true;
				reject(new PayloadTooLargeError("Payload Too Large"));
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (!tooLarge) resolve(Buffer.concat(chunks).toString("utf8"));
		});
		req.on("error", err => {
			if (!tooLarge) reject(err);
		});
	});
}

function sendJson(res, status, data) {
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
	});
	res.end(JSON.stringify(data));
}

function cleanPrompt(text, writingTools) {
	const raw = String(text ?? "").trim();
	if (writingTools || !raw) return raw;
	return raw.replace(WAKE_RE, "").trim() || raw;
}

/**
 * Starts the macOS Siri LLM local bridge & Web Settings Panel server on 127.0.0.1.
 */
export async function startBridgeServer({
	port = DEFAULT_PORT,
	host = "127.0.0.1",
	token,
	storePath,
	imageOutDir,
	agyPath,
	allowExternal = true,
	route,
} = {}) {
	if (!token) throw new Error("Bridge token is required");
	if (storePath !== undefined) macEnv.configureStore(storePath);
	macEnv.setAllowExternal(allowExternal);
	macEnv.setRoute(route ?? (url => url));

	const effectiveImageOutDir = imageOutDir ?? join(homedir(), "Pictures", "SiriLLM");
	let queue = Promise.resolve();
	const runExclusive = fn => {
		const job = queue.then(fn);
		queue = job.catch(() => {});
		return job;
	};

	function invokeScript(runner, request) {
		return runExclusive(async () => {
			macEnv.done.length = 0;
			globalThis.$request = request;
			globalThis.$argument = "";
			await runner();
			return macEnv.done.at(-1)?.response ?? null;
		});
	}

	const server = createServer(async (req, res) => {
		const rawUrl = req.url ?? "/";
		const pathname = rawUrl.split("?")[0];
		let actualPort = server.address()?.port ?? port;

		try {
			if (pathname.startsWith("/bridge/")) {
				if (req.headers.origin) {
					return sendJson(res, 403, { ok: false, error: "Forbidden origin" });
				}
				if (!verifyBearer(req.headers.authorization, token)) {
					return sendJson(res, 401, { ok: false, error: "Unauthorized" });
				}
			}

			if (req.method === "GET" && pathname === "/bridge/health") {
				const cfg = await runExclusive(() => resolveConfig(loadArgs()));
				const detectedAgy = findAgyExecutable(agyPath);
				return sendJson(res, 200, {
					ok: true,
					port: actualPort,
					configured: Boolean(cfg.ok),
					provider: cfg.provider ?? null,
					label: cfg.label ?? null,
					model: cfg.model ?? null,
					error: cfg.ok ? null : cfg.error,
					agyPath: detectedAgy ?? null,
					agyRelayUrl: `http://127.0.0.1:${actualPort}/agy/v1`,
				});
			}

			if (req.method === "POST" && pathname === "/bridge/test") {
				const result = await runExclusive(async () => {
					const cfg = resolveConfig(loadArgs());
					if (!cfg.ok) return { ok: false, error: cfg.error };
					const tested = await testModel(cfg);
					recordTest(tested);
					return { ...tested, label: cfg.label };
				});
				return sendJson(res, 200, result);
			}

			let bodyText = "";
			if (req.method !== "GET" && req.method !== "HEAD") {
				try {
					bodyText = await readRequestBody(req);
				} catch (err) {
					if (err instanceof PayloadTooLargeError) {
						return sendJson(res, 413, { ok: false, error: "Payload Too Large" });
					}
					throw err;
				}
			}

			if (pathname.startsWith("/agy/v1/")) {
				return await handleAgyRelay(req, res, bodyText, { agyPath });
			}

			if (req.method === "POST" && pathname === "/bridge/generate") {
				let payload;
				try {
					payload = JSON.parse(bodyText || "{}");
				} catch {
					return sendJson(res, 400, { ok: false, error: "Invalid JSON body" });
				}
				const writingTools = Boolean(payload.writingTools);
				const hasAttachments = Boolean(payload.hasAttachments);
				const selectedText = typeof payload.selectedText === "string" ? payload.selectedText.trim() : "";
				const cleanedText = cleanPrompt(payload.text, writingTools);
				const combined = cleanedText && selectedText ? `${cleanedText}\n\n${selectedText}` : (cleanedText || selectedText);
				const sessionId = typeof payload.sessionId === "string" && /^[\w-]+$/.test(payload.sessionId) ? payload.sessionId : "";

				res.writeHead(200, {
					"Content-Type": "application/x-ndjson; charset=utf-8",
					"Cache-Control": "no-store",
					"X-Content-Type-Options": "nosniff",
				});

				if (!combined) {
					const msg = hasAttachments ? "当前 macOS 扩展暂不支持直接读取文件附件，请输入文字提问。" : "请输入要提问或改写的内容。";
					res.write(`${JSON.stringify({ text: msg })}\n`);
					res.end(`${JSON.stringify({ done: true })}\n`);
					return;
				}

				const targetUrl = sessionId ? `https://${SIRI_HOST}/v1/sessions/${sessionId}/responses` : SIRI_NEW_URL;
				const siriPayload = writingTools
					? {
							configuration: { response_configuration_group_id: "compose_none" },
							response_format: { json_schema: { content_property: "body" } },
							input: [{ type: "message", message: { role: "user", content: [{ type: "text", text: combined }] } }],
						}
					: {
							configuration: { response_configuration_group_id: "siri.multimodal.noRTI" },
							input: [{ type: "message", message: { role: "user", content: [{ type: "text", text: combined }] } }],
						};

				const scriptRes = await invokeScript(runMain, {
					url: targetUrl,
					method: "POST",
					headers: { "user-agent": writingTools ? "WritingTools (Mac - Version 27.3.0)" : "Siri (Mac - Version 27.3.0)" },
					body: JSON.stringify(siriPayload),
				});

				if (!scriptRes?.body) {
					res.write(`${JSON.stringify({ text: "该功能当前在 Siri LLM 设置面板中已关闭，请打开网页设置面板将其开启。" })}\n`);
					res.end(`${JSON.stringify({ done: true })}\n`);
					return;
				}

				const outcome = extractSiriOutcome(scriptRes.body, { mode: writingTools ? "compose" : "chat" });
				let finalText = outcome.text;

				if (!writingTools && outcome.imageUrl && outcome.imageFilename) {
					const imgRes = await invokeScript(runImage, {
						url: outcome.imageUrl,
						method: "GET",
						headers: {},
					});
					if (imgRes?.status === 200 && imgRes.body) {
						mkdirSync(effectiveImageOutDir, { recursive: true });
						const savedFile = join(effectiveImageOutDir, `${Date.now()}-${outcome.imageFilename}`);
						writeFileSync(savedFile, Buffer.from(imgRes.body));
						finalText += `\n\n图片已保存：${savedFile}\n本地预览：http://127.0.0.1:${actualPort}/images/${outcome.imageFilename}`;
					}
				}

				if (!writingTools && outcome.citations.length > 0) {
					const sourceLines = outcome.citations.map(item => `- ${item.title ? `${item.title}：` : ""}${item.url}`).join("\n");
					finalText += `\n\n参考来源：\n${sourceLines}`;
				}

				if (!writingTools && hasAttachments) {
					finalText = `[提示：已忽略附件，仅根据文字内容回答]\n\n${finalText}`;
				}

				for (const chunk of splitText(finalText, 60)) {
					res.write(`${JSON.stringify({ text: chunk })}\n`);
				}
				res.end(`${JSON.stringify({ done: true, sessionId: outcome.sessionId })}\n`);
				return;
			}

			const imageMatch = /^\/images\/([0-9a-f]+\.(?:png|jpg|webp))(?:\?.*)?$/i.exec(rawUrl);
			if (req.method === "GET" && imageMatch) {
				const imgRes = await invokeScript(runImage, {
					url: `https://${IMAGE_HOST}${IMAGE_PATH}${imageMatch[1]}`,
					method: "GET",
					headers: {},
				});
				if (!imgRes) {
					res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
					res.end("Not Found");
					return;
				}
				res.writeHead(imgRes.status, imgRes.headers);
				res.end(Buffer.from(imgRes.body));
				return;
			}

			const webUrl = rawUrl === "/" ? ENTRY_PATH : rawUrl;
			const webRes = await invokeScript(runWeb, {
				url: `${WEB_ORIGIN}${webUrl}`,
				method: req.method,
				headers: req.headers,
				body: bodyText || undefined,
			});
			if (!webRes) {
				res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
				res.end("Web panel handler did not produce a response");
				return;
			}
			const headers = { ...webRes.headers };
			if (headers.Location) headers.Location = String(headers.Location).replace(WEB_ORIGIN, "");
			res.writeHead(webRes.status, headers);
			res.end(webRes.body);
		} catch (error) {
			if (!res.headersSent) {
				sendJson(res, 500, { ok: false, error: error?.message ?? String(error) });
			} else {
				res.end(`${JSON.stringify({ error: error?.message ?? String(error) })}\n`);
			}
		}
	});

	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			resolve();
		});
	});

	const actualPort = server.address().port;
	return {
		server,
		port: actualPort,
		url: `http://${host}:${actualPort}`,
		close: () => new Promise(resolve => server.close(() => resolve())),
	};
}

function defaultAppSupportDir() {
	return process.platform === "darwin"
		? join(homedir(), "Library", "Application Support", "com.sirillm.macos")
		: join(homedir(), ".local", "share", "siri-llm-macos");
}

const isCli = (() => {
	if (!process.argv[1]) return false;
	if (import.meta.url === pathToFileURL(process.argv[1]).href) return true;
	try {
		return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
	} catch {
		return false;
	}
})();
if (isCli) {
	const supportDir = defaultAppSupportDir();
	const configPath = process.env.SIRI_LLM_BRIDGE_CONFIG || join(supportDir, "bridge.json");
	const storePath = process.env.SIRI_LLM_STORE || join(supportDir, "store.json");
	const imageOutDir = process.env.SIRI_LLM_IMAGES || join(homedir(), "Pictures", "SiriLLM");
	const cfg = loadOrCreateBridgeConfig(configPath);
	const instance = await startBridgeServer({
		port: cfg.port,
		token: cfg.token,
		storePath,
		imageOutDir,
		allowExternal: true,
	});
	console.log(`Siri LLM macOS Bridge listening on ${instance.url}/`);
	const shutdown = async () => {
		await instance.close();
		process.exit(0);
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}
