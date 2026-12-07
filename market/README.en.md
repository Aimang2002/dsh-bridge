# Publishing to a plugin market

DeepSeek Harness has **no central marketplace to submit to**. The Discover tab and the
`plugin_market` agent tool read *user-configured index URLs*, and no index URL ships as a
default. "Publishing" therefore means: host a format-1 index JSON at an https URL, and
tell people to add that URL.

[中文](README.md) | **English**

## Pipeline

```mermaid
flowchart LR
    A["commit the code<br/>get a commit SHA"] --> B["build-index.mjs<br/>build the index"]
    B --> C["validate.mjs<br/>DSH's own parser"]
    C -->|accepted| D["host on https<br/>raw.githubusercontent.com"]
    C -->|rejected| B
    D --> E["add the index URL under Discover"]
    E --> F["one-click install<br/>git+https…&path:/plugin"]
```

### 1. Publish the package

This index uses a **Git source pinned to a commit**, because that needs no registry
account and cannot drift: `git+https://…/repo.git#<sha>&path:/plugin`.
An npm source is also supported (`{"type":"npm"}`) and only needs a published version.

### 2. Build the index with the real commit

```bash
node market/build-index.mjs \
  --repo https://github.com/<owner>/<repo> \
  --commit <40-hex-sha> \
  --author <owner> \
  --out market/index.json
```

### 3. Validate with DSH's own parser

Do not hand-write a schema — use the shipped `parseMarketIndex`:

```bash
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" \
  market/validate.mjs market/index.json <index-url>
```

### 4. Host it

`https://raw.githubusercontent.com/<owner>/<repo>/main/market/index.json` works and needs
no extra setup.

### 5. Enable Discover

The market service ships disabled; it needs
`@deepseek-ai/dsh-experimental-plugin-market-bundle`, then add the index URL.

## Published

Index URL (add this under **Discover**):

```
https://raw.githubusercontent.com/Aimang2002/dsh-bridge/main/market/index.json
```

Repository: <https://github.com/Aimang2002/dsh-bridge>

The listing pins commit `84ed4d2`, so every install resolves to exactly that tree.
Updating the plugin means: commit, rebuild the index with the new SHA, push.

Direct install without the market (paste into **Plugins** › **Add plugin**, or pass to
`plugin_manager` `install_bundle`):

```
git+https://github.com/Aimang2002/dsh-bridge.git#84ed4d2794cd6f2d3e1f56c445a4a56a9ba646bf&path:/plugin
```

## Verified end to end

- The public raw URL returns the index (HTTP 200)
- DSH's own `parseMarketIndex` accepts the generated index
- `marketInstallTarget` resolves it to the `git+https…` spec above
- Installing that spec **over the public internet from GitHub** loaded the bundle and
  served its route
- The same spec installed from a local bare repository, went live, and uninstalled cleanly

**Not verified:** the Discover UI itself (the market bundle is disabled in this profile),
and other clients such as Codex or Cursor.

## Before publishing publicly

- The plugin opens an authenticated HTTP route on the user's machine that can create
  agents and run tools. A public listing raises the stakes on that surface; keep the
  limitations section of `docs/DETAIL.md` intact.
- It calls pre-1.0 internal seams (`agents.create`, `presets.mount`,
  `permissionPresets.set`, `workspaceRegistry.attachSession`), so `engines.dsh` is bounded
  to `<0.3.0`. Expect breakage on a DSH minor release.
- If the goal is only *your other machines*, you do not need a market at all: a private
  repo plus the same `git+…` spec reaches it without publishing.

## Update flow

After changing the plugin:

```bash
# 1. commit and push
git commit -am "..." && git push

# 2. rebuild the index with the new commit
node market/build-index.mjs --repo https://github.com/Aimang2002/dsh-bridge \
  --commit "$(git rev-parse HEAD)" --author Aimang2002 --out market/index.json

# 3. re-validate
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" market/validate.mjs market/index.json <index-url>

# 4. commit the index and push
git commit -am "Pin index to <sha>" && git push
```

Editing `plugin/` without rebuilding the index leaves users installing the old commit —
the easiest mistake to make here.
