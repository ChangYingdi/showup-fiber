# Fiber submission draft — ShowUp

## 1. Project summary EN
ShowUp is a booking-deposit product for independent barbers, nail artists,
tattooists and trainers. A customer locks a small deposit through a Fiber
hold invoice. Shop-confirmed check-in releases it; a confirmed no-show after
the grace period settles it to the shop. Timestamped arrival proof blocks
settlement if a shop refuses to confirm, and expiry is designed to auto-release the deposit if the operator goes silent (hold bound pending Pudge measurement).
中文对照：ShowUp 是给独立理发、美甲、纹身、私教小店的预约押金产品。客人用
Fiber hold invoice 锁小额押金；店家确认签到后释放；宽限期后确认爽约才结算
给店家。带时间戳的到店凭证可在店家拒绝确认时阻止结算；运营方沉默时设计为到期
自动释放（hold 上限待 Pudge 实测）。

## 2. Target audience, market, PMF and acquisition EN
Audience: 1–5 chair independent shops that sell fixed time slots, lose the
full ticket on a no-show, and cannot take card pre-authorisations — first
narrative market Southeast Asia, where small shops take bookings over chat
apps and have no deposit tool. Illustrative model (not a survey): 400
bookings/month × $15 USD ticket × 10% no-show ≈ $600 USD/month lost; cutting
no-shows to 4% recovers ≈ $360 USD/month. Conservative case at a 4% baseline: ≈ $240 USD/month lost, cutting to 2% recovers ≈ $120 USD/month; the 10% rate is an assumption, not a sourced figure. Pricing hypothesis: $9 USD/month flat per shop — a fraction of the recovered amount, which is the
PMF test. Acquisition: zero-hardware booking link/QR the shop pastes into
chat or prints for the counter, customers book in the browser with no app
install, and a free no-show calculator as the top-of-funnel tool, seeded
through barber and nail-artist communities.
中文对照：目标用户是 1–5 椅独立小店——卖固定时段、爽约即全额损失、又收不
了信用卡预授权；首发叙事市场放东南亚，小店普遍用聊天软件接单、没有押金
工具。测算模型（非调研）：月 400 单 × 客单 $15 USD × 爽约 10% ≈ 月亏
$600 USD；压到 4% 月挽回约 $360 USD。保守情形（基线 4%）月亏约 $240 USD、压到 2% 挽回约 $120 USD；10% 是假设、非有来源实测率。收费设想每店月费 $9 USD 一口价，
只是挽回额的零头，这正是 PMF 要验证的点。获客：零硬件预约链接/二维码，
店家贴进聊天软件或印在柜台，客人浏览器打开即约、不装 App；免费爽约计算器
做引流入口，靠理发/美甲社群冷启动。

## 3. Team EN
Solo entry (team name and members to be filled from the registration form).
中文对照：单人参赛（队名与成员按报名表填写）。

## 4. Hosted product interface EN
Demo interface is built and runnable locally (`npm start`); public hosting
URL is a pre-submission gate, not yet claimed.
中文对照：演示界面已建成、本地可跑（`npm start`）；公开托管链接是提交前
闸门，尚未宣称。

## 5. Video demonstration EN
Planned: both full flows on the hosted interface — check-in release and
no-show settlement — with invoice state and payment_hash visible. Not yet
recorded; it depends on the two-node testnet proof.
中文对照：计划在托管界面上录两条全流程——签到释放与爽约结算——画面同步
显示 invoice 状态与 payment_hash。尚未录制，取决于双节点测试网实证。

