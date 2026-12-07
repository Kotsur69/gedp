// Requirements traceability: MUST requirement -> test check.
// Reads the MUST rows from the requirement files 01-07 in "Historia wersji oraz md/Wymagania"
// (local and git-ignored) and looks for "[ID]" tags in test names, e.g.
// it("[ACC-10] employee cannot open another document"). Several IDs: "[ACC-10][G2-23]" or "[ACC-10, G2-23]".
// Run: npm run trace  - prints covered / uncovered MUST IDs and the coverage percentage.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const REQUIREMENTS_DIR = join(ROOT, "Historia wersji oraz md", "Wymagania");
const REQUIREMENT_FILE = /^0[1-7]_.*\.md$/;
const TEST_ROOTS = ["src", "tests"];
const TEST_FILE = /\.(test|spec)\.tsx?$/;
const SKIPPED_DIRS = new Set(["node_modules", ".next", "test-results", "coverage"]);

const ID = /^[A-Z][A-Z0-9]*-[A-Z0-9]+$/;
// A markdown table row whose first cell is an ID and second cell is the MUST priority.
const MUST_ROW = /^\|\s*([A-Z][A-Z0-9]*-[A-Z0-9]+)\s*\|\s*MUST\s*\|/;
const TAG = /\[([A-Z][A-Z0-9]*-[A-Z0-9]+(?:\s*,\s*[A-Z][A-Z0-9]*-[A-Z0-9]+)*)\]/g;

interface MustRequirement {
  id: string;
  file: string;
}

function readMustRequirements(): MustRequirement[] {
  const files = readdirSync(REQUIREMENTS_DIR).filter((name) => REQUIREMENT_FILE.test(name)).sort();
  const seen = new Set<string>();
  const requirements: MustRequirement[] = [];
  for (const file of files) {
    for (const line of readFileSync(join(REQUIREMENTS_DIR, file), "utf8").split(/\r?\n/)) {
      const id = MUST_ROW.exec(line)?.[1];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      requirements.push({ id, file });
    }
  }
  return requirements;
}

function listTestFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : listTestFiles(join(dir, entry.name));
    return TEST_FILE.test(entry.name) ? [join(dir, entry.name)] : [];
  });
}

/** Maps each tagged requirement ID to the test files that mention it. */
function collectTestTags(): Map<string, Set<string>> {
  const tags = new Map<string, Set<string>>();
  for (const file of TEST_ROOTS.flatMap((root) => listTestFiles(join(ROOT, root)))) {
    for (const match of readFileSync(file, "utf8").matchAll(TAG)) {
      for (const id of match[1].split(",").map((part) => part.trim()).filter((part) => ID.test(part))) {
        const files = tags.get(id) ?? new Set<string>();
        files.add(relative(ROOT, file).replaceAll("\\", "/"));
        tags.set(id, files);
      }
    }
  }
  return tags;
}

function main(): void {
  if (!existsSync(REQUIREMENTS_DIR)) {
    console.log(`trace: requirements folder not found (${relative(ROOT, REQUIREMENTS_DIR)}), skipping.`);
    console.log("trace: the folder is local and git-ignored, so this is expected in CI.");
    return;
  }

  const requirements = readMustRequirements();
  if (requirements.length === 0) {
    console.log("trace: no MUST rows found in requirement files 01-07, nothing to trace.");
    return;
  }

  const tags = collectTestTags();
  const covered = requirements.filter((req) => tags.has(req.id));
  const uncovered = requirements.filter((req) => !tags.has(req.id));
  const percent = ((covered.length / requirements.length) * 100).toFixed(1);

  console.log(`Covered MUST requirements (${covered.length}):`);
  for (const req of covered) console.log(`  ${req.id.padEnd(9)} ${[...(tags.get(req.id) ?? [])].join(", ")}`);

  console.log(`\nUncovered MUST requirements (${uncovered.length}):`);
  let currentFile = "";
  for (const req of uncovered) {
    if (req.file !== currentFile) {
      currentFile = req.file;
      console.log(`  ${currentFile}`);
    }
    console.log(`    ${req.id}`);
  }

  const mustIds = new Set(requirements.map((req) => req.id));
  const unknown = [...tags.keys()].filter((id) => !mustIds.has(id)).sort();
  if (unknown.length > 0) console.log(`\nTagged IDs that are not MUST rows (SHOULD/COULD or typos): ${unknown.join(", ")}`);

  console.log(`\nMUST coverage: ${covered.length}/${requirements.length} (${percent}%)`);
}

main();
