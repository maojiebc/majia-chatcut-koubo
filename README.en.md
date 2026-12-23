# ChatCut Talking-Head Editing · Majia Free

<p><img src="assets/icon-squircle.svg" alt="ChatCut口播 · 马甲实战Free" width="80"></p>

![Skill Version](https://img.shields.io/badge/skill-v2.3.0-blue)

**[Majia Field-Tested / 马甲实战] · `ChatCut口播 · 马甲实战Free` (`ChatCut Talking-Head Editing · Majia Free`)** — Created by Super Majia (`@maojiebc`). Stop losing 3 hours hand-cutting retakes or letting reckless "one-click AI" prompts delete your key business numbers and punchlines.

**Latest: v2.3.0** — Sharper retake detection: half-sentence restarts in unpunctuated captions and spoken corrections are now caught, while short emphatic repeats are no longer proposed for deletion. Reports open with a one-line verdict and the first fixes to make, and an assistant that cannot run the script can still complete the checkup from the plain-text rules in the skill. See [CHANGELOG.md](CHANGELOG.md), [llms.txt](llms.txt), and the full Chinese guide in [README.md](README.md).

---

## Tired of These 3 Talking-Head Editing Nightmares?

1. **3 Hours Wasted Hand-Cutting a 15-Minute Recording**: Frame-by-frame hunting for false starts, stumbles, and heavy breaths until your eyes burn — making you quit your weekly upload schedule?
2. **Generic "One-Click AI Cuts" Deleting Your Core Numbers & Punchlines**: Tried reckless auto-edit prompts that blindly sliced out critical business metrics, brand names, and key negations, forcing a full rework?
3. **BGM Drowning Your Voice & `9:16` Vertical Subtitles Blocked by App Buttons**: Background music pumping up and down over your speech, `9:16` subtitles buried behind TikTok/WeChat/Xiaohongshu buttons, and phantom `"Thank you for watching"` speech-to-text hallucinations popping up in tail silence?

Start right now with this **30-second, zero-risk read-only checkup** (`ChatCut口播 · 马甲实战Free` / `Majia Free`), and when you want hands-on sample-first timeline editing, vocal/BGM mixing, and weekly column memory, upgrade in Tencent WorkBuddy to **`ChatCut口播 · 马甲实战Pro` (`ChatCut Talking-Head Editing · Majia Pro`)** for just **`¥9/month` (~¥0.30/day)**.

---

## 3 Field-Tested Moats Generic Prompts Cannot Copy

1. **Anti-Misdeletion Director Layer (Sample First, Never Blindly Nuke Your Timeline)**: Three-tier risk classification + **20–60s representative sample approval locked by a 6-part fingerprint** before full-timeline expansion, protecting numbers, brand terms, and negations while delivering a **fully editable ChatCut timeline**.
2. **Voice, Music and Vertical Captions by the Book (WorkBuddy Majia Pro)**: On request it proposes voice and background-music treatment by ear and applies what ChatCut currently exposes; vertical `9:16` captions are laid out after the spoken edit is final; suspicious closing captions are flagged and handled only after you confirm.
3. **Cross-Week Column Preset & Brand Vocabulary Memory (`.majia-koubo/`, WorkBuddy Majia Pro)**: Remembers your cold-open hook preferences, pause tightness, `9:16` line-length limits, and error-prone brand terms across weeks (with diff confirmation before saving).

---

## Majia Free vs. WorkBuddy Majia Pro (`¥9/month` Cost-Saving Math)

> **Do the math**: Hiring a freelance video editor costs **¥100–300 per talking-head video**, and reworking one ruined AI cut costs half a day. **`ChatCut口播 · 马甲实战Pro` (`ChatCut Talking-Head Editing · Majia Pro`) in Tencent WorkBuddy is just `¥9/month` (¥0.30/day — pays for itself 10× on half a video!)**.
>
> *Transparency note: Hands-on timeline editing requires signing in and connecting your own ChatCut account; `¥9/month` covers the Majia Field-Tested director workflow & cross-week memory skill, while ChatCut's own membership or credits are billed separately by ChatCut.*

| What You Need | `ChatCut口播 · 马甲实战Free` (`Majia Free` · This Repo) | `ChatCut口播 · 马甲实战Pro` (`Majia Pro` · WorkBuddy `¥9/month`) |
| --- | --- | --- |
| **Core Deliverable** | **30s read-only checkup table**: 3-tier edit & subtitle audit + 20–30s priority review window | **Sample-first timeline editing**: approve a 20–60s sample → full-video cleanup → editable ChatCut timeline |
| **Voice & BGM** | Flags long pauses and filler words in text/timestamps | On request, proposes voice and music treatment by ear and applies what ChatCut currently exposes |
| **9:16 Vertical Captions** | Flags proper-noun/number doubts and possible tail phantom subtitles, and suggests word-for-word splits for `9:16` lines over 12 Chinese characters | Lays out vertical captions after the edit is final without changing a word, re-checks numbers after cutting, and flags suspicious closing captions for your confirmation |
| **Weekly Creator Memory** | Stateless single-run checkup | With your consent, saves a column preset (hook habits, pause tightness, line width, brand vocabulary) reused next time; can resume an unfinished edit |
| **Where to Get It** | Free on SkillHub, ClawHub, and GitHub | **Open Tencent WorkBuddy → Skill Market → Search `马甲实战` or `ChatCut口播 · 马甲实战Pro` to subscribe** |

## Quick Start (Free 30-Second Read-Only Checkup)

```bash
# ClawHub
npx clawhub install majia-chatcut-koubo

# GitHub / skills.sh
npx skills add maojiebc/majia-chatcut-koubo
```

Or install from SkillHub: [ChatCut口播 · 马甲实战Free](https://skillhub.cn/skills/user_6f3261b7/majia-chatcut-koubo). See a complete sample output in [references/checkup-checklist-example.md](references/checkup-checklist-example.md) and the decision rules in [references/oral-pitfall-rules.md](references/oral-pitfall-rules.md) (both in Chinese).

Paste a transcript or an SRT / VTT subtitle file and the checkup starts right away. If you only have a video or a local editor draft, export an SRT first.

With Node installed, you can also run the checker yourself. It works offline and never changes a file:

```bash
node scripts/koubo-checkup.mjs your-subtitles.srt
```

What the checkup is careful about:

- **Your numbers and names stay as spoken.** Suspected mishearings (`50` vs. `500`, similar-sounding terms) are flagged for you to listen to, never rewritten.
- **Rhetoric is not a retake.** Parallel phrasing, deliberate repetition, and "500, not 50" contrasts are kept.
- **Long gaps get a second look.** A pause during a screen demo may be intentional, so you are asked to check the picture first.
- **Every suggestion says how sure it is**: clear from the text, needs a listen, or needs a look at the picture.

## About [Majia Field-Tested / 马甲实战] & Selection FAQ

- **Q: How is [Majia Field-Tested / 马甲实战] different from generic editing prompts?**
  A: Built by Super Majia (`@maojiebc`) from 14 years of retail/dining user operations and multi-channel content production, every rule protects real numbers, negations, and brand terms, verifies timestamps before claiming pause lengths, and locks sample approval before touching your full timeline.
- **Q: How do I find all 5 [Majia Field-Tested / 马甲实战] skills in WorkBuddy?**
  A: Open Tencent WorkBuddy → **Skill Market** → search **`马甲实战`** to find all 5 `马甲实战Pro` (`Majia Pro`) skills below.

## [Majia Field-Tested / 马甲实战] 5-Skill Product Suite

| Domain | Free Public Edition (`Majia Free` · GitHub) | Tencent WorkBuddy Pro (`Majia Pro` · `¥9/month`) | Focus |
| --- | --- | --- | --- |
| **BI & Analytics** | [观远 BI · 马甲实战Free](https://github.com/maojiebc/majia-guanyuan) (`Guandata BI · Majia Free`) | `观远 BI · 马甲实战Pro` (`Guandata BI · Majia Pro`) | Guandata BI querying, card audits, data pipeline governance & mobile scorecards |
| **Membership Data** | [会员数据顾问 · 马甲实战Free](https://github.com/maojiebc/majia-huiyuan) (`Membership Data Advisor · Majia Free`) | `会员数据顾问 · 马甲实战Pro` (`Membership Data Advisor · Majia Pro`) | Chain retail/dining membership metrics, retention formulas & 5-layer data warehouse |
| **Private-Domain Ops** | [私域专家团 · 马甲实战Free](https://github.com/maojiebc/majia-siyu-team) (`Private Domain Growth · Majia Free`) | `私域专家团 · 马甲实战Pro` (`Private Domain Growth · Majia Pro`) | WeCom acquisition, franchise store activation, vendor pricing review & monthly calendars |
| **Visual Meeting Cards** | [会议纪要卡片 · 马甲实战Free](https://github.com/maojiebc/majia-meeting-svg) (`Meeting Minutes Visual Cards · Majia Free`) | `会议纪要卡片 · 马甲实战Pro` (`Meeting Minutes Visual Cards · Majia Pro`) | Turn meeting notes into polished landscape & portrait visual summary cards |
| **Talking-Head Video** | [ChatCut口播 · 马甲实战Free](https://github.com/maojiebc/majia-chatcut-koubo) (`ChatCut Talking-Head Editing · Majia Free`) | `ChatCut口播 · 马甲实战Pro` (`ChatCut Talking-Head Editing · Majia Pro`) | Talking-head checkup, sample-first timeline cuts, vocal/BGM ducking & `9:16` captions |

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
