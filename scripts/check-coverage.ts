import { isAbsolute, relative, resolve } from "path";

const THRESHOLD = 100;

type CoverageConfig = {
  roots: string[];
  extensions: string[];
  reportBase?: string;
  exclude?: string[];
};

export type CoverageResult = {
  threshold: number;
  covered: number;
  total: number;
  percent: number;
  missing: string[];
  passed: boolean;
};

function globMatches(value: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`).test(value);
}

function isInScope(path: string, config: CoverageConfig): boolean {
  const rooted = config.roots.some((prefix) => {
    const normalized = prefix.replace(/\/+$/, "");
    return normalized === "." || path === normalized || path.startsWith(`${normalized}/`);
  });
  return rooted && !config.exclude?.some((pattern) => globMatches(path, pattern));
}

function trackedFiles(root: string): string[] {
  const result = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root });
  if (result.exitCode !== 0) {
    throw new Error("Unable to list tracked source files");
  }
  // git separates paths with "/" and sorts them. The empty name after the last NUL matches no
  // extension, so the scope drops it.
  return new TextDecoder().decode(result.stdout).split("\0");
}

// A path outside the root starts with "..", which no tracked file does, so it is out of scope.
function reportSourcePath(source: string, root: string, reportBase: string): string {
  const absolute = isAbsolute(source) ? resolve(source) : resolve(root, reportBase, source);
  return relative(resolve(root), absolute);
}

export async function checkCoverage(
  config: CoverageConfig,
  reports: string[],
  root: string,
): Promise<CoverageResult> {
  const sources = new Set(
    trackedFiles(root).filter(
      (path) =>
        config.extensions.some((extension) => path.endsWith(extension)) && isInScope(path, config),
    ),
  );
  if (sources.size === 0) {
    throw new Error("No source files matched the coverage scope");
  }

  const lines = new Map<string, boolean>();
  const seen = new Set<string>();
  for (const report of reports) {
    let current: string | undefined;
    let scoped = false;
    const contents = await Bun.file(resolve(root, report)).text();
    for (const entry of contents.split(/\r?\n/)) {
      if (entry.startsWith("SF:")) {
        const name = reportSourcePath(entry.slice(3), root, config.reportBase ?? "");
        current = sources.has(name) ? name : undefined;
      } else if (entry.startsWith("DA:") && current) {
        // DA:<line>,<hits>[,<checksum>]
        const data = /^(\d+),(\d+)(?:,|$)/.exec(entry.slice(3));
        const number = Number(data?.[1]);
        if (!data || number === 0) {
          throw new Error("Invalid LCOV line data");
        }
        const hits = Number(data[2]);
        scoped = true;
        seen.add(current);
        const key = `${current}\0${number}`;
        lines.set(key, (lines.get(key) ?? false) || hits > 0);
      } else if (entry === "end_of_record") {
        current = undefined;
      }
    }
    if (!scoped) {
      throw new Error(`No scoped line data in ${report}`);
    }
  }

  if (lines.size === 0) {
    throw new Error("No instrumented source lines in coverage reports");
  }
  const missing = [...sources].filter((path) => !seen.has(path));
  const covered = [...lines.values()].filter(Boolean).length;
  const total = lines.size;
  return {
    threshold: THRESHOLD,
    covered,
    total,
    percent: Math.round((covered * 10000) / total) / 100,
    missing,
    passed: missing.length === 0 && covered * 100 >= THRESHOLD * total,
  };
}

/** The gate's command line: exit code 0 passed, 1 failed or broke, 2 bad usage. `root` is the repository the config's paths and reports resolve against. */
export async function main(args: string[], root = process.cwd()): Promise<number> {
  const [configPath, ...reports] = args;
  if (!configPath || reports.length === 0) {
    console.error("Usage: bun run scripts/check-coverage.ts <config> <lcov-report> [...]");
    return 2;
  }
  try {
    const config = (await Bun.file(resolve(root, configPath)).json()) as CoverageConfig;
    const result = await checkCoverage(config, reports, root);
    console.log(JSON.stringify(result, null, 2));
    if (result.missing.length > 0) {
      console.error("Coverage is incomplete: scoped source files are absent from LCOV.");
    }
    return result.passed ? 0 : 1;
  } catch (error) {
    console.error(
      `Coverage gate failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

// Stryker disable all: only a subprocess runs this, and check-coverage-cli.test.ts runs one. Stryker
// credits a test only for code that runs in its own process.
if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
// Stryker restore all
