import { spawn } from "bun";
import { join } from "node:path";
import { mkdir, chmod, writeFile, readdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";

const REPOS_DIR = join(process.cwd(), "repos");
const LIVE_DIR = join(process.cwd(), "live");
// Admin token: accepted for every user's git access and for the users page.
const SECRET_TOKEN = process.env.SECRET_TOKEN;
// JSON file with per-user access (see parseUsers below).
const USERS_FILE = process.env.USERS_FILE;
// The users page requires SECRET_TOKEN unless PUBLIC_USERS_PAGE=true is set.
const USERS_PAGE_PUBLIC = process.env.PUBLIC_USERS_PAGE === "true";
const PORT = process.env.PORT || 3000;
// Bind address. Unset means Bun's default (all interfaces).
const HOST = process.env.HOST || undefined;
// Public base URL used in the startup log. Defaults to the local address.
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");

async function ensureRepo(user: string, project: string) {
  const repoPath = join(REPOS_DIR, user, `${project}.git`);
  const livePath = join(LIVE_DIR, user, project);

  if (!existsSync(repoPath)) {
    console.log(`Initializing new repo: ${repoPath}`);
    await mkdir(join(REPOS_DIR, user), { recursive: true });
    
    // Init bare repo
    const init = spawn(["git", "init", "--bare", repoPath]);
    await init.exited;

    // Users push to main; without this HEAD would point to master and the live checkout would fail
    const head = spawn(["git", "-C", repoPath, "symbolic-ref", "HEAD", "refs/heads/main"]);
    await head.exited;

    // Allow HTTP pushes
    const config = spawn(["git", "-C", repoPath, "config", "http.receivepack", "true"]);
    await config.exited;

    // Create post-receive hook
    const hookPath = join(repoPath, "hooks", "post-receive");
    const hookContent = `#!/bin/bash
mkdir -p "${livePath}"
git --work-tree="${livePath}" --git-dir="." checkout -f
`;
    await writeFile(hookPath, hookContent);
    await chmod(hookPath, 0o755);
  }
  return repoPath;
}

// Users are read from USERS_FILE, e.g.
//   { "alice": { "token": "alice-secret" }, "carol": { "open": true } }
// A user with "open": true needs no token. Every other user needs its own token.
export type UserEntry = { token?: string; open?: boolean };
export type UsersConfig = Record<string, UserEntry>;

export function parseUsers(json: string): UsersConfig {
  const data = JSON.parse(json);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("USERS_FILE must contain a JSON object keyed by user name");
  }
  for (const [name, entry] of Object.entries(data as Record<string, any>)) {
    if (entry?.open === true) continue;
    if (typeof entry?.token === "string" && entry.token.length > 0) continue;
    throw new Error(`User "${name}" needs a non-empty "token", or "open": true`);
  }
  return data as UsersConfig;
}

const USERS: UsersConfig = USERS_FILE ? parseUsers(readFileSync(USERS_FILE, "utf8")) : {};

// The token presented by the client: the Bearer token, or the password of Basic auth
// (what git sends for http://user:token@host).
export function presentedCredential(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth) return null;
  if (auth.startsWith("Bearer ")) return auth.slice(7);
  if (auth.startsWith("Basic ")) {
    const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    return separator === -1 ? null : decoded.slice(separator + 1);
  }
  return null;
}

// Access to /git/<user>/...: the user is open, or the request carries the user's token
// or the admin SECRET_TOKEN. With no users configured and no SECRET_TOKEN, access stays open.
export function canAccessGit(
  users: UsersConfig,
  adminToken: string | undefined,
  user: string,
  credential: string | null,
): boolean {
  const entry = Object.hasOwn(users, user) ? users[user] : undefined;
  if (entry?.open) return true;
  if (credential !== null && adminToken && credential === adminToken) return true;
  if (credential !== null && entry?.token && credential === entry.token) return true;
  return !adminToken && Object.keys(users).length === 0;
}

// The users page needs the admin token, unless PUBLIC_USERS_PAGE=true or no SECRET_TOKEN is set.
export function canSeeUsersPage(
  adminToken: string | undefined,
  publicPage: boolean,
  credential: string | null,
): boolean {
  return publicPage || !adminToken || (credential !== null && credential === adminToken);
}

function unauthorized(): Response {
  return new Response("Unauthorized", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="live-git-server"' },
  });
}

