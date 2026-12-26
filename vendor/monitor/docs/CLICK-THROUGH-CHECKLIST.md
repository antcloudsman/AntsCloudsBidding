# 点击式解析站点 · 真实环境点检清单

> 适用范围：`browser_titles.py` 里 11 个“列表项只有点击事件、没有 href”的站点画像。
> 这类解析是**唯一会点击外部站点**的能力，必须按本清单点检。
> 自动化脚本：[`scripts/ops/click_through_check.py`](../scripts/ops/click_through_check.py)（读取 [`click_through_checklist.json`](../scripts/ops/click_through_checklist.json)）。
> 最近一次自动化结果：[`docs/acceptance-evidence/click-through-2.3.1.json`](acceptance-evidence/click-through-2.3.1.json)（2026-12-14）。

## 怎么跑

在**浏览器镜像**里跑（宿主不装 Chrome，也不污染环境）：

```powershell
# 只诊断页面结构，不点击
docker run --rm -v "${PWD}:/src:ro" bidmonitor-ai:runtime-browser \
  python /src/scripts/ops/click_through_check.py --diagnose --only minmetals

# 完整点检（每站最多点 2 条标题，站点间隔 3 秒）
docker run --rm -v "${PWD}:/src:ro" -v "${PWD}/docs/acceptance-evidence:/out" \
  bidmonitor-ai:runtime-browser python /src/scripts/ops/click_through_check.py \
  --limit 2 --output /out/click-through-2.3.1.json
```

判定：

| 结论 | 含义 | 处置 |
| --- | --- | --- |
| `pass` | 至少解析出 1 条真实详情 URL | 无需动作 |
| `degraded` | 看得到标题，但一条都没解析出链接 | 改选择器/点击方式，或降级为 `needs_rule` |
| `blocked_login` | 落地页进入登录或单点登录 | 停用该栏目；如需采集请走授权方案（本期不做） |
| `fail` | 页面没有可点标题（改版/入口错误） | 更正列表入口或改用已适配接口 |
| `timeout` | 超过单站超时 | 提高渲染等待后复测；连续两次超时停用 |

## 点检清单

| # | 站点 | 列表入口 | 选择器 | 期望 | 超时 | 失败后处置 | 最近结果 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 中国五矿供应链管理平台 | `https://ec.minmetals.com.cn/` | `a[href="javascript:;"]` + 前缀「【」 | ≥3 个可见标题，≥1 条解析 | 60s | 首页已跳转到 `logonAction.do`：详情需登录，**停用该栏目** | `blocked_login`（6.5s） |
| 2 | 国网电子商务平台电工交易专区 | `https://sgccetp.com.cn/` | `span.pad` | ≥3 / ≥1 | 60s | 选择器失效→更新；仍为空→`needs_rule` | `pass`（2 条，8.2s） |
| 3 | 隆基股份 SRM | `https://srm.longi.com:6080` | `.title.item` | ≥3 / ≥1 | 75s | 落地页 `#/login`：详情需账号，**停用**；列表可见只是招募公告 | `blocked_login`（13.2s） |
| 4 | 徐工供应链平台 | `http://xdsc.xcmg.com:8985/` | `li.pt5.pb5` | ≥3 / ≥1 | 75s | 端口不可达→停用；渲染超时→等待提到 15s 复测 | `pass`（2 条，8.8s） |
| 5 | 江苏交通控股 | `https://zbcg.jchc.cn/portal` | `div[style*="text-overflow: ellipsis"]` | ≥3 / ≥1 | 60s（渲染等待 12s） | 门户改版→重新定位公告入口；0 条但可见标题>0 记 `degraded` | `pass`（2 条，15.8s） |
| 6 | 华光环能采购平台 | `https://hgcg.hghngroup.com/` | `.announce-title span` | ≥3 / ≥1 | 60s（渲染等待 15s） | 容器改名→更新选择器；需登录→停用 | `pass`（2 条，30.4s） |
| 7 | 电能 e 招采 | `https://ebid.espic.com.cn/` | `a:has(.z-tender-title)` | ≥3 / ≥1 | 60s（渲染等待 25s） | 卡片结构变化→更新；**加载偶发偏慢**：已设 25s 等待，连续两次 0 命中再按 `fail` 处置 | `pass`（1 条，11.8s） |
| 8 | 中国建材采购平台 | `https://c.cnbm.com.cn/` | `.trade-item.cursorPointer`（标题取 `.trade-title`，关键词看 `.trade-main`） | ≥3 / ≥1 | 60s | 列表是 Vue 点击跳转、无 href：按 `.trade-title` 取标题、行文本取日期；改版失效时用 `--diagnose` 重新定位，必要时退回 `adapter=cnbm` 接口 | `pass`（2 条，7.8s） |
| 9 | 东方电气 | `http://nsrm.dongfang.com/` | `.title-text span`（隐藏元素脚本点击） | ≥3 / ≥1 | 75s | 脚本点击失败→改真实点击并确认可见；不可达→停用 | `pass`（2 条，11.6s） |
| 10 | 中国电建供应链云平台 | `https://scm.powerchina.cn/page/information` | `.field-item .item-con[onclick]` | ≥3 / ≥1 | 75s | 「邀请/澄清」类处理函数需登录，属预期跳过；0 条但可见标题>0 记 `degraded` | `pass`（2 条，6.9s） |
| 11 | 中交招采网 | `https://zjzcw.iccec.cn/` | `.itemBox .workDynamics-item-title span.ellipsis[title]` | ≥3 / ≥1 | 75s（渲染等待 15s） | 详情在新标签页打开：已改成等新标签页真正加载出 http 地址（最长 10s）；分类节点缺失→更新祖先选择器；跳转登录页→停用 | `pass`（2 条，10.5s） |

