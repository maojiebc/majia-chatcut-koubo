import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  BACK_TO_BACK_NOTE,
  LRC_NOTE,
  NO_TIMECODE_NOTE,
  TAG_TEXT,
  TAIL_ADVICE,
  TAIL_KEEP_ADVICE,
  checkTranscript,
  detectPauses,
  detectProtectedTerms,
  detectRetakes,
  detectTailCandidates,
  measureLineUnits,
  parseTranscript,
  renderMarkdown,
  selectPriorityWindow,
  serializeReport,
  splitCaptionUnits,
} from '../scripts/koubo-checkup.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts/koubo-checkup.mjs');
const EXAMPLE = join(ROOT, 'references/checkup-checklist-example.md');
const RETAKE_KINDS = ['failed_retake', 'repeat_candidate', 'restart_marker'];

const kinds = (findings) => findings.map((f) => f.kind);
const only = (findings, kind) => findings.filter((f) => f.kind === kind);
const retakesOf = (text) => detectRetakes(text).filter((f) => RETAKE_KINDS.includes(f.kind));
const stamp = (ms) => {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const s = Math.floor(ms / 1000);
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)},${p(ms % 1000, 3)}`;
};
const srt = (...rows) => rows.map(([a, b, text], i) => `${i + 1}\n${stamp(a)} --> ${stamp(b)}\n${text}\n`).join('\n');

/** 拆卡三条硬约束：一字不改、每张不超过上限、指定片段不被拆断。 */
function assertCards(text, unbroken = [], maxUnits = 12) {
  const cards = splitCaptionUnits(text, { maxUnits });
  assert.ok(cards.length > 0, `没有给出拆法：${text}`);
  assert.equal(cards.join(''), text);
  for (const card of cards) assert.ok(measureLineUnits(card) <= maxUnits * 100, `超宽：${card}`);
  for (const piece of unbroken) assert.ok(cards.some((c) => c.includes(piece)), `被拆断：${piece} → ${cards.join(' | ')}`);
  return cards;
}

// ───────── 对抗样例 ─────────

test('1 有意排比不当成重说', () => {
  const text = '不是因为方案贵，不是因为落地难，而是因为门店根本没人跟进。';
  assert.deepEqual(retakesOf(text), []);
  assert.equal(only(detectRetakes(text), 'parallelism_protected').length, 1);
  assertCards(text, ['不是因为方案贵', '不是因为落地难']);
  // 排比中间夹一个「呃」仍是排比
  assert.deepEqual(retakesOf('不是因为方案贵，呃，不是因为落地难，而是因为没人跟。'), []);
});

test('2 长得像排比的改口要抓出来，且不丢否定句', () => {
  const found = retakesOf('不是因为方案贵，呃不是因为方案贵，啊不对，是因为门店没人跟进。');
  assert.deepEqual(kinds(found), ['failed_retake']);
  assert.equal(found[0].tier, 1);
  assert.equal(found[0].details.keptText, '不是因为方案贵，是因为门店没人跟进。');
});

test('3 中英数字混排：字宽精确，专名与数字不拆断', () => {
  const text = '我们用 ChatCut 跑了 500 家 SaaS 门店，ROI 提升 35.8%。';
  assert.equal(measureLineUnits(text), 2425);
  assertCards(text, ['ChatCut', '500 家', 'SaaS', '35.8%']);
  const [check] = only(detectProtectedTerms(text), 'number_check');
  assert.deepEqual(check.details.numbers, ['500 家', '35.8%']);
  assert.equal(check.confidence, '[需回听]');
  assert.doesNotMatch(check.suggestion, /改为|改成/);
});

test('4 录屏演示的长空白只提醒核对，不直接叫剪', () => {
  const { findings } = detectPauses(srt([0, 2000, '大家看这张转化图。'], [6400, 8000, '好，我们继续往下看。']));
  const [gap] = only(findings, 'long_pause');
  assert.equal(gap.details.gapMs, 4400);
  assert.equal(gap.confidence, '[需看画面/回听]');
  assert.equal(gap.details.screenHint, true);
  assert.match(gap.suggestion, /录屏展示\/图表留白/);
});

test('5 双重否定受保护', () => {
  for (const text of ['不是我们没做私域，而是做了却没人跟。', '千万不要在没算清复购率之前盲目扩店。']) {
    const [negation] = only(detectProtectedTerms(text), 'negation_neighborhood');
    assert.ok(negation && !negation.minor, text);
    assert.ok(negation.details.negations.length >= 2);
    assert.deepEqual(retakesOf(text), []);
  }
  assertCards('千万不要在没算清复购率之前盲目扩店。', ['千万不要', '没算清复购率之前']);
  assert.equal(detectProtectedTerms('这个活动特别好，区别很大，非常划算。').length, 0);
});

test('6 片尾假字幕与真实收尾都只给回听建议', () => {
  const [ghost] = detectTailCandidates('先算账。\n谢谢观看，字幕由自动识别提供。');
  const [closer] = detectTailCandidates('先算账。\n今天就到这里，谢谢大家观看，我们下期见。');
  for (const f of [ghost, closer]) {
    assert.equal(f.kind, 'tail_hallucination_candidate');
    assert.equal(f.suggestion, TAIL_ADVICE);
    assert.equal(f.confidence, '[需回听]');
  }
  assert.equal(ghost.details.closer, false);
  assert.equal(closer.details.closer, true);
  assert.notEqual(ghost.reason, closer.reason);
});

test('7 同音词只提名不改字', () => {
  const [brand] = only(detectProtectedTerms('这套方法我们内部叫拆客，不是 ChatCut'), 'homophone_suspect');
  assert.equal(brand.details.heard, '拆客');
  assert.equal(brand.details.targetAlsoPresent, true);
  const [term] = only(detectProtectedTerms('先算清复够率'), 'homophone_suspect');
  assert.match(term.suggestion, /疑似“复购率”.*保留「复够率」/);
  for (const f of [brand, term]) assert.equal(f.confidence, '[需回听]');
  assertCards('所以千万不要在没算清复够率之前盲目扩店。', ['千万不要', '复够率', '盲目扩店']);
});

test('8 强调和 500/50 对比都保留', () => {
  const text = '这个数字很重要，很重要，你们一定要记住是 500 家，不是 50 家。';
  const found = detectRetakes(text);
  assert.deepEqual(retakesOf(text), []);
  assert.equal(only(found, 'emphasis_protected').length, 1);
  const [contrast] = only(found, 'number_or_polarity_contrast');
  assert.equal(contrast.tier, 3);
  assert.deepEqual(contrast.details.digits, ['500 家', '50 家']);
  assertCards(text, ['500 家', '不是 50 家']);
  assert.deepEqual(kinds(detectRetakes('记住，记住，先算账。')), ['emphasis_protected']);
});

test('9 「就是说」不删，「不是直营店」不拆', () => {
  const text = '就是说，加盟店不是直营店，你不能按直营的人效去考核。';
  assert.deepEqual(detectRetakes(text), []);
  assertCards(text, ['就是说', '不是直营店', '不能按直营']);
});

test('10 片尾重复回声只标最后一条，正文那条保留', () => {
  const text = srt([0, 2000, '先看这一段。'], [2200, 4200, '所以先把样片给你看。'], [9500, 11500, '所以先把样片给你看。']);
  const report = checkTranscript(text);
  const [echo] = only(report.findings, 'tail_duplicate_candidate');
  assert.deepEqual(echo.cueIndexes, [3]);
  assert.equal(echo.confidence, '[需回听]');
  assert.deepEqual(report.findings.filter((f) => f.tier === 1), []);
});

test('11 示例文档里的 SRT 与工具结果一致，且不落任何文件', () => {
  const doc = readFileSync(EXAMPLE, 'utf8');
  const sample = /```text\n([\s\S]*?)```/.exec(doc)[1];
  const dir = mkdtempSync(join(tmpdir(), 'koubo-'));
  try {
    const file = join(dir, 'sample.srt');
    writeFileSync(file, sample);
    const tree = (base) => readdirSync(base, { recursive: true }).filter((p) => !String(p).startsWith('.git')).sort();
    const before = [tree(dir), tree(ROOT)];
    const run = spawnSync(process.execPath, [SCRIPT, file, '--json'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
    assert.deepEqual([tree(dir), tree(ROOT)], before);
    assert.equal(readFileSync(file, 'utf8'), sample);

    const report = JSON.parse(run.stdout);
    assert.deepEqual(report, JSON.parse(JSON.stringify(checkTranscript(sample))));
    assert.deepEqual(only(report.findings, 'long_pause').map((f) => f.details.gapMs), [2700, 2500]);
    assert.equal(only(report.findings, 'failed_retake').length, 1);
    assert.deepEqual(only(report.findings, 'homophone_suspect').map((f) => f.details.heard), ['单点毛利', '复够率']);
    assert.equal(only(report.findings, 'tail_hallucination_candidate').length, 1);
    assert.equal(only(report.findings, 'speed_anomaly').length, 0);
    // 文档写出的每一张拆卡都必须是工具算出来的原字
    for (const f of only(report.findings, 'line_overlong')) {
      assert.equal(f.details.cards.join(''), f.details.splitTarget ?? f.quote);
      for (const card of f.details.cards) {
        assert.ok(measureLineUnits(card) <= 1200);
        assert.ok(doc.includes(`\`${card.trim()}\`（${measureLineUnits(card) / 100}）`), `示例缺少或写错：${card}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ───────── 重说判断的边界 ─────────

test('语气词后从同一处重来：删前保后', () => {
  for (const sep of ['，呃', '呃']) {
    const [f, ...rest] = retakesOf(`今天聊个很多老板踩过的坑${sep}今天我们聊一个开店最容易亏钱的坑。`);
    assert.equal(rest.length, 0);
    assert.equal(f.kind, 'failed_retake');
    assert.equal(f.details.keptText, '今天我们聊一个开店最容易亏钱的坑。');
  }
});

test('跨字幕条的重来：中间那条「重来」也列入删除', () => {
  const rows = ['这套系统大概要花', '重来', '这套系统大概要花三十万'].map((t, i) => [i * 3000, i * 3000 + 2000, t]);
  const [f, ...rest] = retakesOf(srt(...rows));
  assert.equal(rest.length, 0);
  assert.deepEqual(f.cueIndexes, [1, 2, 3]);
  assert.equal(f.details.removed, '这套系统大概要花 / 重来');
});

test('数字、英文名、正反不同的相似句不判重说', () => {
  for (const text of [
    '去年亏了二十万，今年亏了三十万。',
    '我们有 50 家，啊不对，500 家门店。',
    '我们跑了 500 家门店，呃我们跑了很多门店。',
    '这个功能用 ChatCut 做，这个功能用 WorkBuddy 做。',
  ]) {
    assert.deepEqual(retakesOf(text), [], text);
    assert.equal(only(detectRetakes(text), 'number_or_polarity_contrast').length, 1, text);
  }
});

test('常见修辞结构都受保护', () => {
  for (const text of [
    '有的老板着急扩店，有的老板着急降价。',
    '一方面要控成本，另一方面要保体验。',
    '第一，先算账。第二，再选址。',
    '越做越大，越做越稳。',
    '我们做了会员，我们做了私域，我们做了直播。',
    '千万不要，千万不要盲目扩店。',
  ]) {
    assert.deepEqual(retakesOf(text), [], text);
    assert.ok(detectRetakes(text).some((f) => f.tier === 0), text);
  }
});

test('整段重说只报一条，句内卡壳能抓到', () => {
  assert.equal(retakesOf('今天我们讲复购，很多老板都算错了。今天我们讲复购，很多老板都算错了口径。').length, 1);
  assert.deepEqual(retakesOf('我我觉得这个这个事情要慢慢来，一步一步来。').map((f) => f.details.kept), ['我', '这个']);
});

test('连续语气词进第二档，「金额」「额度」和单个连接词不误伤', () => {
  const [f] = only(detectRetakes('呃、额、嗯那个我们开始吧。'), 'filler_run');
  assert.equal(f.tier, 2);
  assert.deepEqual(f.details.fillers, ['呃', '额', '嗯', '那个']);
  assert.deepEqual(detectRetakes('金额很大，额度也够，然后我们看下一个问题。'), []);
});

// ───────── 剪映式无标点字幕：重来 / 强调 / 排比 / 改口 ─────────

const TEXT_TAG = '[文本可确认]';
const AUDIO_TAG = '[需回听]';
const PROTECTED_KINDS = ['emphasis_protected', 'parallelism_protected'];
// 一条字幕一个短句、没有标点；后面垫两条无关台词，避开片尾规则
const bare = (...lines) => srt(...[...lines, '接下来看另一个问题', '先把账算清楚'].map((text, i) => [i * 2000, i * 2000 + 1900, text]));
const judge = (input) => {
  const found = detectRetakes(input).filter((f) => !['filler_run'].includes(f.kind));
  return found.map((f) => (f.kind === 'failed_retake' || f.kind === 'number_or_polarity_contrast' ? `${f.kind}${f.confidence}` : f.kind));
};

// 期望写法：重来=必须报失败重说（标签写明）；强调/排比=不许出现任何重说结论；改口、疑似=逐条写明
const JIANYING_CORPUS = [
  // ── 半句重来：前一条没说完，后一条从头说完整
  [['failed_retake[文本可确认]'], '很多人觉得', '很多人觉得人流量大就一定赚钱'],
  [['failed_retake[文本可确认]'], '今天想跟大家聊一个', '今天想跟大家聊一聊开店选址'],
  [['failed_retake[文本可确认]'], '所以我的建议是', '所以我给大家的建议是先算账'],
  [['failed_retake[文本可确认]'], '我们公司今年的营收', '我们公司今年的营收大概是三个亿'],
  [['failed_retake[文本可确认]'], '我们今天', '我们今天来聊复购'],
  [['failed_retake[文本可确认]'], '你要是想开店的话', '你要是想开店的话先把账算清楚'],
  [['failed_retake[文本可确认]'], '第二个坑是', '第二个坑是盲目装修'],
  [['failed_retake[文本可确认]'], '做餐饮最怕的就是', '做餐饮最怕的就是房租涨价'],
  [['failed_retake[文本可确认]'], '如果你的复购率', '如果你的复购率低于百分之二十'],
  [['failed_retake[文本可确认]'], '选址的时候一定要', '选址的时候一定要看晚上的人流'],
  [['failed_retake[文本可确认]'], '很多老板觉得只要', '很多老板觉得只要位置好就行'],
  // 前一条看上去也像一句完整的话，或后一条换了说法：报重说，但要回听
  [['failed_retake[需回听]'], '这个数字比去年', '这个数据比去年增长了百分之四十'],
  [['failed_retake[需回听]'], '主要是靠线上渠道', '主要得益于线上渠道的爆发'],
  [['failed_retake[需回听]'], '其实这个问题', '其实这个问题很多老板都问过我'],
  [['failed_retake[需回听]'], '我去年在杭州', '我去年在杭州开了一家奶茶店'],
  [['failed_retake[需回听]'], '我有个朋友他', '我有个朋友他是做服装的'],
  [['failed_retake[需回听]'], '那这个时候', '那这个时候你就要注意了'],
  [['failed_retake[需回听]'], '今天聊选址', '今天聊选址之后的装修预算'],
  // ── 有意强调：短而完整
  ['强调', '很重要', '很重要'],
  ['强调', '真的', '真的不要再熬夜了'],
  ['强调', '千万不要', '千万不要盲目扩店'],
  ['强调', '记住', '记住', '先算账再开店'],
  ['强调', '一定要算账', '一定要算账'],
  ['强调', '对', '对', '就是这个意思'],
  ['强调', '是的', '是的'],
  ['强调', '你想一想', '你想一想'],
  ['强调', '听我的', '听我的'],
  ['强调', '这个数字很重要', '很重要'],
  ['强调', '太贵了', '太贵了真的'],
  ['强调', '非常关键', '非常关键'],
  // ── 排比 / 对照
  ['排比', '我们做了会员', '我们做了私域', '我们做了直播'],
  ['排比', '不是因为方案贵', '不是因为落地难', '而是因为没人跟进'],
  ['排比', '有的老板着急扩店', '有的老板着急降价'],
  ['排比', '第一先算账', '第二再选址', '第三才装修'],
  ['排比', '一方面要控成本', '另一方面要保体验'],
  ['排比', '越做越大', '越做越稳'],
  ['排比', '有的人喜欢线上', '有的人更喜欢线下门店'],
  // ── 改口
  [['failed_retake[需回听]'], '线下的话我们开了50家', '不对500家', '线下的话我们开了500家店'],
  [['failed_retake[文本可确认]'], '他去年赚了说错了', '他前年赚了两百万'],
  [['failed_retake[文本可确认]'], '这个功能在设置里面重来', '这个功能在设置的隐私里面'],
  [['failed_retake[文本可确认]'], '第一步是选品说错了', '第一步是选址'],
  [['failed_retake[文本可确认]'], '这套系统大概要花', '重来', '这套系统大概要花三十万'],
  [['number_or_polarity_contrast[需回听]'], '客单价是三十五不对不对是五十三'],
  [['number_or_polarity_contrast[需回听]'], '我们去年在杭州开了3家店', '不对是开了13家店', '其中有5家是亏钱的'],
  [['number_or_polarity_contrast[需回听]'], '单店毛利是百分之十八', '口误', '单店毛利是百分之二十八'],
  [['restart_marker'], '这个地方我讲错了应该是百分之八'],
  // ── 只看文字定不了：最多请人回听
  [['repeat_candidate'], '可以', '可以不做'],
  [['repeat_candidate'], '有的', '有的门店没开门'],
  [['repeat_candidate'], '没有', '没有任何问题'],
  [['repeat_candidate'], '会员', '会员卡怎么设计'],
  [['repeat_candidate'], '越快', '越快越容易错'],
  [['repeat_candidate'], '就是说', '就是说这个成本要算进去'],
  [['repeat_candidate'], '不是因为贵', '不是因为贵才不买', '而是没需求'],
  // ── 根本不是重说
  [[], '别人开了20家都没赚钱', '我们开了3家就回本了'],
  [[], '房租占比一定不要超过15%', '超过15%就要非常小心了'],
  [[], '人生不能重来', '人生只有一次'],
  [[], '如果我说错了', '欢迎大家指正'],
  [[], '很多人都说错了', '其实正确的做法是先算账'],
  [[], '他说错了', '他后来自己也承认'],
  [[], '线上要流量', '线下要体验'],
];

test('剪映式语料：半句重来、强调、排比、改口各归各位', () => {
  assert.ok(JIANYING_CORPUS.length >= 30);
  for (const [expected, ...lines] of JIANYING_CORPUS) {
    const label = lines.join(' / ');
    const found = detectRetakes(bare(...lines));
    if (typeof expected === 'string') {
      // 强调与排比：不能给任何重说或对比结论，更不能给删除建议
      assert.deepEqual(found.filter((f) => !PROTECTED_KINDS.includes(f.kind)).map((f) => f.kind), [], label);
      const kind = expected === '强调' ? 'emphasis_protected' : 'parallelism_protected';
      assert.ok(only(found, kind).length >= 1, `${label} 应标为${expected}`);
    } else {
      assert.deepEqual(judge(bare(...lines)).filter((k) => !PROTECTED_KINDS.includes(k)), expected, label);
    }
  }
});

test('剪映式半句重来：删的是前一条，留的是后一条，原字不动', () => {
  const [f] = retakesOf(bare('很多人觉得', '很多人觉得人流量大就一定赚钱'));
  assert.deepEqual(f.cueIndexes, [1, 2]);
  assert.equal(f.tier, 1);
  assert.equal(f.details.removed, '很多人觉得');
  assert.equal(f.details.kept, '很多人觉得人流量大就一定赚钱');
  assert.match(f.suggestion, /^删前保后：删去「很多人觉得」，保留「很多人觉得人流量大就一定赚钱」$/);
  // 条尾带逗号的识别稿（Whisper 式）同样算没说完
  assert.deepEqual(judge(srt([0, 1500, '很多人觉得，'], [1600, 4000, '很多人觉得人流量大就一定赚钱。'], [4100, 6000, '其实不是的。'], [6100, 8000, '先算账。'])), [
    'failed_retake[文本可确认]',
  ]);
  // 前一条已经用句号收住的短句，只请人回听
  assert.deepEqual(judge(srt([0, 1500, '今天聊选址。'], [1600, 4000, '今天聊选址之后的装修预算。'], [4100, 6000, '其实不难。'], [6100, 8000, '先算账。'])), ['repeat_candidate']);
});

test('整份剪映稿：重来进第 ① 档，改口给回听，不再被当成强调或排比', () => {
  const lines = [
    '大家好我是老陈', '今天想跟大家聊一个', '今天想跟大家聊一聊开店选址', '很多人觉得', '很多人觉得人流量大就一定赚钱', '其实不是的',
    '我们去年在杭州开了3家店', '不对是开了13家店', '其中有5家是亏钱的', '亏钱的原因不是人流不够', '而是房租占比超过了25%',
    '所以我的建议是', '所以我给大家的建议是', '房租占比一定不要超过15%', '超过15%就要非常小心了', '好今天就分享到这里', '我们下期再见',
  ];
  const found = detectRetakes(srt(...lines.map((text, i) => [i * 2000, i * 2000 + 1900, text])));
  assert.deepEqual(only(found, 'failed_retake').map((f) => [f.cueIndexes, f.confidence]), [[[2, 3], TEXT_TAG], [[4, 5], TEXT_TAG], [[12, 13], TEXT_TAG]]);
  assert.deepEqual(only(found, 'emphasis_protected'), []);
  const contrasts = only(found, 'number_or_polarity_contrast');
  assert.deepEqual(contrasts.map((f) => f.cueIndexes), [[7, 8]]);
  assert.match(contrasts[0].suggestion, /改口后以哪个数字为准（「3家」还是「13家」）/);
  // 「其实不是的 / 不对是开了13家店」是改口，不是「不是…而是…」
  assert.deepEqual(only(found, 'parallelism_protected'), []);
});

test('改口后整句重说：前面说错的和「不对…」一起删，数字提醒回听', () => {
  const [f, ...rest] = detectRetakes(bare('线下的话我们开了50家', '不对500家', '线下的话我们开了500家店')).filter((x) => x.tier !== 0);
  assert.equal(rest.length, 0);
  assert.equal(f.kind, 'failed_retake');
  assert.equal(f.confidence, AUDIO_TAG);
  assert.deepEqual(f.cueIndexes, [1, 2, 3]);
  assert.equal(f.details.removed, '线下的话我们开了50家 / 不对500家');
  assert.match(f.suggestion, /保留「线下的话我们开了500家店」；「50家」与「500家」以原声为准$/);

  // 整段从头再说一遍，但前一遍多出一句：只报一条，多出来的那句点名提醒
  const block = retakesOf(bare('然后我想说的是', '做生意一定要看现金流', '很多人只看利润', '然后我想说的是', '做生意一定要看现金流而不是利润'));
  assert.equal(block.length, 1);
  assert.equal(block[0].confidence, AUDIO_TAG);
  assert.deepEqual(block[0].cueIndexes, [1, 2, 3, 4, 5]);
  assert.deepEqual(block[0].details.notRepeated, ['很多人只看利润']);
  assert.match(block[0].suggestion, /保留「然后我想说的是 \/ 做生意一定要看现金流而不是利润」/);
});

test('句中句尾的改口标记：只认本人当场改口', () => {
  const [f] = retakesOf(bare('他去年赚了说错了', '他前年赚了两百万'));
  assert.equal(f.details.removed, '他去年赚了说错了');
  assert.equal(f.details.kept, '他前年赚了两百万');
  const [marker] = retakesOf('这个地方我讲错了应该是百分之八');
  assert.equal(marker.kind, 'restart_marker');
  assert.equal(marker.details.marker, '我讲错了');
  for (const text of ['如果我说错了，欢迎大家指正。', '你要是讲错了怎么办？', '人生不能重来，人生只有一次。', '这个问题很严重说明什么？', '卷土重来，卷土重来未可知。']) {
    assert.deepEqual(only(detectRetakes(text), 'restart_marker'), [], text);
    assert.deepEqual(only(detectRetakes(text), 'failed_retake').filter((x) => x.confidence === TEXT_TAG), [], text);
  }
});

// ───────── 带标点时的强调、应答、卡顿 ─────────

test('不超过 6 个字的完整短句紧挨着重复是强调，不进第 ① 档', () => {
  for (const text of [
    '真的，真的不要再熬夜了！',
    '真的，真的，真的不要再熬夜了！',
    '你想一想，你想一想。',
    '听我的，听我的。',
    '是的，是的。',
    '可以，可以。',
    '不会，不会。',
    '好的，好的。',
    '对，对，对。',
    '很重要，很重要。',
    '记住，记住，先算账。',
    '千万不要千万不要盲目扩店。',
    '注意，注意这个数字。',
  ]) {
    const found = detectRetakes(text);
    assert.deepEqual(kinds(found), ['emphasis_protected'], text);
    assert.equal(found[0].tier, 0);
  }
  // 停在连词、主语上的短句不是强调，是卡壳
  for (const text of ['所以，所以我们先算账。', '我们今天，我们今天来聊复购。', '因为，因为房租太贵了。']) {
    assert.deepEqual(judge(text), ['failed_retake[文本可确认]'], text);
  }
  // 分不清是卡壳还是强调的，只请人回听
  const [echo] = detectRetakes('我们要，我们要。');
  assert.equal(echo.kind, 'repeat_candidate');
  assert.equal(echo.confidence, AUDIO_TAG);
});

test('没有语气词的整句重复只标需回听', () => {
  const [f] = retakesOf('这个方案我觉得真的可以，这个方案我觉得真的可以。');
  assert.equal(f.kind, 'failed_retake');
  assert.equal(f.confidence, AUDIO_TAG);
  assert.match(f.reason, /也可能是有意强调/);
});

test('应答词开头：前半句可能本身就是一句话，最多请人回听', () => {
  for (const text of ['可以，可以不做', '有的，有的门店没开门', '没有，没有任何问题', '好的，好的我们继续', '可以，呃，可以不做', '我觉得可以，我觉得可以不做']) {
    const found = retakesOf(text);
    assert.deepEqual(kinds(found), ['repeat_candidate'], text);
    assert.equal(found[0].confidence, AUDIO_TAG, text);
    assert.doesNotMatch(found[0].suggestion, /^删前保后/, text);
  }
  assert.match(retakesOf('可以，可以不做')[0].suggestion, /可能本身就是一句完整的话/);
  // 单个字的应答接着往下说，不算重说
  for (const text of ['对，对于这个问题我想说两点。', '好，好的我们继续。', '是，是这样的。', '能，能不能再便宜点？']) {
    assert.deepEqual(retakesOf(text), [], text);
  }
});

test('一个字卡住再说完整个词：顿号逗号都要抓，并列不误伤', () => {
  for (const text of ['销、销售额上升了', '销，销售额上升了']) {
    const [f, ...rest] = retakesOf(text);
    assert.equal(rest.length, 0, text);
    assert.equal(f.kind, 'failed_retake', text);
    assert.equal(f.confidence, TEXT_TAG, text);
    assert.equal(f.details.keptText, '销售额上升了', text);
  }
  assert.deepEqual(judge('复、复购率很高'), ['failed_retake[需回听]']);
  for (const text of ['水、水果、蔬菜都要备。', '会员、会员日、会员体系都要做。', '走，走吧我们去看看。', '盐、糖、醋都少放。']) {
    assert.deepEqual(retakesOf(text), [], text);
  }
  // 单字本身也是个词时不敢断定：逗号隔开的不报，顿号隔开的只请人回听
  for (const text of ['人，人才是最重要的。', '来，来看这张图。']) assert.deepEqual(retakesOf(text), [], text);
  assert.deepEqual(judge('门、门店都亏了。'), ['repeat_candidate']);
});

test('字面是前缀但数字变了，不当重说', () => {
  for (const text of ['三万，三万五，最后谈到四万。', '百分之十，百分之十五，一路涨。']) {
    assert.deepEqual(retakesOf(text), [], text);
  }
  assert.deepEqual(judge('百分之十，百分之十五，一路涨。'), ['number_or_polarity_contrast[需回听]']);
  // 数没变、只是把话接下去说完，仍然按半句重来处理
  assert.deepEqual(judge('我们的目标是一百家，我们的目标是一百家直营店。'), ['failed_retake[文本可确认]']);
});

test('本身已经说完的短句接着往下说，不给文本可确认的删除建议', () => {
  for (const text of ['我说的是真的，我说的是真的有用。', '是不是？是不是这个道理？', '你可以的，你可以的，相信自己。', '听我的，听我的没错。']) {
    const found = retakesOf(text);
    assert.ok(found.every((f) => f.confidence === AUDIO_TAG && f.kind === 'repeat_candidate'), text);
  }
  assert.deepEqual(kinds(detectRetakes('对不对？对不对？')), ['emphasis_protected']);
});

test('一路改口到最后才说对：从最初那句一起删，只报一条', () => {
  for (const input of [
    '我们去年在杭州开了3家店，不对，是开了13家店，说错了，重来，我们去年在杭州开了13家店。',
    bare('我们去年在杭州开了3家店', '不对是开了13家店', '重来', '我们去年在杭州开了13家店'),
  ]) {
    const found = detectRetakes(input).filter((f) => f.tier !== 0);
    assert.deepEqual(found.map((f) => `${f.kind}${f.confidence}`), ['failed_retake[需回听]']);
    assert.equal(found[0].details.kept.replace(/。$/u, ''), '我们去年在杭州开了13家店');
    assert.match(found[0].details.removed, /^我们去年在杭州开了3家店.*重来/u);
    assert.match(found[0].suggestion, /「3家」与「13家」以原声为准$/);
  }
});

test('数值相同、写法不同的两遍算重说，数值不同才是对比', () => {
  for (const input of ['单店毛利百分之十八 单店毛利18%', '单店毛利百分之十八，单店毛利18%', bare('单店毛利百分之十八', '单店毛利18%'), bare('我们开了十八家', '我们开了18家')]) {
    const found = detectRetakes(input);
    assert.deepEqual(only(found, 'parallelism_protected'), []);
    const [f] = found;
    assert.equal(f.kind, 'failed_retake');
    assert.equal(f.confidence, AUDIO_TAG);
    assert.equal(f.details.sameValue, true);
    assert.match(f.reason, /数字写法不同、数值一样/);
  }
  assert.deepEqual(judge(bare('单店毛利百分之十八', '单店毛利28%')), ['number_or_polarity_contrast[需回听]']);
});

test('数字或正反对比：两句不像就不报，只差一位的照样提醒', () => {
  for (const input of [
    bare('不对是开了13家店', '其中有5家是亏钱的'),
    bare('别人开了20家都没赚钱', '我们开了3家就回本了'),
    '不要超过15%，超过15%就要非常小心了。',
  ]) {
    assert.deepEqual(only(detectRetakes(input), 'number_or_polarity_contrast'), []);
  }
  assert.deepEqual(judge('我们有50家，我们有500家'), ['number_or_polarity_contrast[需回听]']);
  assert.deepEqual(judge('可以做，不可以做'), ['number_or_polarity_contrast[文本可确认]']);
});

test('已有的正确判断不许退化', () => {
  assert.deepEqual(kinds(detectRetakes('很重要，很重要')), ['emphasis_protected']);
  for (const text of ['我，我想先讲复购', '我们今天，我们今天来聊复购', '我我我今天想分享']) {
    assert.deepEqual(judge(text), ['failed_retake[文本可确认]'], text);
  }
  // 可能是递进、点题或呼应：最多疑似重复，绝不给文本可确认的删除建议
  for (const text of ['不是因为贵，不是因为贵才不买，而是没需求', '第一，第一步，第二步', '越快，越快越容易错', '会员，会员卡', '就是说，就是说这个成本要算进去']) {
    const found = retakesOf(text);
    assert.deepEqual(kinds(found), ['repeat_candidate'], text);
    assert.equal(found[0].confidence, AUDIO_TAG, text);
    assert.deepEqual(only(detectRetakes(text), 'filler_run'), [], text);
  }
});

test('文本可确认的删除建议只删得掉重复的字，结论字段齐全', () => {
  const keys = ['tier', 'kind', 'label', 'confidence', 'cueIndexes', 'startMs', 'endMs', 'locator', 'quote', 'suggestion', 'reason', 'weight'];
  for (const [, ...lines] of JIANYING_CORPUS) {
    const report = checkTranscript(bare(...lines));
    for (const f of [...report.findings, ...report.protected]) for (const key of keys) assert.ok(key in f, `${f.kind} 缺 ${key}`);
    for (const f of only(report.findings, 'failed_retake')) {
      if (f.confidence !== TEXT_TAG) continue;
      // 要么带着改口标记，要么被删的那半句按顺序都还留在保留句里
      const squash = (text) => text.replace(/[^\p{L}\p{N}]/gu, '');
      const marked = /说错了|讲错了|重来|不对/.test(f.details.removed);
      const removed = Array.from(squash(f.details.removed));
      const kept = Array.from(squash(f.details.kept));
      let at = 0;
      const survive = removed.filter((ch) => {
        const hit = kept.indexOf(ch, at);
        if (hit >= 0) at = hit + 1;
        return hit >= 0;
      }).length;
      assert.ok(marked || survive >= removed.length - 2, `${f.details.removed} → ${f.details.kept}`);
    }
  }
});

// ───────── 字宽与拆卡 ─────────

test('字宽规则逐类核对', () => {
  const table = { 我们: 200, AB: 130, ab: 100, 12: 100, '%': 35, '1.5': 135, 'a b': 125, '好，好': 250, '，好。': 100, '👍🏽': 100, '👨‍👩‍👧': 100, '': 0 };
  for (const [text, units] of Object.entries(table)) assert.equal(measureLineUnits(text), units, text);
  assert.equal(measureLineUnits('我们在全国跑了 50 家门店'), 1150);
});

test('刚好 12 不算超长，超过才算，11.5 起为临界', () => {
  const widths = (n) => checkTranscript(`${'店'.repeat(n)}`).findings.filter((f) => f.kind.startsWith('line_'));
  assert.deepEqual(kinds(widths(11)), []);
  assert.deepEqual(kinds(widths(12)), ['line_borderline']);
  assert.deepEqual(kinds(widths(13)), ['line_overlong']);
});

test('拆不开就讲清楚，不硬拆专名', () => {
  assert.deepEqual(splitCaptionUnits('https://example.com/a/very/long/path/that/cannot/break'), []);
  assertCards('我们在全国跑了 50 家门店的数据之后发现单点毛利其实全被房租吃掉了', ['50 家', '单点毛利']);
  assertCards('加盟店老板如果只看营业额不看单店毛利最后一定会被房租和人工拖垮', ['不看单店毛利'], 9);
});

test('带换行的文本也能拆，且原样拼回', () => {
  assertCards('今天我们聊一个开店最容易亏钱的坑\n先算清楚单店毛利再去谈扩店\n');
  assert.deepEqual(splitCaptionUnits('先算账\n'), ['先算账\n']);
});

test('多行字幕按每一行分别量', () => {
  const report = checkTranscript(srt([0, 4000, '我们先看单店毛利\n再看复购率和客单价']));
  assert.deepEqual(only(report.findings, 'line_overlong'), []);
});

// ───────── 停顿与语速 ─────────

test('停顿阈值按整数毫秒判断', () => {
  const gap = (ms, options) => kinds(detectPauses(srt([0, 1000, '先算账'], [1000 + ms, 2000 + ms, '再选址']), options).findings);
  assert.deepEqual(gap(799), []);
  assert.deepEqual(gap(800), ['pause_candidate']);
  assert.deepEqual(gap(1500), ['pause_candidate']);
  assert.deepEqual(gap(1501), ['long_pause']);
  assert.deepEqual(gap(800, { pauseMs: 1000 }), []);
});

test('句内藏停顿与字幕过密', () => {
  assert.deepEqual(kinds(detectPauses(srt([0, 2500, '先算账'])).findings), ['hidden_pause']);
  assert.deepEqual(kinds(detectPauses(srt([0, 2499, '先算账'])).findings), []);
  assert.deepEqual(kinds(detectPauses(srt([0, 1000, '先算账再选址最后扩店'])).findings), ['speed_anomaly']);
  assert.deepEqual(kinds(detectPauses(srt([0, 1000, '先算账再选址再扩店'])).findings), []);
});

test('字幕首尾紧接时给出提示', () => {
  const rows = Array.from({ length: 10 }, (_, i) => [i * 1000, i * 1000 + 980, '先算账再选址']);
  assert.ok(detectPauses(srt(...rows)).notes.includes(BACK_TO_BACK_NOTE));
});

test('文字标注的停顿不当台词，也不当实测', () => {
  const report = checkTranscript(srt([0, 1000, '先算账'], [1000, 3700, '（停顿 2.7 秒）'], [3700, 4700, '再选址']));
  const [f] = only(report.findings, 'annotated_pause_candidate');
  assert.equal(f.details.annotatedMs, 2700);
  assert.match(f.reason, /只来自文字标注，需音频核实/);
  assert.deepEqual(kinds(report.findings), ['annotated_pause_candidate']);
});

// ───────── 输入解析 ─────────

test('SRT 容错：BOM、CRLF、点号毫秒、缺序号、多行、纯数字正文', () => {
  const { format, cues } = parseTranscript('\ufeff1\r\n00:00:01.5 --> 00:00:02,000\r\n第一行\r\n第二行\r\n\r\n00:00:03,000 --> 00:00:04,000\r\n500\r\n\r\n00:00:05,000 --> 00:00:06,000\r\n<i>完</i>\r\n');
  assert.equal(format, 'srt');
  assert.deepEqual(cues.map((c) => [c.startMs, c.endMs, c.text]), [[1500, 2000, '第一行第二行'], [3000, 4000, '500'], [5000, 6000, '完']]);
});

test('VTT 跳过说明块与样式块', () => {
  const { format, cues } = parseTranscript('WEBVTT\n\nNOTE 备注\n别读我\n\nSTYLE\n::cue { color: red }\n\nintro\n00:01.000 --> 00:02.000 align:start line:90%\n<v 马甲>毛利 &amp; 复购\n');
  assert.equal(format, 'vtt');
  assert.deepEqual(cues.map((c) => [c.startMs, c.endMs, c.text]), [[1000, 2000, '毛利 & 复购']]);
});

test('纯文本没有秒数，也不推算秒数', () => {
  const report = checkTranscript('大家好。我们有 500 家门店。\n\n不要盲目扩店。');
  assert.equal(report.input.hasTimestamps, false);
  assert.ok(report.notes.includes(NO_TIMECODE_NOTE));
  assert.ok(report.findings.every((f) => f.startMs === null && f.endMs === null));
  assert.equal(report.priorityWindow.basis, 'text');
  assert.equal(report.priorityWindow.startMs, null);
  assert.match(report.findings[0].locator, /^第 1 段第 2 句/);
  assert.doesNotMatch(renderMarkdown(report), /\d{2}:\d{2}:\d{2}/);
});

test('JSON 三种结构', () => {
  const segments = [{ text: '先算账', start: 0, end: 1.25 }, { text: '再选址', startSec: 1.5, endSec: 2 }];
  for (const data of [segments, { segments }]) {
    assert.deepEqual(parseTranscript(JSON.stringify(data)).cues.map((c) => [c.startMs, c.endMs]), [[0, 1250], [1500, 2000]]);
  }
  const words = [{ word: '先算', start: 0, end: 0.5 }, { word: '账', start: 0.5, end: 0.7 }, { word: '再选址', start: 1.7, end: 2.2 }];
  const report = checkTranscript(JSON.stringify({ words }));
  assert.equal(report.input.cueCount, 2);
  assert.equal(only(report.findings, 'pause_candidate')[0].details.gapMs, 1000);
  assert.throws(() => parseTranscript('{"foo":1}'), /没有找到/);
  assert.throws(() => parseTranscript(' \n'), /为空/);
});

// ───────── 优先复查片段 ─────────

test('窗口取加权分最高的一段，长度不超过 30 秒', () => {
  const rows = Array.from({ length: 60 }, (_, i) => [i * 2000, i * 2000 + 1800, '先算账再选址']);
  rows[40][2] = '一共 500 家门店';
  rows[45][2] = '千万不要没算就开';
  rows[3][2] = '呃、嗯，先算账';
  rows[58][2] = '最后看房租'; // 避开片尾重复规则
  const report = checkTranscript(srt(...rows));
  const win = report.priorityWindow;
  assert.ok(win.startMs <= 80_000 && win.endMs >= 91_800);
  assert.ok(win.endMs - win.startMs >= 20_000 && win.endMs - win.startMs <= 30_000);
  assert.equal(win.score, 20);
  assert.deepEqual(kinds(win.findings).sort(), ['negation_neighborhood', 'number_check']);

  // 与逐一枚举的结果对照，确认双指针没有漏解
  let seed = 7;
  const rand = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let round = 0; round < 50; round += 1) {
    const cues = Array.from({ length: 40 }, (_, i) => ({ index: i + 1, text: '先算账', startMs: i * 4000, endMs: i * 4000 + 3000 }));
    const findings = Array.from({ length: 25 }, () => {
      const startMs = rand(150_000);
      return { kind: 'x', label: 'x', locator: 'x', cueIndexes: [1], weight: 1 + rand(10), startMs, endMs: startMs + rand(9000) };
    });
    const brute = Math.max(...findings.map((a) => findings.filter((b) => b.startMs >= a.startMs && b.endMs <= a.startMs + 30_000).reduce((s, b) => s + b.weight, 0)));
    assert.equal(selectPriorityWindow(findings, cues).score, brute);
  }
});

// ───────── 命令行与只读约束 ─────────

test('脚本只引用 Node 标准库，不写文件、不联网、不起子进程', () => {
  const source = readFileSync(SCRIPT, 'utf8');
  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ['node:fs', 'node:process', 'node:url']);
  assert.match(source, /import \{ readFileSync, realpathSync \} from 'node:fs';/);
  assert.doesNotMatch(source, /\b(?:require|fetch|writeFile\w*|appendFile\w*|createWriteStream|mkdir\w*|child_process|https?:\/\/)\b|\bimport\(/);
});

test('命令行：标准输入、软链接、参数错误、GBK 字幕', () => {
  const run = (args, options = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', ...options });
  const piped = run([SCRIPT, '-', '--format', 'json', '--max-units=8'], { input: '先算清楚再去谈开店' });
  assert.equal(piped.status, 0);
  assert.deepEqual(kinds(JSON.parse(piped.stdout).findings), ['line_overlong']);
  assert.match(run([SCRIPT, '-'], { input: '先算账' }).stdout, /### ①[\s\S]*### ②[\s\S]*### ③[\s\S]*优先复查片段/);

  for (const args of [[], ['a.srt', '--pause-ms', '0'], ['a.srt', '--format', 'xml'], ['a.srt', '--write']]) {
    const bad = run([SCRIPT, ...args]);
    assert.equal(bad.status, 2, args.join(' '));
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /用法/);
  }
  const missing = run([SCRIPT, join(tmpdir(), 'koubo-not-here.srt')]);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');

  const dir = mkdtempSync(join(tmpdir(), 'koubo-'));
  try {
    const link = join(dir, 'linked.mjs');
    symlinkSync(SCRIPT, link);
    assert.match(run([link, '-'], { input: '先算账' }).stdout, /体检报告/);
    const gbk = join(dir, 'gbk.txt');
    writeFileSync(gbk, Buffer.from([0xcf, 0xc8, 0xcb, 0xe3, 0xd5, 0xcb])); // 「先算账」
    assert.match(run([SCRIPT, gbk]).stdout, /约 3 字/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ───────── 输入兼容：认不出的文件、ASS/LRC、JSON 变体、导出信息 ─────────

test('视频、文档、乱码文件直接拒绝并说清楚怎么办，不拿去体检', () => {
  const run = (file) => spawnSync(process.execPath, [SCRIPT, file], { encoding: 'utf8' });
  const noise = Array.from({ length: 600 }, (_, i) => (i * 73 + 11) % 256);
  const dir = mkdtempSync(join(tmpdir(), 'koubo-bin-'));
  try {
    const files = {
      'a.mp4': [Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.from(noise)],
      'a.docx': [Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('word/document.xml'), Buffer.from(noise)],
      'a.pdf': [Buffer.from('%PDF-1.7\n'), Buffer.from(noise)],
      'a.mp3': [Buffer.from('ID3'), Buffer.from(noise)],
      'a.srt': [Buffer.from(noise)], // 后缀是字幕，内容是乱码
    };
    for (const [name, parts] of Object.entries(files)) {
      const file = join(dir, name);
      writeFileSync(file, Buffer.concat(parts));
      const out = run(file);
      assert.equal(out.status, 1, name);
      assert.equal(out.stdout, '', name);
      assert.match(out.stderr, /^体检失败：这不是字幕或文字稿（看起来是.+）/u, name);
      assert.match(out.stderr, /导出 SRT 字幕，或直接把文字稿贴过来/u, name);
    }
    const xml = join(dir, 'a.xml');
    writeFileSync(xml, '<?xml version="1.0"?><tt><body><p begin="0s">hello</p></body></tt>');
    assert.equal(run(xml).status, 1);
    assert.match(run(xml).stderr, /暂不支持直接体检.*导出 SRT/u);

    // 正常的 GBK、UTF-16 字幕不受影响
    const utf16 = join(dir, 'u16.txt');
    writeFileSync(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('先算账', 'utf16le')]));
    assert.match(run(utf16).stdout, /约 3 字/);
    const bare16 = join(dir, 'u16-nobom.srt');
    writeFileSync(bare16, Buffer.from('1\r\n00:00:01,000 --> 00:00:02,000\r\n先算账\r\n', 'utf16le'));
    assert.match(run(bare16).stdout, /SRT，00:00:01,000 – 00:00:02,000，约 3 字/);
    // 文字稿里夹了一两个怪字符照常体检
    const odd = join(dir, 'odd.txt');
    writeFileSync(odd, '先算账\u000b再选址\u001a');
    assert.equal(run(odd).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 直接调库、把文件内容当字符串传进来时同样拦住
  for (const bad of ['\u0000\u0001\u0002abc\u0003\u0004', `PK\u0003\u0004${'\ufffd'.repeat(40)}word/document.xml`, '%PDF-1.7 abc', '{\\rtf1\\ansi 大家好}']) {
    assert.throws(() => parseTranscript(bad), /不是字幕或文字稿/u);
  }
  for (const bad of ['<?xml version="1.0"?><tt></tt>', '<html><body>先算账</body></html>']) {
    assert.throws(() => parseTranscript(bad), /暂不支持直接体检/u);
  }
  // 正文里带尖括号、花括号的普通文字不误伤
  assert.equal(parseTranscript('<v 马甲>先算账，再选址。').format, 'txt');
  assert.equal(parseTranscript('先算账 {重点} 再选址').format, 'txt');
});

test('ASS 字幕：保留时间码与说话人，特效代码不当台词', () => {
  const ass = [
    '[Script Info]',
    'Title: 口播',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize',
    'Style: Default,Arial,20',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,这行是注释',
    'Dialogue: 0,0:00:03.50,0:00:06.00,Default,嘉宾,0,0,0,,{\\an8\\fs20}呃今天聊一个开店\\N最容易亏钱的坑',
    'Dialogue: 0,0:00:00.40,0:00:03.00,Default,嘉宾,0,0,0,,今天聊一个开店的坑',
    'Dialogue: 0,0:00:07.00,0:00:09.50,Default,主持人,0,0,0,,房租, 人工, 都要算',
    'Dialogue: 1,0:00:07.00,0:00:09.50,Default,主持人,0,0,0,,{\\p1}m 0 0 l 100 0 100 100{\\p0}',
    'Dialogue: 0,0:00:07.00,0:00:09.50,Default,主持人,0,0,0,,房租, 人工, 都要算',
  ].join('\r\n');
  const { format, hasTimestamps, cues } = parseTranscript(ass);
  assert.equal(format, 'ass');
  assert.equal(hasTimestamps, true);
  assert.deepEqual(
    cues.map((c) => [c.startMs, c.endMs, c.text, c.speaker]),
    [[400, 3000, '今天聊一个开店的坑', '嘉宾'], [3500, 6000, '呃今天聊一个开店最容易亏钱的坑', '嘉宾'], [7000, 9500, '房租, 人工, 都要算', '主持人']],
  );
  assert.deepEqual(cues[1].lines, ['呃今天聊一个开店', '最容易亏钱的坑']);
  const report = checkTranscript(ass);
  const [retake] = only(report.findings, 'failed_retake');
  assert.deepEqual(retake.cueIndexes, [1, 2]);
  assert.equal(retake.startMs, 400);
  assert.match(renderMarkdown(report), /ASS，00:00:00,400 – 00:00:09,500/);
  // 没有 Format 行时按标准列序读
  assert.deepEqual(
    parseTranscript('Dialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,先算账').cues.map((c) => [c.startMs, c.endMs, c.text]),
    [[1000, 2500, '先算账']],
  );
});

test('LRC：只用每句的开始时间，不估结束时间，并说明停顿看不出来', () => {
  const lrc = '[ti:口播]\n[by:某工具]\n[00:00.40]今天聊一个开店的坑\n[00:03.50]呃今天聊一个开店最容易亏钱的坑\n[00:06.00]\n[01:10.25]先算账\n';
  const { format, cues, notes } = parseTranscript(lrc);
  assert.equal(format, 'lrc');
  assert.deepEqual(
    cues.map((c) => [c.startMs, c.endMs, c.text]),
    [[400, 3500, '今天聊一个开店的坑'], [3500, 6000, '呃今天聊一个开店最容易亏钱的坑'], [70250, 70250, '先算账']],
  );
  assert.deepEqual(notes, [LRC_NOTE]);
  const report = checkTranscript(lrc);
  assert.deepEqual(only(report.findings, 'failed_retake')[0].cueIndexes, [1, 2]);
  assert.ok(report.notes.includes(LRC_NOTE));
  // 正文里偶尔出现一个方括号时间，不当成 LRC
  assert.equal(parseTranscript('我们约在 [12:30] 见面。\n先算账。\n再选址。').format, 'txt');
});

test('JSON：常见时间字段别名与嵌套结构都能读', () => {
  const times = (data) => parseTranscript(JSON.stringify(data)).cues.map((c) => [c.startMs, c.endMs]);
  const text = '今天聊个很多老板踩过的坑';
  assert.deepEqual(times([{ text, start_time: 0.4, end_time: 4.2 }]), [[400, 4200]]);
  assert.deepEqual(times([{ text, startTime: '00:00:00.400', endTime: '00:00:04.200' }]), [[400, 4200]]);
  assert.deepEqual(times([{ text, begin_time: 0.4, end_time: 4.2 }]), [[400, 4200]]);
  assert.deepEqual(times({ transcript: [{ text, from: 0.4, to: 4.2 }] }), [[400, 4200]]);
  assert.deepEqual(times({ result: { segments: [{ text, start: 0.4, end: 4.2 }] } }), [[400, 4200]]);
  assert.deepEqual(times({ results: [{ content: text, offset: 0.4, duration: 3.8 }] }), [[400, 4200]]);
  assert.deepEqual(times({ data: { utterances: [{ Text: text, StartTime: 0.4, EndTime: 4.2 }] } }), [[400, 4200]]);
  assert.deepEqual(times({ segments: [{ words: [{ word: '先算', start: 0, end: 0.5 }, { word: '账。', start: 0.5, end: 0.7 }] }] }), [[0, 700]]);

  // 飞书妙记式：段落里套句子，说话人写在段落上
  const feishu = {
    paragraphs: [
      { speaker: '说话人1', start_time: 0, end_time: 4200, sentences: [{ text: `${text}。`, start_time: 400, end_time: 4200 }] },
      { speaker: 2, start_time: 4400, end_time: 5200, sentences: [{ text: '哪个坑？', start_time: 4400, end_time: 5200 }] },
    ],
  };
  const parsed = parseTranscript(JSON.stringify(feishu));
  assert.deepEqual(parsed.cues.map((c) => [c.startMs, c.endMs, c.speaker]), [[400, 4200, '说话人1'], [4400, 5200, '说话人2']]);

  // 认不出来就明说，不悄悄丢掉
  const unread = parseTranscript(JSON.stringify([{ text: '先算账', timestamp: 1200 }]));
  assert.equal(unread.hasTimestamps, false);
  assert.ok(unread.notes.some((n) => /像时间的字段「timestamp」.*按没有时间码处理/u.test(n)));
  assert.throws(() => parseTranscript('{"meta":{"tags":["开店","选址"]}}'), /没有找到.*导出 SRT/u);
});

test('JSON：没写单位的时间只在确定是毫秒时才按毫秒，并在提示里说明', () => {
  const parse = (data) => parseTranscript(JSON.stringify(data));
  const a = '今天聊个很多老板踩过的坑，呃今天我们聊一个开店最容易亏钱的坑。';
  const b = '我们在全国跑了 50 家门店的数据之后发现单点毛利其实全被房租吃掉了';

  // 整数、且按秒算慢得离谱：毫秒
  for (const rows of [
    [{ text: a, start: 400, end: 4200 }, { text: b, start: 6900, end: 11300 }],
    [{ text: a, bg: 400, ed: 4200 }, { text: b, bg: 6900, ed: 11300 }],
    [{ text: a, start: 400, duration: 3800 }, { text: b, start: 6900, duration: 4400 }],
  ]) {
    const { cues, notes } = parse(rows);
    assert.deepEqual(cues.map((c) => [c.startMs, c.endMs]), [[400, 4200], [6900, 11300]]);
    assert.equal(notes.filter((n) => /没有写单位.*这次按毫秒解释/u.test(n)).length, 1);
  }
  const report = checkTranscript(JSON.stringify([{ text: a, start: 400, end: 4200 }, { text: b, start: 6900, end: 11300 }]));
  assert.equal(report.input.endMs, 11300);
  assert.equal(only(report.findings, 'long_pause')[0].details.gapMs, 2700);

  // 带小数：秒，不用多说
  const floats = parse([{ text: a, start: 0.4, end: 4.2 }]);
  assert.deepEqual(floats.cues.map((c) => [c.startMs, c.endMs]), [[400, 4200]]);
  assert.deepEqual(floats.notes, []);

  // 整数但语速正常：仍按秒，只提醒一句
  const seconds = parse([{ text: '今天给大家讲一下怎么选址开店', start: 0, end: 3 }, { text: '首先要看人流量和租金', start: 3, end: 7 }]);
  assert.deepEqual(seconds.cues.map((c) => [c.startMs, c.endMs]), [[0, 3000], [3000, 7000]]);
  assert.equal(seconds.notes.filter((n) => /没有写单位，这次按秒解释/u.test(n)).length, 1);
  // 拿不准的（一个字占 10 个单位）不猜毫秒
  assert.deepEqual(parse([{ text: '好', start: 0, end: 10 }]).cues.map((c) => [c.startMs, c.endMs]), [[0, 10_000]]);

  // 单条超过 10 分钟：提醒单位可疑
  assert.ok(parse([{ text: '先算账再选址', start: 0.5, end: 900.5 }]).notes.some((n) => /超过 10 分钟.*时间单位可能认错/u.test(n)));
});

test('JSON：字段名写明毫秒或秒的不受单位判断影响，付费版传入的两种形状解析结果不变', () => {
  // 数值再像秒，startMs/endMs 也只按毫秒读
  const tiny = parseTranscript(JSON.stringify([{ text: '先算账再选址', startMs: 2, endMs: 5 }, { text: '千万不要没算就开', startMs: 7, endMs: 9 }]));
  assert.deepEqual(tiny.cues.map((c) => [c.startMs, c.endMs]), [[2, 5], [7, 9]]);
  assert.deepEqual(tiny.notes, []);
  // 数值再像毫秒，startSec/endSec 也只按秒读
  assert.deepEqual(parseTranscript(JSON.stringify([{ text: '先算账', startSec: 400, endSec: 4200 }])).cues.map((c) => [c.startMs, c.endMs]), [[400_000, 4_200_000]]);

  const segments = [
    { text: '先算账，再选址。', startMs: 0, endMs: 1800 },
    { text: '千万不要没算就开', startMs: 2000, endMs: 4200, words: [{ word: '千万', startMs: 2000, endMs: 2400 }, { word: '不要', startMs: 2400, endMs: 2800 }] },
  ];
  const fromSegments = parseTranscript(JSON.stringify(segments), { format: 'json', pauseMs: 800 });
  assert.deepEqual(fromSegments.notes, []);
  assert.deepEqual(fromSegments.cues, [
    { index: 1, startMs: 0, endMs: 1800, text: '先算账，再选址。', lines: ['先算账，再选址。'], spoken: '先算账，再选址。', kind: 'speech', annotations: [] },
    {
      index: 2,
      startMs: 2000,
      endMs: 4200,
      text: '千万不要没算就开',
      lines: ['千万不要没算就开'],
      spoken: '千万不要没算就开',
      kind: 'speech',
      annotations: [],
      words: [{ text: '千万', startMs: 2000, endMs: 2400 }, { text: '不要', startMs: 2400, endMs: 2800 }],
    },
  ]);

  const words = ['先算', '账', '。', '再', '选址'].map((word, i) => ({ word, startMs: i * 300 + (i > 2 ? 1000 : 0), endMs: i * 300 + 250 + (i > 2 ? 1000 : 0) }));
  const fromWords = parseTranscript(JSON.stringify({ words }), { format: 'json', pauseMs: 800 });
  assert.deepEqual(fromWords.notes, []);
  assert.deepEqual(fromWords.cues.map((c) => [c.index, c.startMs, c.endMs, c.text, c.words.length]), [[1, 0, 850, '先算账。', 3], [2, 1900, 2450, '再选址', 2]]);
  assert.deepEqual(fromWords.cues[0].words[0], { text: '先算', startMs: 0, endMs: 250 });

  // 没有标点的长串逐词结果：parseTranscript 默认仍是一条，只有显式打开才拆
  const run = { words: Array.from({ length: 40 }, (_, i) => ({ word: i % 2 ? '选址' : '开店', startMs: i * 300, endMs: i * 300 + 250 })) };
  const kept = parseTranscript(JSON.stringify(run), { format: 'json', pauseMs: 800 });
  assert.equal(kept.cues.length, 1);
  assert.equal(kept.cues[0].words.length, 40);
  assert.ok(parseTranscript(JSON.stringify(run), { splitWordRuns: true }).cues.length > 1);
});

test('飞书妙记式文字稿：日期、关键词、说话人行不算台词，时间只标到段落', () => {
  const text = [
    '2024年12月20日 下午 3:02|12分钟 30秒',
    '',
    '关键词:',
    '开店、选址、房租',
    '',
    '文字记录:',
    '说话人 1 00:03',
    '大家好，我是老陈，今天聊一聊开店选址。',
    '',
    '说话人 1 00:15',
    '很多人觉得，呃，很多人觉得人流量大就一定赚钱，其实不是的。',
    '',
    '说话人 2 00:32',
    '那房租占比多少合适？',
    '',
    '说话人 1 01:02:36',
    '不要超过15%，超过15%就要非常小心了。',
  ].join('\n');
  const report = checkTranscript(text);
  assert.equal(report.input.format, 'txt');
  assert.equal(report.input.cueCount, 4);
  assert.equal(report.input.hasTimestamps, false);
  assert.ok(report.notes.some((n) => /已跳过 8 行导出信息/u.test(n)));
  assert.ok(report.notes.some((n) => /只到每段开头/u.test(n)));
  assert.ok(report.notes.includes(NO_TIMECODE_NOTE));
  // 文首的日期不再被当成要核对的数字或超长字幕
  assert.ok(report.findings.every((f) => !/2024|下午|开店、选址|说话人/u.test(f.quote)));
  assert.deepEqual(only(report.findings, 'number_check').map((f) => f.details.numbers), [['15%']]);
  const [retake] = only(report.findings, 'failed_retake');
  assert.match(retake.locator, /^第 2 段第 1 句「.+」（约 00:15 起）$/u);
  assert.equal(retake.startMs, null); // 段落级时间不冒充时间码
  assert.match(only(report.findings, 'number_check')[0].locator, /（约 01:02:36 起）$/u);
  assert.doesNotMatch(renderMarkdown(report), /\d{2}:\d{2}:\d{2},\d{3}/);
  const { cues } = parseTranscript(text);
  assert.deepEqual(cues.map((c) => c.speaker), ['说话人1', '说话人1', '说话人2', '说话人1']);

  // 实名的说话人行成组出现、时间往后走才认
  const named = parseTranscript('老陈 00:03\n大家好，今天聊选址。\n\n小李 00:15\n房租占比多少合适？');
  assert.deepEqual(named.cues.map((c) => [c.text, c.speaker]), [['大家好，今天聊选址。', '老陈'], ['房租占比多少合适？', '小李']]);
});

test('导出信息的识别要保守：像正文的一律当正文', () => {
  const texts = (raw) => parseTranscript(raw).cues.map((c) => c.text);
  // 正文恰好以日期开头
  assert.deepEqual(texts('2024年12月20日，我们开了第一家店。\n先算账。'), ['2024年12月20日，我们开了第一家店。', '先算账。']);
  assert.deepEqual(texts('2024年12月20日\n先算账。'), ['2024年12月20日', '先算账。']);
  // 只出现一次的「名字 时间」、时间倒着走的两行，都不当说话人标记
  assert.deepEqual(texts('明天下午 3:15\n我们开会。'), ['明天下午 3:15', '我们开会。']);
  assert.deepEqual(texts('老陈 00:30\n先算账。\n\n小李 00:10\n再选址。').length, 4);
  // 日期行、关键词不在文首就不跳；关键词后面跟的是句子也不跳
  assert.deepEqual(texts('先算账。\n2024年12月20日 下午 3:02|12分钟 30秒\n关键词:\n开店、选址').length, 4);
  assert.deepEqual(texts('关键词:\n今天我们聊开店选址这件事。\n先算账。'), ['今天我们聊开店选址这件事。', '先算账。']);
  assert.deepEqual(parseTranscript('先算账。\n再选址。').notes, []);
});

// ───────── 无标点的长段落 ─────────

const PASTE =
  '大家好我是老陈今天想跟大家聊一聊开店选址这个事情很多人觉得人流量大就一定赚钱其实不是这样的我们去年在杭州开了13家店其中有5家是亏钱的亏钱的原因不是人流不够而是房租占比超过了25%所以所以我给大家的建议是房租占比一定不要超过15%第二点是看你的客单价客单价低于30块的话你一天至少要卖500单才能回本';

test('无标点整段文字：不给文本可确认的删除建议，引用只截命中处，不硬拆几十张卡', () => {
  const report = checkTranscript(PASTE);
  assert.equal(report.input.cueCount, 1);
  assert.ok(report.notes.some((n) => /没有标点也没有分行.*只能当线索.*导出带时间码的 SRT/u.test(n)));

  const tier1 = report.findings.filter((f) => f.tier === 1);
  assert.ok(tier1.length >= 3);
  assert.ok(tier1.every((f) => f.confidence === '[需回听]'), '无标点时删除建议一律回听');
  // 「…是亏钱的｜亏钱的原因…」多半是两句话首尾相接
  const echo = tier1.find((f) => f.details.removedCandidate === '亏钱的');
  assert.equal(echo.kind, 'repeat_candidate');
  assert.match(echo.suggestion, /两个都保留/u);
  assert.equal(tier1.find((f) => f.details.removedCandidate === '客单价').kind, 'repeat_candidate');
  const stutter = tier1.find((f) => f.details.kept === '所以');
  assert.equal(stutter.kind, 'failed_retake');
  assert.match(stutter.reason, /没有标点/u);

  for (const f of report.findings) assert.ok(Array.from(f.quote).length <= 110, `引用过长：${f.kind} ${f.quote}`);
  assert.match(echo.quote, /^….{10,20}亏钱的亏钱的.{10,20}…$/u);
  assert.ok(PASTE.includes(echo.quote.replace(/…/gu, '')), '引用是原文的一段，没有改字');

  const [wide] = only(report.findings, 'line_overlong');
  assert.deepEqual(wide.details.cards, []);
  assert.equal(wide.details.needsSentenceBreak, true);
  assert.match(wide.suggestion, /先按意思断成短句/u);
  assert.doesNotMatch(wide.suggestion, /①/u);

  // 有标点但一句拆出来要二十多张卡的，同样先请人断句
  const endless = Array.from({ length: 30 }, () => '先把账算清楚').join('，');
  const [long] = only(checkTranscript(endless).findings, 'line_overlong');
  assert.deepEqual(long.details.cards, []);
  assert.match(long.suggestion, /太长.*先按意思断成几句/u);
  assert.equal(splitCaptionUnits(endless).join(''), endless, '拆卡函数本身不受影响');

  // 输出体量跟着发现数走，不再按「发现数 × 全文」膨胀
  const big = checkTranscript(PASTE.repeat(12));
  assert.ok(JSON.stringify(big).length < 40_000);
  assert.ok(renderMarkdown(big).length < 20_000);
});

test('有标点时原有判断不变：句内连说仍是文本可确认，跨句的「亏钱的，亏钱的原因」不报', () => {
  const findings = retakesOf('所以所以我给大家的建议是房租占比一定不要超过15%。其中有5家是亏钱的，亏钱的原因不是人流不够。');
  assert.deepEqual(findings.map((f) => [f.kind, f.confidence, f.details.kept]), [['failed_retake', TAG_TEXT, '所以']]);
  // 短字幕（剪映式）不算无标点长段落，拆卡照常给
  const [wide] = only(checkTranscript('我们在全国跑了五十家门店的数据之后发现毛利被房租吃掉了').findings, 'line_overlong');
  assert.ok(wide.details.cards.length >= 2);
  assert.equal(wide.details.needsSentenceBreak, undefined);
});

test('长句的引用只截命中处，且不把数字截成半个', () => {
  const text = '第三个原因是更新频率。我自己测试过,一周发3篇和一周发7篇,流量差了大概2.5倍。所以如果你想快速起号,前30天一定要日更,前30天一定要日更。';
  const [finding] = detectRetakes(srt([0, 9000, text])).filter((f) => f.tier === 1);
  assert.equal(finding.quote, '…2.5倍。所以如果你想快速起号,前30天一定要日更,前30天一定要日更。');
  assert.match(finding.suggestion, /^删前保后：删去「前30天一定要日更,」，保留「…2\.5倍。所以如果你想快速起号,前30天一定要日更。」/u);
  assert.ok(finding.details.keptText.startsWith('第三个原因是更新频率。'), '给程序用的 keptText 仍是完整原句');
  // 60 字以内的句子照旧整句引用
  const short = '呃今天聊一个开店的坑，呃今天聊一个开店最容易亏钱的坑。';
  assert.equal(detectRetakes(short).find((f) => f.kind === 'failed_retake').quote, short);
});

test('逐词 JSON 整段没有标点：按词间停顿分成短句再查，结论一律回听', () => {
  const phrase = ['今天', '想', '跟', '大家', '聊', '一', '聊', '开店', '选址', '很多', '人', '觉得', '人流量', '大', '就', '一定', '赚钱', '其实', '不是', '的'];
  const sequence = [...phrase.slice(0, 12), ...phrase, ...phrase.slice(0, 9), ...phrase];
  let t = 0;
  const words = sequence.map((word, i) => {
    // 每到「今天」前停 0.4 秒，其余词之间 30 毫秒
    t += i && word === '今天' ? 400 : 30;
    const startMs = t;
    t += 220;
    return { word, start: startMs / 1000, end: t / 1000 };
  });
  const raw = JSON.stringify({ words });
  assert.equal(parseTranscript(raw).cues.length, 1);

  const report = checkTranscript(raw);
  assert.ok(report.input.cueCount >= 4);
  assert.ok(report.notes.some((n) => /完全没有标点.*按词间的小停顿分成短句.*回听确认/u.test(n)));
  const { cues } = parseTranscript(raw, { splitWordRuns: true });
  assert.equal(cues.map((c) => c.text).join(''), sequence.join(''), '只分组，不丢字不改字');
  for (const cue of cues) {
    assert.ok(measureLineUnits(cue.text) <= 2400, cue.text);
    assert.equal(cue.autoSplit, true);
    assert.deepEqual([cue.startMs, cue.endMs], [cue.words[0].startMs, cue.words.at(-1).endMs]);
  }
  assert.ok(cues.filter((c) => c.text.startsWith('今天')).length >= 4, '0.4 秒的停顿处都断开了');
  // 分组本身不制造停顿；重说能查到了，但边界是估的，只给回听
  assert.deepEqual(only(report.findings, 'pause_candidate'), []);
  const tier1 = report.findings.filter((f) => f.tier === 1);
  assert.ok(tier1.length >= 1);
  assert.ok(tier1.every((f) => f.confidence === '[需回听]'));

  // 有标点的逐词结果不拆
  const punctuated = { words: [...phrase, '。', ...phrase, '。'].map((word, i) => ({ word, start: i * 0.25, end: i * 0.25 + 0.2 })) };
  assert.equal(checkTranscript(JSON.stringify(punctuated)).input.cueCount, 2);
});

// ───────── 片尾：长空白后的孤立短句、扩充词表、合并重复 ─────────

const BODY = [[0, 2000, '先看这一段数据'], [2200, 4200, '房租占比不要超过百分之十五'], [4400, 6400, '超过了就要重新谈']];
const tailOf = (...last) => detectTailCandidates(srt(...BODY, ...last));

test('片尾常见的识别幻觉串都能提示回听', () => {
  for (const ghost of ['请订阅我的频道', '字幕by索兰娅', '优优独播剧场——YoYo Television Series Exclusive', '明镜与点点栏目', '(字幕:J Chong)', 'MING PAO CANADA MING PAO TORONTO', '谢谢大家', '感谢收听']) {
    // 紧跟正文、没有长空白时也要认得出
    const [f] = tailOf([6600, 8200, ghost]);
    assert.ok(f, ghost);
    assert.equal(f.kind, 'tail_hallucination_candidate', ghost);
    assert.equal(f.confidence, '[需回听]');
    assert.equal(f.suggestion, TAIL_ADVICE);
    assert.equal(f.details.closer, false, ghost);
    assert.deepEqual(f.cueIndexes, [4]);
  }
  // 正文里顺口一句「谢谢大家的支持」不算
  assert.deepEqual(tailOf([6600, 8200, '谢谢大家的支持才有今天']), []);
});

test('长空白后的孤立短句：不管说的是什么都请人回听；没有长空白就不报', () => {
  const [lonely] = tailOf([12_400, 14_000, '李宗盛']);
  assert.equal(lonely.kind, 'tail_hallucination_candidate');
  assert.equal(lonely.confidence, '[需回听]');
  assert.equal(lonely.suggestion, TAIL_ADVICE);
  assert.deepEqual(lonely.details, { match: 'isolated', closer: false, isolated: true, gapMs: 6000 });
  assert.match(lonely.reason, /前面空了 6 秒.*长空白后的孤立短句/u);

  assert.deepEqual(tailOf([6600, 8200, '李宗盛']), [], '紧跟正文的短句不报');
  assert.deepEqual(tailOf([11_300, 13_000, '李宗盛']), [], '空白不到 5 秒不报');
  assert.deepEqual(tailOf([12_400, 16_000, '所以开店之前一定要先把账算清楚再说']), [], '超过 12 个字的不是短句');
  // 空白在倒数第二条之前：最后两条短句都提示
  assert.deepEqual(tailOf([12_400, 13_400, '嗯好'], [13_600, 14_600, '就这样']).map((f) => f.cueIndexes), [[4], [5]]);
  // 没有时间码时没有「长空白」这回事
  assert.deepEqual(detectTailCandidates('先看这一段数据。\n超过了就要重新谈。\n李宗盛'), []);
});

test('真正的收尾语不说成假字幕：closer=true，建议保留并回听', () => {
  for (const closing of ['今天就到这里', '我们下期见', '下期再见', '今天就到这里，我们下期见']) {
    const [f] = tailOf([12_400, 14_000, closing]);
    assert.equal(f.details.closer, true, closing);
    assert.equal(f.confidence, '[需回听]');
    assert.equal(f.suggestion, TAIL_KEEP_ADVICE);
    assert.match(f.suggestion, /^建议保留/u);
    assert.match(f.reason, /本人的收尾语，多半不是假字幕/u);
    // 紧跟正文说出来的收尾语根本不用提
    assert.deepEqual(tailOf([6600, 8200, closing]), [], closing);
  }
  // 收尾语是要留在片子里的，竖屏量宽照常做；疑似假字幕的那条才跳过
  const lineKinds = (last) => checkTranscript(srt(...BODY, [12_400, 16_000, last])).findings.filter((f) => /^line_/.test(f.kind) && f.cueIndexes[0] === 4);
  assert.equal(lineKinds('今天就到这里，我们下期见').length, 1);
  assert.equal(lineKinds('谢谢大家观看，今天就到这里，我们下期见')[0].kind, 'line_overlong');
  assert.deepEqual(lineKinds('谢谢观看，字幕由自动识别提供'), []);
});

test('连续重复的片尾假字幕合并成一条', () => {
  const report = checkTranscript(srt(...BODY, [12_400, 14_000, '谢谢观看'], [15_000, 16_000, '谢谢观看'], [17_000, 18_000, '谢谢观看']));
  const tails = report.findings.filter((f) => /^tail_/.test(f.kind));
  assert.equal(tails.length, 1);
  assert.equal(tails[0].kind, 'tail_hallucination_candidate');
  assert.deepEqual(tails[0].cueIndexes, [4, 5, 6]);
  assert.deepEqual([tails[0].startMs, tails[0].endMs], [12_400, 18_000]);
  assert.equal(tails[0].details.repeats, 3);
  assert.equal(tails[0].quote, '谢谢观看（连着出现 3 条）');
  assert.match(tails[0].reason, /连着出现了 3 条/u);
  assert.doesNotMatch(tails[0].reason, /前一句正文保留/u);
  assert.deepEqual(report.findings.filter((f) => f.tier === 1), []);
  // 没有时间码的文字稿同样合并
  const plain = detectTailCandidates('先看这一段数据。\n谢谢观看。\n谢谢观看。\n谢谢观看。');
  assert.deepEqual(plain.map((f) => [f.kind, f.cueIndexes]), [['tail_hallucination_candidate', [2, 3, 4]]]);
});

// ───────── 繁体稿、多人对话 ─────────

test('繁体字幕和简体字幕查出的问题一致，引用仍用原字', () => {
  const rows = (lines) => srt(...lines.map((text, i) => [i * 3200, i * 3200 + 2800, text]), [30_000, 31_500, lines.tail]);
  const trad = ['今天跟大家聊一個開店的坑', '呃今天跟大家聊一個開店最容易虧錢的坑', '我們去年開了五十家店，不對，是五百家店', '千萬不要沒算賬就簽約，說錯了，重來', '千萬不要沒算賬就簽合同', '這個這個復夠率其實沒有上限'];
  const simp = ['今天跟大家聊一个开店的坑', '呃今天跟大家聊一个开店最容易亏钱的坑', '我们去年开了五十家店，不对，是五百家店', '千万不要没算账就签约，说错了，重来', '千万不要没算账就签合同', '这个这个复够率其实没有上限'];
  trad.tail = '請不吝點贊訂閱轉發打賞支持明鏡與點點欄目';
  simp.tail = '请不吝点赞订阅转发打赏支持明镜与点点栏目';
  const [a, b] = [checkTranscript(rows(trad)), checkTranscript(rows(simp))];
  const shape = (r) => [...r.findings, ...r.protected].map((f) => [f.tier, f.kind, f.confidence, f.cueIndexes]);
  assert.deepEqual(shape(a), shape(b));
  assert.ok(a.findings.length >= 10);
  for (const kind of ['failed_retake', 'number_check', 'negation_neighborhood', 'homophone_suspect', 'tail_hallucination_candidate']) {
    assert.ok(only(a.findings, kind).length >= 1, kind);
  }
  assert.ok(a.notes.some((n) => /繁体字.*原字/u.test(n)));
  assert.ok(b.notes.every((n) => !/繁体/u.test(n)));
  // 报告里出现的是稿子里的原字，不替用户转成简体
  const stutter = a.findings.find((f) => f.details?.kept === '這個');
  assert.equal(stutter.suggestion, '「這個這個」只留一遍「這個」');
  assert.equal(only(a.findings, 'homophone_suspect')[0].details.heard, '復夠率');
  assert.deepEqual(only(a.findings, 'number_check')[0].details.numbers, ['五十家', '五百家']);
  assert.match(only(a.findings, 'failed_retake')[0].suggestion, /保留「今天跟大家聊一個開店最容易虧錢的坑」/u);
  assert.doesNotMatch(renderMarkdown(a), /这个这个|复够率|亏钱/u);
  assertCards('這個model的context window有兩百萬個token', ['兩百萬個']);
});

test('多人对话：换了人说话的重复是接话或追问，不进第 ① 档', () => {
  const vtt = [
    'WEBVTT',
    '',
    '00:00:00.000 --> 00:00:02.500',
    '<v 主持人>你是哪一年开始创业的？',
    '',
    '00:00:02.500 --> 00:00:04.800',
    '<v 嘉宾>我是2015年开始创业的。',
    '',
    '00:00:04.800 --> 00:00:06.500',
    '<v 主持人>2015年？',
    '',
    '00:00:10.500 --> 00:00:13.000',
    '<v 嘉宾>难，非常难，没有钱也没有人。',
    '',
    '00:00:13.000 --> 00:00:15.500',
    '<v 主持人>没有钱也没有人，那你怎么撑下来的？',
    '',
    '00:00:15.500 --> 00:00:18.000',
    '<v 嘉宾>就是硬撑，呃，就是硬撑了三年。',
  ].join('\n');
  const report = checkTranscript(vtt);
  assert.deepEqual(parseTranscript(vtt).cues.map((c) => c.speaker), ['主持人', '嘉宾', '主持人', '嘉宾', '主持人', '嘉宾']);
  const echoes = only(report.protected, 'dialogue_echo_protected');
  assert.deepEqual(echoes.map((f) => f.cueIndexes), [[2, 3], [4, 5]]);
  assert.equal(echoes[0].label, '对话呼应');
  assert.equal(echoes[0].tier, 0);
  assert.match(echoes[0].reason, /不同的人说的（嘉宾、主持人）/u);
  // 同一个人自己重说的照常抓
  assert.deepEqual(report.findings.filter((f) => f.tier === 1).map((f) => [f.kind, f.cueIndexes]), [['failed_retake', [6]]]);
  assert.ok(report.notes.some((n) => /2 个说话人（主持人、嘉宾）.*对话呼应/u.test(n)));
  assert.match(renderMarkdown(report), /对话呼应/u);

  // 不带说话人标记时，原有判断不变
  const plain = checkTranscript(vtt.replace(/<v [^>]+>/gu, ''));
  assert.deepEqual(only(plain.protected, 'dialogue_echo_protected'), []);
  assert.ok(plain.findings.filter((f) => f.tier === 1).length >= 2);

  // 行首的「说话人1：」「主持人：」也认
  assert.deepEqual(parseTranscript('主持人：你是哪一年开始创业的？\n嘉宾：我是2015年开始创业的。\n注意：先算账。').cues.map((c) => c.speaker), ['主持人', '嘉宾', undefined]);
});

// ───────── 报告与输出：一眼结论、编号、紧凑 JSON、执行清单 ─────────

const EXAMPLE_SRT = /```text\n([\s\S]*?)```/.exec(readFileSync(EXAMPLE, 'utf8'))[1];
const cli = (args, input) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', ...(input === undefined ? {} : { input }) });
/** 一份十几分钟的长稿：数字、否定、超长行、长短停顿都很多，第 ① 档只有两处。 */
const LONG_SRT = (() => {
  const rows = [];
  let at = 0;
  // 六种句子轮着来，相近的句子隔得够远，不会被当成重说
  const lines = ['开场先把今天要讲的事情交代一下', '', '千万不要在没算清成本之前就盲目扩店', '然后回头再把后台的数据核对一遍', '房租和人工是两块最大的固定支出', '最后留一点时间回答大家的问题'];
  for (let i = 0; i < 240; i += 1) {
    let text = lines[i % 6] || `这个月一共卖了${(i + 3) * 10}单`;
    if (i === 20) text = '今天聊个很多老板踩过的坑，呃今天我们聊一个开店最容易亏钱的坑。';
    if (i === 130) text = '所以所以这一步不能省';
    rows.push([at, at + 2400, text]);
    at += 2400 + (i % 5 === 0 ? 2100 : i % 7 === 0 ? 1000 : 0);
  }
  rows.push([at + 300, at + 2000, '最后看房租']);
  return srt(...rows);
})();

test('一眼结论：checkTranscript 多一个 summary，数字和三档清单对得上', () => {
  const report = checkTranscript(EXAMPLE_SRT);
  // 原有的顶层字段一个不少
  for (const key of ['tool', 'version', 'readOnly', 'settings', 'input', 'notes', 'findings', 'protected', 'priorityWindow']) assert.ok(key in report, key);
  const { summary } = report;
  assert.equal(summary.headline, '必改 1 处｜停顿 2 处共 5.2 秒，都收紧到 0.3 秒最多约省 4.6 秒｜数字待核 1 个｜竖屏超长 3 行｜片尾疑似假字幕：有 1 处');
  assert.deepEqual(
    { mustFix: summary.mustFix, needListen: summary.needListen, tierCounts: summary.tierCounts, pauses: summary.pauses, numbersToCheck: summary.numbersToCheck, overlongLines: summary.overlongLines, tailSuspects: summary.tailSuspects },
    { mustFix: 1, needListen: 0, tierCounts: { 1: 1, 2: 2, 3: 8 }, pauses: { count: 2, totalMs: 5200, tightenToMs: 300, savableMs: 4600 }, numbersToCheck: 1, overlongLines: 3, tailSuspects: 1 },
  );
  assert.deepEqual(summary.firstFixes.map((f) => f.id), ['①-1']);

  const long = checkTranscript(LONG_SRT);
  const gaps = long.findings.filter((f) => f.kind === 'long_pause' || f.kind === 'pause_candidate');
  assert.equal(long.summary.pauses.count, gaps.length);
  assert.equal(long.summary.pauses.totalMs, gaps.reduce((sum, f) => sum + f.details.gapMs, 0));
  assert.equal(long.summary.pauses.savableMs, long.summary.pauses.totalMs - 300 * gaps.length);
  assert.equal(long.summary.mustFix + long.summary.needListen, long.findings.filter((f) => f.tier === 1).length);
  assert.equal(long.summary.numbersToCheck, only(long.findings, 'number_check').reduce((n, f) => n + f.details.numbers.length, 0));
  assert.match(long.summary.headline, /^必改 2 处｜停顿 \d+ 处共 [\d.]+ 秒，都收紧到 0\.3 秒最多约省 [\d.]+ 秒｜数字待核 \d+ 个｜竖屏超长 \d+ 行｜片尾疑似假字幕：无$/u);

  // 疑似的重说单独数；没有时间码就不报秒数；本人的收尾语不算假字幕
  assert.match(checkTranscript(bare('主要是靠线上渠道', '主要得益于线上渠道的爆发')).summary.headline, /^必改 0 处（另 1 处疑似，需回听）｜/u);
  const plain = checkTranscript('大家好。我们有 500 家门店。\n\n不要盲目扩店。');
  assert.match(plain.summary.headline, /｜停顿：没有时间码，看不出来｜数字待核 1 个｜/u);
  assert.doesNotMatch(plain.summary.headline, /秒/u);
  assert.equal(checkTranscript(srt(...BODY, [12_400, 14_000, '今天就到这里'])).summary.tailSuspects, 0);
  assert.match(checkTranscript(srt(...BODY, [12_400, 14_000, '今天就到这里'])).summary.headline, /片尾疑似假字幕：无$/u);
});

test('每条发现有稳定的短编号，付费版读的字段原样都在', () => {
  for (const input of [EXAMPLE_SRT, LONG_SRT, PASTE, '大家好。我们有 500 家门店，呃我们有 500 家直营门店。\n\n不要盲目扩店，不要盲目扩店。真的，真的。']) {
    const report = checkTranscript(input);
    const ids = report.findings.map((f) => f.id);
    assert.equal(new Set(ids).size, ids.length, '编号不重复');
    assert.deepEqual(ids, checkTranscript(input).findings.map((f) => f.id), '同一份输入编号不变');
    for (const tier of [1, 2, 3]) {
      const mark = '①②③'[tier - 1];
      const inTier = report.findings.filter((f) => f.tier === tier);
      assert.ok(inTier.every((f) => f.id.startsWith(`${mark}-`)));
      // 表格里逐条列出的从 1 连着排，汇总提示类排在后面
      const major = inTier.filter((f) => !f.minor).map((f) => Number(f.id.slice(2)));
      assert.deepEqual(major, major.map((_, i) => i + 1));
      assert.ok(inTier.filter((f) => f.minor).every((f) => Number(f.id.slice(2)) > major.length));
    }
    for (const f of report.findings) {
      for (const key of ['tier', 'kind', 'label', 'confidence', 'cueIndexes', 'startMs', 'endMs', 'locator', 'quote', 'suggestion', 'reason', 'weight']) assert.ok(key in f, `${f.kind} 缺 ${key}`);
      assert.doesNotMatch(f.reason, /^\s*\[/u, '原因以事实开头，标记只放在 confidence 里');
    }
    assert.ok(report.protected.every((f) => f.id === undefined && f.tier === 0));
  }
  // 优先片段里每条的形状不变
  const win = checkTranscript(EXAMPLE_SRT).priorityWindow;
  assert.deepEqual(Object.keys(win), ['basis', 'startMs', 'endMs', 'score', 'findings']);
  assert.deepEqual(Object.keys(win.findings[0]), ['kind', 'label', 'locator', 'weight', 'cueIndexes']);
  assert.deepEqual(Object.keys(checkTranscript('先算账。\n再选址。').priorityWindow), ['basis', 'startMs', 'endMs', 'from', 'to', 'score', 'findings']);
});

test('--json：紧凑、结论在前；发现太多时只列最要紧的并写明还有多少，绝不悄悄丢', () => {
  const dir = mkdtempSync(join(tmpdir(), 'koubo-'));
  try {
    const file = join(dir, 'long.srt');
    writeFileSync(file, LONG_SRT);
    const full = checkTranscript(LONG_SRT);
    assert.ok(full.findings.length > 200, '库函数默认返回全部发现');

    const run = cli([file, '--json']);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim().split('\n').length, 1, '不缩进，一行');
    const out = JSON.parse(run.stdout);
    assert.deepEqual(Object.keys(out), ['summary', 'priorityWindow', 'truncated', 'findings', 'protected', 'tool', 'version', 'readOnly', 'settings', 'input', 'notes']);
    assert.deepEqual(out.summary, JSON.parse(JSON.stringify(full.summary)), '结论按全部发现算，不受截断影响');
    assert.equal(out.findings.length, 60);
    assert.equal(out.truncated.total, full.findings.length);
    assert.equal(out.truncated.shown, 60);
    assert.equal(out.truncated.omitted.reduce((n, g) => n + g.count, 0), full.findings.length - 60, '没列出的每一条都记了数');
    assert.ok(out.truncated.omitted.every((g) => g.label && g.where && [1, 2, 3].includes(g.tier)));
    assert.match(out.truncated.hint, new RegExp(`一共 ${full.findings.length} 条发现.*还有 ${full.findings.length - 60} 条没展开.*--offset 60.*--tier.*--max-findings all`, 'u'));
    // 第 ① 档全部保留，第 ② ③ 档都有；列出来的每条和库函数给的一模一样
    const byId = new Map(full.findings.map((f) => [f.id, JSON.parse(JSON.stringify(f))]));
    assert.deepEqual(out.findings.filter((f) => f.tier === 1).map((f) => f.id), full.findings.filter((f) => f.tier === 1).map((f) => f.id));
    assert.ok(out.findings.some((f) => f.tier === 2) && out.findings.some((f) => f.tier === 3));
    for (const f of out.findings) assert.deepEqual(f, byId.get(f.id));
    assert.ok(out.findings.every((f) => !f.minor), '汇总提示类最后才列');
    assert.ok(run.stdout.length < 40_000, `体量 ${run.stdout.length}`);
    assert.ok(run.stdout.length * 4 < JSON.stringify(full, null, 2).length, '比原来带缩进的全量输出小得多');

    // 翻页：几页拼起来正好是全部，不重不漏
    const seen = [];
    for (let offset = 0; offset < full.findings.length; offset += 100) {
      const page = JSON.parse(cli([file, '--json', '--max-findings', '100', '--offset', String(offset)]).stdout);
      seen.push(...page.findings.map((f) => f.id));
      assert.equal(page.truncated.offset, offset);
    }
    assert.deepEqual([...seen].sort(), full.findings.map((f) => f.id).sort());
    // 全部列出时没有 truncated，发现与库函数一致
    const all = JSON.parse(cli([file, '--json', '--max-findings=all']).stdout);
    assert.equal(all.truncated, undefined);
    assert.deepEqual(all.findings, JSON.parse(JSON.stringify(full.findings)));
    // 只看一档
    const tier2 = JSON.parse(cli([file, '--json', '--tier', '2', '--max-findings', '10']).stdout);
    assert.deepEqual(tier2.filter, { tier: 2 });
    assert.ok(tier2.findings.length === 10 && tier2.findings.every((f) => f.tier === 2));
    assert.equal(tier2.truncated.total, full.summary.tierCounts[2]);
    assert.doesNotMatch(tier2.truncated.hint, /--tier/u);
    const tier1 = JSON.parse(cli([file, '--json', '--tier', '1']).stdout);
    assert.equal(tier1.truncated, undefined);
    assert.deepEqual(tier1.findings.map((f) => f.kind), ['failed_retake', 'failed_retake']);

    // Markdown 同样受这几个参数控制，并且明说还有多少没展开
    const md = cli([file]).stdout;
    assert.match(md, new RegExp(`> 三档一共 ${full.findings.length} 条发现，下面列了最要紧的 60 条；没展开的 ${full.findings.length - 60} 条`, 'u'));
    assert.match(md, /### 没展开的发现\n\n- 第 [②③] 档 · /u);
    assert.match(md, /接着看加 `--offset 60`/u);
    assert.ok(md.length < 12_000, `体量 ${md.length}`);
    assert.doesNotMatch(cli([file, '--max-findings', 'all']).stdout, /没展开/u);

    for (const args of [['--tier', '4'], ['--tier'], ['--max-findings', '0'], ['--max-findings', 'x'], ['--offset', '-1'], ['--offset', '1.5']]) {
      const bad = cli([file, ...args]);
      assert.equal(bad.status, 2, args.join(' '));
      assert.match(bad.stderr, /用法/u);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 库函数版的序列化：不给参数就是全部；「不建议剪」的只留位置、原句和原因
  const report = checkTranscript('很重要，很重要。不是因为方案贵，不是因为落地难，而是因为门店根本没人跟进。');
  const lean = JSON.parse(serializeReport(report));
  assert.equal(lean.findings.length, report.findings.length);
  assert.ok(lean.protected.length >= 2);
  for (const f of lean.protected) assert.deepEqual(Object.keys(f), ['kind', 'label', 'cueIndexes', 'locator', 'quote', 'reason']);
  // 很长的超长行：拆卡结果里已有整句，引用不再全文抄一遍
  const wide = '第一个原因是你的封面不行。我看了很多人的账号,封面要么字太小,要么颜色太杂,用户刷到的时候根本不知道你在讲什么。';
  const wideReport = checkTranscript(srt([0, 9000, wide]));
  const [inLib] = only(wideReport.findings, 'line_overlong');
  const [inCli] = only(JSON.parse(serializeReport(wideReport)).findings, 'line_overlong');
  assert.equal(inLib.quote, wide, '库函数里仍是整句');
  assert.equal(inCli.details.cards.join(''), wide);
  assert.match(inCli.quote, /^第一个原因是你的封面不行。.{0,12}…（这一行共 \d+ 个字，整句见拆卡结果）$/u);
});

test('Markdown 报告：结论在范围行下面，标记不重复，模板化的发现并成一行', () => {
  const md = renderMarkdown(checkTranscript(EXAMPLE_SRT));
  const lines = md.split('\n');
  assert.match(lines[2], /^\*\*本次体检范围\*\*/u);
  assert.equal(lines[4], '**一眼结论**：必改 1 处｜停顿 2 处共 5.2 秒，都收紧到 0.3 秒最多约省 4.6 秒｜数字待核 1 个｜竖屏超长 3 行｜片尾疑似假字幕：有 1 处。');
  assert.match(md, /\| 编号 \| 位置 \| 原句或现象 \| 建议怎么改 \| 原因 \|/u);
  assert.match(md, /\| ①-1 \| 00:00:00,400 – 00:00:04,200（第 1 条） \|/u);
  assert.match(md, /\| ②-1 \| .*纯空白可收紧至 0\.3s 左右 \| \[需看画面\/回听\] 长停顿：/u);
  assert.match(md, /若为真实收尾致辞则保留 \| \[需回听\] 片尾疑似假字幕：/u);
  // 每一行里把握标记只出现一次
  for (const row of lines.filter((l) => /^\| [①②③]-/u.test(l))) assert.equal(row.match(/\[(?:文本可确认|需回听|需看画面\/回听|需看画面)\]/gu).length, 1, row);
  // 全片不足 30 秒：不再把全表列一遍
  assert.match(md, /\*\*先听哪一段\*\*：全片只有 20\.4 秒（00:00:00,400 – 00:00:20,800），不用另挑片段/u);
  assert.doesNotMatch(md, /这一段集中了/u);
  assert.doesNotMatch(md, /最该先改/u, '短报告里第 ① 档就在眼前，不用再提一遍');

  // 十处数字核对并成一行：每处有编号、位置和数字，模板原因只写一次
  const numbers = srt(...Array.from({ length: 10 }, (_, i) => [i * 4000, i * 4000 + 3800, `第${i + 1}家店上个月卖了${(i + 2) * 100}单`]));
  const report = checkTranscript(numbers);
  const out = renderMarkdown(report);
  assert.equal(only(report.findings, 'number_check').length, 10);
  assert.equal(out.match(/整十整百、百分比、金额和日期最容易少听一位/gu).length, 1);
  const [row] = out.split('\n').filter((l) => l.includes('数字核对：'));
  assert.match(row, /^\| ③-\d+ 等 10 处 \| 逐处见右 \| /u);
  for (const f of only(report.findings, 'number_check')) assert.ok(row.includes(`${f.id} 第 ${f.cueIndexes[0]} 条（`) && row.includes(`「${f.details.numbers[0]}」`), f.id);
  assert.ok(out.length * 2 < 10 * 400 + out.length, '比逐条列省地方');
  // 只有一两处时照常逐行列
  assert.match(renderMarkdown(checkTranscript(numbers.split('\n\n').slice(0, 2).join('\n\n'))), /\| ③-\d+ \| 00:00:00,000 – 00:00:03,800（第 1 条） \| 「200单」/u);

  // 超过 30 秒：按编号说这一段集中了什么，不再逐条抄位置
  const long = renderMarkdown(checkTranscript(LONG_SRT), { maxFindings: 60 });
  assert.match(long, /\*\*这一段集中了\*\*：(?:[^；。]+ [①②③]-\d+(?:、[①②③]-\d+)*；?)+。/u);
  // 老的调用方式（不带 summary 和编号的报告对象）照样能出报告
  const { summary, ...legacy } = checkTranscript(EXAMPLE_SRT);
  legacy.findings = legacy.findings.map(({ id, ...f }) => f);
  assert.equal(renderMarkdown(legacy), md);
});

test('执行清单：只收第 ① 档里文本可确认的，用原句、不带条号；没有就不出这一段', () => {
  const md = renderMarkdown(checkTranscript(srt([0, 4000, '今天聊个很多老板踩过的坑，呃今天我们聊一个开店最容易亏钱的坑。'], [4200, 7000, '主要是靠线上渠道'], [7000, 10_000, '主要得益于线上渠道的爆发'], [10_200, 13_000, '所以所以这一步不能省'], [13_200, 15_000, '呃、嗯，先算账'])));
  const section = md.slice(md.indexOf('### 可直接交给剪辑助手的执行清单'));
  assert.ok(md.trimEnd().endsWith(section.trimEnd()), '放在报告最后');
  assert.match(section, /只收了第 ① 档里看文字就能确定的 2 处.*执行前先看 20–60 秒样片/u);
  const items = section.split('\n').filter((l) => /^\d+\. /u.test(l));
  assert.deepEqual(items, [
    '1. 00:00:00,000 – 00:00:04,000：删去「今天聊个很多老板踩过的坑，呃」，保留「今天我们聊一个开店最容易亏钱的坑。」',
    '2. 00:00:10,200 – 00:00:13,000：在「所以所以这一步不能省」这句里，删去重复的「所以」，保留一遍「所以」',
  ]);
  assert.doesNotMatch(section, /第 \d+ 条|[①②③]-\d|需回听\]|线上渠道/u, '不带内部编号，需回听的不收');
  // 文字稿没有时间码，就只写原句
  const plain = renderMarkdown(checkTranscript('呃今天聊一个开店的坑，呃今天聊一个开店最容易亏钱的坑。'));
  assert.match(plain, /\n1\. 删去「[^」]+」，保留「[^」]+」\n/u);
  // 第 ① 档全是需回听、或者根本没有第 ① 档：不出这一段
  assert.doesNotMatch(renderMarkdown(checkTranscript(bare('主要是靠线上渠道', '主要得益于线上渠道的爆发'))), /执行清单/u);
  assert.doesNotMatch(renderMarkdown(checkTranscript('先算账。\n再选址。')), /执行清单/u);
});

test('上限不是 12 时不再说竖屏；读不到文件时说人话；--help 写明横屏怎么调', () => {
  const text = srt([0, 4000, '我们在全国跑了五十家门店的数据之后发现毛利全被房租吃掉了'], [4200, 6000, '先把这一步的账算清楚再说好吧']);
  const wide = checkTranscript(text, { maxUnits: 14 });
  const [over] = only(wide.findings, 'line_overlong');
  const [edge] = only(wide.findings, 'line_borderline');
  assert.equal(over.label, '单行超长');
  assert.equal(edge.label, '单行临界');
  assert.match(over.reason, /^单行约 \d+ 个字宽，超过你设的单行 14 个字宽的上限/u);
  const md = renderMarkdown(wide);
  assert.doesNotMatch(`${md}${JSON.stringify(wide)}`, /竖屏|9:16|右侧按钮/u);
  assert.match(md, /### ③ 专名\/数字\/断句与末尾幻觉字幕核对（含单行超过 14 个字宽的提醒）/u);
  assert.match(wide.summary.headline, /｜单行超过 14 个字宽的 1 行｜/u);
  // 默认 12 的说法不变
  const tall = checkTranscript(text);
  assert.equal(only(tall.findings, 'line_overlong')[0].label, '竖屏超长');
  assert.match(only(tall.findings, 'line_overlong')[0].reason, /超过竖屏 12 个字的上限，容易缩字或撞上右侧按钮$/u);
  assert.match(renderMarkdown(tall), /（含 `9:16` 竖屏单行字数超长提醒）/u);

  const missing = cli([join(tmpdir(), 'koubo-not-here.srt')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^体检失败：找不到文件：.*koubo-not-here\.srt。请检查路径和文件名.*换成 - 从标准输入传入\n$/u);
  const folder = cli([tmpdir()]);
  assert.equal(folder.status, 1);
  assert.match(folder.stderr, /^体检失败：给的是一个文件夹：.*请指定里面具体的字幕或文字稿文件/u);
  for (const run of [missing, folder]) assert.doesNotMatch(run.stderr, /ENOENT|EISDIR|no such file|illegal operation/u);

  const help = cli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--max-units 12 .*横屏可以调大：16:9 常用 18–20，按你的字号调整/u);
  for (const flag of ['--json', '--pause-ms', '--tier 1|2|3', '--max-findings 60', '--offset 0']) assert.ok(help.stdout.includes(flag), flag);
});

// ───────── 拆卡断点 ─────────

test('拆卡：日期、数字和单位、满减、比例、连着的英文名不拆，引号不落单，不留一个字的孤卡', () => {
  const cases = [
    ['3月15号上线，到6月30号一共卖了十二万八千单。', ['3月15号', '6月30号', '十二万八千单']],
    ['我们用的是Claude Code和Cursor这两个AI编程工具', ['Claude Code', 'Cursor']],
    ['它的电池容量是4685毫安时比上一代大了9%', ['4685毫安时', '9%']],
    ['我们上个月做了一个测试，把满减从满30减15改成了满40减12，', ['满30减15', '满40减12']],
    ['第三，我们店上个月做了一个测试，把满减从满30减15改成了满40减12，结果订单量只掉了百分之八。', ['满30减15', '满40减12', '百分之八']],
    ['比如说你写"如何提升自己",这种选题谁都能写,你没有任何优势。', ['"如何提升自己"']],
    ['这款显示器是27英寸4K分辨率144赫兹刷新率', ['27英寸', '144赫兹']],
    ['这台电脑是16英寸的屏幕刷新率120赫兹重量只有1.6公斤', ['16英寸', '120赫兹', '1.6公斤']],
    ['价格是999美金内存32GB硬盘1TB', ['999美金', '32GB', '1TB']],
    ['投放ROI是1比3.5，也就是花一块钱赚三块五。', ['1比3.5']],
    ['我们从2019年到2024年一共开了300到500家店', ['2019年到2024年', '300到500家']],
    ['活动时间是2024年12月31号晚上8点到第二天凌晨2点', ['2024年12月31号']],
    ['我用 Final Cut Pro 和 DaVinci Resolve 剪了三年视频', ['Final Cut Pro', 'DaVinci Resolve']],
    ['大家好今天我们来评测一下iPhone 16 Pro', ['iPhone 16 Pro']],
    ['去年营收做到三个亿今年的目标是五个亿左右', ['三个亿', '五个亿']],
    ['体重从180斤减到了130斤一共用了6个月', ['180斤', '130斤', '6个月']],
    ['好,以上就是今天的全部内容,如果觉得有用的话记得点赞关注,我们下期见。', []],
    ['他说“先算账，再开店”，我说“对，就是这个意思”。', []],
  ];
  for (const [text, whole] of cases) {
    const cards = assertCards(text, whole);
    for (const card of cards) {
      assert.ok((card.match(/[\p{L}\p{N}]/gu) ?? []).length >= 2, `孤卡「${card}」：${cards.join(' | ')}`);
      assert.doesNotMatch(card, /[“「『(（]\s*$/u, `左引号落在卡尾：${cards.join(' | ')}`);
    }
    // 直引号成对：一张卡里不会只剩一个孤零零的引号贴在边上
    assert.ok(cards.every((card) => !/^"[，。,]|[^，。,"]"$/u.test(card.trim()) || (card.match(/"/g) ?? []).length % 2 === 0), cards.join(' | '));
  }
  assert.deepEqual(splitCaptionUnits('3月15号上线，到6月30号一共卖了十二万八千单。'), ['3月15号上线，到6月30号', '一共卖了十二万八千单。']);
  assert.deepEqual(splitCaptionUnits('比如说你写"如何提升自己",'), ['比如说你写', '"如何提升自己",']);
  assert.deepEqual(splitCaptionUnits('我们上个月做了一个测试，把满减从满30减15改成了满40减12，'), ['我们上个月做了一个测试，', '把满减从满30减15', '改成了满40减12，']);
  // 有句号可断时，不把上一句的结尾和下一句的开头塞进同一张卡
  const cards = assertCards('第二个原因是你的选题太泛了。比如说你写"如何提升自己",这种选题谁都能写,你没有任何优势。你要写"30岁转行做产品经理的第一年,我踩过的5个坑"。');
  for (const card of cards) assert.doesNotMatch(card, /[。！？][^。！？"”]+$/u, `跨句：${card}`);
  // 「每GB 5块钱」里的 5 跟后面的单位走
  assertCards('每个月流量是100GB超出之后按每GB 5块钱收费', ['100GB', '5块钱']);
  // 合起来比一张卡还宽的英文串照旧能拆，不会整句拆不了
  assertCards('MING PAO CANADA MING PAO TORONTO', ['CANADA', 'TORONTO']);
  assertCards('我们在2023年12月31号到2024年12月31号之间一共开了三百家', [], 8);
  // 横屏上限同样成立
  assertCards('我用 Final Cut Pro 和 DaVinci Resolve 剪了三年视频', ['Final Cut Pro', 'DaVinci Resolve'], 18);
  // 示例里的三句拆法不变
  assert.deepEqual(splitCaptionUnits('我们在全国跑了 50 家门店的数据之后发现单点毛利其实全被房租吃掉了'), ['我们在全国', '跑了 50 家门店的数据之后', '发现单点毛利', '其实全被房租吃掉了']);
  assert.deepEqual(splitCaptionUnits('所以千万不要在没算清复够率之前盲目扩店。'), ['所以千万不要', '在没算清复够率之前', '盲目扩店。']);
});

// ───────── 复核发现的四个小问题 ─────────

test('优先复查片段：有文本可确认的必改项时，窗口至少盖住一处；没有时照旧取分最高的一段', () => {
  const rows = Array.from({ length: 60 }, (_, i) => [i * 2000, i * 2000 + 1800, '先算账再选址']);
  rows[2][2] = '今天聊个很多老板踩过的坑，呃今天我们聊一个开店最容易亏钱的坑。';
  for (const i of [40, 41, 42, 43]) rows[i][2] = `去年开了 ${i}0 家门店营收 ${i}00 万`;
  rows[58][2] = '最后看房租';
  const report = checkTranscript(srt(...rows));
  const [fix] = report.findings.filter((f) => f.tier === 1);
  assert.equal(fix.confidence, TAG_TEXT);
  const win = report.priorityWindow;
  assert.ok(win.startMs <= fix.startMs && win.endMs >= fix.endMs, `窗口 ${win.startMs}–${win.endMs} 没盖住 ${fix.startMs}`);
  assert.ok(win.findings.some((f) => f.kind === 'failed_retake'));
  assert.ok(win.endMs - win.startMs >= 20_000 && win.endMs - win.startMs <= 30_000);
  assert.deepEqual(Object.keys(win), ['basis', 'startMs', 'endMs', 'score', 'findings']);
  assert.equal(win.score, win.findings.reduce((sum, f) => sum + f.weight, 0));
  // 去掉那句重说，窗口回到数字最密的一段
  rows[2][2] = '先算账再选址';
  const dense = checkTranscript(srt(...rows)).priorityWindow;
  assert.ok(dense.startMs >= 60_000 && dense.endMs >= 87_800, `${dense.startMs}–${dense.endMs}`);

  // 没有时间码时同样如此
  const lines = Array.from({ length: 60 }, (_, i) => `第${i + 1}步先把这一步的账算清楚然后再去谈下一步的事情。`);
  lines[2] = '今天聊个很多老板踩过的坑，呃今天我们聊一个开店最容易亏钱的坑。';
  for (const i of [40, 41, 42, 43]) lines[i] = `去年开了 ${i}0 家门店营收 ${i}00 万。`;
  const text = checkTranscript(lines.join('\n'));
  assert.equal(text.priorityWindow.basis, 'text');
  assert.ok(text.priorityWindow.findings.some((f) => f.kind === 'failed_retake'));

  // 第 ① 档只有需回听的疑似项时窗口不强求，但报告开头要点出最该先改的几处
  const soft = Array.from({ length: 60 }, (_, i) => [i * 2000, i * 2000 + 1800, `第${i + 1}步先把账算清楚`]);
  soft[2][2] = '主要是靠线上渠道';
  soft[3][2] = '主要得益于线上渠道的爆发';
  for (const i of [40, 41, 42, 43]) soft[i][2] = `去年开了 ${i}0 家门店营收 ${i}00 万`;
  const softReport = checkTranscript(srt(...soft));
  assert.deepEqual(softReport.findings.filter((f) => f.tier === 1).map((f) => f.confidence), ['[需回听]']);
  assert.ok(softReport.priorityWindow.startMs >= 60_000);
  const md = renderMarkdown(softReport);
  assert.match(md, /\*\*最该先改\*\*：①-1 00:00:04,000 – 00:00:07,800（第 3 条至第 4 条）「主要是靠线上渠道 \/ 主要得益于线上渠道的爆发」（需回听）。/u);
  assert.match(md, /这一段里没有第 ① 档的重说；要动刀的地方先看开头「最该先改」的几处/u);
  assert.deepEqual(softReport.summary.firstFixes.map((f) => f.id), ['①-1']);
});

test('摘录不截断英文词和数字', () => {
  const quoteOf = (text, kind = 'negation_neighborhood') => only(detectProtectedTerms(text), kind)[0];
  const neg = quoteOf('不是因为难而是因为没人用ChatCut这类工具');
  assert.deepEqual(neg.details.negations, ['不是因为难而是', '没人用ChatCut']);
  assert.doesNotMatch(neg.quote, /Cha(?!tCut)/u);
  assert.deepEqual(quoteOf('预算没有超过15000元就可以').details.negations, ['没有超过15000']);
  assert.deepEqual(quoteOf('增长不到2.5%就别投').details.negations, ['不到2.5%', '别投']);
  assert.deepEqual(quoteOf('不要买MacBook Pro这种').details.negations, ['不要买MacBook']);
  // 原有的摘法不变：否定词后面带五个字，遇到标点即止
  assert.deepEqual(quoteOf('所以千万不要在没算清复够率之前盲目扩店。').details.negations, ['千万不要在没算清复', '没算清复够率']);
  assert.deepEqual(quoteOf('沒有訂閱的朋友記得按讚').details.negations, ['沒有訂閱的朋友'], '繁体稿摘的是原字');
  // 括号里的上下文、位置里的原句开头同样不把英文词截成半个
  const number = quoteOf('我们现在主要用的工具是ChatCut和WorkBuddy这两个，500家门店都在用', 'number_check');
  assert.match(number.quote, /（我们现在主要用的工具是ChatCut和WorkBuddy…）$/u);
  const report = checkTranscript('大家好。今天聊WorkBuddy和ChatCut这两个工具有500家门店在用。');
  assert.match(only(report.findings, 'number_check')[0].locator, /「今天聊WorkBuddy…」$/u);
});

test('句中的整句重复不算片尾回声：后面还有正文就按重说报', () => {
  const again = '所以说选址是最重要的。';
  for (const input of [`${again}${again}接下来讲人效`, `第一点。\n${again}${again}接下来讲人效\n然后是第三点。\n最后一点`, srt([0, 2000, '先看这一段。'], [2200, 4200, again], [4400, 6400, again], [6600, 8600, '接下来讲人效'])]) {
    const report = checkTranscript(input);
    assert.deepEqual(report.findings.filter((f) => f.kind.startsWith('tail_')), [], input);
    assert.deepEqual(report.findings.filter((f) => f.tier === 1).map((f) => [f.kind, f.confidence]), [['failed_retake', '[需回听]']], input);
  }
  // 真在片尾的回声照旧：最后一条重复、重复之后只剩假字幕、连着重复到结尾
  const tails = (...last) => checkTranscript(srt([0, 2000, '先看这一段。'], [2200, 4200, '所以先把样片给你看。'], [9500, 11_500, '所以先把样片给你看。'], ...last)).findings.filter((f) => f.kind.startsWith('tail_') || f.tier === 1);
  assert.deepEqual(tails().map((f) => [f.kind, f.cueIndexes]), [['tail_duplicate_candidate', [3]]]);
  assert.deepEqual(tails([12_000, 13_000, '谢谢观看']).map((f) => [f.kind, f.cueIndexes]), [['tail_duplicate_candidate', [3]], ['tail_hallucination_candidate', [4]]]);
  assert.deepEqual(tails([12_000, 14_000, '所以先把样片给你看。']).map((f) => [f.kind, f.cueIndexes]), [['tail_duplicate_candidate', [3, 4]]]);
});

test('「三个亿」和「3亿」是同一个数', () => {
  const contrasts = (text) => only(detectRetakes(text), 'number_or_polarity_contrast');
  assert.deepEqual(contrasts('营收三个亿，营收3亿'), []);
  assert.deepEqual(kinds(detectRetakes('营收三个亿，营收3亿')), kinds(detectRetakes('营收三亿，营收3亿')), '和「三亿，3亿」同样对待');
  assert.deepEqual(contrasts('今年做到一个亿，今年做到1亿'), []);
  assert.deepEqual(contrasts(bare('去年营收做到了三个亿', '去年营收做到了3亿')), []);
  // 数值真不一样的照样提醒
  assert.equal(contrasts('营收三个亿，营收5亿').length, 1);
  assert.equal(contrasts('营收三个亿，营收三十个亿').length, 1);
  const numbers = (text) => only(detectProtectedTerms(text), 'number_check').flatMap((f) => f.details.numbers);
  assert.deepEqual(numbers('营收三个亿，营收3亿'), ['三个亿', '3亿']);
  assert.deepEqual(numbers('一年赚十个亿不难'), ['十个亿']);
  assert.deepEqual(numbers('前后投了3个亿进去'), ['3个亿']);
  assert.deepEqual(numbers('投了五个万进去'), ['五个万']);
  // 「个」是真量词时不受影响
  assert.deepEqual(numbers('我们见了三个亿万富翁'), []);
  assert.deepEqual(numbers('他开了两个万达广场店'), []);
  assert.deepEqual(numbers('我们开了三个店'), []);
});

// ───────── 对抗测试补的回归：重说判定 ─────────

const sureCuts = (input) => detectRetakes(input).filter((f) => f.kind === 'failed_retake' && f.confidence === TEXT_TAG);

test('序号和叹词不是卡壳：「一、一定…」「哎，哎呀…」不给删除建议', () => {
  // 成串的序号整个不报
  assert.deepEqual(retakesOf('一、一定要先算账。二、二次复购要盯紧。三、三个月复盘一次。'), []);
  assert.deepEqual(retakesOf('甲、甲方的要求要听。乙、乙方的利益也要保。'), []);
  // 单独一个数字开头：可能是卡壳，也可能是序号，最多请人回听
  for (const text of ['一，一定要先算账', '二、二次复购要盯紧', '十，十分重要的一点', '三，三十家店']) {
    assert.deepEqual(sureCuts(text), [], text);
    assert.ok(retakesOf(text).every((f) => f.confidence === AUDIO_TAG), text);
  }
  // 叹词、招呼本身就是一句话
  for (const text of ['哎，哎呀这个事情我跟你讲', '哇，哇塞这也太便宜了吧', '嗨，嗨大家好我是老陈', '喂，喂喂喂听得到吗']) {
    assert.deepEqual(retakesOf(text), [], text);
  }
  // 真卡壳照旧
  assert.deepEqual(judge('销、销售额上升了'), ['failed_retake[文本可确认]']);
});

test('中间夹着语气词的排比仍是排比：句式相同、内容不同的两句不给文本可确认的删除建议', () => {
  for (const input of [
    '做产品要用心，呃，做服务要用心。',
    '我们卖的是产品，嗯，我们卖的是服务。',
    '早上发一条，嗯，中午发一条，呃，晚上再发一条。',
    '你可以选择放弃，嗯，你可以选择坚持。',
    '对客户要真诚，那个，对员工要真诚。',
    '开店要看位置，呃开店要看人流，呃开店还要看租金。',
    '他是我们的区域经理，呃，他是我们的店长。',
    '你要知道你的客户是谁，呃，你的对手是谁。',
    // 只是碰巧同样的开头，说的是两件事
    '我们卖的是产品，呃，我们的目标是一百家直营店。',
    // 后一句更短：删前一句会丢掉「直营店」
    '我们开了五十家直营店，呃，我们开了五十家。',
    bare('做产品要用心', '呃做服务要用心'),
    '做產品要用心，呃，做服務要用心。',
  ]) {
    const found = retakesOf(input);
    assert.deepEqual(found.filter((f) => f.confidence === TEXT_TAG), [], input);
    for (const f of found) assert.doesNotMatch(f.suggestion, /^删前保后/u, input);
  }
  // 后一句真的把前一句重新说完整了，照旧是文本可确认的重说
  for (const input of [
    '今天聊个很多老板踩过的坑，呃今天我们聊一个开店最容易亏钱的坑。',
    '我们有 500 家门店，呃我们有 500 家直营门店。',
    '晚上发一条，呃，晚上再发一条。',
    '我们的目标是，呃，我们卖的是服务。',
    '用AI写脚本，呃，用AI写脚本的时候要注意。',
    // 有明确的改口标记，后一句从同一处重说
    '他是我们的店长，啊不对，他是我们的区域经理。',
    '我们做的是加盟，不对不对，我们做的是直营。',
    '周一上线，口误，周二上线。',
    '毛利率百分之三十，我说错了，是净利率百分之三十。',
  ]) {
    assert.deepEqual(judge(input), ['failed_retake[文本可确认]'], input);
  }
});

test('改口后只更正了半截、或接的是另一句话：不整句删前一句，只提示回听改口范围', () => {
  for (const input of ['我们公司在杭州，嗯不是不是，在苏州。', '他是我们的店长，啊不对，好的。', '先算账再选址，啊不对，第一步选址。', '我觉得可以，啊不对，可以做。', '我们公司总部在杭州，啊不对，总部在苏州。']) {
    assert.deepEqual(sureCuts(input), [], input);
    assert.deepEqual(kinds(retakesOf(input)), ['restart_marker'], input);
  }
});

test('「等一下」「重来」是正经台词时不当改口标记', () => {
  for (const input of ['别急，等一下，别急。', '先别买，等等，先别买。']) {
    assert.deepEqual(sureCuts(input), [], input);
    assert.ok(retakesOf(input).every((f) => f.confidence === AUDIO_TAG && !/^删前保后/u.test(f.suggestion)), input);
  }
  // 「失败了就重来」整句说了两遍：「重来」是台词，不是改口
  assert.deepEqual(kinds(detectRetakes('失败了就重来，失败了就重来，没什么大不了。')), ['emphasis_protected']);
  for (const f of detectRetakes('拍得不好就重录，拍得不好就重录一遍。')) assert.doesNotMatch(f.reason, /改口|语气词/u);
  // 真改口照旧：标记后面从同一处重说
  assert.deepEqual(judge(bare('这个功能在设置里面重来', '这个功能在设置的隐私里面')), ['failed_retake[文本可确认]']);
});

test('「说错了重来」连着说也认；「不对」前后只差一两个字的短句请人回听', () => {
  for (const input of ['第一步选品，说错了重来，第一步选址。', bare('第一步是选品', '说错了重来', '第一步是选址')]) {
    const [f, ...rest] = retakesOf(input);
    assert.equal(rest.length, 0, input);
    assert.equal(f.kind, 'failed_retake', input);
    assert.equal(f.confidence, TEXT_TAG, input);
    assert.match(f.details.removed, /^第一步是?选品.*说错了重来/u, input);
    assert.match(f.details.kept, /^第一步是?选址/u, input);
  }
  const [fix, ...more] = retakesOf('我叫老陈，不对，我叫老张，哈哈开个玩笑。');
  assert.equal(more.length, 0);
  assert.equal(fix.kind, 'repeat_candidate');
  assert.equal(fix.confidence, AUDIO_TAG);
  assert.match(fix.reason, /不对/u);
});

test('无标点的一条里，前一句的结尾接后一句的开头不当卡壳；应答词连说只请人回听', () => {
  const [edge] = retakesOf('这些钱是老板的老板的钱你别动');
  assert.equal(edge.confidence, AUDIO_TAG);
  assert.match(edge.reason, /两句话/u);
  // 前半截明显没说完的照旧
  assert.deepEqual(judge('你想要的你想要的生活是什么'), ['failed_retake[文本可确认]']);
  assert.deepEqual(judge('我们我们当时算了一笔账'), ['failed_retake[文本可确认]']);
  const [answer] = retakesOf('可以可以没问题');
  assert.equal(answer.confidence, AUDIO_TAG);
  assert.deepEqual(judge('我们可以可以做到的'), ['failed_retake[文本可确认]']);
});

test('粤语「唔」、方言「额」不是语气词：不把词从中间切开', () => {
  for (const input of ['唔好意思，唔好意思啊各位。', '额滴神啊，额滴神啊。', '我唔知，我唔知道点解会咁样。']) {
    const found = detectRetakes(input);
    assert.deepEqual(only(found, 'filler_run'), [], input);
    assert.deepEqual(found.filter((f) => f.confidence === TEXT_TAG && f.tier === 1), [], input);
    for (const f of found) assert.doesNotMatch(`${f.details?.removed ?? ''}`, /^(?:好意思|滴神啊)/u, input);
  }
  // 单独出现的「唔」「额」仍是语气词
  assert.deepEqual(only(detectRetakes('呃、额、唔，那个，先看第一页。'), 'filler_run').length, 1);
});

test('片尾回声的理由要说实话：只是上一句的结尾时不说「一字不差」', () => {
  const tail = (...lines) => only(checkTranscript(srt(...lines.map((text, i) => [i * 2200, i * 2200 + 2000, text]))).findings, 'tail_duplicate_candidate');
  const [suffix] = tail('先看这一段数据', '你们说要不要现在做', '要现在做');
  assert.match(suffix.reason, /^和前面台词的结尾一字不差/u);
  const [exact] = tail('先看这一段数据', '所以先把样片给你看', '所以先把样片给你看');
  assert.match(exact.reason, /^和前一句台词一字不差/u);
});

test('「不是不能」是双重否定，不是「是不是」式的正反问', () => {
  const negs = (text) => only(detectProtectedTerms(text), 'negation_neighborhood').flatMap((f) => f.details.negations);
  assert.deepEqual(negs('所以不是不能做活动，而是不能只做活动。'), ['不是不能做活动', '不能做活动', '不能只做活动']);
  assert.equal(negs('这个要不会算账就别开店').length, 2);
  // 正反问照旧不算否定
  for (const text of ['你说是不是这个道理', '要不要现在做', '能不能再便宜点', '好不好用试了才知道']) assert.deepEqual(negs(text), [], text);
  assertCards('所以不是不能做活动而是不能只做活动', ['不是不能', '不能只做']);
});

// ───────── 对抗测试补的回归：拆卡断点 ─────────

const CLAUSE_END_RE = /[，。！？；：,!?;]["”’」』）)]*\s*$/u;
// 甩在行尾最别扭的虚词（「现在」「得到」「目的」这类实词不算）
const DANGLING_END_RE = /(?:(?<![现存实内外潜所自])在|(?<![得达收遇做想看听找拿提感])到|(?<![一火])把|(?<![总温平缓柔附饱共])和|(?<![目真确总正]|^.{0,8}的)是|(?<!目)的|[与跟被从]|因为|所以|但是|如果|然后|而且|或者)$/u;

test('拆卡：每个分句都放得下时只在标点处断，宁可多一张卡', () => {
  assert.deepEqual(splitCaptionUnits('第一步先算账，第二步再选址，第三步才是招人，顺序不能反。'), ['第一步先算账，', '第二步再选址，', '第三步才是招人，', '顺序不能反。']);
  assert.deepEqual(splitCaptionUnits('第一，选址要看人流；第二，装修别超预算；第三，开业前三个月盯紧复购。'), ['第一，选址要看人流；', '第二，装修别超预算；', '第三，', '开业前三个月盯紧复购。']);
  for (const [text, max] of [
    ['先看房租，再看人工，最后看复购，这三样算不清就别开店。', 12],
    ['你要知道，开店不是请客吃饭，是要真金白银往里砸的。', 12],
    ['不是因为方案贵，不是因为落地难，而是因为门店根本没人跟进。', 12],
    ['所以我的建议是，先别急着扩店，把单店模型跑通了再说。', 12],
    ['这款产品原价 299，今天直播间只要 99，还送价值 59 的赠品。', 12],
    ['早上发一条，中午发一条，晚上再发一条，坚持三个月。', 10],
    ['早上发一条，中午发一条，晚上再发一条，坚持三个月。', 8],
    ['第一步先算账,第二步再选址,第三步才是招人,顺序不能反。', 12],
    ['大家好，我是老陈，今天聊聊加盟店到底能不能做，值不值得做。', 18],
  ]) {
    const cards = assertCards(text, [], max);
    assert.ok(text.split(/(?<=[，。！？；：,!?;])/u).every((clause) => measureLineUnits(clause) <= max * 100), `样例本身有超长分句：${text}`);
    for (const card of cards) assert.match(card, CLAUSE_END_RE, `断在分句中间：${cards.join(' | ')}`);
  }
});

test('拆卡：分句本身超长才在里面断，不把「到、在、把、和、的、是」和连词甩在行尾，也不把前后两句的半截拼成一张', () => {
  const cases = [
    ['这个模板在三月十五号上线，到现在一共用了一百二十多次。', 12],
    ['这个模板上线，到现在一共用了一百二十多次。', 12],
    ['如果复购率能从 18% 提到 25%，单店毛利可以多出 4 万块钱一个月。', 12],
    ['我们在全国跑了 50 家门店的数据之后发现单点毛利其实全被房租吃掉了', 12.5],
    ['这个功能是在设置里面的隐私选项下面打开的', 12],
    ['其实很多人不知道的是开一家奶茶店的成本远比你想象的要高得多', 12],
    ['他们把所有的预算都花在了投流和请达人上面结果没有复购', 12],
    ['我把这个表格发给了我们公司的运营和设计还有财务的同事', 12],
    ['我们公司今年的营收大概是三个亿', 12],
    ['你会发现老客的贡献是新客的四倍', 12],
    ['那私域的投入产出比其实不高', 12],
    ['房租占比不能超过营业额的百分之十五', 12],
    ['不是因为难而是因为没人用ChatCut这类工具', 12],
    ['今天这期视频我想跟大家聊一下,为什么你做小红书做了三个月,粉丝还是不到一千。', 12],
    ['这个钱到底该不该花其实取决于你对未来三年的判断', 12],
    ['我们从 2019 年开始做私域，到 2024 年一共沉淀了 35.8 万会员。', 12],
    ['用 ChatCut 剪口播，比用 Premiere Pro 快了不止三倍，而且不用学。', 12],
    ['因为房租太贵所以我们决定把店搬到二楼去但是客流一下子少了一半', 12],
    ['我们的目标是在今年年底之前把直营店开到一百家', 12],
    ['每天早上九点到晚上十点，我们的店员都要在门口迎接每一位进店的顾客。', 15],
  ];
  for (const [text, max] of cases) {
    const cards = assertCards(text, [], max);
    const clauses = text.split(/(?<=[，。！？；：,!?;])/u);
    let at = 0;
    for (const [k, card] of cards.entries()) {
      const end = at + card.length;
      assert.ok((card.match(/[\p{L}\p{N}]/gu) ?? []).length >= 2, `孤卡「${card}」：${cards.join(' | ')}`);
      if (k < cards.length - 1) assert.doesNotMatch(card.trim(), DANGLING_END_RE, `虚词甩在行尾「${card}」：${cards.join(' | ')}`);
      // 放得下的分句不从中间断
      let from = 0;
      for (const clause of clauses) {
        const to = from + clause.length;
        if (measureLineUnits(clause) <= max * 100) assert.ok(!(end > from && end < to), `放得下的分句「${clause}」被拆开：${cards.join(' | ')}`);
        from = to;
      }
      // 一张卡不能既从半句起头、又跨过标点、还停在半句上
      const startsMidway = at > 0 && !CLAUSE_END_RE.test(text.slice(0, at));
      const endsMidway = end < text.length && !CLAUSE_END_RE.test(card);
      assert.ok(!(startsMidway && endsMidway && /[，。！？；：,!?;]/u.test(card.trim().slice(0, -1))), `两头都是半句「${card}」：${cards.join(' | ')}`);
      at = end;
    }
  }
  // 否定词和紧跟着的词不拆开，比「不把虚词留在行尾」优先
  assert.deepEqual(splitCaptionUnits('所以千万不要盲目扩店', { maxUnits: 8 }), ['所以', '千万不要盲目扩店']);
  assert.deepEqual(splitCaptionUnits('房租占比不能超过营业额的百分之十五'), ['房租占比不能超过', '营业额的百分之十五']);
  assertCards('我们跑了500家门店所以千万不要一上来就买最贵的方案', ['千万不要一上来'], 8);
  // 新卡不以「的、了」开头
  for (const [text, max] of [['房租占比不能超过营业额的百分之十五', 8], ['你会发现老客的贡献是新客的四倍', 8], ['我们公司今年的营收大概是三个亿', 10], ['我们算过一笔账，一个老客一年能贡献大概一千五百块钱的营收', 8]]) {
    for (const card of assertCards(text, [], max)) assert.doesNotMatch(card, /^[的了吗呢吧]/u, `${max}：${card}`);
  }
  // 「该不该」「能不能」是一个整体
  assertCards('这个钱到底该不该花其实取决于你对未来三年的判断', ['该不该花']);
  assertCards('大家好，我是老陈，今天这期视频我们来聊聊加盟店到底能不能做。', ['能不能做']);
  // 从长句里掰下来的两三个字不单独成卡
  for (const text of ['这是第248句普通的口播内容，没有什么特别的地方需要注意。', '那私域的投入产出比其实不高']) {
    const cards = assertCards(text);
    for (const card of cards) assert.ok(measureLineUnits(card) >= 300 || CLAUSE_END_RE.test(card) && !/[\p{L}\p{N}]/u.test(text[text.indexOf(card) - 1] ?? '，'), `碎卡「${card}」：${cards.join(' | ')}`);
  }
});

test('拆卡：数字后面跟着半角逗号时，「百分之三十五」照样不拆', () => {
  assertCards('ROI是1比3.5,百分之三十五的人会复购第二次', ['1比3.5', '百分之三十五']);
  assertCards('客单价涨到了1,200,百分之二十的人还是会买单的', ['1,200', '百分之二十']);
  assertCards('上个月卖了3500,百分之八十都是老客复购带来的', ['3500', '百分之八十']);
});

// ───────── 对抗测试补的回归：报告里给人看的摘录、计数口径、体量 ─────────

test('否定词保护给人看的摘录不停在词中间：带到完整的词或标点为止', () => {
  const neg = (text) => only(detectProtectedTerms(text), 'negation_neighborhood')[0];
  const cases = {
    '所以千万不要在没算清复够率之前盲目扩店。': ['千万不要在没算清复够率之前'],
    '千万不要在没算清复购率之前盲目扩店。': ['千万不要在没算清复购率之前'],
    '所以不是不能做活动，而是不能只做活动。': ['不是不能做活动', '不能只做活动'],
    '别在高峰期发布视频': ['别在高峰期发布视频'],
    '没有人会为你的情怀买单': ['没有人会为你的情怀'],
    '不是因为难而是因为没人用ChatCut这类工具': ['不是因为难', '没人用ChatCut'],
    '预算没有超过15000元就可以': ['没有超过15000元'],
    '沒有訂閱的朋友記得按讚': ['沒有訂閱的朋友'],
  };
  for (const [text, quotes] of Object.entries(cases)) {
    const f = neg(text);
    assert.deepEqual(f.details.negationQuotes, quotes, text);
    assert.ok(f.quote.startsWith(quotes.map((q) => `「${q}」`).join('')), `${text} → ${f.quote}`);
    assert.doesNotMatch(f.quote, /「[^」]*(?:没算清复|做活|为你的情)」/u, text);
    for (const q of quotes) assert.ok(text.includes(q), `摘录必须是原字：${q}`);
  }
  // 并成一行的清单里用的也是完整的摘录
  const rows = Array.from({ length: 6 }, (_, i) => [i * 3000, i * 3000 + 2500, `第${i + 1}点千万不要在没算清复购率之前盲目扩店`]);
  const md = renderMarkdown(checkTranscript(srt(...rows)));
  assert.doesNotMatch(md, /没算清复」/u);
  assert.match(md, /「千万不要在没算清复购率之前」/u);
});

test('一眼结论里每个数的口径写明白：贴近上限的行、句内疑似停顿、一处多个数字都不让人对不上', () => {
  const report = checkTranscript(
    srt(
      [0, 3000, '去年我们在华东开了 50 家，今年开到 500 家门店。'],
      [3200, 9000, '很多人觉得'],
      [12_000, 15_000, '这一行正好是十二个字的宽'],
      [15_200, 18_000, '先把账算清楚再说'],
    ),
  );
  const { summary } = report;
  // 原有的几个数含义不变
  assert.equal(summary.overlongLines, only(report.findings, 'line_overlong').length);
  assert.equal(summary.numbersToCheck, 2);
  assert.equal(summary.pauses.count, 1);
  // 新增的可选键：把「另外还有什么没算进去」说出来
  assert.equal(summary.borderlineLines, 1);
  assert.equal(summary.numberPlaces, 1);
  assert.equal(summary.otherTier2, report.summary.tierCounts[2] - 1);
  assert.ok(summary.otherTier2 >= 1, '样例里要有一处句内疑似停顿');
  assert.equal(summary.countNotes.length, 3);
  assert.match(summary.countNotes.join('\n'), /停顿只数两条字幕之间的空白.*另有 \d+ 处.*第 ② 档/u);
  assert.match(summary.countNotes.join('\n'), /数字按个数算，2 个数字出在 1 处/u);
  assert.match(summary.countNotes.join('\n'), /超长只数超过上限的行.*另有 1 行贴近上限但没超/u);
  const md = renderMarkdown(report);
  assert.match(md, /\*\*一眼结论\*\*：.*。\n\n\*\*计数口径\*\*：停顿只数.*；数字按个数算.*；.*另有 1 行贴近上限但没超.*。\n/u);
  assert.match(md, /\| — \| 第 3 条 \| 单行贴近 12 个字宽的上限（没超，不计入上面的超长行数） \|/u);
  // 没有容易对不上的地方时不多这一行，一眼结论的写法不变
  const plain = checkTranscript(EXAMPLE_SRT);
  assert.deepEqual(plain.summary.countNotes, []);
  assert.doesNotMatch(renderMarkdown(plain), /计数口径/u);
});

test('长稿不爆量：执行清单和「不建议剪」跟着分页走，没列的写明还有多少；一次看全时照旧全给', () => {
  const rows = [];
  for (let i = 0; i < 150; i += 1) {
    rows.push([i * 6000, i * 6000 + 2500, `所以所以第${i + 1}家店的账要单独算`]);
    rows.push([i * 6000 + 2700, i * 6000 + 5800, i % 2 ? '这一步很重要，很重要。' : '先看房租再看人工']);
  }
  const report = checkTranscript(srt(...rows));
  const sure = report.findings.filter((f) => f.tier === 1 && f.confidence === TEXT_TAG).length;
  assert.equal(sure, 150);
  assert.equal(report.protected.length, 75);

  const itemsOf = (md) => md.slice(md.indexOf('### 可直接交给剪辑助手的执行清单')).split('\n').filter((l) => /^\d+\. /u.test(l));
  const keptOf = (md) => md.slice(md.indexOf('**已识别为有意表达，不建议剪：**'), md.indexOf('### 优先复查片段建议')).split('\n').filter((l) => l.startsWith('- '));
  // 默认一页 60 条：执行清单只列这一页展开的，并写明总数和怎么看全
  const page = renderMarkdown(report, { maxFindings: 60 });
  assert.equal(itemsOf(page).length, 60);
  assert.match(page, /第 ① 档里看文字就能确定的一共 150 处，这里先列本页展开的 60 处；其余 90 处没列出来，加 `--max-findings all` 一次列全/u);
  assert.equal(keptOf(page).length, 21);
  assert.match(keptOf(page).at(-1), /^- 另有 55 处同样不建议剪，这里没有逐条列；加 `--max-findings all` 列全。$/u);
  assert.ok(page.length < 30_000, `体量 ${page.length}`);
  // 一次看全（库函数默认也是）：全部列出，没有「其余」
  for (const full of [renderMarkdown(report), renderMarkdown(report, { maxFindings: Infinity })]) {
    assert.equal(itemsOf(full).length, 150);
    assert.equal(keptOf(full).length, 75);
    assert.match(full, /只收了第 ① 档里看文字就能确定的 150 处/u);
    assert.doesNotMatch(full, /没列出来|没有逐条列/u);
  }
  // --json 同理：protected 只带前 20 处，另记总数；库函数返回值不受影响
  const lean = JSON.parse(serializeReport(report, { maxFindings: 60 }));
  assert.equal(lean.protected.length, 20);
  assert.deepEqual(lean.truncated.protected, { total: 75, shown: 20 });
  assert.match(lean.truncated.hint, /「不建议剪」的 75 处这里只带了前 20 处/u);
  assert.equal(JSON.parse(serializeReport(report)).protected.length, 75);
  assert.equal(JSON.parse(serializeReport(report, { maxFindings: Infinity })).protected.length, 75);
  assert.equal(report.protected.length, 75);
});

test('单条内容长得离谱时，报告里只留头尾并写明略去多少字；库函数返回的原文不动', () => {
  const stutter = '我们'.repeat(3000);
  const report = checkTranscript(`${stutter}当时算了一笔账。接下来看另一个问题。`);
  const [f] = report.findings.filter((x) => x.tier === 1);
  assert.ok(f.suggestion.length > 5000 && f.details.removed.length > 5000, '库函数里是全文');
  const md = renderMarkdown(report, { maxFindings: 60 });
  assert.ok(md.length < 6000, `Markdown 体量 ${md.length}`);
  assert.match(md, /我们我们.*…（中间略去 \d+ 个字）….*我们/u);
  const json = serializeReport(report, { maxFindings: 60 });
  assert.ok(json.length < 12_000, `JSON 体量 ${json.length}`);
  const [lean] = JSON.parse(json).findings.filter((x) => x.tier === 1);
  assert.match(lean.suggestion, /…（中间略去 \d+ 个字）…/u);
  assert.match(lean.details.removed, /…（中间略去 \d+ 个字）…/u);
  assert.ok(lean.suggestion.length < 700 && lean.details.removed.length < 700);
  // 正常长度的内容一个字不动
  const normal = checkTranscript(EXAMPLE_SRT);
  assert.deepEqual(JSON.parse(serializeReport(normal)).findings, JSON.parse(JSON.stringify(normal.findings)));
  assert.doesNotMatch(renderMarkdown(normal), /中间略去/u);
});

// ───────── 对抗测试补的回归：输入健壮性 ─────────

test('上万句的短句稿不会越算越慢；一组排比有上百句时引用只列头尾', () => {
  const lines = Array.from({ length: 5000 }, (_, i) => `第${i + 1}句`).join('\n');
  const started = Date.now();
  const report = checkTranscript(lines);
  const took = Date.now() - started;
  assert.ok(took < 6000, `5000 句用了 ${took} 毫秒`);
  const [group] = only(report.protected, 'parallelism_protected');
  assert.match(group.quote, /^「第1句」「第2句」「第3句」「第4句」「第5句」…「第4999句」「第5000句」（共 5000 句）$/u);
  assert.ok(renderMarkdown(report, { maxFindings: 60 }).length < 5000);
  // 常见长度的排比照旧全列
  const [short] = only(detectRetakes('第一步先算账，第二步再选址，第三步才是招人，顺序不能反。'), 'parallelism_protected');
  assert.equal(short.quote, '「第一步先算账」「第二步再选址」「第三步才是招人」');
});

test('时间行的箭头被输入法改成 –> —> -> 时仍按 SRT 读，不把序号和时间行当台词', () => {
  const broken = ['1', '00:00:01,000 –> 00:00:03,000', '大家好我是老陈', '', '2', '00:00:04,000 —> 00:00:06,000', '今天聊选址', '', '3', '00:00:07,000 -> 00:00:09,000', '先算账', '', '4', '00:00:10,000 → 00:00:12,000', '再谈扩店', ''].join('\n');
  const parsed = parseTranscript(broken);
  assert.equal(parsed.format, 'srt');
  assert.equal(parsed.hasTimestamps, true);
  assert.deepEqual(parsed.cues.map((c) => [c.startMs, c.endMs, c.text]), [[1000, 3000, '大家好我是老陈'], [4000, 6000, '今天聊选址'], [7000, 9000, '先算账'], [10_000, 12_000, '再谈扩店']]);
  assert.ok(parsed.notes.some((n) => /时间行的箭头不是标准的 -->/u.test(n)), parsed.notes.join('|'));
  const report = checkTranscript(broken);
  for (const f of [...report.findings, ...report.protected]) assert.doesNotMatch(f.quote, /00:00|–>|—>/u, f.kind);
  // 文字稿里随手写的「10:30 -> 11:30」不是时间行
  assert.equal(parseTranscript('会议时间\n10:30 -> 11:30 请准时\n先算账再开店').format, 'txt');
  // 标准写法不多这条提示
  assert.ok(!parseTranscript(EXAMPLE_SRT).notes.some((n) => /箭头/u.test(n)));
});

test('YouTube 自动字幕那种滚动 VTT：每句只算一遍，不把滚动重复当成重说', () => {
  const vtt = [
    'WEBVTT', 'Kind: captions', 'Language: zh', '',
    '00:00:00.000 --> 00:00:02.000 align:start position:0%', ' ', '大家好<00:00:00.500><c>我是</c><00:00:01.000><c>老陈</c>', '',
    '00:00:02.000 --> 00:00:02.010 align:start position:0%', '大家好我是老陈', ' ', '',
    '00:00:02.010 --> 00:00:04.000 align:start position:0%', '大家好我是老陈', '今天<00:00:02.500><c>聊</c><00:00:03.000><c>选址</c>', '',
    '00:00:04.000 --> 00:00:04.010 align:start position:0%', '今天聊选址', ' ', '',
    '00:00:04.010 --> 00:00:06.000 align:start position:0%', '今天聊选址', '很重要<00:00:05.000><c>很重要</c>', '',
  ].join('\n');
  const parsed = parseTranscript(vtt);
  assert.equal(parsed.format, 'vtt');
  assert.deepEqual(parsed.cues.map((c) => [c.startMs, c.text]), [[0, '大家好我是老陈'], [2010, '今天聊选址'], [4010, '很重要很重要']]);
  assert.ok(parsed.notes.some((n) => /滚动字幕/u.test(n)));
  assert.ok(!parsed.notes.some((n) => /空字幕/u.test(n)), parsed.notes.join('|'));
  assert.deepEqual(checkTranscript(vtt).findings.filter((f) => f.tier === 1), []);
  // 普通 VTT 不受影响：相邻两条真的一样时照旧报
  const plain = ['WEBVTT', '', '00:00:00.000 --> 00:00:02.000', '我们卖的是服务不是产品', '', '00:00:02.200 --> 00:00:04.000', '我们卖的是服务不是产品', '', '00:00:04.200 --> 00:00:06.000', '接下来看另一个问题', ''].join('\n');
  assert.equal(parseTranscript(plain).cues.length, 3);
  assert.equal(checkTranscript(plain).findings.filter((f) => f.tier === 1).length, 1);
});

test('报错说人话：JSON 残缺不吐英文原文，--max-units 太小直接拦下', () => {
  const dir = mkdtempSync(join(tmpdir(), 'koubo-'));
  try {
    const cut = join(dir, 'cut.json');
    writeFileSync(cut, '{"segments":[{"start":0,"end":2,"text":"先算账"},{"start":2,"en');
    const run = cli([cut]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /^体检失败：JSON 解析失败：.*(?:不完整|格式不对).*重新导出/u);
    assert.doesNotMatch(run.stderr, /Unexpected|JSON input|position \d+|SyntaxError|at JSON/u);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{"segments":[{"start":0,,"text":"先算账"}]}');
    assert.doesNotMatch(cli([bad]).stderr, /Unexpected|token|SyntaxError/u);
    const scalar = join(dir, 'n.json');
    writeFileSync(scalar, '42');
    assert.match(cli([scalar]).stderr, /^体检失败：JSON 里没有字幕内容/u);

    const file = join(dir, 'a.srt');
    writeFileSync(file, EXAMPLE_SRT);
    for (const value of ['0.5', '1', '3.9']) {
      const narrow = cli([file, '--max-units', value]);
      assert.equal(narrow.status, 2, value);
      assert.match(narrow.stderr, /--max-units 不能小于 4/u);
      assert.match(narrow.stderr, /用法/u);
    }
    assert.equal(cli([file, '--max-units', '4']).status, 0);
    assert.equal(cli([file, '--max-findings', 'ALL']).status, 0, 'all 不分大小写');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('「不对」后面只改了一两个字、或只更正了前一句的结尾：请人回听，不漏也不直接删', () => {
  for (const input of ['周三上线，不对，周四上线。', '他是店长，不对，他是经理。', '我们公司在杭州，不对，在苏州。', bare('我们公司在杭州', '不对', '在苏州')]) {
    const found = retakesOf(input);
    assert.deepEqual(found.map((f) => `${f.kind}${f.confidence}`), ['repeat_candidate[需回听]'], input);
    assert.match(found[0].reason, /^(?:两句只差一两个字|后一句像是只更正了前一句的结尾).*「不对」/u, input);
    assert.doesNotMatch(found[0].suggestion, /^删前保后/u);
  }
  // 自问自答、正经台词里的「不对」不报
  for (const input of ['你觉得对吗，不对，我觉得不对。', '别着急，等一下，我看看数据。', '这样做对不对，不对，要先算账。']) {
    assert.deepEqual(retakesOf(input).filter((f) => f.kind === 'repeat_candidate' || f.kind === 'failed_retake'), [], input);
  }
});
