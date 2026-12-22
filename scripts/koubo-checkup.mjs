#!/usr/bin/env node
// ChatCut口播 · 马甲实战Free —— 只读口播体检引擎
// 只用 Node 标准库；只读输入、只写 stdout/stderr；不写文件、不联网、不起子进程。
// 时间一律用整数毫秒，字宽一律用整数百分位（100 = 1.0 个汉字宽）。

import { readFileSync, realpathSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const VERSION = '2.2.0';

export const TAG_TEXT = '[文本可确认]';
export const TAG_AUDIO = '[需回听]';
export const TAG_SCREEN = '[需看画面]';
export const TAG_SCREEN_AUDIO = '[需看画面/回听]';

export const TAIL_ADVICE =
  '回听片尾原声：若本人未说（属静音区识别幻觉）则整卡删除；若为真实收尾致辞则保留 [需回听]';
export const NO_TIMECODE_NOTE = '无时间码，停顿与语速需回听原声确认';
export const BACK_TO_BACK_NOTE = '字幕首尾紧接，句间真实气口需结合原声或句内低语速判断';

const DEFAULTS = Object.freeze({ pauseMs: 800, maxUnits: 12 });
const LONG_PAUSE_MS = 1500;
const EMPHASIS_MAX = 600;
const WINDOW_MAX_MS = 30_000;
const WINDOW_MIN_MS = 20_000;
const WINDOW_TEXT_UNITS = 12_000;

const WEIGHTS = Object.freeze({
  number_check: 10,
  negation_neighborhood: 10,
  number_or_polarity_contrast: 10,
  homophone_suspect: 10,
  failed_retake: 8,
  repeat_candidate: 8,
  restart_marker: 8,
  tail_hallucination_candidate: 6,
  tail_duplicate_candidate: 6,
  long_pause: 4,
  pause_candidate: 3,
  annotated_pause_candidate: 3,
  hidden_pause: 3,
  filler_run: 3,
  speed_anomaly: 3,
  line_overlong: 2,
  line_borderline: 0,
  parallelism_protected: 0,
  emphasis_protected: 0,
});

const KIND_LABELS = Object.freeze({
  number_check: '数字核对',
  negation_neighborhood: '否定词保护',
  number_or_polarity_contrast: '数字或正反对比',
  homophone_suspect: '疑似同音错字',
  failed_retake: '失败重说',
  repeat_candidate: '疑似重复',
  restart_marker: '改口标记',
  tail_hallucination_candidate: '片尾疑似假字幕',
  tail_duplicate_candidate: '片尾疑似重复回声',
  long_pause: '长停顿',
  pause_candidate: '停顿',
  annotated_pause_candidate: '文字标注的停顿',
  hidden_pause: '句内疑似停顿',
  filler_run: '连续语气词',
  speed_anomaly: '字幕时间过密',
  line_overlong: '竖屏超长',
  line_borderline: '竖屏临界',
  parallelism_protected: '排比/对照',
  emphasis_protected: '有意强调',
});

// ───────────────────────── 字符与字宽 ─────────────────────────

const CJK_PUNCT = '，。！？、；：（）「」『』《》〈〉【】〔〕“”‘’…—～·';
const CJK_PUNCT_RE = new RegExp(`[${CJK_PUNCT}]`, 'u');
const EDGE_RE = new RegExp(`^[\\s${CJK_PUNCT}]+|[\\s${CJK_PUNCT}]+$`, 'gu');
const WIDE_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff01-\uff60\uffe0-\uffe6]/u;
const EMOJI_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u;
const ZERO_WIDTH_RE = /^[\u200b-\u200f\u2060\ufeff\p{Cc}]+$/u;

const hasSegmenter = typeof Intl === 'object' && typeof Intl.Segmenter === 'function';
const graphemeSegmenter = hasSegmenter ? new Intl.Segmenter('zh', { granularity: 'grapheme' }) : null;
const wordSegmenter = hasSegmenter ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;

function graphemes(text) {
  return graphemeSegmenter ? Array.from(graphemeSegmenter.segment(text), (s) => s.segment) : Array.from(text);
}

