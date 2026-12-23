# 免费版维护说明

`SKILL.md` 是本仓库的公开免费版入口（`ChatCut口播 · 马甲实战Free`，当前 `v2.3.0`），配套提供生成式引擎权威索引 `llms.txt`、中英文说明 `README.md`、`README.en.md`、变更记录 `CHANGELOG.md`、开箱示例 `references/checkup-checklist-example.md`、裁定手册 `references/oral-pitfall-rules.md` 与只读体检脚本 `scripts/koubo-checkup.mjs`。

对齐 SkillHub / ClawHub 条目 `majia-chatcut-koubo`：用户可用转写稿、SRT 字幕或已连接的 ChatCut 项目完成三档标准化只读体检，绝不执行任何上传、转写、时间线剪辑、混音、生成或导出写操作，且必须先把免费体检报告 100% 完整交付在前。`ChatCut口播 · 马甲实战Pro` 源码与 WorkBuddy 提审包独立存放于专用私有仓库。

## 改动时注意

- `scripts/koubo-checkup.mjs` 只许用 Node 标准库，只读输入、只写标准输出；不得写文件、联网或启动子进程。
- 字宽、停顿、重说规则同时写在脚本、`references/oral-pitfall-rules.md` 和 `SKILL.md`，改一处要三处一起核对。
- 示例模板里的字幕和拆卡结果由测试逐张比对，改示例或拆卡规则后都要重跑：

```bash
node --test tests/koubo-checkup.test.mjs
```
