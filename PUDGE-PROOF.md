# Fiber ShowUp 最急闸推进记录（2026-12-15 07:28 CST）

对象：ShowUp，奖池 $20,000 USD，官方截止 2026-12-19 07:59 CST，内部 12-17 07:59 CST。
本轮：未报名、未登录 CKBoost、未连钱包、未填任何钱包地址、未提交、未花钱。测试币无 USD 价。

## 结论先行

1. **Pudge 双节点 hold 起表成功，赶在 07:59 死线前**：两 FNN v0.10.1 节点本机跑通，领水、互连、开通道 ChannelReady，1h/24h/48h 三档 hold invoice（各 20 CKB testnet）07:27 CST 全部进入 Received，起表完成。终态结论等各档到期轮询（48h 档约 12-17 07:27 CST 到期，内部死线前出结论）。
2. **CKBoost 报名闸仍未实开**：完整 campaign 链接已核实，公告层口径全核；quest 字段/报名是否仍开放/领奖币种在连钱包后的活页面内，须顶层活浏览器读。登录方式为连钱包+身份验证，quest 须测试币大概率须测试网签名——**报名动作须爹批准连钱包后顶层执行**，本轮未注册。

## 1. CKBoost 核查（2026-12-15 07:20 CST，只读）

完整 campaign 链接（此前截断已补全）：
https://ckboost.netlify.app/campaign/0x279c0e333974713deec12ddb210bb787ae07ae54b884cbc141d26fe9f03ca450
来源：Nervos Talk 官方公告帖「Now live on CKBoost!」链接。
https://talk.nervos.org/t/show-me-the-use-case-fiber-network-product-hackathon-announcement/11371

已核实（官方原文）：
- 报名 2026-11-27 开放，建造期 12-04 至 12-18，提交截止 2026-12-18 23:59 UTC（=12-19 07:59 CST），不延期。报名是提交前提：「Registration is required for project submission」。
- **报名截止时刻官方未公布（未核实）**；约 12-13 官方称约 150 人且仍有人加入（镜像转录，证据等级低）；此刻报名按钮是否可用未核实。
- 登录：CKBoost 文档流程「Connect wallet → finish identity verification → join a campaign」https://ckboost.netlify.app/docs/Campaigns/Contributor ；身份验证目前仅 Telegram 已支持，KYC 等 Coming Soon，本 campaign 是否强制 Telegram 未核实 https://ckboost.netlify.app/docs/Profiles/Identities 。报名收集邮箱（welcome email）。
- quest 三段：报名 / 项目详情 quest（必填 market research、user validation、go-to-market、如何用 Fiber）/ 最终交付 quest（最后一周开）。正式名称、各自截止、名额、单 quest 奖励未核实。公告：「To complete quests on CKBoost, you will need CKB testnet tokens. You can claim them from the Nervos Pudge Faucet.」——quest 须测试币，签名步骤未核实。
- 提交 8 项：summary / audience+market+PMF+获客 / team name+members / hosted interface / video / technical breakdown（含如何用 Fiber）/ roadmap+GTM / AI allowance claim。硬要求：functional demo 必备、代码不必开源但须私有给评委、mock 部分必须明示、只收新项目、user-facing 产品。字数/格式/改稿/以哪次为准未核实；CKBoost GitHub 有「已交内容读不回/不能编辑」已知 bug，**按一次交对准备** https://github.com/Alive24/CKBoost/issues 。
- 奖池分档：$6,500 / $4,000 / $3,000 / $2,000 / $1,000 USD + Commendation $500 USD×5 + Best Team $1,000 USD = $20,000 USD。**领奖币种/换算时点/发放时间/KYC/领奖签名：公告未写，未核实**，不推测；CKB 收款地址不填。
- AI 补贴：「Successful submissions may claim up to $20 as an AI tooling allowance.」字段/凭证/币种未核实。
- 单人可参：「Participants may enter individually or as a team.」team name/members 单人填法未核实。
- hosted demo+视频合格：「A publicly hosted product interface plus a video demonstration is sufficient.」无共享公共 LSP，Fiber 功能在视频里演示本地节点即可。

顶层活浏览器登录后须读 8 项：报名 quest 是否仍开放+截止+字段全表；连钱包选项/网络/每步签名签什么；Telegram 是否强制；三 quest 名称状态截止字段字数；最终表单 8 项对应字段+repo 私有访问+视频格式+AI claim 字段；改稿能力实测；funding 配置领奖币种/KYC/地区条款；单人队名字段校验。

## 2. 双节点 Pudge 起表（2026-12-15 07:20–07:28 CST 实跑）

