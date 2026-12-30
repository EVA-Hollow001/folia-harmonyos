# Folia HarmonyOS 双端深度定制版

本项目基于开源项目 **[chthollyphile/folia-major](https://github.com/chthollyphile/folia-major)**（`AGPL-3.0` 许可证）进行 **HarmonyOS 平板（Electron OHOS）+ 手机（ArkUI Web）** 双端深度定制与移植。

> **开源协议说明**：遵循上游 `AGPL-3.0` 协议，完整保留上游提交历史、`LICENSE` 与贡献者信息。本仓库**不包含**任何第三方社区闭源/非原创模组（如 `spectrum-visualizer`、`album-wall-folia`、`folia-rhinelab` 等），也不包含任何闭源 `.so` 动态库、`.hap` 安装包、签名证书或私有口令。

---

## 核心定制特性

### 1. 平板端（`harmonyos/electron-layer/`，基于 Electron v40 OHOS）
- **HiFi 直通与 USB DAC 独占**：`ohos-usb-dac.cjs` + 原生 NAPI `native/ohos_usb_dac_napi.cpp`，支持外置 USB DAC 授权弹窗、独占输出以及外接声卡 **HID 物理按键**（长按音量连发/切歌/播放暂停）联动；
- **MPV HiFi 播放桥接**：`ohos-hifi-mpv.cjs`，兼容频谱采样（`src/services/hifi/hifiSpectrumTap.ts`）、回放增益、EQ 与采样率展示；
- **鸿蒙 GPU / NPU 与系统特性**：
  - `ohos-xengine-sr.cjs`：XEngine 动态超分 IPC 桥接；
  - `ohos-mnn-bridge.cjs` & `analysis/mnn-ohos.cjs`：MNN 推理桥接；
  - `ohos-system-features.cjs` & `ohos-continuity.cjs`：系统级特性、流转、纯前端模组打包导出；
  - `ohos-hw-center`（内置模组）：硬件中心与设备控制面板；
  - `ohos-lan-sync.cjs`：平板 ↔ 手机局域网快传接口。

### 2. 手机端（`harmonyos/mobile-arkui/`，原生 ArkUI + WebView 混合架构）
- **全功能原生桥接**：`FoliaMobileBridge.ets`、`AvSessionManager.ets`（播控中心媒体卡片）、`BackgroundTaskManager.ets`（后台长时任务）、`LocalAudioBridge.ets`（本地音频与文件夹导入）、`PreferencesVault.ets`、`NetProxyService.ets`；
- **HiFi 本地 HTTPS→HTTP Range 流式代理**：`MobileHifiHttpProxy.ets` 解决移动端 `libmpv.so` 缺少 HTTPS 协议栈导致无法直连在线无损音源的问题，配合 `MobileHifiService.ets`；
- **手机端模组商店与同步**：`MobileModStore.ets` 支持纯前端模组按需同步运行（已放宽单文件上限以支持 3D 渲染资源）。

### 3. 双端通用前端增强（`src/`）
- **全量云同步中心（Folia Sync v2）**：`src/services/cloudSync/` + `CloudSyncGroup.tsx`，支持 WebDAV、华为云 OBS、百度网盘、夸克网盘、115 网盘、S3 兼容存储与局域网快传，一键同步设置、模组与模组数据；
- **自定义开屏与启动首页**：`src/services/splashCustomization.ts`，支持自定义默认首页（含 Navidrome / 模组页等）与启动开屏模式；
- **AI 语句防重叠增强**：`VisualizerMonet.tsx` 对 `.sv-shell` / `.sv-widget` 等播放页浮层自动抬升留白；
- **触控与手势优化**：`useOhosSwipeSelect.ts` 滑动选择与鸿蒙侧滑返回适配。

---

## 目录结构

```text
folia-major/
├── src/                         # 前端源码（含双端增强与云同步）
├── electron/                    # Electron 主进程源码
├── harmonyos/
│   ├── electron-layer/          # 平板端 Electron OHOS 适配层（ohos-*.cjs/js、NAPI、内置模组）
│   └── mobile-arkui/            # 手机端 ArkUI 工程纯源码与脱敏构建脚本模板
├── LICENSE                      # AGPL-3.0 协议
└── README.harmonyos.md          # 本文档
```

---

## 构建说明

1. **构建前端产物**（必须开启 `ELECTRON=true`）：
   ```powershell
   $env:FOLIA_BUNDLED_SOURCES = 'bodian,fnmusic,kugou,lxmusic,qq,spotify,ytm'
   $env:ELECTRON = 'true'
   npx vite build
   ```
2. **手机端 ArkUI 打包与签名**：
   - 将原生动态库（如自行编译的 `libmpv.so`、`libffmpeg.so`、`libmnn_napi.so` 等）放入 `harmonyos/mobile-arkui/entry/libs/arm64-v8a/`；
   - 参考 `harmonyos/mobile-arkui/build_mobile_hap.example.ps1`，通过环境变量注入 DevEco 自动签名材料路径与口令后执行构建。
3. **平板端 Electron 打包**：
   - 基于 OHOS Electron 预构建底座替换 `resources/app/dist`、`resources/app/electron` 与 `harmonyos/electron-layer/` 下文件后，使用 DevEco 自动签名工具（`signCode=1`）重签名。

---

## 致谢与支持

- 感谢上游项目 **[chthollyphile/folia-major](https://github.com/chthollyphile/folia-major)** 及其所有贡献者。
- 自愿支持 Folia HarmonyOS 定制维护：[支持 Folia HarmonyOS 定制](https://37s5l35j0gcrt26nxtv.traesite.cn/)
