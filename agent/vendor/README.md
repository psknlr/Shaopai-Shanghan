# agent/vendor — 第三方代码

| 文件 | 内容 |
|---|---|
| `anthropic-sdk.min.js` | Anthropic 官方 TypeScript/JavaScript SDK [`@anthropic-ai/sdk`](https://github.com/anthropics/anthropic-sdk-typescript) **1.19.0** 的浏览器打包（IIFE，挂到 `globalThis.Anthropic`），由 `tools/build_agent.py` 内联进 `agent.html` |
| `sdk-entry.mjs` | 打包入口（两行） |
| `THIRD_PARTY_LICENSES.txt` | 打包内全部第三方代码的许可证全文 |

站点坚持零外链，所以不从 CDN 加载 SDK，而是把官方包打成单个文件随页面发布。
没有改动 SDK 的任何代码。

## 打包内含的包与许可

| 包 | 版本 | 许可 |
|---|---|---|
| `@anthropic-ai/sdk`（含其 `_vendor/partial-json-parser`） | 1.19.0 | Apache-2.0 |
| `@opentelemetry/api` | 1.10.0 | Apache-2.0 |
| `standardwebhooks` | 1.3.0 | MIT |
| `@stablelib/base64` | 1.0.1 | MIT |
| `fast-sha256` | 1.3.0 | Unlicense |

## 复现

打包可逐字节复现（esbuild 0.28.2）：

```bash
mkdir sdkbuild && cd sdkbuild
npm init -y && npm install @anthropic-ai/sdk@1.19.0 esbuild@0.28.2
cp ../agent/vendor/sdk-entry.mjs .
npx esbuild sdk-entry.mjs --bundle --minify --format=iife --platform=browser --target=es2020 > anthropic-sdk.min.js
sha256sum anthropic-sdk.min.js
# 58772bca8a4505555c7802d390317f1dc4178f0ed77dedf03c470e65ebe43d39
```

升级 SDK 时：改上面的版本号重新打包，替换本目录的 `anthropic-sdk.min.js`、更新本文件与许可证清单，
再运行 `python3 tools/build_agent.py` 与 `node agent/evals/run.mjs`（含模拟 Messages API 的框架测试）。
