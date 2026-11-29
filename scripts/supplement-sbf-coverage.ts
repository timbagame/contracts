import { resolve } from "path";

// The deployed SBF binary defines the executable-line inventory. LLVM's host
// build has different macro expansion and debug locations; use its hits only
// for those same source lines, including guards blocked by account validation.
export function supplementSourceHits(sbf: string, host: string, base: string): string {
  const hits = new Map<string, number>();
  // Stryker disable next-line StringLiteral: a DA line before any SF line is not LCOV, and its key
  // matches no source line whatever this is.
  let source = "";
  for (const entry of host.split(/\r?\n/)) {
    if (entry.startsWith("SF:")) source = resolve(base, entry.slice(3));
    else if (entry.startsWith("DA:")) {
      const [line, count] = entry.slice(3).split(",");
      const key = `${source}\0${line}`;
      hits.set(key, (hits.get(key) ?? 0) + Number(count));
    }
  }
  return sbf
    .split("end_of_record")
    .map((record) => {
      const entries = record.split(/\r?\n/).map((entry) => {
        if (entry.startsWith("SF:")) source = resolve(base, entry.slice(3));
        if (!entry.startsWith("DA:")) return entry;
        const [line, count, ...checksum] = entry.slice(3).split(",");
        const total = Number(count) + (hits.get(`${source}\0${line}`) ?? 0);
        return `DA:${line},${total}${checksum.length ? `,${checksum.join(",")}` : ""}`;
      });
      const lines = entries.filter((entry) => entry.startsWith("DA:"));
      const covered = lines.filter((entry) => Number(entry.split(",")[1]) > 0).length;
      return entries
        .map((entry) => {
          if (entry.startsWith("LH:")) return `LH:${covered}`;
          if (entry.startsWith("LF:")) return `LF:${lines.length}`;
          return entry;
        })
        .join("\n");
    })
    .join("end_of_record");
}

/** The command line: `<sbf.lcov> <host.lcov> <output.lcov>`, host paths relative to `base`. */
export async function main(args: string[], base = resolve("solana")): Promise<void> {
  const [sbf, host, output] = args;
  if (!sbf || !host || !output) throw new Error("Expected SBF, host and output LCOV paths");
  await Bun.write(
    output,
    supplementSourceHits(await Bun.file(sbf).text(), await Bun.file(host).text(), base),
  );
}

// Stryker disable next-line all: only a subprocess runs this; the tests call main.
if (import.meta.main) await main(process.argv.slice(2));
