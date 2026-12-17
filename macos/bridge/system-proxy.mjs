import { execFileSync } from "node:child_process";

const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"];

const formatProxyHost = host => (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);

function readEntry(lines, key) {
	const prefix = `${key} :`;
	for (const raw of lines) {
		const line = raw.trim();
		if (line.startsWith(prefix)) return line.slice(prefix.length).trim();
	}
	return "";
}

function buildProxyUrl(enabled, host, port) {
	if (enabled !== "1") return null;
	const cleanHost = host.trim();
	const portNum = Number.parseInt(port, 10);
	if (!cleanHost || !Number.isFinite(portNum) || portNum <= 0 || portNum > 65535) return null;
	return `http://${formatProxyHost(cleanHost)}:${portNum}`;
}

/**
 * Parses `scutil --proxy` dictionary output into HTTP and HTTPS proxy URLs.
 * @param {string} output Raw stdout from `scutil --proxy`
 * @returns {{httpProxy: string | null, httpsProxy: string | null}}
 */
export function parseScutilProxy(output) {
	const lines = String(output ?? "").split(/\r?\n/);
	const httpProxy = buildProxyUrl(readEntry(lines, "HTTPEnable"), readEntry(lines, "HTTPProxy"), readEntry(lines, "HTTPPort"));
	const httpsProxy = buildProxyUrl(readEntry(lines, "HTTPSEnable"), readEntry(lines, "HTTPSProxy"), readEntry(lines, "HTTPSPort"));
	return { httpProxy, httpsProxy };
}

function mergeNoProxy(raw = "") {
	const items = String(raw)
		.split(",")
		.map(item => item.trim())
		.filter(Boolean);
	for (const host of LOOPBACK_NO_PROXY) {
		if (!items.includes(host)) items.push(host);
	}
	return items.join(",");
}

/**
 * Returns true if `hostname` matches an entry in a comma-separated `NO_PROXY` list.
 * @param {string} hostname Target hostname (without brackets or port)
 * @param {string} noProxy Comma-separated NO_PROXY rules
 * @returns {boolean}
 */
export function shouldBypassProxy(hostname, noProxy = "") {
	const host = String(hostname ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
	if (!host) return true;
	const rules = String(noProxy)
		.split(",")
		.map(r => r.trim().replace(/^\[|\]$/g, "").toLowerCase())
		.filter(Boolean);
	for (const rule of rules) {
		if (rule === "*") return true;
		const bare = rule.startsWith(".") ? rule.slice(1) : rule;
		if (host === bare || host.endsWith(`.${bare}`)) return true;
	}
	return false;
}

/**
 * Creates a throttled macOS `scutil --proxy` synchronizer for HTTP_PROXY / HTTPS_PROXY / NO_PROXY.
 * Never overwrites user-supplied proxy environment variables.
 * @param {{platform?: string, execScutil?: () => string, env?: Record<string, string | undefined>, ttlMs?: number}} [options]
 */
export function createSystemProxySync({ platform = process.platform, execScutil, env = process.env, ttlMs = 5000 } = {}) {
	const hasCustomExec = typeof execScutil === "function";
	const readScutil = hasCustomExec
		? execScutil
		: () => execFileSync("/usr/sbin/scutil", ["--proxy"], { encoding: "utf8", timeout: 1500 });
	const managed = new Set();
	let lastAt = 0;
	let cached = { httpProxy: null, httpsProxy: null };

	function applyKey(key, value) {
		const lower = key.toLowerCase();
		const userSet = Boolean((env[key] || env[lower]) && !managed.has(key));
		if (userSet) return;
		if (value) {
			env[key] = value;
			managed.add(key);
		} else if (managed.has(key)) {
			delete env[key];
			managed.delete(key);
		}
	}

	function sync({ force = false } = {}) {
		env.NO_PROXY = mergeNoProxy(env.NO_PROXY || env.no_proxy || "");
		if (platform === "darwin" || hasCustomExec) {
			const now = Date.now();
			if (force || now - lastAt >= ttlMs || lastAt === 0) {
				lastAt = now;
				try {
					cached = parseScutilProxy(readScutil());
				} catch {
					// Keep previous cached proxy settings if scutil temporarily fails.
				}
			}
			applyKey("HTTP_PROXY", cached.httpProxy);
			applyKey("HTTPS_PROXY", cached.httpsProxy);
		}
		return {
			httpProxy: env.HTTP_PROXY || env.http_proxy || null,
			httpsProxy: env.HTTPS_PROXY || env.https_proxy || null,
		};
	}

	return { sync };
}
