import { spawn } from "bun";
import { join } from "node:path";
import { mkdir, chmod, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";

const REPOS_DIR = join(process.cwd(), "repos");
const LIVE_DIR = join(process.cwd(), "live");
const SECRET_TOKEN = process.env.SECRET_TOKEN;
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

// True when no SECRET_TOKEN is configured, or the request carries it
// (as ?token= or a Bearer header).
function isAuthorized(req: Request, url: URL): boolean {
  if (!SECRET_TOKEN) return true;
  const authHeader = req.headers.get("authorization");
  const urlToken = url.searchParams.get("token");
  const token = urlToken || (authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null);
  return token === SECRET_TOKEN;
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
      // Token-protected when SECRET_TOKEN is set, unless PUBLIC_USERS_PAGE=true.
      // With no SECRET_TOKEN configured, the page is public.
      if (!USERS_PAGE_PUBLIC && !isAuthorized(req, url)) {
        return new Response("Unauthorized: Invalid Secret Token", { status: 401 });
      }
      return new Response(await renderUsersPage(), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    // Handle Git HTTP Backend
    if (path.startsWith("/git/")) {
      // Secret Token Protection
      if (!isAuthorized(req, url)) {
        return new Response("Unauthorized: Invalid Secret Token", { status: 401 });
      }

      const parts = path.slice(5).split("/");
      if (parts.length < 2) return new Response("Invalid git path", { status: 400 });

      const user = parts[0];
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
