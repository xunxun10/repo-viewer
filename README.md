<div align="center">

<img src="res/img/repo-viewer.png" alt="RepoViewer" width="96" height="96" />

# RepoViewer

**开源免费的 SVN / Git 源码仓库浏览工具**

像文件管理器一样浏览代码、提交历史与文件差异；支持 Windows 与 Linux ARM64（UOS / deepin）。

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-0.6.8-green.svg)](https://github.com/xunxun10/repo-viewer/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20(UOS%2Fdeepin%20ARM)-9cf.svg)](#下载与安装)
[![Electron](https://img.shields.io/badge/Electron-22-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![Stars](https://img.shields.io/github/stars/xunxun10/repo-viewer?style=social)](https://github.com/xunxun10/repo-viewer/stargazers)

<p>
  <a href="#-为什么选-repoviewer">为什么选</a> ·
  <a href="#-界面预览">界面预览</a> ·
  <a href="#功能">功能</a> ·
  <a href="#下载与安装">下载与安装</a> ·
  <a href="#使用">使用</a> ·
  <a href="#编译">编译</a> ·
  <a href="#许可证">许可证</a>
</p>

</div>

***

## 🎯 为什么选 RepoViewer

- **适合谁**：需要浏览 SVN / Git 仓库的开发者，尤其是 UOS / deepin ARM64 与 Windows 桌面用户。
- **补什么缺口**：很多轻量客户端只支持 Git 或只能看单文件；RepoViewer 同时支持 SVN 与 Git，把目录树、提交历史、差异对比、分支比较和跨仓库搜索集成在一个应用里。
- **立即下载**：前往 [Releases](https://github.com/xunxun10/repo-viewer/releases) 下载 `repo-viewer-linux-arm64-*.zip` 或 `repo-viewer-win32-x64-*.zip`，解压后直接运行。

## 🖼️ 界面预览

<p align="center">
  <img src="res/img/demo.gif" alt="RepoViewer 演示：SSH 访问仓库、查看提交历史与差异对比" width="900" />
</p>

## 简介

RepoViewer 是一款基于 Electron 的桌面端源码仓库浏览软件，支持 SVN 与 Git，支持 Windows x64 和 Linux ARM64（如 UOS ARM）。软件会将仓库克隆 / 检出到本地缓存，并提供目录树、文件查看、提交日志、差异对比、分支比较、跨仓库搜索等功能，遵循 MIT 开源协议。

## 功能

- 支持 SVN / Git，兼容 `ssh://`、`svn+ssh://`、`http(s)://` 及带端口地址
- 仓库自动克隆 / 检出到本地缓存，后续浏览与搜索更快
- 提交历史、文件差异（按行 / 单词 / 字母）及分支比较
- 跨仓库文件搜索、SVN 属性、Git 子模块识别
- 按主机加密保存账号密码，记录最近访问仓库
- 支持外部编辑器与 BASH 快捷打开

## 下载与安装

前往 [Releases](https://github.com/xunxun10/repo-viewer/releases) 下载：

| 平台 | 文件 |
| --- | --- |
| Windows x64 | `repo-viewer-win32-x64-*.zip` |
| Linux ARM64 | `repo-viewer-linux-arm64-*.zip` |

推荐使用绿色版压缩包，解压即用。

> 使用安装程序时，360 安全卫士可能提示“有程序试图修改应用关键程序及 DLL”，实际修改的均为本软件自身文件，忽略即可。

## 使用

1. 在顶部地址栏输入仓库地址，点击 **访问**：
   - Git：`git@github.com:xunxun10/repo-viewer.git`
   - Git（SSH + 端口）：`ssh://git@example.com:2222/group/repo.git`
   - SVN：`http://svn.example.com/svn/project/trunk`
2. 左侧目录树选择目录或文件，查看内容、提交日志与属性。
3. 选中提交可查看变更文件，双击文件查看差异。
4. 需要认证时，通过菜单 **Data → set password** 按主机绑定账号密码。

首次访问会将仓库克隆 / 检出到本地缓存，之后复用缓存；缓存目录可通过 **Data → open local data dir** 查看。

遇到问题可查看日志：`%APPDATA%\repo-viewer\repo-viewer.local\logs\`。

## 编译

```bash
npm install
npm start          # 开发模式
npm run dist       # 构建 Windows x64
npm run dist-full  # 构建 Windows 安装包
npm run arm        # 构建 Linux ARM64
```

也可使用 `dev.sh`：`./dev.sh help` 查看全部命令，`./dev.sh pack` 打包发布。

## 鸣谢

- [Electron](https://www.electronjs.org/)
- [SQLite](https://www.sqlite.org/)
- [jQuery](https://jquery.com/)
- [diff2html](https://github.com/rtfpessoa/diff2html)

更多依赖参见 `lib` 目录及 `package.json`。

## 许可证

[MIT License](./LICENSE)
