import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { join } from "node:path";
import { rm, mkdir, writeFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { serverOptions, parseUsers, canAccessGit, canSeeUsersPage, presentedCredential } from "./server";

// Headers carrying the admin token when SECRET_TOKEN is set in the environment.
function adminHeaders(): Record<string, string> {
  return process.env.SECRET_TOKEN ? { Authorization: `Bearer ${process.env.SECRET_TOKEN}` } : {};
}

const TEST_DIR = join(process.cwd(), "test-data");
const REPOS_DIR = join(TEST_DIR, "repos");
const LIVE_DIR = join(TEST_DIR, "live");

let server: any;

describe("Git Server Logic", () => {
  beforeAll(async () => {
    if (existsSync(TEST_DIR)) {
      await rm(TEST_DIR, { recursive: true });
    }
    await mkdir(REPOS_DIR, { recursive: true });
    await mkdir(LIVE_DIR, { recursive: true });

    // Start in-process server for testing
    server = Bun.serve({
        ...serverOptions,
        port: 0 // Random port
    });
  });

  afterAll(async () => {
    server?.stop();
    // Keep it for inspection if needed, or clean up
    // await rm(TEST_DIR, { recursive: true });
  });

  test("ensureRepo initializes a new bare repository", async () => {
    const user = "testuser";
    const project = "testproj";
    const repoPath = join(process.cwd(), "repos", user, `${project}.git`);
    const livePath = join(process.cwd(), "live", user, project);

    // Initial state might have it from previous manual runs, so we check existence
    // But ensureRepo is called via the fetch handler in our integration test.
    // For this unit test, let's just check the side effects of calling the handler.
    
    const url = `${server.url.origin}/git/${user}/${project}.git/info/refs?service=git-receive-pack`;
    const response = await fetch(url, { headers: adminHeaders() });
    expect(response.status).toBe(200);

    expect(existsSync(repoPath)).toBe(true);
    expect(existsSync(join(repoPath, "config"))).toBe(true);
    
    const hookPath = join(repoPath, "hooks", "post-receive");
    expect(existsSync(hookPath)).toBe(true);
    
    const hookStat = await stat(hookPath);
    expect(hookStat.mode & 0o111).toBeTruthy(); // Executable

    const head = await Bun.file(join(repoPath, "HEAD")).text();
    expect(head.trim()).toBe("ref: refs/heads/main");
  });

  test("Static file serving logic", async () => {
    const user = "staticuser";
    const project = "staticproj";
    const livePath = join(process.cwd(), "live", user, project);
    await mkdir(livePath, { recursive: true });
    
    const indexPath = join(livePath, "index.html");
    const content = "<h1>Test</h1>";
    await writeFile(indexPath, content);

    const url = `${server.url.origin}/live/${user}/${project}/index.html`;
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(content);
  });
});

describe("Server Integration", () => {
    // The first describe block stops its server in afterAll, so start a fresh one here.
    beforeAll(() => {
        server = Bun.serve({
            ...serverOptions,
            port: 0 // Random port
        });
    });

    afterAll(() => {
        server?.stop();
    });

    test("Server responds to health check", async () => {
        const response = await fetch(server.url.origin + "/");
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("Git Server Running");
    });

    test("Git info/refs returns 200 or 401 depending on token", async () => {
        const url = `${server.url.origin}/git/bob/test-repo.git/info/refs?service=git-receive-pack`;
        const response = await fetch(url);
        
        // If server has SECRET_TOKEN it should be 401, otherwise 200
        if (process.env.SECRET_TOKEN) {
            expect(response.status).toBe(401);
            
            // Tokens in the query string are not accepted
            const queryResponse = await fetch(url + "&token=" + process.env.SECRET_TOKEN);
            expect(queryResponse.status).toBe(401);

            const bearerResponse = await fetch(url, {
                headers: {
                    "Authorization": `Bearer ${process.env.SECRET_TOKEN}`
                }
            });
            expect(bearerResponse.status).toBe(200);
        } else {
            expect(response.status).toBe(200);
        }
    });
});

describe("Users page", () => {
    let usersServer: any;

    beforeAll(async () => {
        // Fixture repos for the listing (repos/ is not in git, so CI starts without it)
        await mkdir(join(process.cwd(), "repos", "testuser", "testproj.git"), { recursive: true });
        await mkdir(join(process.cwd(), "repos", "bob", "test-repo.git"), { recursive: true });
        usersServer = Bun.serve({
            ...serverOptions,
            port: 0 // Random port
        });
    });

    afterAll(() => {
        usersServer?.stop();
    });

    test("/users lists users with links to their live views", async () => {
        const response = await fetch(usersServer.url.origin + "/users");
        const protectedPage = process.env.PUBLIC_USERS_PAGE !== "true" && !!process.env.SECRET_TOKEN;
        if (protectedPage) {
            expect(response.status).toBe(401);
            expect(response.headers.get("www-authenticate")).toContain("Basic");
            const authorized = await fetch(usersServer.url.origin + "/users", { headers: adminHeaders() });
            expect(authorized.status).toBe(200);
            return;
        }
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("text/html");
        const html = await response.text();
        expect(html).toContain("<h2>testuser</h2>");
        expect(html).toContain('href="/live/testuser/testproj/index.html"');
        expect(html).toContain("<h2>bob</h2>");
        expect(html).toContain('href="/live/bob/test-repo/index.html"');
    });
});

describe("Per-user access", () => {
    const users = parseUsers(JSON.stringify({
        alice: { token: "alice-token" },
        carol: { open: true },
    }));

    test("parseUsers rejects a user with neither a token nor open", () => {
        expect(() => parseUsers(JSON.stringify({ bob: {} }))).toThrow();
        expect(() => parseUsers(JSON.stringify({ bob: { token: "" } }))).toThrow();
        expect(() => parseUsers(JSON.stringify(["alice"]))).toThrow();
    });

    test("open users need no credential", () => {
        expect(canAccessGit(users, "admin", "carol", null)).toBe(true);
    });

    test("a user's own token grants access to that user only", () => {
        expect(canAccessGit(users, "admin", "alice", "alice-token")).toBe(true);
        expect(canAccessGit(users, "admin", "alice", null)).toBe(false);
        expect(canAccessGit(users, "admin", "alice", "wrong")).toBe(false);
        expect(canAccessGit(users, "admin", "alice", "")).toBe(false);
    });

    test("the admin token grants access to every user", () => {
        expect(canAccessGit(users, "admin", "alice", "admin")).toBe(true);
        expect(canAccessGit(users, "admin", "unlisted", "admin")).toBe(true);
    });

    test("unlisted users are refused without the admin token", () => {
        expect(canAccessGit(users, "admin", "mallory", null)).toBe(false);
        expect(canAccessGit(users, "admin", "mallory", "alice-token")).toBe(false);
    });

    test("with no users and no admin token, access stays open", () => {
        expect(canAccessGit({}, undefined, "anyone", null)).toBe(true);
    });

    test("with no users, only the admin token works", () => {
        expect(canAccessGit({}, "admin", "anyone", null)).toBe(false);
        expect(canAccessGit({}, "admin", "anyone", "admin")).toBe(true);
    });

    test("users page needs the admin token unless public or no admin token is set", () => {
        expect(canSeeUsersPage("admin", false, null)).toBe(false);
        expect(canSeeUsersPage("admin", false, "admin")).toBe(true);
        expect(canSeeUsersPage("admin", true, null)).toBe(true);
        expect(canSeeUsersPage(undefined, false, null)).toBe(true);
    });

    test("presentedCredential reads Bearer and Basic auth", () => {
        const bearer = new Request("http://x/", { headers: { Authorization: "Bearer abc" } });
        expect(presentedCredential(bearer)).toBe("abc");
        const basic = new Request("http://x/", {
            headers: { Authorization: "Basic " + Buffer.from("alice:abc").toString("base64") },
        });
        expect(presentedCredential(basic)).toBe("abc");
        expect(presentedCredential(new Request("http://x/"))).toBeNull();
    });

    test("users page and git routes do not take tokens from the query string", async () => {
        const local = Bun.serve({ ...serverOptions, port: 0 });
        try {
            const url = `${local.url.origin}/git/bob/test-repo.git/info/refs?service=git-receive-pack&token=${process.env.SECRET_TOKEN ?? "x"}`;
            const response = await fetch(url);
            // Without a token configured everything is open; with one, the query token is ignored.
            expect(response.status).toBe(process.env.SECRET_TOKEN ? 401 : 200);
        } finally {
            local.stop();
        }
    });
});
