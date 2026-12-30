<div align="center">

# Folia HarmonyOS 深度定制版

**平板 Electron OHOS + 手机 ArkUI Web 双端移植**

维护者：**Jay Chan (`EVA-Hollow001`)** · 基于 **[chthollyphile/folia-major](https://github.com/chthollyphile/folia-major)**（`AGPL-3.0`）

[![License](https://img.shields.io/github/license/EVA-Hollow001/folia-harmonyos)](./LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/EVA-Hollow001/folia-harmonyos?style=social)](https://github.com/EVA-Hollow001/folia-harmonyos/stargazers)
[![GitHub issues](https://img.shields.io/github/issues/EVA-Hollow001/folia-harmonyos)](https://github.com/EVA-Hollow001/folia-harmonyos/issues)
![HarmonyOS](https://img.shields.io/badge/HarmonyOS-7%20%2F%20API%2026-0A59F7)
![Architecture](https://img.shields.io/badge/Dual--End-Electron%20OHOS%20%2B%20ArkUI%20Web-2EA44F)

[自愿支持定制维护](https://37s5l35j0gcrt26nxtv.traesite.cn/) · [反馈问题](https://github.com/EVA-Hollow001/folia-harmonyos/issues) · [上游项目文档](./README.upstream.md)

</div>

---

## 项目简介

本项目是开源歌词播放器 **[Folia (`folia-major`)](https://github.com/chthollyphile/folia-major)** 的 **HarmonyOS 7（API 26）双端深度定制版本**，同时维护 **平板端（Electron OHOS）** 与 **手机端（ArkUI Web 混合原生壳）**，围绕 HiFi 音频直通、外置 USB DAC 独占与 HID 物理按键、系统原生特性融合、纯前端模组生态与全量云同步进行了大量针对性工程改造。

> **开源合规说明**：本仓库严格遵循上游 **`AGPL-3.0`** 协议，仅供个人学习、技术交流与非营利使用。仓库**不包含**任何第三方社区非原创模组、闭源 `.so` 动态库、`.hap` 安装包、签名证书或私有密钥。

---

## 双端核心特性

| 维度 | 平板端（`harmonyos/electron-layer/`） | 手机端（`harmonyos/mobile-arkui/`） |
|---|---|---|
| **运行时架构** | Electron v40 OHOS 预构建底座 + Node 适配层 | 原生 ArkUI + ArkWeb + NAPI 混合壳 |
| **HiFi 音频链路** | `libmpv` 直驱 `ohaudio` + 实时频谱旁路（`hifiSpectrumTap.ts`） | `MobileHifiService` + 自建本地 **HTTPS→HTTP Range 流式代理**（`MobileHifiHttpProxy.ets`） |
| **外置 USB DAC** | 原生 NAPI `ohos_usb_dac_napi.cpp`：独占授权弹窗 + **HID 物理按键**（长按音量连发/切歌/播停） | 遵循系统音频路由与播控会话 |
| **系统原生特性** | XEngine 动态超分、MNN/NPU 推理、`ohos-hw-center` 硬件中心、AVSession/AVCastPicker 投播、跨设备接续、深浅色同步防抖 | AVSession 播控卡片、后台长时保活、本地音乐与文件夹导入、全面侧滑返回手势阶梯 |
| **模组生态** | 完整桌面 Folium 模组运行时 | `MobileModStore` 纯前端模组运行时 + 设置内就地展开模组设置/命令 + `ModsWorkbench` 工作台 |
| **同步与个性化** | **Folia Sync v2 全量云同步中心**（WebDAV / 华为云 OBS / 百度 / 夸克 / 115 / S3）+ 局域网平板↔手机快传 + 自定义开屏与启动首页 | 同构云同步中心与局域网一键拉取同步 |

### 近期重点修复与改进
- **桌面端深浅色反复切换死循环根治**：在 `electron/main.cjs`、`ohos-xengine-sr.cjs`、`useThemeSettingsStore.ts` 三处打通状态意图与幂等守卫，彻底消除 OpenHarmony `nativeTheme.themeSource = 'system'` 引发的乒乓闪屏；
- **手机端模组设置补齐**：在「设置 → 模组」内支持直接展开各模组完整设置项、自定义面板与命令卡片，并解锁完整 `ModsWorkbench` 工作台；
- **手机端全面侧滑返回手势适配**：统一接入 `hostBack.ts` + `hostActions.ts` 返回阶梯，覆盖弹窗/工作台详情/模组全屏/展开双层底栏/播放页/根首页二次侧滑退后台保播放；
- **仓库与构建门面迁移**：应用内「帮助」、问题反馈、文档及发版链接已统一切换至 `EVA-Hollow001/folia-harmonyos`，并保留上游 `chthollyphile/folia-major` 合规致谢入口。

---

## 目录结构

```text
folia-harmonyos/
├── src/                         # 双端共享前端源码（React + Vite + 云同步 + 手机桥接）
├── electron/                    # 桌面 Electron 主进程源码
├── harmonyos/
│   ├── electron-layer/          # 平板端 Electron OHOS 定制层（ohos-*.cjs/js、NAPI、内置硬件中心）
│   └── mobile-arkui/            # 手机端 ArkUI 工程纯源码与脱敏构建模板
├── README.md                    # 本说明文档
├── README.upstream.md           # 上游 folia-major 原版说明文档归档
└── LICENSE                      # AGPL-3.0 许可证
```

---

## 构建与签名指南

1. **构建前端产物**（必须设置 `ELECTRON=true`）：
   ```powershell
   $env:FOLIA_BUNDLED_SOURCES = 'bodian,fnmusic,kugou,lxmusic,qq,spotify,ytm'
   $env:ELECTRON = 'true'
   npx vite build
   ```
2. **手机端 ArkUI 打包与签名**：
   - 将自行编译的原生库（如 `libmpv.so`、`libffmpeg.so`、`libmnn_napi.so`）放入 `harmonyos/mobile-arkui/entry/libs/arm64-v8a/`；
   - 参考 `harmonyos/mobile-arkui/build_mobile_hap.example.ps1`，通过环境变量注入 DevEco 自动签名证书与口令后执行构建。
3. **平板端 Electron 打包**：
   - 基于 OHOS Electron 预构建底座替换 `resources/app/dist`、`resources/app/electron` 及 `harmonyos/electron-layer/` 下文件，使用 DevEco 自动签名工具（`signCode=1`）重签名。

---

## 致谢与支持

- 上游基础项目：**[chthollyphile/folia-major](https://github.com/chthollyphile/folia-major)**（感谢原作者及全体贡献者）
- 自愿支持 Folia HarmonyOS 定制维护：**[支持 Folia HarmonyOS 定制](https://37s5l35j0gcrt26nxtv.traesite.cn/)**
- 许可证：**`AGPL-3.0`**（详见 [LICENSE](./LICENSE)）
