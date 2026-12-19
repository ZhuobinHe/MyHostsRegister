# Repository Guidelines

## Project Structure & Module Organization

Cloudflare Workers + D1 host IP registry with a framework-free web console.

- `src/index.ts`: authenticated routing and static asset delivery.
- `src/handlers/`: IP lookup, registration, resolution, and record listing.
- `src/`: shared authentication, configuration, validation, response helpers, and types.
- `public/`: HTML, CSS, and browser JavaScript.
- `migrations/`: numbered D1 SQL migrations, starting with `0001_init.sql`.
- `test/`: Worker integration tests and test environment types.
- `dist/`: tracked, generated Worker bundle and source map; regenerate rather than edit manually.
- `SPEC.md`: technical specification; consult `README.md` for documented implementation differences and setup.

## Build, Test, and Development Commands

Use Node.js 20+ and npm.

- `npm ci`: install locked dependencies.
- `npx wrangler d1 migrations apply host-ip-registry --local`: initialize local D1; follow README seed instructions for users and permissions.
- `npm run dev`: start the local Worker and console.
- `npm run build`: generate `dist/` via deployment dry run.
- `npm run typecheck`: check strict TypeScript without emitting files.
- `npm test` / `npm run test:watch`: run Vitest once or interactively.
- `npm run check`: run type checking and tests together.
- `npm run deploy` / `npm run deploy:dist`: deploy from source or the generated bundle to Cloudflare.

## Coding Style & Naming Conventions

Match existing two-space indentation, double quotes, semicolons, and ES module imports. Use strict TypeScript, explicit boundary types, camelCase functions and variables, PascalCase interfaces, and uppercase constants. Keep handler modules focused; use parameterized D1 statements. No formatter or linter is configured.

## Testing Guidelines

Use Vitest with the Cloudflare plugin, local Worker runtime, and D1 migrations. Name tests `test/**/*.test.ts`; group scenarios with `describe` and descriptive `it` cases. Reset database fixtures before each test. Cover authentication, permissions, IPv4/IPv6, TTL expiration, and exact TXT/JSON responses when relevant. No numeric coverage threshold is configured. Run `npm run check` before submitting.

## Commit & Pull Request Guidelines

History mixes imperative subjects (`Add deployable Worker build artifacts`) with prefixes (`docs:`, `chore:`). Keep commits focused and subjects concise. In PRs, explain behavior changes, link issues, report validation results, and include screenshots for console changes. Regenerate tracked artifacts when changing Worker code.

## Security & Configuration Tips

Never commit credentials or private seed SQL. Passwords are currently stored in plaintext; restrict D1 access and use HTTPS. Keep Basic Auth protection on assets and APIs, preserve `no-store` responses, and trust only Cloudflare's `CF-Connecting-IP` for source addresses.
