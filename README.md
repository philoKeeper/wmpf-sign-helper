# 位置助手 Pro（wmpf-sign-helper 优化版）

给 PC 微信小程序里、**按经纬度算距离**的签到用的位置助手。在 [philoKeeper/wmpf-sign-helper](https://github.com/philoKeeper/wmpf-sign-helper) v1.0.0 基础上修复了「定位改不到 / 停在原地」并重做了控制台。

## 做了什么优化

- **Promise 支持**：无回调时返回 `Promise.resolve(fake)`，修复 `await wx.getLocation()` 拿不到伪造坐标（原版最大 bug）。
- **自动保持**：服务端记住目标坐标；调试 ws 一连上就注入并套用，看门狗每 500ms 复检；小程序重载 / 上下文 id 变化 / 重连后自动恢复，不用反复点按钮。
- **多上下文探测**：不再死守一个 `cachedCtx`；最多探测 20 个逻辑层上下文并全部 hook。
- **通用签到点识别**：递归扫描页面 `data` 中所有经纬度对象（`latitude/longitude`、`lat/lng`、`lon` 等），按 radius/名称/路径关键词打分排序，网页可点选候选；原 `qddata.addr[0]` 仍优先。坐标绑定 appId，切到别的小程序不会串。
- **持续定位**：hook `startLocationUpdate`、`startLocationUpdateBackground`、`onLocationChange`、`offLocationChange`。
- **可观测 + 校验**：网页显示伪造坐标来源/是否生效、最近 8 次调用是「已伪造」还是「真实」、hook 版本与上下文数；输入校验 + 「⇄ 交换」按钮；断线时等待重连。
- 控制台界面重做为状态面板 + 候选列表 + 调用日志；新增 `stop.bat` / `stop.ps1` 停止脚本。

完整原因分析、文件清单、API 与排查见 [优化说明.md](优化说明.md)；31 项离线端到端测试见 `test/sim.mjs`。

## 快速开始（发布包）

Release 压缩包内已自带运行时（Node v24.21.0、Python 3.12.10、frida 17.27.5）和 `app/node_modules`，不需要系统安装 Node/Python；完整压缩包作为 Release 附件提供，**不提交进 Git 仓库**。

1. 把发布包解压到普通路径（不要放 `Documents` 等受 Windows 权限控制的目录）。
2. 微信保持登录；**先双击 `start.bat`**（会起后台服务并打开 <http://127.0.0.1:62010>，黑窗口保留）。
3. 在微信里**打开目标小程序 → 进签到页**（如果之前已打开，先关掉小程序窗口再重开）。
4. 网页确认「已连接」→ 点 **「使用签到点坐标（距离归零）」**。有多个候选时点正确的那个；找不到签到点就用「手动输入坐标」（纬度、经度）。
5. 回小程序正常点签到。

停止：`stop.bat`。环境：Windows 10/11 x64，微信 4.x。

## 从源码运行

优化后的服务端是纯 ESM JavaScript（`src/server.mjs`，不再需要 `tsc` 编译），控制台静态页在 `app/public/index.html`。源码仓库不包含 `runtime/` 和 `app/node_modules/`，需要自己准备依赖：

```powershell
# 依赖：根目录安装 ws、protobufjs；Python 需要 frida 17
pnpm i ws protobufjs
pip install frida

# 把服务端源码拷到 app/ 下运行（app/server.mjs 是运行产物，不提交）
Copy-Item .\src\server.mjs .\app\server.mjs
node .\app\server.mjs
python .\wmpf_watch.py
```

浏览器打开 <http://127.0.0.1:62010>。`start.bat` 里的 `runtime\node.exe` / `runtime\python\python.exe` 是发布包结构，从源码跑请用系统 node/python。

## 测试

`node test/sim.mjs`（需要先 `Copy-Item .\src\server.mjs .\app\server.mjs`，并装好 `ws` / `protobufjs`）。

用 vm 模拟小程序逻辑层（含 Promise 风格、回调风格、持续定位、页面重载、上下文变化、切换 appId 等），用真实 WMPF protobuf 调试协议驱动真实 `server.mjs`，共 31 项，全部通过。仅模拟协议层，不能替代真实微信环境验证。

## 目录

```
start.bat / stop.bat / stop.ps1   启动 / 停止
wmpf_watch.py                     原版常驻注入器（未改）
frida/                            原版 hook 与偏移自动探测；config/win32 新增 addresses.26318.json（本机探测缓存）
src/server.mjs                    优化后的服务端源码（纯 ESM JS）
app/public/index.html             优化后的控制台
test/sim.mjs                      离线端到端测试
优化说明.md / 使用说明.txt
```

## 原理（未变）

Frida 附加 `WeChatAppEx.exe` 主进程 → hook `AppletIndexContainer::OnLoadStart`，把 scene 改为 1101、`remoteDebugMode=1`、调试回连 `ws://localhost:9421`（跳过会崩的 scene 1000）→ 本地 9421 收小程序私有 WARemoteDebug(protobuf) 调试消息并转成标准 CDP → `Runtime.evaluate` 在小程序逻辑层替换 `wx.getLocation` 等接口。端口：9421 调试、62000 CDP 代理、62010 网页控制台。

## 许可与声明

原项目 GPLv2，fork 自 evi0s/WMPFDebugger；`app/third-party/` 协议实现来自微信开发者工具，版权归腾讯。仅供学习研究；签到时间、坐标都会入库，管理员可见；请只用于你自己的签到。
