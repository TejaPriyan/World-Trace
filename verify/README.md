# verify: scaffolding used where WORLDTRACE was built

**This folder is not part of the product.** It exists because WORLDTRACE was written in an environment with no internet access and no way to install npm packages (no `next`, `maplibre-gl`, `hls.js`, `dashjs`, `lucide-react`, ESLint or `pg`). To still check the interface and the database layer there, these scripts run the real WORLDTRACE code with stand-ins for the packages that could not be installed.

Nothing here replaces `npm run typecheck`, `npm run lint`, `npm run build`, or asking a real provider with `npm run probe`. See `docs/TESTING.md` for what the checks prove and what they do not.

It is shipped as source, so the results quoted in the documentation can be repeated. `verify/dist` (the build output) is not shipped. The folder is excluded from ESLint, from the real TypeScript project (`tsconfig.json`) and from the Docker image.

## The browser rig

`build.mjs` bundles the real interface and server code with esbuild, replaces the packages above with the stand-ins in `stubs/`, and compiles the real Tailwind styles. `harness-server.ts` serves the bundle together with the real `/api` route modules and synthetic connectors (`synthetic.ts`; every record says `SYNTHETIC`, and one source, GDACS, is made to fail on purpose). `run.mjs` drives headless Chromium through scenarios A to L, and `rig.mjs` starts the servers it needs.

```sh
npm install --no-save esbuild playwright     # not dependencies of the product
npx playwright install chromium              # if Playwright has no browser yet
node verify/build.mjs
node verify/run.mjs                          # exit code 1 if any check fails
node verify/run.mjs --only=D,H               # some scenarios
node verify/run.mjs --shots=/some/dir        # also save screenshots and results.json
```

What is real: the interface code, the server code and route modules, Tailwind, Chromium. What is a stand-in: the map (drawn as plain shapes and labelled "SANDBOX STAND-IN MAP"), the video players (they pretend to play, fail or end), the icons (plain squares), `next/dynamic`, and every provider. Every outside address the page tries to reach is answered by the rig or refused.

The harness servers use ports 8080, 8081 and 8082.

## Interface type check

`tsconfig.verify.json` type-checks the interface against the stand-in declarations in `types/shims.d.ts`:

```sh
npx tsc -p verify/tsconfig.verify.json
```

The stand-ins describe only the parts of each library the code uses and are looser than the real declarations. A pass here is not a pass of `npm run typecheck`.

## The database check

`db-check.mjs` runs the real migrations, the real migration runner and the real store SQL against a real PostgreSQL server. The `pg` driver could not be installed, so the statements travel through the `psql` command-line client, with bound parameters. It needs a PostgreSQL server with trust authentication for the `postgres` user, and `psql` on the path. **It runs `DROP DATABASE IF EXISTS wt_check` and then creates a fresh database of that name**, so point it only at a throwaway server.

```sh
# defaults: PGHOST=127.0.0.1 PGPORT=55432 (user postgres, database wt_check)
node verify/db-check.mjs
```

PostGIS is not needed. If the extension is not installed the check confirms that the spatial migration is skipped; if you do have it, run `npm run db:migrate` against a real database to apply it.
