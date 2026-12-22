# Contributing to WORLDTRACE

Thanks for your interest in contributing to **WORLDTRACE**!

## Development Setup

- Node.js 22.18+
- `npm ci`
- Copy `.env.example` to `.env.local` for optional API keys (never commit secrets).

## Verification

Before opening a pull request, run:

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

## Pull Request Guidelines

- Keep source attribution and trust labels accurate; never mislabel still images as live video or invent missing data.
- Add synthetic fixtures and unit tests under `tests/` for new connectors or core behavior.
- Ensure CI passes before requesting review.

By participating, you agree to abide by the [Code of Conduct](CODE_OF_CONDUCT.md).
