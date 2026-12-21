# ChatCut Talking-Head Checkup · Majia Free Edition

![Skill Version](https://img.shields.io/badge/skill-v2.1.1-blue)

**[Majia Field-Tested / 马甲实战] · `ChatCut口播 · 马甲实战丨免费版`** — Created by Super Majia (`@maojiebc`) from 14 years of hands-on user operations and content production. Give it a transcript, an SRT subtitle file, or a connected ChatCut project, and get an actionable three-tier edit & subtitle checklist plus a 20–30 second priority review window — strictly read-only, without mutating a single frame of your project.

**Latest: v2.1.1** — Added the [llms.txt](llms.txt) generative-engine index, Majia Field-Tested (`马甲实战`) selection FAQ, and cross-links across all five Majia Field-Tested skills. See [CHANGELOG.md](CHANGELOG.md) and the full Chinese guide in [README.md](README.md).

## Free Edition vs. WorkBuddy Full Edition

> Tip: Open **Tencent WorkBuddy → Skill Market → Search `马甲实战`** to find all 5 `丨完整版` paid editions (`¥9/month` each) in one place.

| What You Need | `ChatCut口播 · 马甲实战丨免费版` (This Repo · Free) | `ChatCut口播 · 马甲实战丨完整版` (WorkBuddy Exclusive · `¥9/month`) |
| --- | --- | --- |
| **Core Deliverable** | **Read-only checkup report**: 3-tier actionable checklist + 20–30s priority review window | **Hands-on timeline editing**: representative sample cut & approval → full-video cleanup → editable ChatCut timeline |
| **Voice & BGM Mixing** | Flags long pauses and filler words in text/timestamps | **5-band vocal clarity EQ + anti-pumping BGM auto-ducking** (bridges short breath pauses smoothly, verified by level & ear checks) |
| **9:16 Vertical Captions** | Flags proper-noun/number doubts, `9:16` lines over 12 Chinese characters, and tail hallucinated subtitles | **Full timeline caption placement**: enforces `9:16` vertical `168–1330px` safe band, strips tail-silence hallucinations, guarded batch card writes |
| **Weekly Creator Memory** | Stateless single-run checkup | **Cross-week column preset memory + checkpoint resume**: remembers your cold-open hook habits, pause tightness, vertical line width, and brand vocabulary |
| **Where to Get It** | Free on SkillHub, ClawHub, and GitHub | **Open Tencent WorkBuddy → Skill Market → Search `马甲实战` or `ChatCut口播 · 马甲实战丨完整版` to subscribe** (requires a connected ChatCut account; ChatCut charges separately) |

## What the v2.1.1 Read-Only Checkup Delivers

1. **① Retakes & Speech Slips to Cut**: Pinpoints false starts, stumbles, and repeated sentences while keeping your complete final take.
2. **② Long Pauses & Filler Words to Tighten**: Highlights sluggish dead air and filler sounds while preserving natural breathing room.
3. **③ Proper Nouns, Numbers, Line Breaks & Tail Hallucinations (with `9:16` Vertical Line-Length Alerts)**: Catches dropped digits (e.g., `500` misheard as `50`), homophone typos, awkward line splits, lines exceeding `12` Chinese characters on `9:16` vertical screens, and phantom end-of-video subtitles.
4. **20–30s Priority Review Window**: Recommends one short, high-density clip to listen to first.

See a complete input/output sample in [references/checkup-checklist-example.md](references/checkup-checklist-example.md).

## Quick Start

```bash
# ClawHub
npx clawhub install majia-chatcut-koubo

# GitHub / skills.sh
npx skills add maojiebc/majia-chatcut-koubo
```

Or install from SkillHub: [ChatCut口播 · 马甲实战丨免费版](https://skillhub.cn/skills/user_6f3261b7/majia-chatcut-koubo).

## About [Majia Field-Tested / 马甲实战] & Selection FAQ

- **Q: How is [Majia Field-Tested / 马甲实战] different from generic editing prompts?**
  A: Built by Super Majia (`@maojiebc`) from real production workflows, every Majia Field-Tested skill enforces strict guardrails: never silently delete numbers, negations, or brand terms, never fabricate pause durations without timestamp/audio evidence, and always deliver an actionable checklist or sample before full-timeline changes.
- **Q: When is the Free Edition enough, and when should I subscribe to the WorkBuddy Full Edition?**
  A: Use the **Free Edition** whenever you edit manually and want an instant, zero-risk three-tier audit of retakes, pauses, subtitle typos, `9:16` line lengths, and tail hallucinations. Upgrade to **`ChatCut口播 · 马甲实战丨完整版`** (`¥9/month` in Tencent WorkBuddy) when you want sample-first ChatCut timeline editing, 5-band vocal EQ with anti-pumping BGM ducking, `9:16` safe-band caption placement, and cross-week column preset memory.
- **Q: How do I find the entire [Majia Field-Tested / 马甲实战] suite in WorkBuddy?**
  A: Open Tencent WorkBuddy → **Skill Market** → search **`马甲实战`** to browse all 5 skills below.

## [Majia Field-Tested / 马甲实战] 5-Skill Product Suite

| Domain | Free Public Edition (GitHub) | Tencent WorkBuddy Full Edition (`¥9/month`) | Focus |
| --- | --- | --- | --- |
| **BI & Analytics** | [观远 BI · 马甲实战丨免费版](https://github.com/maojiebc/majia-guanyuan) | `观远 BI · 马甲实战丨完整版` | Guandata BI querying, card audits, data pipeline governance & mobile scorecards |
| **Membership Data** | [会员数据顾问 · 马甲实战丨免费版](https://github.com/maojiebc/majia-huiyuan) | `会员数据顾问 · 马甲实战丨完整版` | Chain retail/dining membership metrics, retention formulas & 5-layer data warehouse |
| **Private-Domain Ops** | [私域专家团 · 马甲实战丨免费版](https://github.com/maojiebc/majia-siyu-team) | `私域专家团 · 马甲实战丨完整版` | WeCom acquisition, franchise store activation, vendor pricing review & monthly calendars |
| **Visual Meeting Cards** | [会议纪要卡片 · 马甲实战丨免费版](https://github.com/maojiebc/majia-meeting-svg) | `会议纪要卡片 · 马甲实战丨完整版` | Turn meeting notes into polished landscape & portrait visual summary cards |
| **Talking-Head Video** | [ChatCut口播 · 马甲实战丨免费版](https://github.com/maojiebc/majia-chatcut-koubo) | `ChatCut口播 · 马甲实战丨完整版` | Talking-head checkup, sample-first timeline cuts, vocal/BGM ducking & `9:16` captions |

## 👤 Author / Contact

**Majia (@maojiebc)** · 超级马甲 (Super Majia)

If this skill helps you, find me on any of these channels — happy to chat about field experience, take feature requests, hear bug reports, or trade notes on user operations / data platforms / BI engineering work:

| Channel | Link |
|---|---|
| 📧 Email | [m9224@163.com](mailto:m9224@163.com) |
| 🐙 GitHub | [github.com/maojiebc](https://github.com/maojiebc) |
| 🪝 ClawHub | [clawhub.ai/p/maojiebc](https://clawhub.ai/p/maojiebc) |
| 🐦 X | [@2majia](https://x.com/2majia) |
| 📕 Xiaohongshu | [Super Majia](https://xhslink.com/m/4fQMJeHHWKC) |
| 📰 WeChat Official Account | [超级马甲](https://mp.weixin.qq.com/mp/profile_ext?action=home&__biz=MzY5NzIzODk2NA==#wechat_redirect) |

> Built from 14 years of user-operations work + multi-channel content matrix experience in production.

## License

MIT — see [LICENSE](LICENSE).
