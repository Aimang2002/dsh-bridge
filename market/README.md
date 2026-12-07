# 发布到插件市场

DeepSeek Harness **没有可以提交的中央市场**。发现页和 `plugin_market` agent 工具读的是
**用户自己配置的索引 URL**，而且没有任何索引地址是随包默认带上的。
所以「发布」的意思是：把一份格式 1 的索引 JSON 挂到 https 地址上，然后告诉别人去加这个 URL。

**中文** | [English](README.en.md)

## 流水线

```mermaid
flowchart LR
    A["提交代码<br/>拿到 commit SHA"] --> B["build-index.mjs<br/>生成索引"]
    B --> C["validate.mjs<br/>DSH 官方解析器"]
    C -->|通过| D["托管到 https<br/>raw.githubusercontent.com"]
    C -->|不通过| B
    D --> E["发现页添加索引 URL"]
    E --> F["一键安装<br/>git+https…&path:/plugin"]
```

### 1. 发布包

本索引用 **git 源 + 固定 commit**，因为不需要任何 registry 账号，而且内容不会漂移：
`git+https://…/repo.git#<sha>&path:/plugin`。
也支持 npm 源（`{"type":"npm"}`），只要求该版本已发布。

### 2. 用真实 commit 生成索引

```bash
node market/build-index.mjs \
  --repo https://github.com/<owner>/<repo> \
  --commit <40 位十六进制 SHA> \
  --author <owner> \
  --out market/index.json
```

### 3. 用 DSH 自己的解析器校验

不写自定义 schema，直接用随包安装的 `parseMarketIndex`：

```bash
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" \
  market/validate.mjs market/index.json <索引 URL>
```

### 4. 托管

`https://raw.githubusercontent.com/<owner>/<repo>/main/market/index.json` 可用，无需额外配置。

### 5. 启用发现页

插件市场服务默认不启用，需要装 `@deepseek-ai/dsh-experimental-plugin-market-bundle`，
然后添加索引 URL。

## 当前已发布

索引 URL（在**发现**里添加）：

```
https://raw.githubusercontent.com/Aimang2002/dsh-bridge/main/market/index.json
```

仓库：<https://github.com/Aimang2002/dsh-bridge>

索引固定到 commit `84ed4d2`，所以任何一次安装都精确解析到那棵树。
更新插件 = 提交 → 用新 SHA 重建索引 → push。

不经过市场的直接安装（贴进**插件** › **添加插件**，或传给 `plugin_manager` 的 `install_bundle`）：

```
git+https://github.com/Aimang2002/dsh-bridge.git#84ed4d2794cd6f2d3e1f56c445a4a56a9ba646bf&path:/plugin
```

## 已实测验过的环节

- 公网 raw URL 返回索引（HTTP 200）
- DSH 自带的 `parseMarketIndex` 接受生成的索引
- `marketInstallTarget` 把它解析成上面那条 `git+https…` spec
- 用该 spec 从**公网 GitHub 真实安装**，装完 bundle 生效、路由可用
- 从本地裸仓库按同一 spec 安装、生效、干净卸载

**未验证**：发现页 UI 本身（本 profile 没启用市场 bundle），以及 Codex / Cursor 等其它客户端。

## 公开前要想清楚

- 插件会在用户机器上开一个带认证的 HTTP 路由，能创建 agent、执行工具调用。
  公开上架会放大这个攻击面；`docs/DETAIL.md` 里那份限制说明不要删。
- 它调用的是预发布期的内部接缝（`agents.create`、`presets.mount`、
  `permissionPresets.set`、`workspaceRegistry.attachSession`），所以 `engines.dsh` 限定
  `<0.3.0`，DSH 小版本升级预期会坏。
- 如果目标只是**你自己的其他机器**，完全不需要市场：私有仓库加同一条 `git+…` spec 就够了。

## 更新流程

改完插件之后：

```bash
# 1. 提交并 push
git commit -am "..." && git push

# 2. 用新 commit 重建索引
node market/build-index.mjs --repo https://github.com/Aimang2002/dsh-bridge \
  --commit "$(git rev-parse HEAD)" --author Aimang2002 --out market/index.json

# 3. 重新校验
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" market/validate.mjs market/index.json <索引 URL>

# 4. 提交索引并 push
git commit -am "Pin index to <sha>" && git push
```

只改了 `plugin/` 却没重建索引，用户装到的还是旧 commit——这是最容易犯的错。
