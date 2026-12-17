import { execFile, spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_AGY_MODELS = [
	"claude-sonnet-5-5",
	"claude-sonnet-4-5",
	"gemini-4-neon",
	"gemini-4-carbon",
	"gemini-4-hydrogen",
];

function isExecutable(filePath) {
	if (!filePath) return false;
	try {
		accessSync(filePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Finds the Antigravity CLI (`agy`) binary on macOS/Linux.
 * @param {string} [savedPath] Optional explicit path override
 * @returns {string | null}
 */
export function findAgyExecutable(savedPath = process.env.SIRI_LLM_AGY_BIN) {
	const candidates = [
		savedPath,
		"/opt/homebrew/bin/agy",
		"/usr/local/bin/agy",
		join(homedir(), ".local/bin/agy"),
		join(homedir(), ".antigravity/bin/agy"),
		...(process.env.PATH ?? "").split(":").filter(Boolean).map(dir => join(dir, "agy")),
	];
	for (const candidate of candidates) {
		if (isExecutable(candidate)) return candidate;
	}
	return null;
}

function contentToText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => {
			if (typeof part === "string") return part;
			if (part?.type === "text" && typeof part.text === "string") return part.text;
			if (part?.type === "image_url") return "[图片附件]";
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

/**
 * Formats an OpenAI `messages` array into a single clean text prompt for `agy -p`.
 * @param {Array<{role?: string, content?: unknown}>} messages
 * @returns {string}
 */
export function formatMessagesForCli(messages) {
	const list = Array.isArray(messages) ? messages : [];
	const systemParts = [];
	const turns = [];
	for (const msg of list) {
		const text = contentToText(msg?.content).trim();
		if (!text) continue;
		const role = msg?.role === "system" ? "system" : msg?.role === "assistant" ? "assistant" : "user";
		if (role === "system") systemParts.push(text);
		else turns.push({ role, text });
	}
	const sections = [];
	if (systemParts.length) {
		sections.push(`[System Instructions]\n${systemParts.join("\n\n")}`);
	}
	if (turns.length === 1 && turns[0].role === "user" && !systemParts.length) {
		return turns[0].text;
	}
	if (turns.length === 1 && turns[0].role === "user") {
		sections.push(turns[0].text);
	} else if (turns.length > 0) {
		sections.push(
			turns
				.map(t => `${t.role === "assistant" ? "Assistant" : "User"}: ${t.text}`)
				.join("\n\n"),
		);
	}
	return sections.join("\n\n").trim();
}

function listAgyModels(exe) {
	return new Promise(resolve => {
		if (!exe) return resolve(DEFAULT_AGY_MODELS);
		execFile(exe, ["models"], { encoding: "utf8", timeout: 10_000 }, (err, stdout) => {
			if (err || !stdout) return resolve(DEFAULT_AGY_MODELS);
			const parsed = [];
			for (const rawLine of stdout.split(/\r?\n/)) {
				const line = rawLine.trim();
				if (!line || /^[-=]+$/.test(line) || /^(?:model|id|name)\b/i.test(line)) continue;
				const token = line.split(/\s+/)[0];
				if (/^[a-z0-9][a-z0-9._:/-]{1,80}$/i.test(token)) parsed.push(token);
			}
			const merged = [...new Set([...parsed, ...DEFAULT_AGY_MODELS])];
			resolve(merged);
		});
	});
}

function runAgyPrompt(exe, { model, prompt, timeoutMs }) {
	return new Promise((resolve, reject) => {
		const workdir = mkdtempSync(join(tmpdir(), "siri-llm-agy-"));
		const args = [
			...(model ? ["--model", String(model)] : []),
			"-p",
			prompt,
			"--output-format",
			"text",
			"--disable-slash-commands",
		];
		const child = spawn(exe, args, { cwd: workdir, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let settled = false;

		const cleanup = () => {
			clearTimeout(timer);
			try {
				rmSync(workdir, { recursive: true, force: true });
			} catch {
				// Ignore cleanup errors.
			}
		};

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill("SIGKILL");
			cleanup();
			reject(new Error("Antigravity CLI 调用超时"));
		}, timeoutMs);

		child.stdout.on("data", chunk => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", chunk => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", err => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		});
		child.on("close", code => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve({ code, stdout, stderr });
		});

		return {
			cancel: () => {
				if (settled) return;
				settled = true;
				child.kill("SIGTERM");
				cleanup();
			},
		};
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

/**
 * Handles OpenAI-compatible loopback relay requests backed by Antigravity CLI (`agy`).
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {string} bodyText
 * @param {{agyPath?: string, timeoutMs?: number}} [options]
 */
export async function handleAgyRelay(req, res, bodyText, { agyPath, timeoutMs = 120_000 } = {}) {
	if (req.headers.origin) {
		return sendJson(res, 403, { error: { message: "Forbidden origin" } });
	}
	const pathname = (req.url ?? "").split("?")[0];
	const exe = findAgyExecutable(agyPath);

	if (req.method === "GET" && pathname === "/agy/v1/models") {
		const ids = await listAgyModels(exe);
		return sendJson(res, 200, {
			object: "list",
			data: ids.map(id => ({ id, object: "model", owned_by: "antigravity" })),
		});
	}

	if (req.method === "POST" && pathname === "/agy/v1/chat/completions") {
		if (!exe) {
			return sendJson(res, 503, {
				error: { message: "未找到 Antigravity CLI (agy)，请先在 Mac 安装并执行 agy login。" },
			});
		}
		let payload;
		try {
			payload = JSON.parse(bodyText || "{}");
		} catch {
			return sendJson(res, 400, { error: { message: "Invalid JSON body" } });
		}
		const prompt = formatMessagesForCli(payload.messages);
		if (!prompt) {
			return sendJson(res, 400, { error: { message: "messages 不能为空" } });
		}
		const model = typeof payload.model === "string" && payload.model.trim() ? payload.model.trim() : "";
		try {
			const result = await runAgyPrompt(exe, { model, prompt, timeoutMs });
			if (result.code !== 0) {
				const reason = (result.stderr || result.stdout || "agy 调用失败").trim().slice(0, 300);
				return sendJson(res, 502, { error: { message: reason } });
			}
			const content = result.stdout.trim();
			return sendJson(res, 200, {
				id: `chatcmpl-agy-${Date.now()}`,
				object: "chat.completion",
				created: Math.floor(Date.now() / 1000),
				model: model || "default",
				choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
			});
		} catch (error) {
			return sendJson(res, 502, { error: { message: error?.message ?? String(error) } });
		}
	}

	return sendJson(res, 404, { error: { message: `Unsupported agy relay route: ${req.method} ${pathname}` } });
}
