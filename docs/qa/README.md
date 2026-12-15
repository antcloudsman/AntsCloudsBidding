# QA 回归脚本（复测套件）

本目录存放 2026-12-15 复测使用的脚本与原始结果，对应报告见
[`../TEST-REPORT.md`](../TEST-REPORT.md)。

## 文件

| 文件 | 说明 |
|---|---|
| `qa-suite.mjs` | 集成回归 24 例：通过 CDP 驱动打包后的应用（IPC + DOM） |
| `qa-unit.cjs` | 逻辑单测 6 例：条款解析/去重/合并/风险补全（内存 SQLite） |
| `qa-results.json` | 集成回归原始结果（24 PASS / 0 FAIL） |
| `qa-unit-results.json` | 单测原始结果（6 PASS / 0 FAIL） |

## 复跑方式

**集成回归**（需先启动打包产物并开启远程调试端口）：

```powershell
# 1) 启动打包产物
$dir = "E:\Project\AntsCloudsBidding\client\release\win-unpacked"
Start-Process "$dir\蚁创云智慧标书系统.exe" -ArgumentList "--remote-debugging-port=19920" -WorkingDirectory $dir
Start-Sleep 18
# 2) 运行套件（按需把 CDP_PORT 设为实际端口）
$env:CDP_PORT = "19920"
node qa-suite.mjs
```

**逻辑单测**（必须用 Electron 自带 Node 运行，以匹配 better-sqlite3 的 ABI）：

```powershell
$env:ELECTRON_RUN_AS_NODE = "1"
& "E:\Project\AntsCloudsBidding\client\release\win-unpacked\蚁创云智慧标书系统.exe" .\qa-unit.cjs
```

## 注意

- `qa-suite.mjs` 顶部的样本文件路径（`E:\Project\_stage\*`）与桌面真实标书恢复路径按测试机环境写死，
  复用前按实际路径调整；`qa-unit.cjs` 仅依赖仓库内 `client/node_modules/better-sqlite3`。
- 套件会创建 `QA-复测-<ts>` 项目/订阅并在结束时删除、恢复原工作区；若中途失败，
  需手动清理 `bid_project` 中残留的 `QA-复测-%` 项目及其子表行（或参考报告第 9 节）。
- 查重用例会把查重模块的当前文件集换成小样本文件（本地解析，不消耗模型额度）。
