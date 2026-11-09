#!/usr/bin/env node
/**
 * docker compose for vectorless OpenSearch — works when Cursor terminal lacks docker on PATH.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDockerExecutable } from "./resolveDocker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const composeFile = path.join(__dirname, "..", "docker", "opensearch", "docker-compose.yml");
const action = process.argv[2] === "down" ? "down" : "up";
const withDashboards = process.argv.includes("--dashboards");
// Default: OpenSearch only (saves ~500MB image on C:). Index data mounts on D: under data/opensearch.
const extra =
  action === "down" ? []
  : withDashboards ? ["-d"]
  : ["-d", "opensearch"];

const docker = resolveDockerExecutable();
const dockerBinDir = path.dirname(docker);
const pathSep = process.platform === "win32" ? ";" : ":";
const env = {
  ...process.env,
  PATH: [dockerBinDir, process.env.PATH].filter(Boolean).join(pathSep),
};
const args = ["compose", "-f", composeFile, action, ...extra];

const res = spawnSync(docker, args, { stdio: "inherit", shell: false, windowsHide: true, env });
if (res.error) {
  console.error(
    `[opensearch] Could not run ${docker}. Install Docker Desktop or set DOCKER_CLI_PATH to docker.exe`
  );
  console.error(res.error.message);
  process.exit(1);
}
process.exit(res.status ?? 1);
