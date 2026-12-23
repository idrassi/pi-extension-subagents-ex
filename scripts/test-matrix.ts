/** Run the SDK jobs from .github/workflows/checks.yml on the current Node and OS. */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const packages = Object.keys(manifest.devDependencies).filter((name) => name.startsWith("@earendil-works/pi-"));
const current = manifest.devDependencies["@earendil-works/pi-coding-agent"];
const minimum = "0.86.0";
const versions = [minimum, "0.99.1", "1.5.0", current];
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error("Run this script with npm run test:matrix");

// Copy working files, including uncommitted changes, but not .git, .pi or node_modules.
const sources = [
	...manifest.files, "package.json", "package-lock.json", "README.md", "LICENSE",
	"tsconfig.json", "tsconfig.production.json", "scripts", "tests", "benchmarks/cases", "benchmarks/fixtures",
];
const failed: string[] = [];
for (const version of versions) {
	console.log(`\n=== Pi ${version} (${version === minimum ? "minimum smoke" : "full suite"}) / Node ${process.version} ===`);
	// Keep the large dependency trees off space-limited system temp filesystems.
	const cwd = fs.mkdtempSync(path.join(process.env.npm_config_cache ?? tmpdir(), "pi-matrix-"));
	const npm = (...args: string[]) => execFileSync(process.execPath, [npmCli, ...args], {
		cwd, stdio: "inherit", env: { ...process.env, PI_OFFLINE: "1" },
	});
	try {
		for (const file of sources) fs.cpSync(path.join(root, file), path.join(cwd, file), { recursive: true });
		const flags = ["--no-audit", "--no-fund", "--prefer-offline"];
		npm("ci", ...flags);
		if (version !== current) {
			npm("install", "--no-save", "--package-lock=false", ...flags, ...packages.map((name) => `${name}@${version}`));
		}
		for (const name of packages) {
			const file = path.join(cwd, "node_modules", name, "package.json");
			const installed = JSON.parse(fs.readFileSync(file, "utf8")).version;
			if (installed !== version) throw new Error(`Expected ${name}@${version}, found ${installed}`);
		}
		if (version === minimum) {
			npm("run", "check:production");
			npm("run", "test:minimum");
		} else {
			npm("run", "check");
			npm("run", "eval", "--", "--check-fixtures");
			npm("test");
		}
	} catch (error) {
		if (error instanceof Error && "signal" in error && error.signal) throw error;
		console.error(`Pi ${version} failed: ${error instanceof Error ? error.message : error}`);
		failed.push(version);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
	}
}
if (failed.length) {
	console.error(`\nFailed Pi versions: ${failed.join(", ")}`);
	process.exitCode = 1;
} else {
	console.log(`\nPassed Pi versions: ${versions.join(", ")}`);
}