// Every user directory under repos/, with the names of their projects.
async function listUsers(): Promise<{ name: string; projects: string[] }[]> {
  if (!existsSync(REPOS_DIR)) return [];
  const users = (await readdir(REPOS_DIR, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  return Promise.all(
    users.map(async (user) => {
      const entries = await readdir(join(REPOS_DIR, user.name), { withFileTypes: true });
      const projects = entries
        .filter((entry) => entry.isDirectory() && entry.name.endsWith(".git"))
        .map((entry) => entry.name.slice(0, -4))
        .sort((a, b) => a.localeCompare(b));
      return { name: user.name, projects };
    })
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function renderUsersPage(): Promise<string> {
  const users = await listUsers();
  const rows = users
    .map((user) => {
      const items = user.projects.length
        ? user.projects
            .map((project) => {
              const href = `/live/${encodeURIComponent(user.name)}/${encodeURIComponent(project)}/index.html`;
              return `<li><a href="${escapeHtml(href)}">${escapeHtml(project)}</a></li>`;
            })
            .join("")
        : `<li class="empty">No projects yet</li>`;
      return `<section>
  <h2>${escapeHtml(user.name)}</h2>
  <ul>${items}</ul>
</section>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Live Git Server - Users</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 48rem; padding: 0 1rem; color: #222; }
  h1 { margin-bottom: 1.5rem; }
  section { margin-bottom: 1.5rem; }
  h2 { font-size: 1.1rem; margin: 0 0 0.4rem; }
  ul { margin: 0; padding-left: 1.2rem; }
  li { margin: 0.2rem 0; }
  .empty { color: #888; list-style: none; margin-left: -1.2rem; }
</style>
</head>
<body>
<h1>Users</h1>
${users.length ? rows : `<p class="empty">No users yet.</p>`}
</body>
</html>`;
}

export const serverOptions = {
  port: PORT,
  hostname: HOST,
  async fetch(req: Request) {
    const url = new URL(req.url);
    const path = url.pathname;

    // Page listing all users and their projects, with links to each live view
    if (path === "/users" || path === "/users/") {
      if (!canSeeUsersPage(SECRET_TOKEN, USERS_PAGE_PUBLIC, presentedCredential(req))) {
        return unauthorized();
      }
      return new Response(await renderUsersPage(), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    // Handle Git HTTP Backend
    if (path.startsWith("/git/")) {
      const parts = path.slice(5).split("/");
      if (parts.length < 2) return new Response("Invalid git path", { status: 400 });

      const user = parts[0];
      if (!canAccessGit(USERS, SECRET_TOKEN, user, presentedCredential(req))) {
        return unauthorized();
      }
      const projectWithGit = parts[1];
      const project = projectWithGit.endsWith(".git") ? projectWithGit.slice(0, -4) : projectWithGit;
      const subPath = "/" + parts.slice(2).join("/");

      const repoPath = await ensureRepo(user, project);

      // GIT_PROJECT_ROOT is the base directory for repos
      // PATH_INFO is the relative path within the repo root
      const gitHttpBackend = "git"; // Usually in PATH
      
      const env = {
        GIT_PROJECT_ROOT: join(REPOS_DIR, user),
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: subPath === "/" ? `/${project}.git` : `/${project}.git${subPath}`,
        REMOTE_USER: user, // Simplified auth as requested
        REQUEST_METHOD: req.method,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers.get("content-type") || "",
      };

      console.log(`Git Request: ${req.method} ${path} -> ${env.PATH_INFO}`);

      const requestBody = await req.arrayBuffer();
      const proc = spawn(["git", "http-backend"], {
        env: { ...process.env, ...env },
        stdin: new Uint8Array(requestBody),
      });

      const stdout = await new Response(proc.stdout).arrayBuffer();
      const stderr = await new Response(proc.stderr).text();
      
      if (stderr) console.error("Git Stderr:", stderr);

      // git-http-backend output includes HTTP headers. We need to parse them.
      const responseBuffer = Buffer.from(stdout);
      const headerEndIndex = responseBuffer.indexOf("\r\n\r\n");
      
      if (headerEndIndex === -1) {
          // Fallback if no double CRLF found
          return new Response(stdout);
      }

      const headerString = responseBuffer.subarray(0, headerEndIndex).toString();
      const body = responseBuffer.subarray(headerEndIndex + 4);
      
      const headers = new Headers();
      let status = 200;

      headerString.split("\r\n").forEach(line => {
        const [key, ...values] = line.split(": ");
        const value = values.join(": ");
        if (key.toLowerCase() === "status") {
          status = parseInt(value) || 200;
        } else if (key) {
          headers.set(key, value);
        }
      });

      return new Response(body, { status, headers });
    }

    // Handle Static File Serving
    if (path.startsWith("/live/")) {
      const relativePath = path.slice(6);
      const filePath = join(LIVE_DIR, relativePath);
      
      const file = Bun.file(filePath);
      if (await file.exists()) {
        return new Response(file);
      }
      return new Response("Not Found", { status: 404 });
    }

    return new Response("Git Server Running", { status: 200 });
  },
};

if (import.meta.main) {
  const server = Bun.serve(serverOptions);
  console.log(`Server running at ${BASE_URL} (listening on ${server.hostname}:${server.port})`);
}
