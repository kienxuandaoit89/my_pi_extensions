# Publishing

Packages publish to npm from GitHub Actions with OIDC trusted publishing. No
npm token is stored in the repo or in GitHub secrets.

## One-time bootstrap

npm cannot publish a new package name over OIDC ([npm/cli#8544]), so the first
version must go out manually:

```bash
cd pi-session-id-header
npm publish --access public --otp=<code>
```

Then register this workflow as the trusted publisher:

```bash
npm trust github @kienxuandaoit89/pi-session-id-header \
  --repo kienxuandaoit89/my_pi_extensions \
  --file publish.yml \
  --allow-publish
```

The trusted publisher config expires after 2 days without a successful OIDC
publish. Recreate it if that happens.

## Release

1. Bump `version` in `pi-session-id-header/package.json`.
2. Commit.
3. Tag and push:

```bash
git tag pi-session-id-header-v0.1.1
git push origin pi-session-id-header-v0.1.1
```

The workflow verifies the tag matches the package version, then runs
`npm publish`. Provenance is attached automatically.

[npm/cli#8544]: https://github.com/npm/cli/issues/8544
