import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname } from "node:path";
import tls from "node:tls";
import { createSystemProxySync, shouldBypassProxy } from "./system-proxy.mjs";

/**
 * Persistent `$persistentStore` backed by an atomic 0600 JSON file on disk.
 * Mirrors Surge's 4 MB single-value limit so large images chunk identically.
 * @param {string | null | undefined} filePath Path to JSON store file (null/undefined = in-memory only)
 * @param {{valueLimit?: number}} [options]
 */
export function createDiskStore(filePath, { valueLimit = 4_000_000 } = {}) {
	const map = new Map();
	if (filePath && existsSync(filePath)) {
		try {
			const raw = JSON.parse(readFileSync(filePath, "utf8"));
			if (raw && typeof raw === "object" && !Array.isArray(raw)) {
				for (const [k, v] of Object.entries(raw)) {
					if (typeof v === "string") map.set(k, v);
				}
			}
		} catch {
			// Start clean if file is corrupt; caller can still save fresh settings.
		}
	}

	function persist() {
		if (!filePath) return;
		const dir = dirname(filePath);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
		writeFileSync(tmp, JSON.stringify(Object.fromEntries(map), null, 2), { encoding: "utf8", mode: 0o600 });
		chmodSync(tmp, 0o600);
		renameSync(tmp, filePath);
	}

	return {
		map,
		read: key => map.get(key) ?? null,
		write(data, key) {
			if (data === null || data === undefined) {
				map.delete(key);
				persist();
				return true;
			}
			const str = String(data);
			if (str.length > valueLimit) return false;
			map.set(key, str);
			persist();
			return true;
		},
		clear() {
			map.clear();
			persist();
		},
	};
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function stripAcceptEncoding(headers = {}) {
	const out = {};
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() !== "accept-encoding" && v !== undefined) out[k] = v;
	}
	return out;
}

function sendViaHttpProxy(targetUrl, proxyUrl, { method, headers, body, timeoutMs, binaryMode, redirectsLeft = 3 }) {
	const cleanHeaders = stripAcceptEncoding(headers);
	const deadline = Date.now() + timeoutMs;
	return new Promise((resolve, reject) => {
		const proxy = new URL(proxyUrl);
		const isHttps = targetUrl.protocol === "https:";
		const targetPort = Number(targetUrl.port) || (isHttps ? 443 : 80);
		const proxyPort = Number(proxy.port) || 80;
		const proxyHeaders = {};
		if (proxy.username || proxy.password) {
			const cred = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
			proxyHeaders["Proxy-Authorization"] = `Basic ${Buffer.from(cred).toString("base64")}`;
		}

		let settled = false;
		const done = (err, val) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (err) reject(err);
			else resolve(val);
		};

		let activeReq = null;
		let activeTunnel = null;
		const timer = setTimeout(() => {
			activeReq?.destroy();
			activeTunnel?.destroy();
			done(new Error("The operation timed out."));
		}, timeoutMs);

		function handleResponse(res) {
			const chunks = [];
			res.on("data", chunk => chunks.push(chunk));
			res.on("end", () => {
				const status = res.statusCode ?? 502;
				const location = res.headers.location;
				if ((method === "GET" || method === "HEAD") && REDIRECT_STATUSES.has(status) && location && redirectsLeft > 0) {
					clearTimeout(timer);
					const nextTarget = new URL(Array.isArray(location) ? location[0] : String(location), targetUrl);
					const routedNext = routeFn(nextTarget.href);
					if (!allowExternal && !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?:[:/]|$)/i.test(routedNext)) {
						blocked.push(nextTarget.href);
						return done(new Error(`测试环境不允许访问外网：${nextTarget.href}`));
					}
					const remainingMs = Math.max(1000, deadline - Date.now());
					const nextProxy = resolveProxyForUrl(routedNext);
					const nextPromise = nextProxy
						? sendViaHttpProxy(nextProxy.targetUrl, nextProxy.proxyUrl, {
								method,
								headers: cleanHeaders,
								timeoutMs: remainingMs,
								binaryMode,
								redirectsLeft: redirectsLeft - 1,
							})
						: fetch(routedNext, {
								method,
								headers: cleanHeaders,
								signal: AbortSignal.timeout(remainingMs),
							}).then(async nextRes => ({
								status: nextRes.status,
								headers: Object.fromEntries(nextRes.headers),
								body: binaryMode ? new Uint8Array(await nextRes.arrayBuffer()) : await nextRes.text(),
							}));
					nextPromise.then(val => done(null, val), err => done(err));
					return;
				}
				const buf = Buffer.concat(chunks);
				const outHeaders = Object.fromEntries(
					Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v ?? "")]),
				);
				done(null, {
					status,
					headers: outHeaders,
					body: binaryMode ? new Uint8Array(buf) : buf.toString("utf8"),
				});
			});
			res.on("error", err => done(err));
		}

		if (!isHttps) {
			activeReq = http.request(
				{
					host: proxy.hostname,
					port: proxyPort,
					method,
					path: targetUrl.href,
					headers: { ...proxyHeaders, ...cleanHeaders, Host: targetUrl.host },
				},
				handleResponse,
			);
			activeReq.on("error", err => done(err));
			if (body !== undefined) activeReq.write(body);
			activeReq.end();
			return;
		}

		const authority = `${targetUrl.hostname}:${targetPort}`;
		activeTunnel = http.request({
			host: proxy.hostname,
			port: proxyPort,
			method: "CONNECT",
			path: authority,
			headers: { ...proxyHeaders, Host: authority },
		});
		activeTunnel.on("connect", (proxyRes, socket) => {
			if (proxyRes.statusCode !== 200) {
				socket.destroy();
				return done(new Error(`Proxy CONNECT failed with HTTP ${proxyRes.statusCode}`));
			}
			activeReq = https.request(
				{
					host: targetUrl.hostname,
					port: targetPort,
					path: targetUrl.pathname + targetUrl.search,
					method,
					headers: cleanHeaders,
					createConnection: () => tls.connect({ socket, servername: targetUrl.hostname, ALPNProtocols: ["http/1.1"] }),
				},
				handleResponse,
			);
			activeReq.on("error", err => done(err));
			if (body !== undefined) activeReq.write(body);
			activeReq.end();
		});
		activeTunnel.on("error", err => done(err));
		activeTunnel.end();
	});
}

