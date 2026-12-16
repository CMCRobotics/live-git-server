# 🚀 Live Git Server

A trivial but powerful Git server built with **Bun.js** to host and visualize live static web pages instantly! Perfect for educational environments, rapid prototyping, or children learning to code. 🎨✨

## ✨ Features

- **📂 Auto-Initializing Repos**: Just push to a new URL, and the server creates the repo on-the-fly!
- **🌐 Smart HTTP Git**: Full support for `git push` and `git pull` over HTTP.
- **⚡ Live Preview**: Files are automatically checked out into a `live/` folder after every push.
- **🔒 Protected**: Optional `SECRET_TOKEN` protection to keep your projects safe.
- **🐳 Docker Ready**: Comes with a Dockerfile for easy deployment.
- **🤖 CI/CD**: Integrated with GitHub Actions and GHCR.

## 🚀 Getting Started

### 1. Run with Bun
```bash
# Install dependencies
bun install

# Start the server
SECRET_TOKEN=my-super-secret-token bun run server.ts
```

### 2. Run with Docker
```bash
docker pull ghcr.io/cmcrobotics/live-git-server:latest
docker run -p 3000:3000 \
  -e SECRET_TOKEN=your_secret \
  -v $(pwd)/repos:/app/repos \
  -v $(pwd)/live:/app/live \
  ghcr.io/cmcrobotics/live-git-server:latest
```

### 3. Deploy with Helm
The chart lives in `chart/`. Put the Git token in a Secret first, then point the chart at it:
```bash
kubectl create secret generic live-git-server-token --from-literal=SECRET_TOKEN=your_secret

helm install live-git-server ./chart \
  --set secretToken.existingSecret=live-git-server-token \
  --set route.host=git.example.com
```

Chart values for the server settings:

| Value | Sets | Default |
|-------|------|---------|
| `config.port` | `PORT` and the container port | `3000` |
| `config.host` | `HOST` | `""` (Bun's default) |
| `config.baseUrl` | `BASE_URL` | `""` (`http://localhost:<port>`) |
| `secretToken.existingSecret` | `SECRET_TOKEN` (admin token), read from this Secret | `""` (no protection) |
| `secretToken.key` | Key in that Secret | `SECRET_TOKEN` |
| `users.existingSecret` | Secret holding the users file (`USERS_FILE`) | `""` (no per-user access) |
| `users.key` | Key in that Secret, mounted at `/app/config/<key>` | `users.json` |
| `route.hsts.maxAge` | HSTS max-age for the HTTPS-only route, in seconds | `31536000` |
| `route.insecureEdgeTerminationPolicy` | What happens to plain HTTP: `None` refuses it, `Redirect` sends it to HTTPS | `None` |

The route is always HTTPS (edge TLS).

Create the users Secret from a JSON file (see [Users and tokens](#-users-and-tokens)):
```bash
kubectl create secret generic live-git-server-users --from-file=users.json=./users.json
helm install live-git-server ./chart --set users.existingSecret=live-git-server-users ...
```
| `extraEnv` | Extra container env entries | `[]` |

## 🛠 Usage

### Push your project
```bash
# Add the remote (replace alice and my-project with your names)
git remote add origin https://git.example.com/git/alice/my-project.git

# Push! Alice's token is sent as a Bearer header (see below); users marked "open" need none.
git -c http.extraHeader="Authorization: Bearer alice-token" push origin main
```

### View it live!
Open your browser and head to:
`https://git.example.com/live/alice/my-project/index.html` 🌍

### Users and tokens
Users are listed in the JSON file named by `USERS_FILE`:
```json
{
  "alice": { "token": "alice-token" },
  "carol": { "open": true }
}
```
- A user with a `token` must present that token to push or clone their repos.
- A user marked `"open": true` needs no token. Anyone who can reach the server can then change that user's repos, and the live view is public anyway, so use this only for content you are happy to have overwritten.
- The `SECRET_TOKEN` is an admin token: it works for every user, and it is what protects the `/users` page.
- A user who is not listed can only be reached with `SECRET_TOKEN`.
- Tokens are sent in the `Authorization` header only: `Bearer <token>`, or the password of Basic auth (`https://alice:<token>@host/...`). Tokens in the URL query string are ignored.
- With no `USERS_FILE` and no `SECRET_TOKEN`, everything is open.

### Users page
`https://git.example.com/users` lists every user and project, linking to each live view. It needs `SECRET_TOKEN` (browsers will ask for it as the Basic auth password). With no `SECRET_TOKEN` it is public, and `PUBLIC_USERS_PAGE=true` makes it public even with one.

## ⚙️ Configuration

| Env Var | Description | Default |
|---------|-------------|---------|
| `PORT` | Server port | `3000` |
| `HOST` | Address to bind to | Bun's default (all interfaces) |
| `BASE_URL` | Public base URL shown in the startup log | `http://localhost:<PORT>` |
| `SECRET_TOKEN` | Admin token for all git access and the `/users` page | `undefined` (no protection) |
| `USERS_FILE` | JSON file of users and their tokens (see above) | `undefined` (no per-user access) |
| `PUBLIC_USERS_PAGE` | Set to `true` to show the `/users` page without a token | `false` |

Bun loads a `.env` file from the working directory automatically, so these can be set there instead of on the command line.

## 🧪 Testing
```bash
bun test
```

---
Made with ❤️ for young creators! 🌈
