# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-02-23

### Added

- Cloudflare Worker implementation of Turborepo remote cache endpoints (`/v8/artifacts/*` and `/artifacts/*`)
- R2-backed artifact storage with Turbo-compatible scope keying (`teamId`/`slug`/`global`)
- Bearer token auth via `TURBO_TOKEN`
- Artifact signing support via `TURBO_REMOTE_CACHE_SIGNATURE_KEY`
- Always-enabled cache status response for compatibility (`GET /artifacts/status`)
- Lifecycle policy helper script for R2 retention (`scripts/set-r2-lifecycle.sh`)
- Deployment and operations documentation in `README.md`
- CI workflow (`.github/workflows/ci.yml`) running install + typecheck
- Security disclosure policy (`SECURITY.md`)
- MIT license (`LICENSE`)
