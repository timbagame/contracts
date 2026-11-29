import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { main, supplementSourceHits } from "./supplement-sbf-coverage";

test("supplements matching deployed source lines without dropping misses or changing inventory", () => {
  const sbf = "SF:programs/timba/src/state.rs\nDA:10,0\nDA:20,0\nDA:30,2\nend_of_record\n";
  const host =
    "SF:/repo/solana/test-harness/../programs/timba/src/state.rs\nDA:10,1\nDA:30,3\nDA:99,4\nend_of_record\nSF:/repo/solana/other.rs\nDA:20,5\nend_of_record\n";
  expect(supplementSourceHits(sbf, host, "/repo/solana")).toBe(
    sbf.replace("DA:10,0", "DA:10,1").replace("DA:30,2", "DA:30,5"),
  );
});

test("recomputes per-record LCOV summaries while preserving checksums", () => {
  const sbf =
    "SF:one.rs\nDA:1,0,abc\nDA:2,1\nLF:2\nLH:1\nend_of_record\nSF:two.rs\nDA:1,0\nLF:1\nLH:0\nend_of_record\n";
  const host = "SF:one.rs\nDA:1,2\nend_of_record\n";
  expect(supplementSourceHits(sbf, host, "/repo")).toBe(
    sbf.replace("DA:1,0,abc", "DA:1,2,abc").replace("LH:1", "LH:2"),
  );
});

test("host summary lines add nothing, and every field after the count is kept", () => {
  const sbf = "SF:one.rs\nDA:1,0,a,b\nDA:2,0\nLF:9\nLH:9\nend_of_record\n";
  const host = "SF:one.rs\nDA:1,2\nLF:2\nLH:1\nend_of_record\n";
  expect(supplementSourceHits(sbf, host, "/repo")).toBe(
    "SF:one.rs\nDA:1,2,a,b\nDA:2,0\nLF:2\nLH:1\nend_of_record\n",
  );
});

test("the command line writes the supplemented report and needs all three paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "timba-supplement-"));
  try {
    const sbf = join(dir, "sbf.lcov");
    const host = join(dir, "host.lcov");
    const output = join(dir, "out.lcov");
    writeFileSync(sbf, "SF:a.rs\nDA:1,0\nend_of_record\n");
    writeFileSync(host, "SF:a.rs\nDA:1,3\nend_of_record\n");
    await main([sbf, host, output], dir);
    expect(readFileSync(output, "utf8")).toBe("SF:a.rs\nDA:1,3\nend_of_record\n");
    for (const args of [[], [sbf], [sbf, host], ["", host, output], [sbf, "", output]]) {
      await expect(main(args, dir)).rejects.toThrow("Expected SBF, host and output LCOV paths");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the command line reads host paths relative to the solana directory by default", async () => {
  const dir = mkdtempSync(join(tmpdir(), "timba-supplement-"));
  try {
    const sbf = join(dir, "sbf.lcov");
    const host = join(dir, "host.lcov");
    const output = join(dir, "out.lcov");
    writeFileSync(sbf, "SF:a.rs\nDA:1,0\nend_of_record\n");
    writeFileSync(host, `SF:${resolve("solana", "a.rs")}\nDA:1,3\nend_of_record\n`);
    await main([sbf, host, output]);
    expect(readFileSync(output, "utf8")).toBe("SF:a.rs\nDA:1,3\nend_of_record\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
