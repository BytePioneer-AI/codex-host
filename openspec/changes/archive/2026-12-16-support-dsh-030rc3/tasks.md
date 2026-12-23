# Tasks

## 1. 协议对接

- [x] 1.1 按固定 tag 审计 `dsh-v0.3.0-rc.1` → `dsh-v0.3.0-rc.3`（166 个提交）中 codexhost 使用的对接点，并比对 `docs/persistence-schema.json`。验证：逐项写入验证记录。
- [x] 1.2 提问接受 `timeout`，截止交给 DSH。验证：正例与 6 个反例；改动前正例失败；真实 CLI 触发 Computer use 首次使用说明与应用授权，修复前后对照。

## 2. 验证与发布信息

- [x] 2.1 真实 CLI：从 npm 隔离安装 `0.3.0-rc.1` 至 `rc.3`，修复前后分别跑 Gate 与探测，另做 `rc.2` 到 `rc.3` 的升级探测；回放 DSH 自带快照。验证：结果写入验证记录。
- [x] 2.2 已验证版本列表、低版本提示、插件 notice 与连接页文案加入两个版本。验证：`generation-selector`、Adapter 与设置页测试。
- [x] 2.3 更新验证记录与提及已验证版本的文档。验证：`git grep` 不再残留只列到 `0.3.0-rc.1` 的表述。
