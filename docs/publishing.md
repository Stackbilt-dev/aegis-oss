# Publishing

`@stackbilt/aegis-core` is published from `web/`, either by the tag-triggered GitHub Actions workflow in `.github/workflows/release.yml` or by hand. Choose one before you push the tag, because **pushing any `v*` tag starts the workflow, and it will try to publish.**

Before either route, `main` must have the new version in both `web/package.json` and `web/src/version.ts`, and a `CHANGELOG.md` entry. The workflow doesn't check that the tag matches the version.

## Publish with the workflow

Push a semver tag from `main`:

```bash
git tag vX.Y.Z
git push origin vX.Y.Z
```

The workflow installs dependencies, runs typecheck/tests, then publishes the package in `web/` to npm with provenance.

## Publish by hand

From an up-to-date, clean checkout of `main`, after typecheck and tests pass:

```bash
cd web
npm publish --access public
npm view @stackbilt/aegis-core version
```

Push the tag only after npm shows the new version. The workflow still runs, and its Publish step fails with "You cannot publish over the previously published versions". That is expected.

Compared with the workflow:

- The version has no provenance attestation. 0.13.0 was published this way.
- The package gets the line endings of your checkout. On Windows with `core.autocrlf=true`, that means CRLF in the published files.

## Workflow authentication

The workflow uses `NPM_TOKEN` if that secret is set, and trusted publishing if not. The 0.11.2, 0.12.0 and 0.13.0 runs all used the token.

**The token route is ending.** npm [says](https://docs.npmjs.com/about-access-tokens) it will stop granular access tokens from publishing new versions directly in January 2027. Before then, set up trusted publishing and delete the `NPM_TOKEN` secret, or publish by hand.

### npm trusted publishing (preferred, used only without `NPM_TOKEN`)

Configure npm trusted publishing for package `@stackbilt/aegis-core`:

- Provider: GitHub Actions
- Repository: `Stackbilt-dev/aegis-oss`
- Workflow filename: `release.yml`
- Environment: unset unless the workflow is updated to use a GitHub environment
- Allowed actions: allow `npm publish`. By [default](https://docs.npmjs.com/trusted-publishers), a new configuration allows only staged publishing, which this workflow doesn't use.

When trusted publishing is active, the workflow publishes with `pnpm publish --access public --no-git-checks`. npm automatically emits provenance for public packages published from public GitHub-hosted runners.

### npm access token (until January 2027)

Until trusted publishing is configured and verified, set the GitHub Actions secret `NPM_TOKEN` to a granular access token with "Read and write (publish and stage)" access to `@stackbilt/aegis-core`. If publishing requires two-factor authentication, the token also needs "Bypass 2FA". npm has removed its older automation tokens.

When `NPM_TOKEN` is present, the workflow publishes with token auth:

```bash
pnpm publish --provenance --access public --no-git-checks
```

Keep `id-token: write` in the workflow permissions so provenance can still be generated for the token-auth fallback.

## Validation

A release is healthy when npm shows the version from `web/package.json` for `@stackbilt/aegis-core`. If the workflow published it, its run must also be green. After a manual publish, the run fails at its Publish step as described above; a failure in an earlier step is a real problem.
