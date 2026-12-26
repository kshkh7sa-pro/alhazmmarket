import dotenv from "dotenv";
import { spawnSync } from "node:child_process";
import path from "node:path";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });
dotenv.config({ path: path.resolve(process.cwd(), "../../.env") });

const prismaCli = path.resolve(process.cwd(), "../../node_modules/prisma/build/index.js");
const result = spawnSync(process.execPath, [prismaCli, ...process.argv.slice(2)], { stdio: "inherit" });
if (result.error) {
  console.error("Could not start Prisma CLI.", result.error);
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
