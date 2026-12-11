# dsh-rsi-memory

中文 | [English](README.en.md)

DeepSeek Harness（dsh）的自进化记忆与护栏插件：**会话中只读挂载保护 KV Cache，会话后后台静默演进，越用越少犯重复的错。**

装好即可使用，无需额外 API Key（直接复用 dsh 已配置的模型与凭证），不污染你的业务仓库。

> 这是兼容 DeepSeek Harness 的社区插件，并非 DeepSeek 官方项目，也未获得其背书。

> **语言支持**：从你的原话中提取的信号（重复规则、长期声明、纠正）目前只识别中文措辞；可避免的工具报错与语言无关。

---

## 与同类 Agent 记忆插件的区别

| 维度 | 常见记忆插件（MCP Memory / 向量摘要 / 会话内记忆） | `dsh-rsi-memory` |
|---|---|---|
| **记忆形态** | 单一文本或知识图谱（靠模型自觉遵守） | **多触点可执行 Harness**：陈述性记忆 + 工具避坑指南（`2_tool_guidance.json`）+ 动态技能（`skills/`）+ 同步工具护栏（`tools.guard` / 只记录守卫） |
| **验证与防污染** | 会话中模型随手写入，无验证、无回滚 | **先证据后合入 + 试用期自动回滚**：零 token 提取真实摩擦 → 审核模型把关（高风险转人工）→ 合入后观察 10 会话复发率，变差自动 git 回滚 |
| **KV Cache 与压缩** | 对话中途写入破坏前缀缓存，compaction 后易丢失 | **会话内只读静态挂载**进 `systemPrompt.section`（零延迟、保前缀缓存、compaction 不丢失） |
| **作用域与防冲突** | 全局共用易串味，常与 `AGENTS.md` 重复/打架 | **三层隔离**（个人偏好 / 通用护栏 / 项目领域，支持 worktree 共享与 `git init` 不断联）+ 只读参考 `AGENTS.md` / MCP 记忆防重复冲突 |
| **容量与元进化** | 缺少容量治理与量化评估 | 独立 `~/.dsh/rsi` git 仓库 + 单条 150 token 上限与防空转压缩 + 过期复查 + 每周基于评审教训 A/B 自改进提议器 |

---

## 安装

需要 Node.js 22.19+ 或 24+，以及 dsh 0.2.0-rc.2 及以上版本。

目前尚未发布到 npm，请从源码安装：

```bash
git clone https://github.com/liyanfeng2022-svg/dsh-rsi-memory.git
cd dsh-rsi-memory
npm install && npm run build
dsh plugin --profile web add link:$(pwd)
```

安装后重启 `dsh` 即可生效。更新时执行 `git pull && npm run build`，然后重启 `dsh`。

发布到 npm 之后，也可以直接执行 `dsh plugin --profile web add dsh-rsi-memory` 安装。

---

## 工作方式

1. **零 token 信号提取**：会话空闲或结束后，自动提取 4 类摩擦信号：
   - 跨会话重复说过的自然语言规则（`user_repeat`）
   - 显式长期声明（`user_statement`：“以后 / 每次都 / 一律 / 记住”）
   - 用户打断与纠正（`user_correction`，含禁令型打断与对应工具调用参数）
   - 可避免的工具报错（未读先改、读取过期、`old_string` 失配、原样重复调用）
2. **后台静默提议与审核**：由持有跨进程租约的单进程在每日预算（默认 20 万 token）内聚类提议，对照已有记忆、`AGENTS.md` 与 MCP 记忆去重，并经审核模型把关；高风险项（硬护栏、个人偏好、通用护栏、外部冲突、超长/超限条目）留给用户确认。
3. **生效、试用与自进化**：所有记忆独立保存在 `~/.dsh/rsi/` git 仓库中；合入后自动跟踪 10 会话复发率（变差自动回滚并记为教训），超容量 80% 时自动精简（带失败记忆与 24h 防空转），每周利用评审教训做 A/B 对比改进提议器本身。

