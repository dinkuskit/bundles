import { readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";

const pattern = /\bany\b/;
const roots = ["src", "tests"];

async function typescriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...(await typescriptFiles(path)));
    else if (entry.isFile() && extname(entry.name) === ".ts") paths.push(path);
  }
  return paths;
}

let failed = false;
for (const root of roots) {
  for (const path of await typescriptFiles(root)) {
    const lines = (await readFile(path, "utf8")).split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      if (!pattern.test(lines[index])) continue;
      console.error(`${path}:${index + 1}: explicit any is not allowed`);
      failed = true;
    }
  }
}

if (failed) process.exit(1);