环境：本机 x86_64，FNN v0.10.1 官方 portable 包（fnn/fnn-cli 0.10.1，commit d9b6bbd）。
目录：`pudge-proof-20261215/`（shop/、customer/、bin/、evidence/、rpc-proxy.py、poll-hold.py、shop.log、customer.log）。
钥匙：两节点私钥本地生成，`ckb/key` 与 `.node-password` 均 600，不入本报告；preimage 存 `evidence/preimage-{1h,24h,48h}.txt`（600），不公开。

踩坑与解法（如实记）：
- 默认 CKB RPC `https://testnet.ckbapp.dev/` 本机直连超时，fnn 报 Cannot resolve cell dep；链上 cell 实查存在。根因：本机出口走代理，fnn reqwest 不读代理环境变量、直连被拦。
- 解法：本地转发 `rpc-proxy.py`（127.0.0.1:8114，经 curl 代理转发至 https://testnet.ckb.dev/rpc），两节点 config 的 ckb.rpc_url 改指本地转发。节点重启须先起转发。

实跑记录（CST）：
- 07:24 两节点启动成功：shop pubkey 0327b6de…12ed8（RPC 127.0.0.1:8227，P2P 8228），customer pubkey 03a88231…85055（RPC 8229，P2P 8230），chain testnet，version 0.10.1。
- 测试网地址：shop ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqt5yayvgdh6y6gpe4a4q4slz2nlda8mz6cc0fyfe ；customer ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqv6dxssft9622r90pvmp9xp8hzr2jtknegp0c23y 。
- 领水：Pudge Faucet API 各领 10,000 测试 CKB（claim id 709801/709802，tx 0xd0c3595a…d7ac6），无 USD 价。
- 互连：customer connect_peer /ip4/127.0.0.1/tcp/8228 成功，peers 1。
- 开通道：customer→shop funding 100,000,000,000 shannon（1,000 CKB testnet），channel_id 0x1c655b02198c2842342a8d34ba1f5c163e83532afa0239ad9ef7d2e96530ed1a，07:27 CST ChannelReady，local_balance 0x14f46b0400、remote 0。
- hold 三档（shop 建 hold invoice，payment-hash 模式，customer 付款，各 20 CKB testnet = 2,000,000,000 shannon，fee 0）：
  | 档 | invoice expiry | final_expiry_delta | payment_hash | 07:28 状态 |
  |---|---|---|---|---|
  | 1h | 3600s | 16h（协议最小值） | 0x5965dbf499717489f4d56367b61f171476b5ecd0523281091d9cf758a0ce6be6 | Received / Inflight |
  | 24h | 86400s | 25h | 0x595a664cc4c701e14b90041051beeda84345f51c7cc71e779fb8f761d3a15f6b | Received / Inflight |
  | 48h | 172800s | 49h | 0x3869b5622c5ff1369698055937249856c73f80cf3e091766c25331393a322cb1 | Received / Inflight |
  起表时刻约 2026-12-15 07:27 CST；证据 `evidence/hold-tiers.json`、`evidence/hold-duration.csv`（首行 07:28:04 三档 Received）。
  注：final_expiry_delta 协议下限 16 小时、上限 14 天（fnn-cli help 原文），1h 档实际 hold 上限由 TLC expiry（16h）与 invoice expiry（1h）先到者决定，轮询实测为准，不预判。

未做/不冒报：
- 本轮只起表 hold 时长，未走 ShowUp API 全流程（路径 A 签到释放/路径 B 爽约结算/负例/对账未跑），闸①未过，提交稿维持 live unverified 口径。
- 到期 settle 试探（到期前可结算/到期后应失败）未做，须各档到期时执行。
- 节点为本机后台进程，机器重启/进程被杀即停；重启顺序：rpc-proxy.py → shop fnn → customer fnn（密码在 .node-password）。

下一步（顶层）：
1. 设轮询调度每 5 分钟跑 `TZ=Asia/Shanghai python3 pudge-proof-20261215/poll-hold.py`，临近各档 expiry 加密；1h 档约 08:27、24h 约 12-16 07:27、48h 约 12-17 07:27 CST 到期，到期做 settle 试探并记录终态。
2. 节点保活盯守：进程死了按上序重启，hold 状态以节点 store 为准。
3. CKBoost：爹批准连钱包后活浏览器读 8 项清单并报名（签名/填地址先报爹）。
4. ShowUp API 路径 A/B 实证、公开仓推送、托管、视频照 RECHECK-30 外部闸清单推进。

复检：本轮查了官方公告原文、CKBoost 文档、fnn 官方文档与 release、链上 cell 与 faucet 状态；金额全 USD、测试币标无价；未核实项逐项标注，无冒充实证。
