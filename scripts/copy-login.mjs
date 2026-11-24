import { copyFile, mkdir, readdir } from "node:fs/promises";
import path from "node:path";

await mkdir("dist/views", { recursive: true });
for (const filename of await readdir("views")) {
  if (filename.endsWith(".html")) {
    await copyFile(path.join("views", filename), path.join("dist/views", filename));
  }
}
await mkdir("dist/frontend", { recursive: true });
await copyFile("frontend/library.css", "dist/frontend/library.css");
await copyFile("frontend/library.js", "dist/frontend/library.js");
