import { writeTextFile } from "avril:fs";

const source = "https://html.spec.whatwg.org/entities.json";
const response = await fetch(source);
if (!response.ok) throw new Error(`Could not fetch ${source}: HTTP ${response.status}`);

const names = Object.keys(await response.json()).sort();
if (!names.length || names.some((name) => !/^&[A-Za-z][A-Za-z0-9]+;?$/.test(name))) {
  throw new Error("Unexpected WHATWG named character reference data");
}

const lines: string[] = [];
let line = "";
for (const key of names) {
  const name = key.slice(1);
  if (line.length + name.length + 1 > 96) {
    lines.push(line);
    line = name;
  } else {
    line = line ? `${line} ${name}` : name;
  }
}
lines.push(line);

await writeTextFile(
  "languages/web/html/named-references.ts",
  `// Generated from ${source}.
// Regenerate with: avril run languages/web/html/generate-named-references.ts
export const namedReferences = \`
${lines.join("\n")}
\`
  .trim()
  .split(/\\s+/);
`,
);
