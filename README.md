<p align="center">
  <img src="resources/icon.png" width="104" alt="檐下 · Eave">
</p>

<h1 align="center">檐下 · Eave</h1>

<p align="center"><strong>为 Windows 打造的边缘液态玻璃剪贴板，悬停即开，收住你复制的一切。</strong></p>

<p align="center">
  <a href="https://github.com/LOUIS798000/Eave/releases/latest"><img src="https://img.shields.io/github/v/release/LOUIS798000/Eave?style=flat-square&labelColor=23272e&color=3A78F5" alt="Release"></a>
  &nbsp;
  <img src="https://img.shields.io/badge/platform-Windows%2010%20%2F%2011%20x64-3A78F5?style=flat-square&labelColor=23272e" alt="Platform">
  &nbsp;
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-3A78F5?style=flat-square&labelColor=23272e" alt="License"></a>
</p>

---

## 简介

**檐下（Eave）** 是一款专为 Windows 10 / 11 设计的轻量化边缘剪贴板面板。平时静默隐藏于屏幕边缘，鼠标轻靠或按下快捷键即可顺滑展开为一块通透的液态玻璃面板，自动收录你复制的文字、代码、链接、色卡、截图与文件。无需切换窗口，点击即贴、拖出即落。

## 核心特性

### 光学材质与视觉设计
- **液态玻璃 & 毛玻璃独立双材质**
  - **液态玻璃（Liquid Glass）**：内置实时 30 FPS 光学折射引擎，支持弯月面折射、棱镜色散、动态光标追光与 4 层零裁切三维投影；提供「清透 / 默认 / 柔和 / 鲜明」四档预设及 8 项独立光学微调参数。
  - **毛玻璃（Frosted Glass）**：基于原生 `Windows.UI.Composition` 亚克力实时磨砂，与液态玻璃完全独立，按需切换。
- **自适应深浅色主题 & 高 DPI 锐利渲染**：支持跟随系统 / 浅色 / 深色三档外观，兼顾 ClearType 字体锐度与流畅弹性动效。
- **横竖双布局设置中心 & 原创复制指示器**：顶部停靠自动呈现紧凑横向分栏设置，左右停靠自动切换竖向分组布局；内置 4 款「檐下」原创复制提示指示器。

### 效率工作流
- **悬停即开 & 全键盘操作**：支持顶部 / 左侧 / 右侧贴边停靠、自定义面板像素尺寸与触发延迟；配合全局快捷键实现零鼠标流操作。
- **连续粘贴队列（`Alt+V`）**：按 `Q` 或 `Alt + 点击` 将多条卡片按顺序编入队列，切回目标应用后连续按 `Alt+V` 依次弹出粘贴；队列清空后自动释放热键。
- **多类型收录 & 原生拖拽堆叠**：完整支持纯文本、富文本 / HTML、代码片段、URL、色值、截图与多文件；多次复制的文件可自动合并为堆叠卡片，支持整体拖出或拆单项拖放。
- **离线文本工作台 & 预览就地编辑**：悬停预览浮窗支持直接编辑保存长文本，并提供离线「去 PDF 断行」「JSON 美化 / 压缩」「净化链接追踪参数」「行去重」「大小写切换」等实用工具。
- **全文检索与多维筛选**：支持超过 300 字长文本全文索引、图片文件名与文件路径检索，以及全部 / 文本 / 链接 / 图片 / 文件 / 颜色即时筛选，内置表情符号选择器与 31 种界面语言。

### 稳定性、隐私与极致性能
- **游戏级防抢焦保护**：严格使用 `WS_EX_NOACTIVATE` + `WS_EX_TOOLWINDOW` 非激活叠加层，精准识别独占与无边框全屏游戏并自动静默，在游戏或键鼠模拟辅助运行期间绝不抢占前台焦点。
- **纯本地与隐私安全**：零账号、零遥测、零公网依赖；历史索引与配置原子写盘并自动 `.bak` 容灾备份，长文本载荷采用 Windows DPAPI 本地加密；支持隐身暂停、重启清空未置顶项与自定义「忽略应用」黑名单。
- **极致低占用架构**：
  - Win32 原生 `SendInput` + `CF_HDROP` + `WM_CLIPBOARDUPDATE` 事件驱动，零常驻后台 PowerShell 子进程；
  - 渲染进程首屏 JS / CSS / 语言包按需分包懒加载，纯 `.woff2` 字体精简；
  - 液态玻璃静止桌面帧率自适应降频（30 FPS → 80ms → 160ms）、帧级去重及闲置自动释放瞬态缓冲，长期驻留低 CPU、低内存。

## 快捷键速查

| 快捷键 | 功能说明 |
| --- | --- |
| `Alt + C` | 唤出 / 收起面板（可在设置中自定义） |
| `方向键` | 在卡片间移动选中项 |
| `Enter` | 粘贴当前选中卡片 |
| `Shift + Enter` | 以纯文本格式粘贴 |
| `Alt + 1` ~ `Alt + 9` | 一键快速粘贴前 9 条记录 |
| `Q` / `Alt + 点击` | 加入 / 移出连续粘贴队列 |
| `Alt + V` | 依次弹出并粘贴队列中的下一项 |
| `Ctrl + F` / `/` | 聚焦搜索框 |
| `P` | 置顶 / 取消置顶选中项 |
| `Delete` / `Backspace` | 删除选中项 |

## 下载与安装

前往 [Releases](https://github.com/LOUIS798000/Eave/releases/latest) 下载最新的 `Eave-Setup-x.y.z.exe`（Windows 10 / 11 x64）：

- 安装至当前用户目录，无需管理员权限；
- 若首次运行遇到 Windows SmartScreen 拦截提示，点击「更多信息 → 仍要运行」即可。

## 本地开发与构建

需要 Node.js 20+ 与 Windows 开发环境：

```bash
npm install           # 安装依赖
npm run dev           # 启动开发调试
npm run typecheck     # TypeScript 类型检查
npm test              # 运行全量单元测试
npm run build:win     # 构建 Windows NSIS 安装包
```

## 创始人与许可

- **创始人**：[@LOUIS798000](https://github.com/LOUIS798000)
- **开源许可**：[Apache-2.0](LICENSE)

<details>
<summary>English</summary>

### Eave (檐下)

**A lightweight edge-docked Liquid Glass clipboard panel for Windows 10 / 11.**

- **Dual Glass Engines**: Real-time 30 FPS optical Liquid Glass (Snell refraction, chromatic dispersion, dynamic specular rim, 4-layer zero-clip 3D shadow, 8 fine-tunable parameters) plus independent native `Windows.UI.Composition` Frosted Acrylic, with Light / Dark / System themes.
- **Hover & Keyboard-First Flow**: Dock to top, left, or right screen edge; navigate with arrow keys, `Enter` / `Shift+Enter`, `Alt+1..9`, `Alt+V` sequential paste queue, native OS drag-and-drop file stacking, and offline text transforms.
- **Game-Safe & Local-First**: Strict `WS_EX_NOACTIVATE` non-focus-stealing overlay with fullscreen suppression, 100% local DPAPI-encrypted storage, zero telemetry, and code-split low-memory architecture.

Created by **[@LOUIS798000](https://github.com/LOUIS798000)** · Licensed under [Apache-2.0](LICENSE).

</details>