let activeStore = createDiskStore(null);
let allowExternal = true;
let routeFn = url => url;
let proxySync = createSystemProxySync();
const doneCalls = [];
const blocked = [];
const notifications = [];
const waiters = [];

function resolveProxyForUrl(urlStr) {
	let parsed;
	try {
		parsed = new URL(urlStr);
	} catch {
		return null;
	}
	const { httpProxy, httpsProxy } = proxySync.sync();
	const candidate = parsed.protocol === "https:" ? httpsProxy || httpProxy : httpProxy;
	if (!candidate) return null;
	if (shouldBypassProxy(parsed.hostname, process.env.NO_PROXY || process.env.no_proxy || "")) return null;
	return { targetUrl: parsed, proxyUrl: candidate };
}

const httpClient = {};
for (const method of ["get", "post", "put", "delete", "head", "options", "patch"]) {
	httpClient[method] = (options, callback) => {
		const opts = typeof options === "string" ? { url: options } : { ...options };
		const target = routeFn(opts.url);
		if (!allowExternal && !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?:[:/]|$)/i.test(target)) {
			blocked.push(opts.url);
			callback(`测试环境不允许访问外网：${opts.url}`);
			return;
		}
		const timeoutMs = (Number(opts.timeout) || 30) * 1000;
		const hasBody = method !== "get" && method !== "head";
		const proxyInfo = resolveProxyForUrl(target);
		const runRequest = proxyInfo
			? sendViaHttpProxy(proxyInfo.targetUrl, proxyInfo.proxyUrl, {
					method: method.toUpperCase(),
					headers: opts.headers ?? {},
					body: hasBody ? opts.body : undefined,
					timeoutMs,
					binaryMode: Boolean(opts["binary-mode"]),
				})
			: fetch(target, {
					method: method.toUpperCase(),
					headers: opts.headers,
					body: hasBody ? opts.body : undefined,
					signal: AbortSignal.timeout(timeoutMs),
				}).then(async res => ({
					status: res.status,
					headers: Object.fromEntries(res.headers),
					body: opts["binary-mode"] ? new Uint8Array(await res.arrayBuffer()) : await res.text(),
				}));

		runRequest.then(
			res => callback(null, { status: res.status, headers: res.headers }, res.body),
			error => callback(String(error?.cause?.code ?? error?.message ?? error)),
		);
	};
}

// Install Surge-compatible globals IMMEDIATELY at module evaluation time, before any src/ or @nsnanocat/util import.
globalThis.$environment = { system: "macOS", "surge-version": "5.99.0" };
globalThis.$script = { name: "SiriLLM.macos", type: "http-request", startTime: Date.now() / 1000 };
globalThis.$argument = "";
globalThis.$persistentStore = {
	read: key => activeStore.read(key),
	write: (data, key) => activeStore.write(data, key),
};
globalThis.$httpClient = httpClient;
globalThis.$notification = {
	post: (title, subtitle, body, options) => notifications.push({ title, subtitle, body, options }),
};
globalThis.$done = payload => {
	doneCalls.push(payload);
	for (const resolve of waiters.splice(0)) resolve(payload);
};

export const macEnv = {
	done: doneCalls,
	blocked,
	notifications,
	configureStore(filePath) {
		activeStore = createDiskStore(filePath);
		return activeStore;
	},
	setAllowExternal(flag) {
		allowExternal = Boolean(flag);
	},
	setRoute(fn) {
		routeFn = typeof fn === "function" ? fn : url => url;
	},
	setProxySync(syncer) {
		proxySync = syncer ?? createSystemProxySync();
	},
	syncProxy(options) {
		return proxySync.sync(options);
	},
	waitDone: () => (doneCalls.length ? Promise.resolve(doneCalls.at(-1)) : new Promise(resolve => waiters.push(resolve))),
	reset() {
		activeStore.clear();
		doneCalls.length = 0;
		blocked.length = 0;
		notifications.length = 0;
	},
};
