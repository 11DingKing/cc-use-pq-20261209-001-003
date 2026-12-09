# 双枢纽货运交接台

值班班组可查询在途及待交接货件，按货站和标签组成交接草稿，核对航段、办理窗口和货件状态。确认时如果同票由另一班组先处理，页面保留草稿并显示本次变化，整组等待重新确认。成功后可以复查明细、下载交接凭证和按班次复核台账。站点、货件、航段、时刻及业务规则均为本地合成样本。

## 启动与验证

在 Node.js 22.23.4 的锁定运行环境中执行 `npm test`、`npm run build`，再用 `npm start` 打开本机地址 `http://127.0.0.1:4173`。可用 `PORT` 和 `CARGO_ARCHIVE` 指定端口与档案文件。演示采用本机单服务进程管理一份档案；恢复时重放已提交的交接组。

`npm run acceptance` 用 Chromium 比较合包和拆包。两种发布都执行普通桌面及窄屏慢网工况，记录资源时序、实际字节、主线程阻塞和布局稳定性，并验证两班组争用、整组确认、下载和重启恢复。明细输出到 `observations/browser.json`。可用 `CARGO_CHROMIUM` 指向已安装的固定 Chromium。

`npm run offline`（也包含在 `npm run acceptance` 内）在同一固定 Chromium（默认 `/ms-playwright/chromium-1194/chrome-linux/chrome`）中对照两组断线场景，明细输出 `observations/offline.json` 并并入 `observations/browser.json` 的 `offline` 字段：

- `unknown-receipt`：值班组整组确认已在服务端 durable 登记，验收闸门在登记后丢弃响应模拟回执丢失；页面把草稿标记为「已发送但结果不明」并持久化原 `requestId`。CDP 仿真断线再恢复后，页面在 `online` 事件中按同一确认编号重放，服务端幂等返回 `repeated` 的**原回执 handoff-1**，界面只显示这一份凭证与「原回执已找回」标记，不产生第二份交接。
- `competitor-first`：本组两票草稿在离线时确认失败并保留原组；断线期间另一独立 Chromium 班组联网先办理其中 C10001（handoff-1）。恢复后同编号重放得到 409 `DRAFT_CHANGED`（明细 `changes` 带每票当前货态与别班凭证号），界面进入「本组未成功 · 货态已变化，等待人工核对」，原组两票与受影响票完整保留，剩余 C10002 不会被自动提交。两组在恢复后都点击「人工核对服务状态」，对照 `/api/queue` 与 `/api/custody/<number>` 给出一致结论；场景二随后由操作员手动移除受影响票、重新核对并显式确认 C10002 为 handoff-2。

每个场景记录从浏览器观测到网络恢复（`online` 标记 `recovery-detected`）到结果清楚渲染（`recovery-visible`，双帧后打点）的毫秒数、Node 侧墙钟、恢复窗口内真实 API 请求的状态与传输字节、请求体字节，以及场景全程 API 流量、页面脚本错误和主框架导航次数（断言为 0，即不刷新整页找回凭证）。

## 断线草稿状态

办理面板顶部的状态条始终区分四类状态：`未发送`（草稿/已核对待确认，写入 `localStorage` 键 `cargo-handoff-session-v2`，并兼容旧版 `cargo-handoff-draft-v1`）、`已发送但结果不明`（确认已发出但没有可判定响应，保留原确认编号与 proof）、`已确认`（正式凭证号，含同编号重试找回的原回执）、`冲突待核`（409 后保留原组与受影响票）。恢复触发包括浏览器 `online` 事件、标签页重新可见/获得焦点，以及「立即按原编号核对」按钮；核对结果通过页面内 fetch 取得，不使用 `location.reload`。

## 业务规则

- UTC 业务分钟从合成运营周期第 1 日 00:00 UTC 起算。标签形如 `C10001`。发出站可在航段截收前装机；接收站可以在到站窗口内接收。接收完成后进入下一段或结清。
- 实物破损或单据不明时能暂停尚未发出的货，复核通过后可以解除。暂停以有效交接记录为准，不能在班组草稿里消除。
- `POST /api/preview` 接收 `station`、`at`、`lines`。每项是 `barcode`、`action`、可选的 `reason`。成功预览返回可用于确认的 `proof`。
- `POST /api/confirm` 接收 `requestId`、`draft`、`proof`。同一个确认编号及内容重试不会重新登记事件。旧稿货态改变时返回 409，并附重新检查信息。
- `GET /api/queue` 支持 `station`、`kind`、`phase` 和 `term`。`GET /api/cargo/<id>` 查询货件的航段与凭证线索。`GET /api/custody/<number>.csv` 下载已确认凭证。
- `GET /api/balance?station=cgo&first=0&last=1440` 的动作发生量只统计指定时间范围，当前逾期和暂停部分按最新货态判断，两者单位分别为票次和票数。