function graphemeUnits(g) {
  if (/^\s+$/u.test(g)) return g === '\u3000' ? 100 : 25;
  if (ZERO_WIDTH_RE.test(g)) return 0;
  if (EMOJI_RE.test(g)) return 100;
  if (CJK_PUNCT_RE.test(g)) return 50;
  if (WIDE_RE.test(g)) return 100;
  if (/^[%./+-]$/.test(g)) return 35;
  if (/^\p{Lu}/u.test(g)) return 65;
  if (/^[\p{Ll}\p{Nd}]/u.test(g)) return 50;
  if (/^[\x21-\x7e]$/.test(g)) return /[,:;!?'"()]/.test(g) ? 35 : 50;
  return 100;
}

/** 单行视觉宽度，返回整数百分位：100 = 1.0 个汉字。行首行尾的空格与中文标点不计。 */
export function measureLineUnits(line) {
  let total = 0;
  for (const g of graphemes(String(line ?? '').replace(EDGE_RE, ''))) total += graphemeUnits(g);
  return total;
}

/** 语速用的发音量：不计标点与空格。 */
function speechUnits(text) {
  let total = 0;
  for (const g of graphemes(String(text ?? ''))) {
    if (/^\s+$/u.test(g) || CJK_PUNCT_RE.test(g) || /^[,:;!?'"()]$/.test(g)) continue;
    total += graphemeUnits(g);
  }
  return total;
}

const fmtUnits = (hundredths) => String(Number((hundredths / 100).toFixed(2)));

// ───────────────────────── 数字、否定、专名 ─────────────────────────

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_SCALES = { 十: 10, 百: 100, 千: 1000 };
const CN_NUM = '[零〇一二两三四五六七八九十百千万亿]';
const UNIT =
  '(?:家|个|条|次|元|块钱|块|年|月|日|号|天|周|小时|分钟|分|秒|倍|人|位|岁|店|张|款|单|件|折|成|平方米|平方|平米|平|公里|米|斤|克|层|步|种|类|页|集|期|字|句|点)';
const AMOUNT_UNIT_RE = /^(?:元|块钱|块)$/;
const DATE_UNIT_RE = /^(?:年|月|日|号)$/;

const NUMBER_RE = new RegExp(
  [
    `(?<pct>百分之(?:${CN_NUM}+(?:点${CN_NUM}+)?|\\d+(?:\\.\\d+)?))`,
    `(?<![A-Za-z\\d.:])(?<ord>第)?(?<num>\\d+(?:,\\d{3})*(?:\\.\\d+)?)(?![A-Za-z:]|\\.\\d)(?:\\s*(?<mult>(?!千万[不别要])[百千万亿]+))?(?:\\s*(?<unit>%|％|${UNIT}))?`,
    `(?<cord>第)?(?<cn>${CN_NUM}+(?:点${CN_NUM}+)?)(?<cunit>${UNIT})?`,
  ].join('|'),
  'gu',
);

function cnToNumber(raw) {
  const [intPart, fracPart] = raw.split('点');
  let value = 0;
  if (!/[十百千万亿]/.test(intPart)) {
    value = Number(Array.from(intPart, (c) => CN_DIGITS[c]).join(''));
  } else {
    let total = 0;
    let section = 0;
    let digit = 0;
    let lastScale = 1;
    for (const c of intPart) {
      if (c in CN_DIGITS) {
        digit = CN_DIGITS[c];
        if (digit === 0) lastScale = 1;
      } else if (c in CN_SCALES) {
        section += (digit || (c === '十' ? 1 : 0)) * CN_SCALES[c];
        lastScale = CN_SCALES[c];
        digit = 0;
      } else {
        const big = c === '万' ? 10_000 : 100_000_000;
        total = (total + section + digit) * big;
        section = 0;
        digit = 0;
        lastScale = big;
      }
    }
    // 「一百五」「三万五」：末位数字按上一级的十分之一算
    value = total + section + (digit && lastScale >= 100 ? (digit * lastScale) / 10 : digit);
  }
  if (fracPart) value = Number(`${value}.${Array.from(fracPart, (c) => CN_DIGITS[c] ?? 0).join('')}`);
  return value;
}

const multiplier = (raw = '') =>
  Array.from(raw).reduce((acc, c) => acc * ({ 百: 100, 千: 1000, 万: 10_000, 亿: 100_000_000 })[c], 1);

/** 抽取有事实意义的数字；「一个」「千万不要」「万一」「十分重要」这类非数字用法不算。 */
function extractNumbers(text) {
  const out = [];
  for (const m of text.matchAll(NUMBER_RE)) {
    const g = m.groups;
    const after = text.slice(m.index + m[0].length);
    const item = { raw: m[0].trim(), index: m.index, unit: '', ordinal: false, percent: false };
    if (g.pct) {
      const body = g.pct.slice(3);
      item.value = /^\d/.test(body) ? Number(body) : cnToNumber(body);
      item.percent = true;
      item.unit = '%';
    } else if (g.num) {
      item.value = Number(g.num.replaceAll(',', '')) * multiplier(g.mult);
      item.unit = (g.unit ?? '').replace('％', '%');
      item.percent = item.unit === '%';
      item.ordinal = Boolean(g.ord);
      item.scaled = Boolean(g.mult);
    } else {
      const cn = g.cn;
      const rest = (g.cunit ?? '') + after;
      if (/^[百千万亿]+$/.test(cn)) continue; // 「千万不要」「上万」
      if (cn === '万一' || (cn === '十' && /^分(?!之|钟)/.test(rest))) continue;
      if (cn === '一') {
        if (!g.cord) continue;
      } else if (cn.length === 1 && !g.cunit) continue;
      item.value = cnToNumber(cn);
      item.unit = g.cunit ?? '';
      item.ordinal = Boolean(g.cord);
      item.scaled = /[百千万亿]/.test(cn);
    }
    if (!Number.isFinite(item.value)) continue;
    out.push(item);
  }
  return out;
}

const NEGATION_EXCEPTIONS =
  /[啊哦呃嗯额唉哎]不对|特别|区别|分别|级别|类别|性别|辨别|识别|个别|告别|别人|别的|别墅|别名|无论|无线|非常|除非|非洲|是非|未来|不过|不但|不仅|不光|不断|不管|不错|不好意思|差不多|了不起|对不起|[是要能会好对行]不[是要能会好对行]|有没有|沉没/gu;
const NEGATION_RE =
  /(?:千万|绝对|绝|从来|并|根本|一定)?(?:不是|不要|不能|不会|不用|不该|不可以|不可|不得|不想|不在|没有|没|别|不|无|非|勿|未)/gu;

function extractNegations(text) {
  const masked = text.replace(NEGATION_EXCEPTIONS, (s) => '＿'.repeat(s.length));
  return Array.from(masked.matchAll(NEGATION_RE), (m) => ({ raw: m[0], index: m.index }));
}

const LATIN_RE = /[A-Za-z][A-Za-z0-9.+\-]*[A-Za-z0-9+]/g;
const extractLatin = (text) => Array.from(text.matchAll(LATIN_RE), (m) => m[0].toLowerCase());

/** 口播行业词常见同音误识别。只提名，永远不当成既定事实改字。 */
const HOMOPHONES = Object.freeze([
  ['复够率', '复购率'],
  ['复构率', '复购率'],
  ['单点毛利', '单店毛利'],
  ['单点盈利', '单店盈利'],
  ['客单件', '客单价'],
  ['直赢店', '直营店'],
  ['加盟上', '加盟商'],
  ['坪笑', '坪效'],
  ['人笑', '人效'],
  ['会圆', '会员'],
  ['企薇', '企微'],
  ['私欲流量', '私域流量'],
  ['拆客', 'ChatCut'],
  ['拆卡特', 'ChatCut'],
  ['恰特卡特', 'ChatCut'],
  ['沃克巴迪', 'WorkBuddy'],
]);

// ───────────────────────── 解析 ─────────────────────────

const TIME = '(?:(\\d{1,3}):)?(\\d{1,2}):(\\d{2})(?:[,.](\\d{1,3}))?';
const TIMING_RE = new RegExp(`^\\s*${TIME}\\s*-->\\s*${TIME}(?:\\s.*)?$`);
const ANNOTATION =
  '[（(\\[【]\\s*(?:停顿|静音|空白|沉默|留白|pause|silence)\\s*(?:约|大约)?\\s*(?:(\\d+(?:\\.\\d+)?)\\s*(毫秒|秒钟|秒|ms|sec|s))?\\s*[）)\\]】]';
const ANNOTATION_RE = new RegExp(ANNOTATION, 'giu');
const ANNOTATION_ONLY_RE = new RegExp(`^\\s*${ANNOTATION}\\s*[。.]?\\s*$`, 'iu');
const SOUND_ONLY_RE = /^\s*[（(\[【♪]\s*(?:音乐|掌声|笑声|背景音乐|music|applause|laughter)?\s*[）)\]】♪]\s*$/iu;

function toMs(h, m, s, frac) {
  return ((Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number((frac ?? '0').padEnd(3, '0'));
}

function parseTiming(line) {
  const m = TIMING_RE.exec(line);
  return m && { startMs: toMs(m[1], m[2], m[3], m[4]), endMs: toMs(m[5], m[6], m[7], m[8]) };
}

function stripMarkup(line, vtt) {
  let out = line
    .replace(/<\/?(?:i|b|u|s|font|c|v|lang|ruby|rt)(?:[.\s][^>]*)?>/giu, '')
    .replace(/<\d[\d:.]*>/g, '')
    .replace(/\{\\[^}]*\}/g, '');
  if (vtt) {
    out = out
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&(?:lrm|rlm);/g, '')
      .replace(/&amp;/g, '&');
  }
  return out.trim();
}

function joinPieces(pieces) {
  return pieces.reduce((acc, piece) => {
    if (!acc || !piece) return acc + piece;
    return acc + (/[A-Za-z0-9%]$/.test(acc) && /^[A-Za-z0-9]/.test(piece) ? ' ' : '') + piece;
  }, '');
}

const annotationMs = (value, unit) =>
  value === undefined ? null : Math.round(Number(value) * (/^(?:ms|毫秒)$/i.test(unit) ? 1 : 1000));

/** 补齐一条字幕的派生字段；手工构造的 { text, startMs, endMs } 也能直接用。 */
function makeCue(partial, index) {
  const lines = (partial.lines ?? String(partial.text ?? '').split('\n')).map((l) => l.trim()).filter(Boolean);
  const text = joinPieces(lines);
  const only = ANNOTATION_ONLY_RE.exec(text);
  const annotations = Array.from(text.matchAll(ANNOTATION_RE), (m) => ({ raw: m[0], ms: annotationMs(m[1], m[2]) }));
  const kind = only ? 'pause_annotation' : SOUND_ONLY_RE.test(text) ? 'sound' : 'speech';
  const spokenLines = kind === 'speech' ? lines.map((l) => l.replace(ANNOTATION_RE, '').trim()).filter(Boolean) : [];
  return {
    index: partial.index ?? index + 1,
    startMs: Number.isInteger(partial.startMs) ? partial.startMs : null,
    endMs: Number.isInteger(partial.endMs) ? partial.endMs : null,
    text,
    lines: spokenLines,
    spoken: joinPieces(spokenLines),
    kind,
    annotations,
    ...(partial.words ? { words: partial.words } : {}),
    ...(partial.place ? { place: partial.place } : {}),
  };
}

function parseSrt(lines) {
  const timingRows = [];
  lines.forEach((line, i) => {
    const timing = parseTiming(line);
    if (timing) timingRows.push({ i, timing });
  });
  return timingRows.map(({ i, timing }, k) => {
    const next = timingRows[k + 1];
    let end = next ? next.i : lines.length;
    // 序号必须紧贴下一条时间行；「500」这种纯数字正文后面有空行，不会被误吃
    if (next && end - 1 > i && /^\s*\d+\s*$/.test(lines[end - 1])) {
      const hasOtherText = lines.slice(i + 1, end - 1).some((l) => l.trim());
      if (hasOtherText || end - 2 > i) end -= 1;
    }
    return { ...timing, lines: lines.slice(i + 1, end).map((l) => stripMarkup(l, false)) };
  });
}

function parseVtt(lines) {
  const cues = [];
  let block = [];
  const flush = () => {
    const at = block.findIndex((l) => parseTiming(l));
    if (at >= 0 && !/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(block[0])) {
      cues.push({ ...parseTiming(block[at]), lines: block.slice(at + 1).map((l) => stripMarkup(l, true)) });
    }
    block = [];
  };
  for (const line of lines) {
    if (line.trim()) block.push(line);
    else flush();
  }
  flush();
  return cues;
}

function splitSentences(paragraph) {
  const out = [];
  let rest = 0;
  const push = (s) => {
    for (const piece of s.match(/[^。！？!?；;]+[。！？!?；;…”’」』）)]*|[。！？!?；;]+/gu) ?? []) {
      if (piece.trim()) out.push(piece.trim());
    }
  };
  for (const m of paragraph.matchAll(ANNOTATION_RE)) {
    push(paragraph.slice(rest, m.index));
    out.push(m[0]);
    rest = m.index + m[0].length;
  }
  push(paragraph.slice(rest));
  return out;
}

function parseTxt(lines) {
  const cues = [];
  let paragraph = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    paragraph += 1;
    splitSentences(line.trim()).forEach((sentence, k) => {
      cues.push({ text: sentence, place: { paragraph, sentence: k + 1 } });
    });
  }
  return cues;
}

function jsonTime(item, names) {
  for (const [name, scale] of names) {
    const v = item[name];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'string' && v.includes(':')) {
      const m = new RegExp(`^\\s*${TIME}\\s*$`).exec(v);
      if (m) return toMs(m[1], m[2], m[3], m[4]);
      continue;
    }
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) return Math.round(n * scale);
  }
  return null;
}

const START_NAMES = [['startMs', 1], ['startSec', 1000], ['start', 1000]];
const END_NAMES = [['endMs', 1], ['endSec', 1000], ['end', 1000]];
const jsonText = (item) => (typeof item === 'string' ? item : String(item?.text ?? item?.word ?? item?.content ?? ''));

function jsonItem(item) {
  if (item === null || typeof item !== 'object') return { text: jsonText(item ?? ''), startMs: null, endMs: null };
  return { text: jsonText(item), startMs: jsonTime(item, START_NAMES), endMs: jsonTime(item, END_NAMES) };
}

/** 逐词结果按句末标点或明显停顿归成句，停顿因此仍以真实词间空隙计。 */
function groupWords(words, pauseMs) {
  const groups = [];
  let current = [];
  const flush = () => {
    if (current.length) groups.push(current);
    current = [];
  };
  for (const word of words) {
    const prev = current.at(-1);
    if (prev && prev.endMs !== null && word.startMs !== null && word.startMs - prev.endMs >= pauseMs) flush();
    current.push(word);
    if (/[。！？!?]\s*$/u.test(word.text)) flush();
  }
  flush();
  return groups.map((group) => ({
    text: group.some((w) => /^\s|\s$/.test(w.text)) ? group.map((w) => w.text).join('') : joinPieces(group.map((w) => w.text)),
    startMs: group[0].startMs,
    endMs: group.at(-1).endMs,
    words: group,
  }));
}

function parseJson(data, pauseMs) {
  const list = (v) => (Array.isArray(v) && v.length ? v : null);
  const root = Array.isArray(data) ? data : null;
  const rootIsWords = root?.length && root.every((x) => x && typeof x === 'object' && 'word' in x && !('text' in x));
  const segments = rootIsWords ? null : (list(root) ?? list(data?.segments));
  const words = rootIsWords ? root : list(data?.words);
  if (segments) {
    return segments.map((segment) => {
      const cue = jsonItem(segment);
      const inner = list(segment?.words)?.map(jsonItem);
      return inner ? { ...cue, words: inner } : cue;
    });
  }
  if (words) return groupWords(words.map(jsonItem), pauseMs);
  throw new Error('JSON 里没有找到 words、segments 或数组形式的转写内容');
}

