import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

/**
 * Bundles `macos/bridge/server.mjs` and its `src/` + `@nsnanocat/util` dependencies
 * into a single self-contained ESM file for embedding into `SiriLLM.app`.
 * @param {{outfile?: string, logLevel?: "info" | "silent" | "warning"}} [options]
 */
export async function buildBridge({
	outfile = process.env.OUTFILE || fileURLToPath(new URL("./.local/AppResources/bridge.bundle.mjs", import.meta.url)),
	logLevel = "info",
} = {}) {
	mkdirSync(dirname(outfile), { recursive: true });
	await build({
		entryPoints: [fileURLToPath(new URL("./bridge/server.mjs", import.meta.url))],
		outfile,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node20",
		charset: "utf8",
		legalComments: "none",
		logLevel,
		define: { __SIRI_LLM_VERSION__: JSON.stringify(version) },
	});
	return outfile;
}

const isCli = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
	await buildBridge();
}
