const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

// Inspect the directory Tauri embeds, including hidden maps and inline data URLs.
const dist = process.argv[2] ?? "apps/desktop/dist";
const sourceMapComment = /(?:\/\/|\/\*)[#@]\s*sourceMappingURL=/;
for (const file of readdirSync(dist, { recursive: true })) {
  const hasReference = /\.(?:m?js|css)$/.test(file) && sourceMapComment.test(readFileSync(join(dist, file), "utf8"));
  if (file.endsWith(".map") || hasReference) {
    throw new Error("Unexpected source map in desktop build: " + file);
  }
}
