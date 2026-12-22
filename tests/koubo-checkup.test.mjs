import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  BACK_TO_BACK_NOTE,
  NO_TIMECODE_NOTE,
  TAIL_ADVICE,
  checkTranscript,
  detectPauses,
  detectProtectedTerms,
  detectRetakes,
  detectTailCandidates,
  measureLineUnits,
  parseTranscript,
  renderMarkdown,
  selectPriorityWindow,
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