## 2026-12-14 自动化结果

`pass 9 · blocked_login 2 · fail 0 · degraded 0 · timeout 0 · error 0`（每站最多点 2 条标题，2026-12-14 12:04）

### 本轮由此发现并修复的问题

1. **选择器漂移（中国电建）**：实际 class 是 `item-con`，画像里写的是 `item-context` —— 修正后由 `fail` 变 `pass`。
2. **渲染等待不足**：原来 `driver.get` 后只 `sleep(1)` 就找元素，SPA 列表尚未挂载。改为“链接数稳定 3 次”的等待，并在选择器 0 命中时最多再等 3 轮；江苏交控、电能 e 招采、东方电气由此恢复。
3. **共享会话状态污染**：连续点检时上一个站点残留的标签页/路由会让下一个站点误判（电能 e 招采在整套跑时偶发 `fail`，单跑却 `pass`）。改为每次先 `about:blank` 再打开目标页，整套连跑后稳定。
4. **登录页误判**：最初用 `password`、`sso` 等宽泛关键词判断登录墙，误伤东方电气。改为只看路径段（`/login`、`/logon`、`/signin`、`/passport`）与可见文案。
5. **中国建材结构误判（已修复）**：原画像按旧版 `p.title_left span[style]` 取行，实际新版列表是 `div.trade-item.cursorPointer`（Vue 点击跳转、无 href），标题在 `.trade-title` 子节点、日期和采购类型在行文本里。为画像增加 `title_selector` / `hint_selector` / `context_self` 三个可选字段，并按 `.trade-main` 放宽关键词判定（“技改项目”这类标题不含“采购/招标”）。修复后由 `fail` 变 `pass`，解析出 `#/procurementDetail?noticeCode=...`。
6. **新标签页未加载完就被判定失败（已修复）**：中交招采的详情在 `window.open` 新标签页里打开，标签页先显示 `about:blank` 再跳转；原来 3 秒内没变成 http 地址就记未解析，导致整套连跑偶发 `degraded`。改为切到新标签页后最多再等 10 秒直到出现 http 地址。修复后连续整套点检稳定 `pass 9`。

### 登录墙（预期停用，不是故障）

- **中国五矿**：首页直接跳 `logonAction.do`，详情需要账号。
- **隆基 SRM**：落地 `#/login?redirect=%2Fdashboard`，公开页面只有供应商招募信息。

两者都按清单停用；若后续要做登录态采集，需单独立项（凭据托管、最小权限、可撤销），不在本期范围。

## 维护约定

- 只在**画像表内的主机**点击；表外站点一律不点（`test_browser_titles.test_only_known_hosts_are_clicked` 守卫）。
- 应急关闭伪装：设置 `BIDMONITOR_STEALTH=0` 后重启服务，浏览器改用诚实 UA、不再隐藏自动化标记，审计里渲染原因带 `_no_stealth`。默认开启，关掉后部分站点可能直接拒绝访问，属于预期。
- 每次点检最多 `--limit` 条、站点间隔 ≥3 秒；不要把它接进定时任务，按季度或站点改版后手动执行。
- 慢站点在 `click_through_checklist.json` 里用 `render_wait_seconds` 单独放宽（当前：江苏交控 12s、华光环能 15s、电能 e 招采 25s）；脚本把它传给 `click_title_rows(wait=...)`，默认 8s。
- 结果变化（`pass → degraded/fail`）视为站点改版信号，先跑 `--diagnose` 看结构，再决定改选择器还是停用。
- 新增站点时必须同时更新：`browser_titles.PROFILES`、本清单一行、`click_through_checklist.json` 一条。


