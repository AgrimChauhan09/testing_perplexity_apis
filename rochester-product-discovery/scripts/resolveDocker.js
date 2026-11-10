/**
 * Find docker.exe on Windows when IDE terminals miss Docker Desktop on PATH.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveDockerExecutable() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    process.env.DOCKER_CLI_PATH,
    "docker",
    path.join(local, "Programs", "DockerDesktop", "resources", "bin", "docker.exe"),
    "C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe",
  ].filter(Boolean);

  for (const c of candidates) {
    if (c === "docker") continue;
    if (fs.existsSync(c)) return c;
  }
  return "docker";
}
