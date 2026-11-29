import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "mutants-rust-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const script = join(import.meta.dir, "./mutants-rust.sh");

/** Runs `summarize` on a fake cargo-mutants output with these files; returns what it wrote. */
function summarize(files: Record<string, string>) {
  const root = mkdtempSync(join(dir, "case-"));
  const from = join(root, "mutants.out");
  mkdirSync(from);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(from, name), text);
  const out = join(root, "out");
  const run = spawnSync("bash", [script, "summarize", from, out], {
    encoding: "utf8",
  });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  return {
    lived: readFileSync(join(out, "lived.txt"), "utf8"),
    tally: readFileSync(join(out, "tally.txt"), "utf8"),
    stdout: run.stdout,
  };
}

describe("mutants-rust summarize", () => {
  test("what cargo-mutants missed is listed by file and line", () => {
    const { lived, tally, stdout } = summarize({
      "caught.txt":
        "programs/timba/src/a.rs:1:1: replace x with 1\nprograms/timba/src/a.rs:2:1: replace y with 2\n",
      "missed.txt":
        "programs/timba/src/b.rs:12:5: replace f -> bool with true\nprograms/timba/src/a.rs:30:9: replace == with != in g\n",
      "timeout.txt": "programs/timba/src/a.rs:4:2: replace h with ()\n",
      "unviable.txt": "programs/timba/src/a.rs:9:9: replace k -> String with String::new()\n",
    });
    expect(lived).toBe(
      [
        "solana/programs/timba/src/a.rs:4  timeout: replace h with ()",
        "solana/programs/timba/src/a.rs:30  missed: replace == with != in g",
        "solana/programs/timba/src/b.rs:12  missed: replace f -> bool with true",
        "",
      ].join("\n"),
    );
    expect(tally).toBe("2 of 5\n");
    expect(stdout).toBe(`${lived}2 of 5 changes caught by a test.\n`);
  });

  test("every mutant caught leaves nothing lived", () => {
    const { lived, tally } = summarize({
      "caught.txt": "programs/timba/src/a.rs:1:1: replace x with 1\n",
      "missed.txt": "",
      "timeout.txt": "",
    });
    expect(lived).toBe("");
    expect(tally).toBe("1 of 1\n");
  });

  test("no results counts as nothing to mutate", () => {
    const { lived, tally } = summarize({});
    expect(lived).toBe("");
    expect(tally).toBe("0 of 0\n");
  });

  test("it needs a mode", () => {
    const run = spawnSync("bash", [script], { encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("Usage:");
  });
});

describe("mutants-rust found", () => {
  function found(list: string | null, all?: string, parts = "64") {
    const root = mkdtempSync(join(dir, "found-"));
    if (list !== null) writeFileSync(join(root, "mutants.json"), list);
    const args = [script, "found", root];
    if (all !== undefined) {
      writeFileSync(join(root, "all.txt"), all);
      args.push(join(root, "all.txt"), parts);
    }
    return spawnSync("bash", args, { encoding: "utf8" });
  }

  test("a list with mutants passes", () => {
    expect(found('[{"name":"replace f with ()"}]').status).toBe(0);
  });

  test("an empty or missing list is a broken setup", () => {
    for (const list of ["[]", "[\n]\n", "", null]) {
      const run = found(list);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("examine_globs");
    }
  });

  test("an empty part passes when there are fewer mutants than parts", () => {
    const run = found(
      "[]",
      "src/state.rs:1:1: replace f with ()\nsrc/state.rs:2:1: replace g with ()\n",
      "3",
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("2 mutants for 3 parts");
  });

  test("an empty part fails when every part should have a mutant", () => {
    const run = found(
      "[]",
      "src/state.rs:1:1: replace f with ()\nsrc/state.rs:2:1: replace g with ()\n",
      "2",
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("examine_globs");
  });

  test("an empty part fails when the unsharded list is empty too", () => {
    for (const all of ["", "\n"]) {
      const run = found("[]", all);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("examine_globs");
    }
  });
});

describe("mutants-rust memory limit", () => {
  test("a test that allocates forever aborts instead of taking the runner down", () => {
    const hasPrlimit = spawnSync("sh", ["-c", "command -v prlimit"]).status === 0;
    if (!hasPrlimit) return;
    const root = mkdtempSync(join(dir, "limit-"));
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "bin"));
    mkdirSync(join(root, "solana"));
    copyFileSync(script, join(root, "scripts", "mutants-rust.sh"));
    const seen = join(root, "seen");
    writeFileSync(
      join(root, "bin", "cargo"),
      `#!/bin/bash
if [[ $1 == mutants && $2 == --version ]]; then echo "cargo-mutants 27.1.0"; exit 0; fi
if [[ $1 == mutants ]]; then
  env | grep '_RUNNER=' > "${seen}"
  mkdir -p "${root}/build/mutants-rust/mutants.out"
  echo '[{}]' > "${root}/build/mutants-rust/mutants.out/mutants.json"
fi
`,
      { mode: 0o755 },
    );
    const run = spawnSync("bash", [join(root, "scripts", "mutants-rust.sh"), "shard", "0/64"], {
      encoding: "utf8",
      env: { PATH: `${join(root, "bin")}:${process.env.PATH}` },
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(readFileSync(seen, "utf8")).toContain("prlimit --as=8589934592\n");
  });
});
