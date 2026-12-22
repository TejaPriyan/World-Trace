# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **WORLDTRACE** (such as SSRF, injection, secret exposure, or unsafe handling of external feed data), please do **not** open a public issue.

Use GitHub's private vulnerability reporting on the repository's **Security** tab (**Report a vulnerability**) and include:
- A description of the vulnerability and affected connector or route.
- Steps to reproduce or a proof of concept.
- Any suggested fix.

Never commit API keys or secrets; use environment variables as documented in `.env.example`.
