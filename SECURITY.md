# Security policy

## Supported versions

Nothing has been released yet, so fixes go to the `master` branch only. If you run Reincarn8, keep your checkout up to date.

## Reporting a vulnerability

Please report it privately, not in a public issue:

1. Open the repository's [Security tab](https://github.com/harshdeepsingh888-ps/reincarn8/security).
2. Choose **Report a vulnerability**.

Say what an attacker can do, how to reproduce it, and which commit you used. Leave out real API keys and real trace data.

If the button isn't there, open an issue that only asks for a private way to report a security problem, with no details.

## In scope

- The server: the API, sign-in with API keys, and the separation between projects.
- The web UI, above all anything in a recorded trace that runs as code or leaks the API key.
- The TypeScript and Python SDKs, the CLI and the GitHub Action.
- The Dockerfile and `docker-compose.full.yml`.

## Not in scope

These are how Reincarn8 is meant to work:

- An API key can read and write every trace in its project. Keys have no smaller permissions.
- Traces hold whatever the agent sent and received, secrets included, and are stored unencrypted in PostgreSQL. See [Secrets](docs/TESTING.md#secrets) for what to keep out of recordings.
- Any website can call the API from a visitor's browser, because CORS allows every origin. It still needs an API key, and the server uses no cookies.
- A server exposed without TLS, or a database opened to the network. See [Self-hosting](docs/SELF_HOSTING.md#behind-a-reverse-proxy).
- `docker-compose.yml`, which is a development database with a known password, reachable from your own machine only.
