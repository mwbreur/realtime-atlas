# Security Policy

Realtime Atlas sits in front of your inference server and can proxy chat
requests to it, so its password gate, bind defaults and origin allowlist are
security-relevant. The model is documented in the README section
"Password, privacy & exposure".

## Supported versions

Only the latest release line receives security fixes (currently the 1.1.x
line, latest release 1.1.1; older lines are unsupported). Please reproduce on
the latest release (or `main`) before reporting.

## Reporting a vulnerability

Please report privately via **GitHub Security Advisories**:
[Report a vulnerability](https://github.com/mwbreur/realtime-atlas/security/advisories/new)

Do not open a public issue for a vulnerability, and never include a real
`REALTIME_KEY`, upstream API key, or private host details — redact them.

A useful report includes:

- Bridge version (`GET /health` → `version`) and Node.js version.
- How the bridge is exposed (bind address, reverse proxy, whether
  `REALTIME_KEY` / `ALLOWED_ORIGINS` are set — values redacted).
- Steps to reproduce, expected vs. actual behaviour, and impact
  (e.g. unauthenticated access to a gated route or private SSE event type).
