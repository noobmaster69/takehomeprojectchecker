// The hostile-input matrix from test/adversarial.ts at full size (1 MB per
// file). The test suite runs the same matrix at 250 kB to stay quick; run this
// before a release:  npm run stress [bytes]
import { scan } from "../src/core/engine.ts";
import { RULES, TREE_RULES } from "../src/rules/index.ts";
import { fill, RULE_PATHS, UNITS } from "../test/adversarial.ts";
import { memTree } from "../test/helpers.ts";

const SIZE = Number(process.argv[2] ?? 1024 * 1024);
const LIMIT_MS = 5000;
const rows = [];
const started = performance.now();
for (const path of RULE_PATHS) {
  for (const unit of UNITS) {
    const tree = memTree({ [path]: fill(unit, SIZE) });
    const t0 = performance.now();
    await scan(tree, RULES, TREE_RULES);
    rows.push({ ms: Math.round(performance.now() - t0), path, unit: JSON.stringify(unit) });
  }
}
rows.sort((a, b) => b.ms - a.ms);
console.log(`${rows.length} files of ${SIZE} bytes in ${((performance.now() - started) / 1000).toFixed(1)} s. Slowest:`);
for (const r of rows.slice(0, 10)) console.log(`  ${String(r.ms).padStart(6)} ms  ${r.path}  filled with ${r.unit}`);
if (rows[0].ms > LIMIT_MS) {
  console.error(`FAIL: slowest case is over ${LIMIT_MS} ms`);
  process.exitCode = 1;
}
