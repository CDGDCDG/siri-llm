# macOS 27 原生 Siri AI 扩展（非千问 / 原生接口版）

本目录为 **不使用国行千问、而是使用原生苹果接口（Siri AI / Spotlight Ask / Writing Tools）的 macOS 27 电脑** 提供完整的模型替换方案，复用 `siri-llm` 现有的多模型引擎与网页设置面板。

---

## 为什么不能直接用 Shadowrocket MITM 替换原生 Siri AI？

与国行（千问协议 `prod-yabuli.qianwen.com`）不同，非国行原生 Siri AI（Apple Foundation Models / Private Cloud Compute 与内置 ChatGPT 扩展）的所有请求都经由 `apple-relay.apple.com`、`apple-relay.cloudflare.com` 等域名传输，且系统在进程内强制启用了 **证书固定（Certificate Pinning）** 与 **OHTTP / 盲签名加密封装**：

- 即使 Mac 已经安装并系统级信任了 Shadowrocket 的根证书，系统网络层依然会拒绝被 MITM 解密的原生 Siri AI 流量；
- **重要提醒**：请**不要**在 Shadowrocket 的 `[MITM]` 中加入 `*.apple.com` 或 `apple-relay.*`，只需保持 Shadowrocket 正常代理出海即可。

本方案采用 **macOS 27 原生 `AgentIntent`（`@_ModelDelegationIntent`）App Extension + 本地 `siri-llm` 桥接守护进程**：

```text
Spotlight / Siri (⌘Space → 右键 → Ask… → Siri LLM) / 写作工具
  └─▶ SiriLLMProvider.appex (沙盒内 AppIntents 扩展)
        └─▶ http://127.0.0.1:17840/bridge/generate (Bearer 鉴权 NDJSON 流)
              └─▶ SiriLLM.app 内嵌的 Node.js 桥接 (src/ 多模型引擎 + 网页设置面板)
                    ├─▶ 自动同步 scutil --proxy (Shadowrocket 系统代理) + 系统根证书 (--use-system-ca)
                    │     └─▶ Claude / OpenAI / Gemini / Grok / DeepSeek / 自定义中转
                    └─▶ http://127.0.0.1:17840/agy/v1 (可选：直接调用本机 agy CLI 的 Claude 模型)
```

---

## 前提条件

- **实验性功能（建议在测试 Mac 上使用）**：macOS 27 原生第三方 `AgentIntent` 目前受系统私有权限 `com.apple.developer.model-delegation` 与内部开关限制，需在测试 Mac 上 **关闭 SIP 与 AMFI**（`amfi_get_out_of_my_way=0x1`）；本仓库脚本**不会**自动为你关闭 SIP 或 AMFI。
- **macOS 27** 与 **Xcode 27**（已接受许可协议并完成首次组件安装）
- **XcodeGen** 与 **Node.js (>= 20.3)**：
  ```bash
  brew install xcodegen node
  ```
- **Shadowrocket（Mac 版）**：开启系统代理或 TUN 模式用于访问海外大模型接口；若你的中转或本地网关使用了自定义 HTTPS 证书，只要已在 macOS 钥匙串中设为「系统级信任」，桥接服务启动时携带的 `--use-system-ca` 会自动信任它。

---

## 构建与安装

在仓库根目录或 `macos/` 目录执行：

```bash
cd macos
./scripts/install.sh
```

脚本会自动完成以下操作：
1. 安装根目录 Node 依赖（若尚未安装）并将 `macos/bridge/server.mjs` 与 `src/` 打包为独立的 `bridge.bundle.mjs`；
2. 编译支持 `arm64` / `arm64e` 的 `DiscoveryOverride.dylib`（仅在受控的 `com.apple.generativeexperiencesd` 与 `com.apple.campo` 进程内临时开启扩展发现）；
3. 使用 `xcodegen` + `xcodebuild` 构建并签名 `SiriLLM.app`（内嵌 `SiriLLMProvider.appex`）；
4. 备份旧版（若有），安装到 `~/Applications/SiriLLM.app` 并启动菜单栏应用。

---

## 使用方法

### 1. 在网页设置面板切换任意大模型

1. 点击 macOS 顶部菜单栏的 **Siri LLM** 图标 → **打开网页设置面板…**（默认访问 `http://127.0.0.1:17840/`，会自动跳转至带一次性访问令牌的面板页）；
2. 在「模型」页选择 Grok、Claude、ChatGPT、Gemini、DeepSeek、中转或自定义服务商，填写密钥和模型名并点击 **保存**（也可同时配置绘图模型和联网搜索）；
3. 点击菜单栏或控制台窗口中的 **刷新 / 测试连接** 验证连通性。

### 2. 在 Spotlight / Siri 中启用 `Siri LLM`

1. 在 Siri LLM 控制台窗口点击 **在 Spotlight / Siri 中启用…**（或在终端运行 `./macos/scripts/discovery-session.sh start`）；
2. 输入 macOS 管理员密码以重启 `generativeexperiencesd` 与 Siri (`campo`)；
   > 重启电脑或系统更新重启 Siri 进程后，需要再点击一次启用；点击 **恢复系统默认发现**（或 `./macos/scripts/discovery-session.sh stop`）可随时还原。
3. 按 **`⌘Space`** 打开 Spotlight（或 Siri）→ 右键输入框 → **Ask… → Siri LLM**，首次使用时按系统提示完成开启确认；
4. 选中任意文本后，也可在 **写作工具** 中调用 **Siri LLM** 进行改写与创作；
5. 若模型触发画图，生成结果会自动保存到 `~/Pictures/SiriLLM/`，并在回复中附带本地图片路径与 `http://127.0.0.1:17840/images/...` 预览链接。

---

## 配合 Antigravity CLI (`agy`) 的 Claude 模型

### A. 直接将 `agy` CLI 的 Claude 模型作为 Siri 后端（免 API 密钥）

如果 Mac 上已安装并登录了 Antigravity CLI（`agy login`），无需额外配置第三方 API Key：

1. 在网页设置面板中将「对话服务商」选为 **中转（Relay）**；
2. **中转地址（RelayURL）** 填写：`http://127.0.0.1:17840/agy/v1`；
3. **格式** 选择 **OpenAI**，**密钥** 留空；
4. 点击「获取模型列表」或直接填写可用模型名（如 `claude-sonnet-5-5`、`claude-sonnet-4-5`），保存并测试即可。

### B. 在 Mac 本地用 `agy` CLI 切换 Claude 模型继续开发本扩展

```bash
# 查看当前账号可用的模型列表（确认 Claude 模型精确名称）
agy models

# 以 Claude 模型启动规划与开发会话
agy --model <你的-claude-模型名> --mode plan

# 或在交互界面内随时切换模型
/model
```

---

## 验证与调试

```bash
# 根目录全量单元测试（含 macOS 桥接、系统代理同步、agy 中转、打包冒烟测试）
npm test

# 仅打包 macOS Node 桥接产物
npm run macos:bundle

# 在 Mac 上单独运行 Swift Core 单元测试与冒烟测试
cd macos
swift test --scratch-path .local/swift-build
./scripts/smoke.sh
```
