import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCoverage } from "./check-coverage";

async function git(root: string, ...args: string[]): Promise<void> {
  const result = Bun.spawnSync(["git", ...args], { cwd: root, stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
}

function report(hits: Iterable<number>): string {
  const covered = new Set(hits);
  return `SF:src/a.ts\n${Array.from({ length: 100 }, (_, index) => {
    const line = index + 1;
    return `DA:${line},${covered.has(line) ? 1 : 0}`;
  }).join("\n")}\nend_of_record\n`;
}

test("enforces the threshold and validates merged LCOV reports", async () => {
  const root = await mkdtemp(join(tmpdir(), "timba-coverage-gate-"));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/a.ts"), "synthetic\n".repeat(100));
    await git(root, "init", "-q");
    await git(root, "add", ".");
    const config: Parameters<typeof checkCoverage>[0] = { roots: ["src"], extensions: [".ts"] };
    const low = join(root, "low.info");
    const exact = join(root, "exact.info");
    const extra = join(root, "extra.info");
    await writeFile(low, report(Array.from({ length: 99 }, (_, index) => index + 1)));
    await writeFile(exact, report(Array.from({ length: 100 }, (_, index) => index + 1)));
    await writeFile(extra, report([100]));
    expect((await checkCoverage(config, [low], root)).passed).toBe(false);
    expect((await checkCoverage(config, [exact], root)).passed).toBe(true);
    expect((await checkCoverage(config, [low, extra], root)).passed).toBe(true);

    const bad = join(root, "bad.info");
    await writeFile(bad, "SF:src/a.ts\nDA:1,-1\nend_of_record\n");
    await expect(checkCoverage(config, [bad], root)).rejects.toThrow("Invalid LCOV line data");

    await writeFile(join(root, "src/tiny.ts"), "synthetic");
    await git(root, "add", ".");
    const weighted = join(root, "weighted.info");
    await writeFile(
      weighted,
      `${await Bun.file(low).text()}SF:src/tiny.ts\nDA:1,1\nend_of_record\n`,
    );
    expect((await checkCoverage(config, [weighted], root)).passed).toBe(false);
    config.exclude = ["src/tiny.ts"];

    await expect(checkCoverage(config, [join(root, "absent")], root)).rejects.toThrow();
    const empty = join(root, "empty.info");
    await writeFile(empty, "");
    await expect(checkCoverage(config, [exact, empty], root)).rejects.toThrow(
      "No scoped line data",
    );

    await writeFile(join(root, "src/missing.ts"), "synthetic");
    await git(root, "add", ".");
    expect((await checkCoverage(config, [exact], root)).passed).toBe(false);
    config.exclude = ["src/tiny.ts", "src/missing.ts"];
    expect((await checkCoverage(config, [exact], root)).passed).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** A git repository with these tracked files, each one line long. */
async function trackedRepository(files: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "timba-coverage-scope-"));
  for (const file of files) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), "synthetic\n");
  }
  await git(root, "init", "-q");
  await git(root, "add", ".");
  return root;
}

/** Full coverage for each file: one hit line. */
const covering = (...files: string[]) =>
  files.map((file) => `SF:${file}\nDA:1,1\nend_of_record\n`).join("");

async function gate(
  root: string,
  config: Parameters<typeof checkCoverage>[0],
  lcov: string,
): Promise<Awaited<ReturnType<typeof checkCoverage>>> {
  await writeFile(join(root, "report.info"), lcov);
  return checkCoverage(config, ["report.info"], root);
}

test("the scope takes every root, file roots, nested roots and globs", async () => {
  const files = [
    "src/a.ts",
    "srcx/b.ts",
    "lib/c.js",
    "pkg/src/d.ts",
    "one.ts",
    "src/gen-1.ts",
    "src/q1.ts",
    "src/qq1.ts",
  ];
  const root = await trackedRepository(files);
  try {
    // Missing from the report, so each scoped file is listed.
    const scope = async (config: Parameters<typeof checkCoverage>[0]) =>
      (await gate(root, config, covering("src/a.ts"))).missing.sort();

    expect(await scope({ roots: ["src"], extensions: [".ts"] })).toEqual([
      "src/gen-1.ts",
      "src/q1.ts",
      "src/qq1.ts",
    ]);
    // Any of several roots, and a root may name a file.
    expect(await scope({ roots: ["src", "one.ts"], extensions: [".ts"] })).toEqual([
      "one.ts",
      "src/gen-1.ts",
      "src/q1.ts",
      "src/qq1.ts",
    ]);
    // Trailing slashes of a nested root do not matter.
    expect(await scope({ roots: ["src", "pkg/src//"], extensions: [".ts"] })).toEqual([
      "pkg/src/d.ts",
      "src/gen-1.ts",
      "src/q1.ts",
      "src/qq1.ts",
    ]);
    // "." is the whole repository, and any of several extensions counts.
    expect(await scope({ roots: ["."], extensions: [".js", ".ts"] })).toEqual(
      files.filter((file) => file !== "src/a.ts").sort(),
    );
    // "*" matches any text and "?" one character.
    expect(
      await scope({ roots: ["src"], extensions: [".ts"], exclude: ["src/gen-*.ts", "src/q?.ts"] }),
    ).toEqual(["src/qq1.ts"]);
    await expect(gate(root, { roots: ["none"], extensions: [".ts"] }, "")).rejects.toThrow(
      "No source files matched the coverage scope",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("report paths resolve from the report base, and paths outside the root are ignored", async () => {
  const root = await trackedRepository(["solana/src/a.rs"]);
  try {
    const config = { roots: ["solana"], extensions: [".rs"], reportBase: "solana" };
    expect((await gate(root, config, covering("src/a.rs"))).passed).toBe(true);
    const unbased = { roots: ["solana"], extensions: [".rs"] };
    expect((await gate(root, unbased, covering("solana/src/a.rs"))).passed).toBe(true);
    expect((await gate(root, config, covering(join(root, "solana/src/a.rs")))).passed).toBe(true);
    await expect(gate(root, config, covering("../src/a.rs", "/elsewhere/a.rs"))).rejects.toThrow(
      "No scoped line data",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("line data is a positive line number, a hit count and maybe a checksum", async () => {
  const root = await trackedRepository(["src/a.ts"]);
  try {
    const config = { roots: ["src"], extensions: [".ts"] };
    const result = await gate(root, config, "SF:src/a.ts\nDA:12,0\nDA:3,10,abc\nend_of_record\n");
    expect([result.covered, result.total]).toEqual([1, 2]);
    for (const data of ["x,1", "1,x", "a1,1", "1a,1", "1,1a", "1,a1", "1", "0,1", "-1,1", "1,-1"]) {
      await expect(gate(root, config, `SF:src/a.ts\nDA:${data}\nend_of_record\n`)).rejects.toThrow(
        "Invalid LCOV line data",
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("only a record's own lines count for its file", async () => {
  const root = await trackedRepository(["src/a.ts"]);
  try {
    const config = { roots: ["src"], extensions: [".ts"] };
    // Other entries in a record do not end it, end_of_record does.
    const result = await gate(
      root,
      config,
      "SF:src/a.ts\nFN:1,main\nLF:1\nDA:1,1\nend_of_record\nDA:2,0\n",
    );
    expect([result.covered, result.total]).toEqual([1, 1]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a directory that is not a git repository has no tracked files", async () => {
  const root = await mkdtemp(join(tmpdir(), "timba-coverage-nogit-"));
  try {
    await expect(checkCoverage({ roots: ["."], extensions: [".ts"] }, [], root)).rejects.toThrow(
      "Unable to list tracked source files",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