---

## 常用命令

| 命令 | 说明 |
|---|---|
| `/rsi-memory` | 查看当前生效记忆、复发率摘要、待确认补丁（含 diff）与可能已过期条目 |
| `/rsi-remember <内容>` | 主动写入长期规则（加 `--user` 写入全局个人偏好） |
| `/rsi-forget <编号或关键词>` | 删除一条记忆并记入教训，避免从旧历史里再学回来 |
| `/rsi-review` / `/rsi-approve <id>` / `/rsi-reject <id>` | 查看、批准或驳回等待确认的补丁与护栏 |

---

## 配置只记录守卫（Shadow Guard）与效果报告

对于写进了文本记忆但模型仍容易违背的规则，可以先配置**只记录守卫**观察命中准确率（命中仅写 `~/.dsh/rsi/state/guard-hits.jsonl`，**不弹窗、不阻断**）：

在 `~/.dsh/rsi/projects/<project-key>/shadow_guards.json`（或全局 `~/.dsh/rsi/invariant/shadow_guards.json`）中配置规则数组：

```json
[
  {
    "id": "ops-cmd-delivery",
    "description": "记录 root/运维命令调用",
    "toolName": "bash",
    "field": "command",
    "regex": "(?:^|[\\s;&|(])(?:sudo\\b|systemctl\\b)"
  }
]
```

随时离线运行评估报告（零模型调用，查看了解度曲线、按项目拆分、单条目 Fisher 复发率检验与守卫命中统计）：

```bash
npm run rsi:report -- --rsi-dir ~/.dsh/rsi
```

---

## 可选插件配置

在 profile 的 `cordis.patch.yml` 中为 `rsi-memory` 添加 `config`：

```yaml
- id: rsi-memory
  config:
    budget:
      dailyTokens: 200000   # 后台每日 token 上限，默认 20 万
    maxTokens: 32768        # 单次调用输出上限
    externalMemory:
      enabled: true         # 只读参考 AGENTS.md 与 MCP 记忆，默认开启
```

---

## 隐私与安全边界

- **会话片段会发送给模型**：提议和审核记忆时，脱敏后的会话片段（你的原话、工具调用参数、报错）会发送给你在 dsh 中配置的模型服务商，不会发往任何其他地方；
- **记忆里可能包含环境信息**：例如主机地址、SSH 用户名、目录路径。这些内容只保存在本机 `~/.dsh/rsi/` 中，注入到相关会话的系统提示里，也会随会话一起发送给模型服务商。不想保留的条目，可以用 `/rsi-forget` 删除；
- 绝不读取 `~/.dsh/.credentials.yaml`，也不向磁盘写入任何 API Key 或明文凭证；
- 所有提取的摩擦样本、审计日志与守卫命中记录落盘前均经过敏感信息脱敏（脱敏基于规则匹配，不能保证覆盖所有格式的敏感信息）；
- 所有不可信会话数据在提议 prompt 中使用 `<untrusted_episode_data>` 隔离，禁止注入提权或削弱安全护栏；
- 记忆完全隔离在 `~/.dsh/rsi/` 中，绝不修改你的业务仓库或其 git 状态。

---

## 开发

```bash
npm install
npm test            # 单元测试
npm run typecheck   # 类型检查
```

集成测试和集成类型检查需要本机有 deepseek-harness（dsh）源码，默认位置是 `~/deepseek-harness`，其他位置请设置 `DSH_ROOT`：

```bash
npm run typecheck:integration   # 先根据 dsh 源码生成 tsconfig.integration.json
npm run test:integration
```

`npm run rsi:bench` 是实验性的离线评测，回放式 benchmark 已停用，结果不作为效果依据；效果请以 `npm run rsi:report` 的复发率报告为准。

---

## 许可证

[MIT](LICENSE)