/** 解析 SRT / VTT / 纯文本 / JSON。没有时间码时 hasTimestamps=false，且不推算任何秒数。 */
export function parseTranscript(raw, options = {}) {
  const text = String(raw ?? '')
    .replace(/^\ufeff/, '')
    .replace(/\r\n?/g, '\n');
  if (!text.trim()) throw new Error('输入内容为空');
  const lines = text.split('\n');
  const pauseMs = options.pauseMs ?? DEFAULTS.pauseMs;
  const notes = [];

  let format = null;
  let cues = null;
  if (/^\s*[[{]/.test(text)) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      if (options.format === 'json') throw new Error(`JSON 解析失败：${error.message}`);
    }
    if (data !== undefined) {
      format = 'json';
      cues = parseJson(data, pauseMs);
    }
  } else if (options.format === 'json') {
    throw new Error('JSON 解析失败：内容不是 JSON');
  }
  if (!cues && /^\s*WEBVTT(?:\s|$)/.test(text)) {
    format = 'vtt';
    cues = parseVtt(lines);
  }
  if (!cues && lines.some((l) => parseTiming(l))) {
    format = 'srt';
    cues = parseSrt(lines);
  }
  if (!cues) {
    format = 'txt';
    cues = parseTxt(lines);
  }

  const kept = cues.filter((c) => (c.lines ? c.lines.some((l) => l.trim()) : c.text?.trim()));
  if (kept.length < cues.length) notes.push(`有 ${cues.length - kept.length} 条空字幕已跳过`);
  if (!kept.length) throw new Error('没有解析到任何字幕或文字');

  const result = kept.map(makeCue);
  const timed = result.filter((c) => c.startMs !== null && c.endMs !== null);
  const hasTimestamps = timed.length > 0;
  if (hasTimestamps && timed.length < result.length) {
    notes.push(`有 ${result.length - timed.length} 条缺少时间码，这些条目的停顿与语速需回听原声确认`);
  }
  const reversed = timed.filter((c) => c.endMs < c.startMs);
  if (reversed.length) notes.push(`第 ${reversed.map((c) => c.index).join('、')} 条结束时间早于开始时间，时间码需核对`);
  if (timed.some((c, i) => i > 0 && c.startMs < timed[i - 1].startMs)) {
    notes.push('字幕时间顺序有倒退，停顿判断可能不准，请先核对时间码');
  }
  return { format, hasTimestamps, cues: result, notes };
}

function asTranscript(input, options) {
  if (typeof input === 'string') return parseTranscript(input, options);
  const cues = (Array.isArray(input) ? input : (input?.cues ?? [])).map((c, i) => (c.spoken === undefined ? makeCue(c, i) : c));
  const hasTimestamps = input?.hasTimestamps ?? cues.some((c) => c.startMs !== null && c.endMs !== null);
  return { format: input?.format ?? 'cues', hasTimestamps, cues, notes: input?.notes ?? [] };
}

// ───────────────────────── 位置与结果格式 ─────────────────────────

