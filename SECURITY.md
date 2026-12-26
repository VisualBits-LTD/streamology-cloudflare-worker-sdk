# Security Policy

## Supported Versions

Security fixes are applied to the `main` branch.

| Version | Supported |
| --- | --- |
| `main` | Yes |

## Reporting a Vulnerability

Please report security vulnerabilities privately rather than opening a public GitHub issue.

Submit a report through [GitHub Security Advisories](https://github.com/VisualBits-LTD/streamology-cloudflare-worker-sdk/security/advisories/new) on `VisualBits-LTD/streamology-cloudflare-worker-sdk`.

Include as much of the following as you can:

- A clear description of the vulnerability and affected files or endpoints.
- Steps to reproduce or a minimal proof of concept.
- Potential impact and any suggested remediation.

We will acknowledge receipt and work with you on a fix and coordinated disclosure timeline.

## Deployment Security Guidance

When deploying this Worker in your own Cloudflare account:

- **Store tokens as Wrangler secrets:** Always configure `ORIGIN_TOKEN` and (if used) `CLIENT_TOKEN` with `wrangler secret put`. Never place tokens in `wrangler.toml`, `[vars]`, or committed files. Keep `.dev.vars` untracked and local-only.
- **Do not mix auth modes:** When `AUTH_MODE = "player"`, leave both `ORIGIN_TOKEN` and `CLIENT_TOKEN` unset.
- **Restrict CORS explicitly:** Set `ALLOWED_ORIGINS` to an explicit comma-separated allowlist of your own web origins rather than `"*"` in production.
- **Isolate project caches:** Deploy one Worker and KV namespace per project token (or rotate `CACHE_PREFIX` / the KV namespace when switching `ORIGIN_TOKEN`), and set `CLIENT_TOKEN` or upstream access controls in origin mode if responses must not be publicly readable.
