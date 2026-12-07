# Publishing to a plugin market

DeepSeek Harness has **no central marketplace to submit to**. The Discover tab and
the `plugin_market` agent tool read *user-configured index URLs*, and no index URL
is shipped as a default. "Publishing" therefore means: host a format-1 index JSON at
an https URL, and tell people to add that URL.

## Pipeline (each step is verified below)

1. **Publish the package.** This index uses a Git source pinned to a commit, because
   that needs no registry account and cannot drift: `git+https://…/repo.git#<sha>&path:/plugin`.
   An npm source is also supported (`{"type":"npm"}`) and needs only a published
   version.
2. **Build the index** with the real commit:
   ```bash
   node market/build-index.mjs \
     --repo https://github.com/<owner>/<repo> \
     --commit <40-hex-sha> \
     --author <owner> \
     --out market/index.json
   ```
3. **Validate it** with DSH's own parser, not a hand-written check:
   ```bash
   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" \
     market/validate.mjs market/index.json <index-url>
   ```
4. **Host it.** `https://raw.githubusercontent.com/<owner>/<repo>/main/market/index.json`
   works and needs no extra setup.
5. **Enable Discover.** The market service ships disabled; it needs
   `@deepseek-ai/dsh-experimental-plugin-market-bundle`, then add the index URL.

## What was verified here

- `parseMarketIndex` (the shipped validator) accepts the generated index.
- `marketInstallTarget` resolves it to
  `git+https://github.com/<owner>/<repo>.git#<sha>&path:/plugin`.
- A real `plugin_manager install_bundle` from a local bare Git repo at that exact
  spec installed the bundle, made it live on its route, and uninstalled cleanly.

Not verified: an install over the public internet from github.com, and the Discover
UI itself, because the market bundle is not enabled in this profile.

## Before publishing publicly

- The plugin opens an authenticated HTTP route on the user's machine that can create
  agents and run tools. A public listing raises the stakes on that surface; keep the
  limitations section of `docs/DETAIL.md` intact.
- It calls pre-1.0 internal seams (`agents.create`, `presets.mount`,
  `permissionPresets.set`, `workspaceRegistry.attachSession`), so `engines.dsh` is
  bounded to `<0.3.0`. Expect breakage on a DSH minor release.
- If the goal is only *your other machines*, you do not need a market at all: a
  private repo plus the same `git+…` install spec reaches it without publishing.