function fmtTime(ms) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const s = Math.floor(ms / 1000);
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)},${pad(ms % 1000, 3)}`;
}

const fmtSeconds = (ms) => String(Number((ms / 1000).toFixed(2)));
const clip = (text, n = 10) => (Array.from(text).length > n ? `${Array.from(text).slice(0, n).join('')}…` : text);

function cuePlace(cue) {
  return cue.place ? `第 ${cue.place.paragraph} 段第 ${cue.place.sentence} 句「${clip(cue.text)}」` : `第 ${cue.index} 条`;
}

function locate(first, last, startMs, endMs) {
  const place = first === last ? cuePlace(first) : `${cuePlace(first)}至${cuePlace(last)}`;
  return startMs === null || endMs === null ? place : `${fmtTime(startMs)} – ${fmtTime(endMs)}（${place}）`;
}

function makeFinding(tier, kind, confidence, cues, fields) {
  const first = cues[0];
  const last = cues.at(-1);
  const startMs = fields.startMs ?? first.startMs;
  const endMs = fields.endMs ?? last.endMs;
  return {
    tier,
    kind,
    label: KIND_LABELS[kind],
    confidence,
    cueIndexes: [...new Set(cues.map((c) => c.index))],
    startMs,
    endMs,
    locator: fields.between ? locate(first, last, startMs, endMs).replace('至', '与').replace(/）$/, '之间）') : locate(first, last, startMs, endMs),
    quote: fields.quote,
    suggestion: fields.suggestion,
    reason: fields.reason,
    weight: fields.weight ?? WEIGHTS[kind],
    ...(fields.minor ? { minor: true } : {}),
    ...(fields.details ? { details: fields.details } : {}),
  };
}

// ───────────────────────── 竖屏字宽与拆卡 ─────────────────────────

const LATIN_SPAN_RE = /[A-Za-z0-9][A-Za-z0-9.+\-_/&'’@:]*[%％]?/g;
const NUMBER_SPAN_RE = new RegExp(
  `(?:约|近|第)?\\d[\\d,.]*(?:\\s*(?:%|％|[百千万亿]+))?(?:\\s*${UNIT})?|(?:约|近|第)?(?:百分之)?${CN_NUM}+(?:点${CN_NUM}+)?${UNIT}?`,
  'gu',
);
// 通用分词词典常不认识的行业词，拆卡时整词保留
const TRADE_TERMS = '门店 直营店 加盟店 加盟商 单店 复购率 复购 客单价 私域 企微 坪效 人效 房租 样片 口播 竖屏 录屏 气口 盲目 扩店 开店'.split(' ');
const TERM_SPAN_RE = new RegExp(
  [...HOMOPHONES.flat().filter((t) => /\p{Script=Han}/u.test(t)), ...TRADE_TERMS].sort((a, b) => b.length - a.length).join('|'),
  'gu',
);
const FUNCTION_CHAR_RE = /[我你他她它这那的了在把被对给跟和与就才都也很最是有要会能去来说看做让用]/u;
const BREAK_AFTER_RE = /(?:之后|以后|之前|以前|的时候|的话|当中|来说)$/u;
const BREAK_BEFORE_RE =
  /^(?:但是|但|所以|因为|如果|而且|而是|其实|然后|发现|结果|只要|只有|还是|或者|不是|千万|在|把|为了|通过|最后|一定|可以|应该|需要|才|就|却|都是|不|没|别)/u;
const ADJUNCT_RE = /^[在把对用拿按跟给为因从]/u;
const NEG_OPEN_RE = /(?:不要|不能|不用|不该|不可以|不可|不会|别)$/u;

function breakCosts(text) {
  const costs = new Map();
  // 先把数字单位、英文名、行业词摘出来再分词，免得「50 家门店」被切成「家门 / 店」
  const fixed = [LATIN_SPAN_RE, NUMBER_SPAN_RE, TERM_SPAN_RE]
    .flatMap((re) => Array.from(text.matchAll(re), (m) => [m.index, m.index + m[0].length]))
    .sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const addWords = (start, end) => {
    if (end <= start) return;
    if (wordSegmenter) {
      let prev = null;
      for (const { segment, index } of wordSegmenter.segment(text.slice(start, end))) {
        // 连着两个单字多半是词典不认识的词，尽量不从中间断
        const unsure = prev && [prev, segment].every((w) => /^\p{Script=Han}$/u.test(w) && !FUNCTION_CHAR_RE.test(w));
        costs.set(start + index, unsure ? 30 : 12);
        prev = segment;
      }
    } else for (let i = start; i < end; i += 1) costs.set(i, 12);
  };
  let cursor = 0;
  for (const [start, end] of fixed) {
    addWords(cursor, start);
    costs.set(Math.max(cursor, start), 12);
    cursor = Math.max(cursor, end);
    costs.set(cursor, 12);
  }
  addWords(cursor, text.length);
  // 标点、空格之后永远是候选位置，不依赖分词结果
  for (const m of text.matchAll(new RegExp(`[${CJK_PUNCT}\\s,!?;]+`, 'gu'))) costs.set(m.index + m[0].length, 12);
  costs.delete(0);
  costs.delete(text.length);

  for (const pos of [...costs.keys()]) {
    const before = text.slice(0, pos);
    const prev = before.trimEnd();
    const next = text.slice(pos);
    const spaced = prev.length < before.length;
    // 新卡不能以标点或空格开头，也不能把左引号孤零零留在上一张
    if (/^[\s，。！？、；：）」』》】”’…—～·,!?;:%)]/u.test(next) || /[（「『《【“‘(]$/u.test(prev)) {
      costs.delete(pos);
      continue;
    }
    let cost = costs.get(pos);
    if (/[。！？!?；;][”’」』）)]*$/u.test(prev)) cost = 0;
    else if (/[，：,:][”’」』）)]*$/u.test(prev)) cost = 1;
    else if (/[…—～]$/u.test(prev)) cost = 2;
    else if (/、$/u.test(prev)) cost = 5;
    else if (spaced && /\p{Script=Han}$/u.test(prev) && /^\p{Script=Han}/u.test(next)) cost = 2;
    else if (/^(?:[的地得了着过吗呢吧啊呀们么嘛]|之前|之后|以前|以后|时候|来说|当中)/u.test(next) || /[在把被对给跟和与很最就才都也不没别是]$/u.test(prev)) cost = 40;
    else if (BREAK_AFTER_RE.test(prev) || BREAK_BEFORE_RE.test(next)) cost = 4;
    else if (/[了着过]$/u.test(prev)) cost = 22;
    costs.set(pos, cost);
  }

  const forbidInside = (start, end) => {
    for (let i = start + 1; i < end; i += 1) costs.delete(i);
  };
  for (const [start, end] of fixed) {
    forbidInside(start, end);
    // 「50 家｜门店」读着别扭，数量词尽量带上后面的名词
    if (text.slice(start, end) !== '一个' && /\d|百分|[一二两三四五六七八九十百千万亿]/u.test(text.slice(start, end)) && /^\p{Script=Han}/u.test(text.slice(end)) && costs.get(end) === 12) costs.set(end, 22);
  }
  for (const { raw, index } of extractNegations(text)) {
    const end = index + raw.length;
    forbidInside(index, end);
    const tail = text.slice(end);
    if (/^\s*[，。！？、；：,!?;]/u.test(tail) || !tail) continue;
    if (!(NEG_OPEN_RE.test(raw) && ADJUNCT_RE.test(tail))) {
      for (const pos of [end, end + (/^\s*/.exec(tail)?.[0].length ?? 0)]) costs.delete(pos);
    }
    // 否定的对象尽量与否定词同卡，遇到标点即止
    const scope = /^[^，。！？、；：,!?;]{0,5}/u.exec(tail)[0].length;
    for (let i = end + 1; i < end + scope; i += 1) if (costs.has(i)) costs.set(i, costs.get(i) + 15);
  }
  return costs;
}

/**
 * 把超长字幕拆成多张卡。只选断点，不增删改任何字符：cards.join('') === 原文。
 * 每张卡都 <= maxUnits；若不拆断专名或数字就做不到，返回空数组交人工处理。
 */
export function splitCaptionUnits(text, options = {}) {
  const source = String(text ?? '');
  const max = Math.round((typeof options === 'number' ? options : (options.maxUnits ?? DEFAULTS.maxUnits)) * 100);
  const rows = source.split(/(?<=\n)/);
  if (rows.length > 1) {
    const parts = rows.map((part) => splitCaptionUnits(part, { maxUnits: max / 100 }));
    return parts.some((p) => !p.length) ? [] : parts.flat();
  }
  if (measureLineUnits(source) <= max) return [source];

  const costs = breakCosts(source);
  const points = [0, ...[...costs.keys()].sort((a, b) => a - b), source.length];
  const best = points.map(() => ({ cost: Infinity, from: -1 }));
  best[0].cost = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    if (best[i].cost === Infinity) continue;
    for (let j = i + 1; j < points.length; j += 1) {
      const width = measureLineUnits(source.slice(points[i], points[j]));
      if (width > max) {
        if (width > max + 300) break;
        continue;
      }
      const slack = (max - width) / max;
      const cardCost = 3 + slack * slack * 4 + (width < 300 ? 8 : 0) + (width === 0 ? 100 : 0);
      const total = best[i].cost + cardCost + (costs.get(points[j]) ?? 0);
      if (total < best[j].cost) best[j] = { cost: total, from: i };
    }
  }
  if (best.at(-1).cost === Infinity) return [];
  const cards = [];
  for (let j = points.length - 1; j > 0; j = best[j].from) cards.unshift(source.slice(points[best[j].from], points[j]));
  return cards;
}

const showCards = (cards) =>
  cards.map((c, i) => `${'①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'[i] ?? `(${i + 1})`} ${c.trim()}（${fmtUnits(measureLineUnits(c))}）`).join(' / ');

/** 按画面上的每一行分别量宽；context 里可带上重说与片尾结果，避免给要删的字排版。 */
export function detectLineWidth(input, options = {}, context = {}) {
  const { cues } = asTranscript(input, options);
  const maxUnits = options.maxUnits ?? DEFAULTS.maxUnits;
  const max = Math.round(maxUnits * 100);
  const kept = new Map();
  for (const f of context.retakes ?? []) {
    if (f.kind === 'failed_retake' && f.details?.keptText) kept.set(f.cueIndexes[0], f.details.keptText);
  }
  const skip = new Set((context.tails ?? []).filter((f) => !f.details?.closer).flatMap((f) => f.cueIndexes));
  const findings = [];
  for (const cue of cues) {
    if (cue.kind !== 'speech' || skip.has(cue.index)) continue;
    cue.lines.forEach((line, i) => {
      const units = measureLineUnits(line);
      if (units < max - 50) return;
      const which = cue.lines.length > 1 ? `第 ${i + 1} 行` : '单行';
      const details = { line: i + 1, units: units / 100, maxUnits };
      if (units <= max) {
        findings.push(
          makeFinding(3, 'line_borderline', TAG_TEXT, [cue], {
            quote: line,
            suggestion: '可保留；若手机预览贴边，再按气口拆开',
            reason: `${which}约 ${fmtUnits(units)} 个字宽，贴近 ${maxUnits} 个字的上限`,
            minor: true,
            details,
          }),
        );
        return;
      }
      const afterCut = cue.lines.length === 1 ? kept.get(cue.index) : undefined;
      const target = afterCut ?? line;
      const cards = splitCaptionUnits(target, { maxUnits });
      let suggestion;
      if (!cards.length) suggestion = '不拆断专名或数字就压不进上限，请手工换行或缩小字号，原字保留';
      else if (cards.length === 1) suggestion = `先按 ① 删掉前半句，剩余「${cards[0].trim()}」（${fmtUnits(measureLineUnits(cards[0]))}）已在上限内`;
      else suggestion = `${afterCut ? '先按 ① 删掉前半句，剩余部分' : ''}按气口原字拆成 ${cards.length} 张：${showCards(cards)}`;
      findings.push(
        makeFinding(3, 'line_overlong', TAG_TEXT, [cue], {
          quote: line,
          suggestion,
          reason: `${which}约 ${fmtUnits(units)} 个字宽，超过竖屏 ${maxUnits} 个字的上限，容易缩字或撞上右侧按钮`,
          details: { ...details, cards, ...(afterCut ? { splitTarget: afterCut } : {}) },
        }),
      );
    });
  }
  return findings;
}

// ───────────────────────── 停顿与语速 ─────────────────────────

const SCREEN_RE = /(?:看(?:一下|到|这|下)?.{0,6}(?:图|表|屏幕|界面|画面|页面|数据|后台)|这张|这个(?:图|表|界面|页面)|屏幕|演示|点击|点开|打开)/u;

export function detectPauses(input, options = {}) {
  const { cues, hasTimestamps } = asTranscript(input, options);
  const pauseMs = options.pauseMs ?? DEFAULTS.pauseMs;
  const findings = [];
  const notes = [];

  for (const cue of cues) {
    for (const a of cue.annotations) {
      findings.push(
        makeFinding(2, 'annotated_pause_candidate', TAG_AUDIO, [cue], {
          quote: `文字标注「${a.raw}」`,
          suggestion: '先听原声核实有没有这段停顿，再决定是否收紧；这行标注不要当成台词上屏',
          reason: `${a.ms === null ? '标注没写时长' : `约 ${fmtSeconds(a.ms)} 秒只来自文字标注`}，需音频核实`,
          weight: a.ms !== null && a.ms > LONG_PAUSE_MS ? WEIGHTS.long_pause : WEIGHTS.annotated_pause_candidate,
          details: { annotatedMs: a.ms, source: 'text_annotation' },
        }),
      );
    }
  }
  if (!hasTimestamps) return { findings, notes: [NO_TIMECODE_NOTE] };

  const pushGap = (gapMs, first, last, startMs, endMs, where) => {
    const screen = SCREEN_RE.test(first.spoken);
    if (gapMs > LONG_PAUSE_MS) {
      findings.push(
        makeFinding(2, 'long_pause', TAG_SCREEN_AUDIO, [first, last], {
          startMs,
          endMs,
          between: first !== last,
          quote: `${where}空白 ${fmtSeconds(gapMs)} 秒`,
          suggestion: '建议核对是否为录屏展示/图表留白，纯空白可收紧至 0.3s 左右 [需看画面/回听]',
          reason: screen
            ? `前一句「${clip(first.spoken, 14)}」在带观众看画面，这段很可能是留给观众看的，先别剪`
            : '空白超过 1.5 秒容易拖节奏，但字幕里看不出画面在做什么',
          details: { gapMs, screenHint: screen },
        }),
      );
    } else {
      findings.push(
        makeFinding(2, 'pause_candidate', TAG_AUDIO, [first, last], {
          startMs,
          endMs,
          between: first !== last,
          quote: `${where}空白 ${fmtSeconds(gapMs)} 秒`,
          suggestion: '建议收紧至 0.25–0.35s 自然气口 [需回听]',
          reason: '比正常换气略长；若是讲完重点的留白可以保留',
          details: { gapMs, screenHint: screen },
        }),
      );
    }
  };

  const timed = cues.filter((c) => c.startMs !== null && c.endMs !== null && c.endMs >= c.startMs);
  const gaps = [];
  let latest = timed[0];
  for (const cue of timed.slice(1)) {
    const gapMs = cue.startMs - latest.endMs;
    gaps.push(gapMs);
    if (gapMs >= pauseMs) pushGap(gapMs, latest, cue, latest.endMs, cue.startMs, '两条字幕之间');
    if (cue.endMs > latest.endMs) latest = cue;
  }
  if (gaps.length && gaps.filter((g) => g <= 50).length * 10 >= gaps.length * 9) notes.push(BACK_TO_BACK_NOTE);

  for (const cue of timed) {
    if (cue.kind !== 'speech') continue;
    const words = (cue.words ?? []).filter((w) => w.startMs !== null && w.endMs !== null);
    let innerGap = false;
    words.forEach((w, i) => {
      const prev = words[i - 1];
      if (!prev || w.startMs - prev.endMs < pauseMs) return;
      innerGap = true;
      pushGap(w.startMs - prev.endMs, cue, cue, prev.endMs, w.startMs, `句内「${prev.text.trim()}」与「${w.text.trim()}」之间`);
    });
    const durationMs = cue.endMs - cue.startMs;
    const units = speechUnits(cue.spoken);
    const rate = durationMs ? (units * 10) / durationMs : null; // 每秒多少个字宽
    const details = { durationMs, units: units / 100, unitsPerSecond: rate === null ? null : Number(rate.toFixed(2)) };
    if (!innerGap && durationMs >= 2500 && units * 10 < 2 * durationMs) {
      findings.push(
        makeFinding(2, 'hidden_pause', TAG_AUDIO, [cue], {
          quote: `「${clip(cue.spoken, 24)}」占了 ${fmtSeconds(durationMs)} 秒`,
          suggestion: '回听这一条，若句中有犹豫或空白，收紧到自然换气即可',
          reason: `每秒只有约 ${rate.toFixed(1)} 个字，句内可能藏着停顿`,
          details,
        }),
      );
    } else if (durationMs >= 500 && units * 10 > 9 * durationMs) {
      findings.push(
        makeFinding(2, 'speed_anomaly', TAG_AUDIO, [cue], {
          quote: `「${clip(cue.spoken, 24)}」只给了 ${fmtSeconds(durationMs)} 秒`,
          suggestion: '核对这条字幕的起止时间，别按这个时间码下刀',
          reason: `每秒约 ${rate.toFixed(1)} 个字，快过正常说话，多半是字幕时间被压缩`,
          details,
        }),
      );
    }
  }
  return { findings, notes };
}

// ───────────────────────── 重说、排比、强调、语气词 ─────────────────────────

const DELIM_RE = /[，。！？；：、!?;…\n]|—+|,(?!\d)|\.(?=\s|$)|:(?!\d)/uy;
const STRONG_MARKER_RE =
  /(?:[呃嗯啊哦唉哎额][，、,\s]*)+(?:不对不对|不对(?![称劲等外口])|不是不是|说错了|讲错了|重来|重新来|再来(?:一遍|一次))|(?:不对不对|我?(?:说|讲)错了|口误|我?重(?:来|说)(?:一遍|一次|一下)?|重新来(?:一遍|一次)?|再来(?:一遍|一次)|重录)(?=[，。！？；：、!?;,\s]|$)/uy;
const WEAK_MARKER_RE = /(?:不对|等一下|等等)(?=[，。！？；：、!?;,\s]|$)/uy;
const VOCAL_FILLER_RE = /[呃嗯唔]+/uy;
const EDGE_FILLER_RE = /(?:额+(?![度外头定])|啊+(?=[，。！？、,\s]|$)|(?:那个|这个)(?=[，。！？、,\s]|$))/uy;
const AFTER_VOCAL_RE = /(?:那个|这个)(?=[，。！？、,\s]|$|我|你|他|今天|就|其实|大家|然后)/uy;

const normalize = (text) => text.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();

/** 把字幕切成「分句 / 语气词 / 改口标记」流，后续判断都在这条流上做。 */
function clauseStream(cues) {
  const stream = [];
  cues.forEach((cue, cuePos) => {
    if (cue.kind !== 'speech') return;
    const text = cue.spoken;
    let start = 0;
    let i = 0;
    let boundary = true;
    let delim = '';
    const flush = (end) => {
      const raw = text.slice(start, end).trim();
      const norm = normalize(raw);
      if (norm) {
        const offset = start + (text.slice(start, end).length - text.slice(start, end).trimStart().length);
        stream.push({ type: 'clause', raw, norm, start: offset, end, cue, cuePos, delimBefore: delim });
      }
    };
    const pushMark = (type, raw) => {
      flush(i);
      stream.push({ type, raw, start: i, end: i + raw.length, cue, cuePos });
      i += raw.length;
      start = i;
      boundary = true;
      delim = '';
    };
    const at = (re) => {
      re.lastIndex = i;
      return re.exec(text)?.[0];
    };
    while (i < text.length) {
      const strong = (boundary || /[呃嗯啊哦唉哎]/u.test(text[i])) && at(STRONG_MARKER_RE);
      if (strong) {
        pushMark('marker', strong);
        continue;
      }
      const weak = boundary && at(WEAK_MARKER_RE);
      if (weak) {
        pushMark('weak_marker', weak);
        continue;
      }
      const filler = at(VOCAL_FILLER_RE) ?? (boundary ? at(EDGE_FILLER_RE) : undefined);
      if (filler) {
        pushMark('filler', filler);
        const demo = at(AFTER_VOCAL_RE);
        if (demo) pushMark('filler', demo);
        continue;
      }
      const stop = at(DELIM_RE);
      const gap = !stop && /\s/u.test(text[i]) && /\p{Script=Han}$/u.test(text.slice(0, i)) && /^\s+\p{Script=Han}/u.test(text.slice(i));
      if (stop || gap) {
        flush(i);
        delim = stop ?? ' ';
        i += delim.length;
        start = i;
        boundary = true;
        continue;
      }
      if (!/\s/u.test(text[i])) boundary = false;
      i += 1;
    }
    flush(text.length);
  });
  return stream;
}

function lcs(a, b) {
  let row = new Array(b.length + 1).fill(0);
  for (const ch of a) {
    const next = [0];
    for (let j = 0; j < b.length; j += 1) next.push(ch === b[j] ? row[j] + 1 : Math.max(row[j + 1], next[j]));
    row = next;
  }
  return row[b.length];
}

function compare(aText, bText) {
  const a = Array.from(aText);
  const b = Array.from(bText);
  let lcp = 0;
  while (lcp < a.length && lcp < b.length && a[lcp] === b[lcp]) lcp += 1;
  const ra = a.slice(lcp);
  const rb = b.slice(lcp);
  return {
    lcp,
    sim: lcs(a, b) / Math.max(1, Math.min(a.length, b.length)),
    restOverlap: ra.length && rb.length ? lcs(ra, rb) / Math.min(ra.length, rb.length) : 0,
    minLen: Math.min(a.length, b.length),
    sameLenSwap: a.length === b.length && a.filter((c, i) => c !== b[i]).length <= 2,
  };
}

const DANGLING_RE =
  /(?:因为|所以|但是|如果|而且|然后|就是|这个|那个|一个|的|和|跟|与|把|被|(?<![现存])在|(?<!不)对|从|是|就|(?<![重需主必])要|(?<![机社开年])会|(?<![功可性])能|可以|(?<![思理])想|很|最|聊|讲)$/u;
const DANGLING_SHORT_RE = /^(?:那|就|其实|所以|但是)?(?:我们?|你们?|他们?|今天|大家|咱们){1,3}$/u;
const EMPHATIC_RE = /^(?:千万|一定|绝对|必须|记住|注意|不要|别|很|太|真|非常|特别)/u;
const isDangling = (norm) => DANGLING_RE.test(norm) || DANGLING_SHORT_RE.test(norm);

function facts(raw) {
  return {
    numbers: extractNumbers(raw).map((n) => `${n.value}${n.percent ? '%' : ''}`),
    latin: extractLatin(raw),
    // 去掉「千万、绝对」这类加强语气，只比较真正的否定词
    negations: extractNegations(raw).map((n) => n.raw.replace(/^(?:千万|绝对|绝|从来|并|根本|一定)/u, '')).join('|'),
  };
}

/** 删掉 a 只留 b 会不会丢掉或改变数字、英文名、正反意思。 */
function factConflict(aRaw, bRaw) {
  const a = facts(aRaw);
  const b = facts(bRaw);
  const kinds = [];
  if (a.numbers.some((n) => !b.numbers.includes(n))) kinds.push('数字');
  if (a.latin.some((n) => !b.latin.includes(n))) kinds.push('英文名');
  if (a.negations !== b.negations) kinds.push('否定词');
  return kinds;
}

/** 同单位、只差整十倍（50/500），且有否定或改口在场。 */
function digitDropPair(aRaw, bRaw) {
  for (const x of extractNumbers(aRaw)) {
    for (const y of extractNumbers(bRaw)) {
      if (x.ordinal || y.ordinal || !x.unit || x.unit !== y.unit || x.value === y.value || !x.value || !y.value) continue;
      const ratio = Math.max(x.value, y.value) / Math.min(x.value, y.value);
      if (/^10+$/.test(String(ratio)) || extractNegations(aRaw + bRaw).length) return [x.raw, y.raw];
    }
  }
  return null;
}

const PAIR_ANCHORS = ['有的', '有些', '有人', '要么', '一边', '或者', '也许', '既', '没有', '为了', '可以', '不要', '别'];

/** 先锁住排比、递进、对照结构，后面找重说时直接绕开。 */
function parallelGroups(stream) {
  const clauses = stream.filter((s) => s.type === 'clause');
  const groups = [];
  const strongBetween = (a, b) => stream.slice(stream.indexOf(a) + 1, stream.indexOf(b)).some((s) => s.type === 'marker');
  const add = (members, name) => {
    const prev = groups.find((g) => g.members.some((m) => members.includes(m)));
    if (prev) prev.members = clauses.filter((c) => prev.members.includes(c) || members.includes(c));
    else groups.push({ members, name });
  };
  clauses.forEach((a, i) => {
    if (/越(?!来).{1,6}越/u.test(a.norm)) {
      const next = clauses[i + 1];
      add(next && /越(?!来).{1,6}越/u.test(next.norm) ? [a, next] : [a], '越…越…');
    }
    const near = clauses.slice(i + 1, i + 4);
    if (/^(?:其实|所以|但是?|而且)?(?:并)?不(?:是|在于|靠)/u.test(a.norm)) {
      for (const b of near) {
        if (strongBetween(a, b) || a.norm === b.norm) break;
        if (/^(?:也)?不(?:是|在于|靠)/u.test(b.norm)) {
          if (b.norm.startsWith(a.norm)) break;
          add([a, b], '不是…不是…而是');
          break;
        }
        if (/^(?:而是|而在于|是因为|靠的是|是)/u.test(b.norm)) {
          add([a, b], '不是…而是…');
          break;
        }
      }
    }
    const ordinal = /^第([一二三四五六七八九十\d]+)/u.exec(a.norm);
    if (ordinal) {
      const b = clauses.slice(i + 1, i + 10).find((c) => /^第[一二三四五六七八九十\d]+/u.test(c.norm));
      if (b && /^第([一二三四五六七八九十\d]+)/u.exec(b.norm)[1] !== ordinal[1]) add([a, b], '第一…第二…');
    }
    if (/^一方面/u.test(a.norm)) {
      const b = clauses.slice(i + 1, i + 6).find((c) => /^(?:另)?一方面/u.test(c.norm));
      if (b && b.norm !== a.norm) add([a, b], '一方面…另一方面…');
    }
    for (const anchor of PAIR_ANCHORS) {
      if (!a.norm.startsWith(anchor)) continue;
      const b = near.find((c) => c.norm.startsWith(anchor));
      if (!b || strongBetween(a, b) || a.norm.startsWith(b.norm) || b.norm.startsWith(a.norm)) continue;
      if (compare(a.norm, b.norm).restOverlap < 0.5) add([a, b], `${anchor}…${anchor}…`);
    }
  });
  return groups;
}

function sliceStream(from, to, cues) {
  // from 起点到 to 起点之间的原文，跨字幕时用「 / 」标出卡片边界
  if (from.cue === to.cue) return from.cue.spoken.slice(from.start, to.start).trim();
  return [
    from.cue.spoken.slice(from.start),
    ...cues.slice(from.cuePos + 1, to.cuePos).map((c) => c.spoken),
    to.cue.spoken.slice(0, to.start),
  ]
    .map((piece) => piece.trim())
    .filter(Boolean)
    .join(' / ');
}

const STUTTER_WORDS = '我们|你们|他们|这个|就是|然后|因为|所以|如果|但是|今天|其实|大家|可以|这样';
const STUTTER_RE = new RegExp(`(${STUTTER_WORDS})\\1+|([我你他这那就])\\2+(?=\\p{Script=Han})|(.{3,14}?)\\3+`, 'gu');

function inClauseStutters(clause) {
  const out = [];
  for (const m of clause.raw.matchAll(STUTTER_RE)) {
    const unit = m[1] ?? m[2] ?? m[3];
    if (new Set(unit).size < 2 && !m[2]) continue; // 哈哈哈、888
    if (m[3] && (extractNumbers(unit).length || /^[\s\dA-Za-z一]/u.test(unit))) continue; // 一百家一百家地跑
    const emphatic = m[3] && EMPHATIC_RE.test(unit) && measureLineUnits(unit) <= EMPHASIS_MAX && !isDangling(unit);
    out.push({ whole: m[0], unit, emphatic });
  }
  return out;
}

const cuesBetween = (a, b, cues) => cues.slice(a.cuePos, b.cuePos + 1).filter((c) => c.kind === 'speech');

export function detectRetakes(input, options = {}) {
  const { cues } = asTranscript(input, options);
  const stream = clauseStream(cues);
  const clauses = stream.filter((s) => s.type === 'clause');
  const position = new Map(stream.map((s, i) => [s, i]));
  const groups = parallelGroups(stream);
  const groupOf = new Map(groups.flatMap((g) => g.members.map((m) => [m, g])));
  const tailDuplicates = new Set(tailDuplicateCues(cues));
  const actions = []; // { type, from, keep, ... }，from/keep 为分句下标
  const usedMarkers = new Set();
  const inBlock = new Set(); // 整段重说里逐句对应的后一遍，不再逐句重复报

  const between = (i, j) => stream.slice(position.get(clauses[i]) + 1, position.get(clauses[j]));
  const hesitation = (j) => {
    const items = j ? between(j - 1, j) : stream.slice(0, position.get(clauses[j]));
    return {
      items,
      strong: items.some((s) => s.type === 'marker'),
      weak: items.some((s) => s.type === 'weak_marker'),
      filler: items.some((s) => s.type === 'filler'),
    };
  };

  for (let j = 1; j < clauses.length; j += 1) {
    const b = clauses[j];
    if (inBlock.has(j)) continue;
    if (tailDuplicates.has(b.cue)) continue; // 片尾回声归第 ③ 档，绝不能套「删前保后」删掉正文
    const hes = hesitation(j);
    const hesitant = hes.strong || hes.weak || hes.filler;
    for (let i = j - 1; i >= Math.max(0, j - 4); i -= 1) {
      const a = clauses[i];
      const adjacent = i === j - 1;
      const rel = compare(a.norm, b.norm);
      const aUnits = measureLineUnits(a.raw);
      const bUnits = measureLineUnits(b.raw);
      const same = a.norm === b.norm;
      const prefix = !same && b.norm.startsWith(a.norm);
      const act = (type, confidence, extra = {}) => {
        actions.push({ type, confidence, from: i, keep: j, hes, ...extra });
        if (hes.strong) hes.items.forEach((s) => usedMarkers.add(s));
      };

      if (!adjacent) {
        // 隔着分句的重来：要么有明确改口标记，要么整段从同一句重新开始
        const strongRestart = hes.strong && rel.lcp >= 4;
        const longRepeat = aUnits > EMPHASIS_MAX && (same || prefix || (rel.lcp >= 5 && rel.restOverlap >= 0.5));
        if (!strongRestart && !longRepeat) continue;
        if (groupOf.has(a) && groupOf.get(a) === groupOf.get(b) && !hes.strong) continue;
        const span = j - i;
        const block = Array.from({ length: span }, (_, k) => k).every((k) => {
          const x = clauses[i + k];
          const y = clauses[j + k];
          return y && (y.norm.startsWith(x.norm) || compare(x.norm, y.norm).sim >= 0.8);
        });
        const removed = clauses.slice(i, j).map((c) => c.raw).join('，');
        const retained = clauses.slice(j, j + span).map((c) => c.raw).join('，');
        const lost = factConflict(removed, retained);
        if (!lost.length && (block || hes.strong)) {
          act('failed_retake', hes.strong ? TAG_TEXT : TAG_AUDIO);
          if (block) for (let k = 1; k < span; k += 1) inBlock.add(j + k);
        } else act('repeat_candidate', TAG_AUDIO, { lost, distant: true });
        break;
      }

      if (same) {
        if (!hesitant && aUnits <= EMPHASIS_MAX && !isDangling(a.norm)) act('emphasis_protected', TAG_TEXT);
        else act('failed_retake', hesitant || isDangling(a.norm) ? TAG_TEXT : TAG_AUDIO);
        break;
      }
      if (!hesitant && a.norm.endsWith(b.norm) && b.norm.length >= 2 && bUnits <= EMPHASIS_MAX && !isDangling(b.norm)) {
        act('emphasis_protected', TAG_TEXT);
        break;
      }
      if (prefix) {
        if (a.norm.length === 1 && !/[我你他这那就]/u.test(a.norm)) continue;
        if (b.delimBefore === '、' && !hesitant) continue; // 会员、会员日、会员体系
        if (!hesitant && EMPHATIC_RE.test(a.norm) && aUnits <= EMPHASIS_MAX) act('emphasis_protected', TAG_TEXT);
        else if (hesitant || isDangling(a.norm) || aUnits > EMPHASIS_MAX) act('failed_retake', TAG_TEXT);
        else act('repeat_candidate', TAG_AUDIO);
        break;
      }

      const sameGroup = groupOf.has(a) && groupOf.get(a) === groupOf.get(b);
      if (sameGroup && !hes.strong) continue;

      const anchored = rel.lcp >= 2;
      const similar =
        (anchored && rel.restOverlap >= (hesitant ? 0.3 : 0.5)) ||
        (rel.minLen >= 5 && rel.sim >= (hesitant ? 0.6 : 0.8));
      const marked = hes.strong && (rel.lcp >= 1 || rel.sim >= 0.4);
      const conflict = factConflict(a.raw, b.raw);
      const digits = digitDropPair(a.raw, b.raw);
      const contrastSimilar = similar || marked || (rel.minLen >= 3 && rel.sim >= 0.6) || (rel.lcp >= 3 && conflict.some((k) => k !== '否定词'));
      if (digits || (conflict.length && contrastSimilar)) {
        act('number_or_polarity_contrast', digits || conflict.some((k) => k !== '否定词') || hesitant ? TAG_AUDIO : TAG_TEXT, {
          conflict: digits && !conflict.includes('数字') ? ['数字', ...conflict] : conflict,
          digits,
        });
        break;
      }
      if (!hesitant && (rel.sameLenSwap || (rel.lcp >= 3 && rel.restOverlap < 0.3)) && (anchored || rel.minLen >= 4)) {
        act('parallelism_protected', TAG_TEXT);
        break;
      }
      if (similar || marked) {
        // 只有普通「不对」时，可能是自问自答，留给人耳判断
        if (hes.strong || hes.filler) act('failed_retake', TAG_TEXT);
        else act('repeat_candidate', TAG_AUDIO);
        break;
      }
      if (hes.filler && anchored) {
        act('repeat_candidate', TAG_AUDIO, { rephrase: true });
        break;
      }
    }
  }

  // 连着重说三遍只报一条；已判重说的分句不再重复报对比
  const merged = [];
  for (const action of actions) {
    const prev = merged.at(-1);
    if (prev && prev.type === action.type && prev.keep >= action.from && /retake|emphasis|parallelism/.test(action.type)) {
      prev.keep = action.keep;
      if (action.confidence === TAG_AUDIO) prev.confidence = TAG_AUDIO;
      continue;
    }
    if (action.type === 'number_or_polarity_contrast' && prev?.type === 'failed_retake' && prev.keep === action.from && !action.digits) {
      action.hes.items.forEach((s) => usedMarkers.delete(s));
      continue;
    }
    merged.push(action);
  }

  const findings = [];
  for (const action of merged) {
    const a = clauses[action.from];
    const b = clauses[action.keep];
    const span = cuesBetween(a, b, cues);
    const base = { kept: b.raw };
    const quote = a.cue === b.cue ? a.cue.spoken : span.map((c) => c.spoken).join(' / ');
    if (action.type === 'failed_retake') {
      // 保留句后面紧跟的「啊不对」也是废话，一并提示
      const next = stream[position.get(b) + 1];
      const trailing = next?.type === 'marker' ? next : null;
      if (trailing) usedMarkers.add(trailing);
      const removed = sliceStream(a, b, cues);
      const sameCue = a.cue === b.cue;
      let keptText = sameCue ? a.cue.spoken.slice(0, a.start) + a.cue.spoken.slice(b.start) : undefined;
      if (keptText && trailing) {
        const cut = `${trailing.raw}${/^[，、,\s]*/u.exec(b.cue.spoken.slice(trailing.end))[0]}`;
        keptText = trailing.cue === b.cue ? keptText.replace(cut, '') : keptText;
      }
      findings.push(
        makeFinding(1, 'failed_retake', trailing ? TAG_AUDIO : action.confidence, span, {
          quote,
          suggestion: `删前保后：删去「${removed}」${trailing ? `和改口的「${trailing.raw}」` : ''}，保留「${keptText?.trim() ?? b.cue.spoken.slice(b.start).trim()}」`,
          reason: action.hes.strong || action.hes.filler || trailing
            ? '前半句没说好，带着语气词或改口从同一处重说，后一遍完整'
            : '同一句话紧挨着说了两遍，后一遍完整；下刀前听一下是不是有意重复',
          details: { ...base, removed, ...(keptText ? { keptText: keptText.trim() } : {}) },
        }),
      );
    } else if (action.type === 'repeat_candidate') {
      const warn = action.lost?.length ? `；两遍的${action.lost.join('、')}不一致，不能直接删` : '';
      findings.push(
        makeFinding(1, 'repeat_candidate', TAG_AUDIO, span, {
          quote,
          suggestion: `回听「${a.raw}」和「${b.raw}」：确是重说就删前保后，是列举、点题或呼应就都保留${warn}`,
          reason: action.rephrase ? '停顿后从同样的开头换了说法，只看文字分不清是重说还是并列' : '两处说法很接近，但只看文字不能断定是重说',
          details: { ...base, removedCandidate: a.raw },
        }),
      );
    } else if (action.type === 'number_or_polarity_contrast') {
      const what = action.conflict.join('、');
      const change = action.hes.strong || action.hes.weak;
      findings.push(
        makeFinding(3, 'number_or_polarity_contrast', action.confidence, span, {
          quote,
          suggestion: change
            ? `两句都先保留，回听确认本人改口后以哪个${what}为准，再决定是否删前一句`
            : `前后两句都保留，不按重说处理${action.digits ? `；「${action.digits[0]}」与「${action.digits[1]}」逐个对原声` : ''}`,
          reason: `两句很像，但${what}不同，删任何一句都可能改变意思`,
          details: { pair: [a.raw, b.raw], conflict: action.conflict, ...(action.digits ? { digits: action.digits } : {}) },
        }),
      );
    } else if (action.type === 'emphasis_protected') {
      findings.push(
        makeFinding(0, 'emphasis_protected', TAG_TEXT, span, {
          quote: `「${a.raw}，${b.raw}」`,
          suggestion: '保留，不按重说处理',
          reason: '短而完整的重复，是有意强调',
          details: { phrase: b.raw },
        }),
      );
    } else if (!groupOf.has(a) && !groupOf.has(b)) {
      findings.push(
        makeFinding(0, 'parallelism_protected', TAG_TEXT, span, {
          quote: clauses.slice(action.from, action.keep + 1).map((c) => `「${c.raw}」`).join(''),
          suggestion: '保留，不按重说处理',
          reason: '句式相同、内容不同，是排比或对照',
          details: { pattern: '同句式排比' },
        }),
      );
    }
  }
  for (const group of groups) {
    const a = group.members[0];
    const b = group.members.at(-1);
    findings.push(
      makeFinding(0, 'parallelism_protected', TAG_TEXT, cuesBetween(a, b, cues), {
        quote: group.members.map((c) => `「${c.raw}」`).join(''),
        suggestion: '保留，不按重说处理',
        reason: `「${group.name}」是有意的句式`,
        details: { pattern: group.name },
      }),
    );
  }

  for (const clause of clauses) {
    for (const { whole, unit, emphatic } of inClauseStutters(clause)) {
      findings.push(
        emphatic
          ? makeFinding(0, 'emphasis_protected', TAG_TEXT, [clause.cue], {
              quote: `「${whole}」`,
              suggestion: '保留，不按重说处理',
              reason: '短而完整的重复，是有意强调',
              details: { phrase: unit },
            })
          : makeFinding(1, 'failed_retake', isDangling(unit) || unit.length <= 2 ? TAG_TEXT : TAG_AUDIO, [clause.cue], {
              quote: clause.raw,
              suggestion: `「${whole}」只留一遍「${unit}」`,
              reason: '同一个词或半句当场连说，属于卡壳',
              details: { removed: whole.slice(0, whole.length - unit.length), kept: unit },
            }),
      );
    }
  }
  for (const s of stream) {
    if (s.type !== 'marker' || usedMarkers.has(s)) continue;
    findings.push(
      makeFinding(1, 'restart_marker', TAG_AUDIO, [s.cue], {
        quote: s.cue.spoken,
        suggestion: `回听「${s.raw}」前后，确认改口范围后删去说错的部分和这句标记`,
        reason: '出现明确的改口标记，但前后文字不够像，范围要靠耳朵定',
        details: { marker: s.raw },
      }),
    );
  }
  findings.push(...fillerRuns(stream));
  return findings;
}

/** 连着两个以上语气词才报；单个「呃」和「就是说」「然后」不动。 */
function fillerRuns(stream) {
  const findings = [];
  let run = [];
  const flush = () => {
    const vocal = run.some((s) => /[呃嗯唔额啊]/u.test(s.raw));
    if (run.length >= 2 && (vocal || new Set(run.map((s) => s.raw)).size === 1)) {
      const { cue } = run[0];
      const raw = cue.spoken.slice(run[0].start, run.at(-1).end);
      findings.push(
        makeFinding(2, 'filler_run', TAG_TEXT, [cue], {
          quote: `「${raw}」（${clip(cue.spoken, 20)}）`,
          suggestion: `删去「${raw}」，前后留一点自然换气`,
          reason: '连续语气词，没有实际意思',
          details: { fillers: run.map((s) => s.raw) },
        }),
      );
    }
    run = [];
  };
  for (const s of stream) {
    if (s.type === 'filler' && (!run.length || run[0].cue === s.cue)) run.push(s);
    else {
      flush();
      if (s.type === 'filler') run.push(s);
    }
  }
  flush();
  return findings;
}

// ───────────────────────── 数字、否定、同音词保护 ─────────────────────────

export function detectProtectedTerms(input, options = {}) {
  const { cues } = asTranscript(input, options);
  const findings = [];
  for (const cue of cues) {
    if (cue.kind !== 'speech') continue;
    const text = cue.spoken;

    const numbers = extractNumbers(text).filter(
      (n) =>
        !n.ordinal &&
        (n.percent ||
          n.scaled ||
          AMOUNT_UNIT_RE.test(n.unit) ||
          (n.unit === '年' ? n.value >= 1900 : DATE_UNIT_RE.test(n.unit)) || // 「三年」是时长，「2026 年」才是日期
          (n.value >= 10 && n.value % 10 === 0)),
    );
    if (numbers.length) {
      const raws = [...new Set(numbers.map((n) => n.raw))];
      findings.push(
        makeFinding(3, 'number_check', TAG_AUDIO, [cue], {
          quote: `${raws.map((r) => `「${r}」`).join('')}（${clip(text, 24)}）`,
          suggestion: '逐个对原声，听清前保持原样，不改数字',
          reason: '整十整百、百分比、金额和日期最容易少听一位，错一位意思就变了',
          details: { numbers: raws },
        }),
      );
    }

    for (const [heard, likely] of HOMOPHONES) {
      if (!text.includes(heard)) continue;
      const both = text.toLowerCase().includes(likely.toLowerCase());
      findings.push(
        makeFinding(3, 'homophone_suspect', TAG_AUDIO, [cue], {
          quote: `「${heard}」（${clip(text, 24)}）`,
          suggestion: `疑似“${likely}”，回听确认后再改；确认前字幕保留「${heard}」`,
          reason: both ? `同一句里已经出现「${likely}」，也可能是本人有意区分，默认不改` : '读音相近的行业词容易听错，但也可能就是本人的说法',
          details: { heard, likely, targetAlsoPresent: both },
        }),
      );
    }

    const words = [];
    let strong = false;
    for (const sentence of text.split(/(?<=[。！？!?])/u)) {
      const negations = extractNegations(sentence);
      words.push(...negations.map((n) => sentence.slice(n.index, n.index + n.raw.length + 5).replace(/[，。！？、；：,!?;].*$/u, '').trim()));
      if (negations.length >= 2 || negations.some((n) => /千万|绝/.test(n.raw)) || /不是.*(?:而是|是因为)/u.test(sentence)) strong = true;
    }
    if (words.length) {
      findings.push(
        makeFinding(3, 'negation_neighborhood', TAG_AUDIO, [cue], {
          quote: `${words.map((w) => `「${w}」`).join('')}（${clip(text, 24)}）`,
          suggestion: '否定词和它否定的内容整体保留，不删字、不拆到两张卡',
          reason: strong ? '一句里有双重或强烈否定，少一个字意思就反了' : '含否定词，漏字会把意思说反',
          minor: !strong,
          weight: strong ? WEIGHTS.negation_neighborhood : 0,
          details: { negations: words },
        }),
      );
    }
  }
  return findings;
}

// ───────────────────────── 片尾 ─────────────────────────

const TAIL_RE =
  /谢谢(?:大家|各位|您)?的?(?:观看|收看)|感谢(?:大家|各位|您)?的?(?:观看|收看)|字幕\s*由.*(?:提供|制作|生成)|字幕(?:制作|提供|志愿者)|(?:请不吝)?点赞.{0,4}(?:关注|订阅|转发)|thank\s*(?:you|s)|subtitles?\s+by|amara\.org/iu;
const CLOSER_RE = /今天就到这|就到这里|先到这|下期|下次|下周|再见|拜拜|我是|咱们/u;

function tailDuplicateCues(cues) {
  const speech = cues.filter((c) => c.kind === 'speech');
  return speech.slice(-2).filter((cue) => {
    const norm = normalize(cue.spoken);
    if (norm.length < 4) return false;
    const at = speech.indexOf(cue);
    return at > 0 && speech.slice(Math.max(0, at - 3), at).map((c) => normalize(c.spoken)).join('').endsWith(norm);
  });
}

export function detectTailCandidates(input, options = {}) {
  const { cues } = asTranscript(input, options);
  const speech = cues.filter((c) => c.kind === 'speech');
  let from = Math.max(0, speech.length - 2);
  for (let i = Math.max(1, speech.length - 4); i < from; i += 1) {
    const prev = speech[i - 1];
    if (prev.endMs !== null && speech[i].startMs !== null && speech[i].startMs - prev.endMs >= 5000) from = i;
  }
  const duplicates = new Set(tailDuplicateCues(cues));
  const findings = [];
  for (const cue of speech.slice(from)) {
    if (duplicates.has(cue)) {
      findings.push(
        makeFinding(3, 'tail_duplicate_candidate', TAG_AUDIO, [cue], {
          quote: cue.spoken,
          suggestion: TAIL_ADVICE,
          reason: '和前一句台词一字不差，可能是片尾安静处的识别回声；前一句正文保留',
          details: { match: 'duplicate', closer: false },
        }),
      );
      continue;
    }
    const match = TAIL_RE.exec(cue.spoken);
    if (!match) continue;
    const closer = CLOSER_RE.test(cue.spoken);
    findings.push(
      makeFinding(3, 'tail_hallucination_candidate', TAG_AUDIO, [cue], {
        quote: cue.spoken,
        suggestion: TAIL_ADVICE,
        reason: closer ? '含常见假字幕用语，但同句还有真人收尾的话，更像本人致辞' : '片尾安静处常被识别成这类客套话，但也可能真说了',
        details: { match: match[0], closer },
      }),
    );
  }
  return findings;
}

// ───────────────────────── 优先复查片段 ─────────────────────────

const REVIEW_SPAN_MAX_MS = 10_000;

/** 在 30 秒内的所有窗口里找加权分最高的一段；没有时间码时按连续文字圈定，不给秒数。 */
export function selectPriorityWindow(findings, input = {}) {
  const cues = asTranscript(input ?? {}, {}).cues;
  const scored = findings.filter((f) => f.weight > 0 && !f.minor);
  const summary = (list) => list.map((f) => ({ kind: f.kind, label: f.label, locator: f.locator, weight: f.weight, cueIndexes: f.cueIndexes }));

  const timed = scored
    .filter((f) => Number.isInteger(f.startMs) && Number.isInteger(f.endMs) && f.endMs >= f.startMs)
    // 超长空白只需要听它开始的地方
    .map((f) => ({ f, start: f.startMs, end: Math.min(f.endMs, f.startMs + REVIEW_SPAN_MAX_MS) }));
  const cueTimes = cues.filter((c) => c.startMs !== null && c.endMs !== null && c.endMs >= c.startMs);

  if (timed.length || cueTimes.length) {
    const mediaStart = Math.min(...cueTimes.map((c) => c.startMs), ...timed.map((t) => t.start));
    const mediaEnd = Math.max(...cueTimes.map((c) => c.endMs), ...timed.map((t) => t.end));
    if (!timed.length) {
      return { basis: 'timecode', startMs: mediaStart, endMs: Math.min(mediaEnd, mediaStart + WINDOW_MAX_MS), score: 0, findings: [] };
    }
    const byStart = [...timed].sort((a, b) => a.start - b.start || a.end - b.end);
    const byEnd = [...timed].sort((a, b) => a.end - b.end || a.start - b.start);
    let score = 0;
    let right = 0;
    let best = { score: -1, start: 0 };
    byStart.forEach((item, left) => {
      if (left > 0) score -= byStart[left - 1].f.weight;
      while (right < byEnd.length && byEnd[right].end <= item.start + WINDOW_MAX_MS) {
        score += byEnd[right].f.weight;
        right += 1;
      }
      if (score > best.score) best = { score, start: item.start };
    });
    const inside = timed.filter((t) => t.start >= best.start && t.end <= best.start + WINDOW_MAX_MS);
    let startMs = Math.min(...inside.map((t) => t.start));
    let endMs = Math.max(...inside.map((t) => t.end));
    if (endMs - startMs < WINDOW_MIN_MS) {
      endMs = Math.min(mediaEnd, startMs + WINDOW_MIN_MS);
      startMs = Math.max(mediaStart, endMs - WINDOW_MIN_MS);
    }
    const covered = timed.filter((t) => t.start >= startMs && t.end <= endMs).map((t) => t.f);
    return { basis: 'timecode', startMs, endMs, score: covered.reduce((s, f) => s + f.weight, 0), findings: summary(covered) };
  }

  if (!cues.length) return null;
  const weightAt = cues.map((c) => scored.filter((f) => f.cueIndexes[0] === c.index).reduce((sum, f) => sum + f.weight, 0));
  const unitsAt = cues.map((c) => measureLineUnits(c.spoken));
  let best = { score: -1, from: 0, to: 0, units: 0 };
  let left = 0;
  let units = 0;
  let score = 0;
  cues.forEach((_, right) => {
    units += unitsAt[right];
    score += weightAt[right];
    while (left < right && units > WINDOW_TEXT_UNITS) {
      units -= unitsAt[left];
      score -= weightAt[left];
      left += 1;
    }
    if (score > best.score) best = { score, from: left, to: right, units };
  });
  // 字数没用满就往后、再往前补上下文，听起来不突兀
  while (best.to + 1 < cues.length && best.units + unitsAt[best.to + 1] <= WINDOW_TEXT_UNITS) best.units += unitsAt[(best.to += 1)];
  while (best.from > 0 && best.units + unitsAt[best.from - 1] <= WINDOW_TEXT_UNITS) best.units += unitsAt[(best.from -= 1)];
  const chosen = new Set(cues.slice(best.from, best.to + 1).map((c) => c.index));
  const covered = scored.filter((f) => chosen.has(f.cueIndexes[0]));
  return {
    basis: 'text',
    startMs: null,
    endMs: null,
    from: cuePlace(cues[best.from]),
    to: cuePlace(cues[best.to]),
    score: covered.reduce((sum, f) => sum + f.weight, 0),
    findings: summary(covered),
  };
}

// ───────────────────────── 汇总与输出 ─────────────────────────

export function checkTranscript(input, options = {}) {
  const settings = { pauseMs: options.pauseMs ?? DEFAULTS.pauseMs, maxUnits: options.maxUnits ?? DEFAULTS.maxUnits };
  const transcript = asTranscript(input, { ...options, ...settings });
  const pauses = detectPauses(transcript, settings);
  const retakes = detectRetakes(transcript, settings);
  const tails = detectTailCandidates(transcript, settings);
  const all = [
    ...retakes,
    ...pauses.findings,
    ...detectProtectedTerms(transcript, settings),
    ...detectLineWidth(transcript, settings, { retakes, tails }),
    ...tails,
  ];
  const order = (f) => [f.tier, f.cueIndexes[0], f.startMs ?? 0];
  all.sort((x, y) => {
    const a = order(x);
    const b = order(y);
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  });
  const findings = all.filter((f) => f.tier > 0);
  const { cues } = transcript;
  const timed = cues.filter((c) => c.startMs !== null && c.endMs !== null);
  const singles = clauseStream(cues).filter((s) => s.type === 'filler' && /[呃嗯唔额]/u.test(s.raw)).length;
  const notes = [...transcript.notes, ...pauses.notes];
  if (singles) notes.push(`全篇「呃、嗯」类语气词共 ${singles} 处，只有连着出现的才列入第 ② 档，零星的可不剪`);
  return {
    tool: 'koubo-checkup',
    version: VERSION,
    readOnly: true,
    settings,
    input: {
      format: transcript.format,
      hasTimestamps: transcript.hasTimestamps,
      cueCount: cues.length,
      startMs: timed.length ? Math.min(...timed.map((c) => c.startMs)) : null,
      endMs: timed.length ? Math.max(...timed.map((c) => c.endMs)) : null,
      spokenUnits: cues.reduce((s, c) => s + speechUnits(c.spoken), 0) / 100,
      coverage: `已核对第 1–${cues.length} ${transcript.format === 'txt' ? '句' : '条'}，共 ${cues.length} ${transcript.format === 'txt' ? '句' : '条'}，零跳段`,
    },
    notes,
    findings,
    protected: all.filter((f) => f.tier === 0),
    priorityWindow: selectPriorityWindow(findings, transcript),
  };
}

const TIERS = [
  [1, '### ① 必改口误与失败重说'],
  [2, '### ② 建议收紧的长停顿与冗余气口'],
  [3, '### ③ 专名/数字/断句与末尾幻觉字幕核对（含 `9:16` 竖屏单行字数超长提醒）'],
];
const cell = (text) =>
  String(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/\s*\n\s*/g, ' ');
const EMPTY_TIER = '本档未发现异常，可原样保留。';

function minorRow(list, title, suggestion) {
  const places = list.map((f) => (f.startMs === null ? f.locator : `第 ${f.cueIndexes[0]} 条`));
  return `| ${cell([...new Set(places)].join('、'))} | ${title} | ${suggestion} | ${list[0].confidence} 汇总提示，不必逐条改 |`;
}

export function renderMarkdown(report) {
  const { input, findings, notes, priorityWindow: win } = report;
  const out = ['## 只读口播体检报告', ''];
  const range = input.startMs === null ? '无时间码' : `${fmtTime(input.startMs)} – ${fmtTime(input.endMs)}`;
  out.push(`**本次体检范围**：${input.format.toUpperCase()}，${range}，约 ${Math.round(input.spokenUnits)} 字；${input.coverage}。`);
  if (notes.length) out.push('', ...notes.map((n) => `- ${n}`));
  for (const [tier, title] of TIERS) {
    out.push('', title, '');
    const list = findings.filter((f) => f.tier === tier);
    if (!list.length) {
      out.push(EMPTY_TIER);
      continue;
    }
    out.push('| 位置 | 原句或现象 | 建议怎么改 | 原因 |', '| --- | --- | --- | --- |');
    for (const f of list.filter((x) => !x.minor)) {
      out.push(`| ${cell(f.locator)} | ${cell(f.quote)} | ${cell(f.suggestion)} | ${f.confidence} ${f.label}：${cell(f.reason)} |`);
    }
    const negations = list.filter((f) => f.minor && f.kind === 'negation_neighborhood');
    const borderline = list.filter((f) => f.minor && f.kind === 'line_borderline');
    if (negations.length) out.push(minorRow(negations, '含「不、没、别」等否定词', '改字幕或下刀时保持原样，别漏字'));
    if (borderline.length) out.push(minorRow(borderline, `单行贴近 ${report.settings.maxUnits} 个字宽的上限`, '可保留，手机预览贴边再拆'));
  }
  if (report.protected.length) {
    out.push('', '**已识别为有意表达，不建议剪：**', '');
    for (const f of report.protected) out.push(`- ${cell(f.locator)}：${cell(f.quote)}，${f.label}，${f.reason}。`);
  }
  out.push('', '### 优先复查片段建议（20–30 秒）', '');
  if (!win) {
    out.push('没有可复查的台词。');
  } else {
    if (win.basis === 'timecode') {
      const length = win.endMs - win.startMs;
      out.push(`- **先听哪一段**：${fmtTime(win.startMs)} – ${fmtTime(win.endMs)}（${fmtSeconds(length)} 秒${length < WINDOW_MIN_MS ? '，全片不足 20 秒，直接听完' : ''}）。`);
    } else {
      out.push(`- **先听哪一段**：从${win.from}到${win.to}。没有时间码，这里按连续文字圈定，实际时长以原声为准。`);
    }
    if (win.findings.length) {
      out.push('- **这一段集中了**：');
      for (const f of win.findings) out.push(`  - ${f.label}：${cell(f.locator)}`);
    } else {
      out.push('- 没有需要优先核对的疑点，抽听开头确认声音和字幕对得上即可。');
    }
  }
  return `${out.join('\n')}\n`;
}

// ───────────────────────── 命令行 ─────────────────────────

const USAGE =
  '用法：node scripts/koubo-checkup.mjs <文件.srt|vtt|txt|json|-> [--format markdown|json] [--json] [--pause-ms 800] [--max-units 12]';

function parseArgs(argv) {
  const args = { format: 'markdown', pauseMs: DEFAULTS.pauseMs, maxUnits: DEFAULTS.maxUnits, file: null, help: false };
  const queue = argv.flatMap((a) => (/^--[a-z-]+=/.test(a) ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a]));
  const positive = (name, raw, integer) => {
    const n = Number(raw);
    if (!raw || !Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) throw new Error(`${name} 需要一个正${integer ? '整' : ''}数`);
    return n;
  };
  while (queue.length) {
    const arg = queue.shift();
    if (arg === '--json') args.format = 'json';
    else if (arg === '--format') {
      args.format = queue.shift();
      if (!['markdown', 'json'].includes(args.format)) throw new Error('--format 只支持 markdown 或 json');
    } else if (arg === '--pause-ms') args.pauseMs = positive(arg, queue.shift(), true);
    else if (arg === '--max-units') args.maxUnits = positive(arg, queue.shift(), false);
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg !== '-' && arg.startsWith('-')) throw new Error(`不认识的参数：${arg}`);
    else if (args.file) throw new Error('一次只能体检一个文件');
    else args.file = arg;
  }
  return args;
}

function decode(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder('gb18030').decode(buffer); // 老剪辑软件导出的中文字幕常见
  }
}

async function readInput(file) {
  if (file !== '-') return readFileSync(file);
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
    if (!args.help && !args.file) throw new Error('缺少输入文件');
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  try {
    const text = decode(await readInput(args.file));
    const report = checkTranscript(text, {
      pauseMs: args.pauseMs,
      maxUnits: args.maxUnits,
      ...(/\.json$/i.test(args.file) ? { format: 'json' } : {}),
    });
    process.stdout.write(args.format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report));
  } catch (error) {
    process.stderr.write(`体检失败：${error.message}\n`);
    process.exitCode = 1;
  }
}

// 技能常以软链接方式安装，要按真实路径比对
function isEntrypoint() {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isEntrypoint()) await main();
