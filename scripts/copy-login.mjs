import { copyFile, mkdir } from "node:fs/promises";

await mkdir("dist/views", { recursive: true });
await copyFile("views/login.html", "dist/views/login.html");