## 6. Technical breakdown: how it uses Fiber EN
The shop node creates a hold invoice from `payment_hash` only
(`hash_algorithm: sha256`, amount in shannons, expiry in seconds); the
preimage stays on the ShowUp server; the shop does not see it before settlement (settling reveals it to the shop node). The customer pays from their own wallet; the server verifies Received (hash + amount) via `get_invoice` before locking. Check-in calls `cancel_invoice`;
shop-confirmed no-show settlement is executed by the operator via `settle_invoice` (the shop never holds the preimage). Arrival proof
(window opens 30 minutes before the slot, closes at grace end; in-shop code) blocks settlement and opens a dispute pause
with operator resolution. Expiry is set past the dispute window and designed to auto-release if the operator goes silent, rather than trap funds (hold bound pending Pudge measurement). Today there is no expiry scheduler: expire/reconcile are operator actions, and how the node itself behaves at expiry is part of what the Pudge proof must measure. This conditional, time-bound
settlement is the product, not a generic checkout button. Known unknowns we
will measure, not assume: how long a hold invoice can stay Received (invoice
expiry vs TLC expiry), and inbound channel liquidity on the shop node.
中文对照：店家节点只用 `payment_hash` 建 hold invoice（`hash_algorithm:
sha256`、金额为 shannons、expiry 为秒数）；preimage 只留在 ShowUp 服务端，结算前店家见不到（结算时揭示给店家节点）。客人用自己的钱包付款，服务端经 `get_invoice` 核验 Received（hash+金额）后才锁定；签到调用 `cancel_invoice`；店家确认爽约后由运营方经 `settle_invoice` 揭示 preimage（店家不持有 preimage）。到店凭证（预约前 30 分钟至宽限期结束的窗口 + 店内码）
阻止结算并开启争议暂停、由运营方裁决。expiry 设在争议窗之后，设计为运营方沉默时自动释放而不是锁死资金（hold 上限待 Pudge 实测）。当前没有 expiry 调度器：expire/reconcile 是运营方动作，节点到期时的实际行为正是 Pudge 实证要测的。条件化、带时限的结算本身就是产品，不是泛收款
按钮。已知未知数只实测不假设：hold invoice 能在 Received 停留多久（invoice
expiry 与 TLC expiry 取先到者）、店家节点入站通道流动性。

## 7. Trust model EN
We do not claim trustlessness. Whoever holds the preimage decides release
versus settlement. ShowUp holds it server-side under public rules; the shop
does not see it before settlement. Worst case, expiry is designed to return the deposit to the customer (hold bound pending Pudge measurement).
中文对照：我们不宣称去信任。谁保管 preimage，谁决定释放还是结算。ShowUp
按公开规则在服务端保管，结算前店家见不到。最坏情况到期押金退回客人。

## 8. What's real / what's mocked EN
Real: booking state machine with state/time guards behind a role-token
server API (shop/customer/operator), server-side preimage custody with
atomic state persistence, required shop code, dispute pause and resolution,
grace/expiry rules, calculator, adapter boundary with node-reply
verification, 37 tests, runnable demo page. The live FNN path is wired
through the same API but not yet verified on two Pudge nodes. Mocked: payment execution
runs on a labelled demo adapter with a real SHA-256 payment hash; no
two-node Pudge payment, public hosting or video is claimed yet.
中文对照：真实的是带状态/时间守卫的预约状态机、角色令牌服务端 API（店家/客人/运营）、服务端 preimage 保管与原子状态持久化、必填店内码、争议暂停与裁决、宽限/到期规则、计算器、带节点回复校验的适配器边界、37 个测试与可跑的演示页；live FNN 路径已接同一 API、尚未双节点 Pudge 实证；
模拟的是付款执行（带标注的 demo 适配器、真 SHA-256 payment hash）；尚未
宣称双节点 Pudge 实付、公开托管或视频。

## 9. Roadmap and go-to-market EN
Two-node Pudge proof → hosted pilot with three shops → booking window set by
measured hold duration (same-day vs 48-hour) → split invoices for partial
late-cancel fees → wallet/LSP onboarding so customers need no node →
stablecoin-denominated deposits where available → booking-platform plugins.
中文对照：双节点 Pudge 实证 → 三家小店托管试点 → 按实测 hold 时长定预约
窗口（当日 vs 48 小时）→ 双 invoice 做部分临近取消费 → 钱包/LSP 接入让
客人无需自备节点 → 可用时稳定币计价押金 → 预约平台插件。

## 10. AI allowance claim EN
AI tools were used for research, development and documentation, as the
hackathon allows. Claim up to the $20 USD AI tooling allowance if the
submission form offers it; exact claim fields to be read from the form.
中文对照：本项目按大赛许可使用 AI 工具做调研、开发与文档；若提交表提供
最高 $20 USD 的 AI 工具补贴申领则申领，具体字段以表单原文为准。
