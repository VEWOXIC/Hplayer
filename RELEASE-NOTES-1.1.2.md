# HolyPlayer 1.1.2

修 Gofile 导入的登录态过期问题。

## 修复

- **Gofile 导入报 `error wrong token`**：Gofile 的访客账号 token 会过期，旧逻辑收到 401 后仍然读回本地保存的旧 token 重试，所以一直失败。现在检测到 `error-wrongToken` / `error-tokenRequired` / 401 时，会直接新建访客账号并用新 token 重试，不再复用失效 token。
- 保留 1.1.1 的直链页单按钮修复；Stack 改名、标签自动跟踪、直链导入、Telegram H 单条导入均不变。

## 升级

- 覆盖旧版文件即可，数据目录 `data/` 不需要迁移。
- 浏览器插件如果用到直链页，重新加载一次扩展并刷新页面。
- 版本号统一为 1.1.2。

## 基础

- 包含 1.0.1 的 RTX 50 / CUDA 12.8 修复。
- Windows 10/11 64 位；AI 仍是可选安装，首次使用在应用内点「下载并安装」。
