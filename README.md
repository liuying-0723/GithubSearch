# GithubSearch

> 在 GitHub 上按关键字或仓库链接搜索项目，直接列出其最新 Release 里各平台**可安装的安装包**，并支持断点续传、多镜像、限速下载的 Windows 桌面工具。

平时在 GitHub 找软件，最大的痛点是：Release 里附件一大堆，`.zip`、`.tar.gz`、`.exe`、`.apk`……到底哪个才是"能直接装的"？GithubSearch 就是为解决这个问题而做的——**搜索仓库 → 读取最新 Release → 按文件后缀识别出各平台的可安装文件 → 一目了然地展示并一键下载。**

## 软件作用

- 输入关键字（支持 GitHub 原生搜索语法，如 `language:rust stars:>1000`）或直接粘贴仓库链接，即可搜索仓库。
- 自动拉取每个仓库的最新 Release，并按**文件后缀**把附件归类到 5 个平台：
  - **Windows**：`.exe` `.msi` `.msix` `.appx`
  - **macOS**：`.dmg` `.pkg`
  - **Linux**：`.deb` `.rpm` `.appimage` `.snap` `.flatpak`，以及 `.tar.gz` `.tar.xz` `.tar.zst` `.tgz` 等 Linux 归档
  - **Android**：`.apk`
  - **HarmonyOS**：`.hap`
  - 其余（`.zip` `.7z` `.rar` 等压缩包或无法识别）归为"其他"
- 每个仓库用「安装包 × N」角标标出可安装文件数量，一眼看出是否有能直接装的包。
- 选中仓库后可查看简介、星标、语言、许可证、更新时间，以及安装包明细（平台 / 文件名 / 大小 / 下载量）。
- 支持 README 预览（Markdown 渲染、图片与相对链接自动改写、子目录 README 跳转）、源码树浏览与单文件下载。

## 功能特性

- **仓库搜索**：关键字 / 完整链接；按名称、简介、README 匹配，并可拖动调整优先级。
- **Release 资产识别**：按后缀判定平台，仅统计可安装文件。
- **下载管理**：断点续传、多镜像自动切换（直连 / gh-proxy / ghproxy.net）、sha256 校验、限速（KB/s、MB/s、GB/s 或无上限）、暂停 / 继续 / 取消、下载历史持久化。
- **多语言界面**：English / 简体中文 / 繁體中文 / Deutsch / Русский / 日本語。
- **额度显示**：实时显示 GitHub 的搜索额度与 Release 额度（匿名 / 账户），额度耗尽给出重置时间提示。
- **访问令牌（可选）**：填入 GitHub PAT 可提升 API 额度；令牌仅保存在本机，历史令牌使用 Windows DPAPI 加密存储。
- **单文件运行**：双击即用，无需安装；关闭窗口可最小化到托盘后台继续运行。
- **界面防护**：屏蔽 F12、Ctrl+R、Ctrl+F 等网页快捷键，避免误触。

## 运行环境

- Windows 10 / 11（x64）
- **Microsoft Edge WebView2 Runtime**（Win10/11 一般已自带；缺失时请安装微软官方运行时）
- **.NET Framework 4.x**（Windows 自带，单文件启动器需要）

## 下载与使用

1. 到 **Releases** 下载单文件 `GithubSearch.exe`，双击运行。
2. 首次运行会把程序内核释放到 `%LOCALAPPDATA%\GithubSearch\app`。
3. 顶部输入关键字或粘贴仓库链接 → 回车搜索 → 点选左侧仓库查看安装包 → 点「下载」。
4. 在「设置」里可配置下载目录、限速、界面语言、GitHub PAT 以及关键字匹配规则。

## 平台识别规则

按文件名后缀判断（先判断 Linux 多段归档后缀，其余取最后一个 `.` 后的扩展名）：

| 平台 | 后缀 |
|---|---|
| **Windows** | `exe` `msi` `msix` `appx` |
| **macOS** | `dmg` `pkg` |
| **Linux** | `deb` `rpm` `appimage` `snap` `flatpak`；以及 `tar.gz` `tar.xz` `tar.bz2` `tar.zst` `tgz` `txz` `tbz2` `tar` |
| **Android** | `apk` |
| **HarmonyOS** | `hap` |
| **其他** | 压缩包（`zip` `7z` `rar` 等）及无法识别者 |

## 数据与隐私

- 配置与历史记录保存在本机 `%LOCALAPPDATA%\GithubSearch\app`，包含：`tauri_settings.json`（设置）、`token_history.dat`（历史令牌，DPAPI 加密，另带 `.bak` 备份）、`downloads_history.json`（下载记录）。
- 访问令牌只保存在本机，除调用 GitHub 官方 API 外不会上传到任何服务器。
- 下载走 GitHub 官方地址及其公开镜像。

## 技术栈

| 部分 | 技术 |
|---|---|
| 桌面框架 | **Rust + Tauri 2** |
| 界面 | HTML / CSS / JavaScript（运行在 WebView2 中，无前端打包步骤） |
| 单文件启动器 | **C#（.NET Framework 4.x）**，负责解压并启动 Rust 核心 |
| 网络 | `reqwest`（blocking）、`serde_json`、HTTP Range 断点续传 |
| 加密 | Windows DPAPI（`CryptProtectData` / `CryptUnprotectData`） |

## 从源码构建

前置：Rust（MSVC 工具链）+ WebView2 Runtime。

```powershell
# 1) 编译内核
cd src-tauri
cargo build --release
# 产物：target\release\ghsearch-tauri.exe

# 2) 打包为单文件（需要 .NET Framework 的 csc.exe）
powershell -ExecutionPolicy Bypass -File launcher\build-launcher.ps1 `
  -Core src-tauri\target\release\ghsearch-tauri.exe `
  -Loader src-tauri\target\release\WebView2Loader.dll `
  -Out ..\GithubSearch.exe
```

脚本会用 gzip 压缩核心 exe 与 `WebView2Loader.dll`，再用 C# `csc` 将其作为资源嵌入启动器，输出单文件 `GithubSearch.exe`。

## 目录结构

```
GithubSearch-Source/
  ui/                       前端界面（HTML / CSS / JavaScript）
    index.html  styles.css  app.js  i18n.js  appicon.png
  src-tauri/                Rust + Tauri 后端
    src/main.rs             搜索、Release 解析、下载、设置、令牌与历史
    tauri.conf.json         窗口与产品配置
    app.manifest            Windows Common Controls v6 / DPI
    build.rs                Tauri 构建脚本
    icons/                  应用图标
    Cargo.toml              Rust 依赖
  launcher/
    Launcher.cs             单文件启动器（C#）
    build-launcher.ps1      把核心 exe + WebView2Loader 打包成一个 exe
  README.md
```

## 说明与免责

- 本工具仅用于**查找和下载 GitHub 上公开发布的安装包**，请遵守各仓库的许可协议与 GitHub 的使用条款。
- 不提供任何绕过网络限制、安装证书或篡改 hosts 的功能。
- 下载速度与能否连通取决于网络环境与 GitHub 及镜像站状态。

## 作者

咩有保护费的小羊

## 许可证

如开源发布，请在此补充 `LICENSE` 文件（例如 MIT）。
