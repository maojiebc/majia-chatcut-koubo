#!/usr/bin/env node
// 【马甲实战】ChatCut口播 —— 只读口播体检引擎
// 只用 Node 标准库；只读输入、只写 stdout/stderr；不写文件、不联网、不起子进程。
// 时间一律用整数毫秒，字宽一律用整数百分位（100 = 1.0 个汉字宽）。

import { readFileSync, realpathSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const VERSION = '2.3.0';

export const TAG_TEXT = '[文本可确认]';
export const TAG_AUDIO = '[需回听]';
export const TAG_SCREEN = '[需看画面]';
export const TAG_SCREEN_AUDIO = '[需看画面/回听]';

export const TAIL_ADVICE =
  '回听片尾原声：若本人未说（属静音区识别幻觉）则整卡删除；若为真实收尾致辞则保留 [需回听]';
export const NO_TIMECODE_NOTE = '无时间码，停顿与语速需回听原声确认';
export const BACK_TO_BACK_NOTE = '字幕首尾紧接，句间真实气口需结合原声或句内低语速判断';

const DEFAULTS = Object.freeze({ pauseMs: 800, maxUnits: 12 });
const isPortrait = (maxUnits) => maxUnits === DEFAULTS.maxUnits;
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
  dialogue_echo_protected: 0,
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
  dialogue_echo_protected: '对话呼应',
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

// 繁体稿只在「比对」时按简体看，引用、拆卡和报告里的字一律用原文。
// 两串等长、一字对一字，所以换完以后每个字的位置不变。
const TRAD_CHARS =
  '這個們來說時會對沒還過後為麼樣兩萬億謝觀訂閱讚贊錯點關開門間問聽講話語請讓認識記計設許該誰課調談論證評試詞譯議護變讀贏費資買賣貴質購賺賠賬帳錢銷鋪銀鏡鐘鍵錄鏈長張場塊壞聲處備夠夢頭實寫專導將幫幹廣應當從總態戰擊據擴數斷於無現產畫盡碼確離種稱積競節簡類級紅約純紙細終組經結給絕統網緊線練縣績續維繼義習聯職腦臉與興舉舊藝號補裝視親覺覽規觸訊訓註詳誤豐負財貨責貼貿賽贈趕車軟轉輕輸辦進運達遠適選邊鄉醫釋裡裏鐵閉閒陽隊際陳陸險隨雖雙雜難電靜響頁項順須預領題顏願顯風飛飯養館馬驗體黨齊龍歡歲歷曆殺氣決況準滿漢濟灣熱燈營爭爾牆獎獨獲環屬島師幣帶幾庫廠彈強徑復複徵慶憶懷戲戶擁擇擔損搶換揮撥攝敗敵樓標樹橋機檔檢權歐殘匯區協單嚴國圍園圖團壓報墊壯夥奪奮婦媽嬰孫學寶審寬層屆嶺廳彎徹恆悅惡愛憑懶戀攤擺擾晉暫書東條棄極榮構槍樂歸殼毀沖衝淚測湯溝滅漲潔澤濃濕瀏灑災煉煩燒爛牽犧狀猶獄瑪異療發髮盜監盤眾睜瞞礎礙禮禍稅穩窮筆築簽籃糧紀紛納紹絡絲綜綠編緣縮縱織繞罰羅聖聰肅脈腳膽臨艦莊華萊葉蓋蔣薦藍藥蘇蘭虛蟲術衛襲訪詢誠誇誘諮謀謂謹譜貓貢貧貪賀賓賞賴趨跡蹟踐軍軌較載輔輛輪輯轟辭農遲遷遺郵鄧鄭醜釣鈔鋼錦鍋鎖鎮鑑鑽閃闆闊闖陣陰隱雞霧韓頂頓頗頻顆額顧飄飲飾餅餓餘駕駐騎騙驅驚鬆鬧魚鮮鳥鹽麥麵黃齡齒傳傷價優儀側偉倆倉儲兒內冊凍劃劇劉創務動勝勞勢勵勸卻參吳員啟喚喪嗎嘆嘗噴嚇囑堅執壽夾奧妝娛寧尋屍屢崗廟廢彙欄鈴鐺妳佔佈週遊雲誌範嚮儘迴臺檯颱鬥穀鬍製係隻靈麗鳳僅僱凱別劍勁厲壇奬孃尷徬憂懼撐擠攜曉棟楊橫歎殲潛濾瀾煙爺瑣畢瘋癢皺瞭礦竊簾籌糾紮絨綁綱緒緩繩繳罷聾膚膠臟髒艙薩藉蠟蠻襯訴詐誕諒謊譽贖趙躍軀輝轄辯逕遞邏醞釀鈕鉤銳鋒錶鏽鑰閘闡隴顛饒駁騰驕驟鬱鴨鵝鷹齋';
const SIMP_CHARS =
  '这个们来说时会对没还过后为么样两万亿谢观订阅赞赞错点关开门间问听讲话语请让认识记计设许该谁课调谈论证评试词译议护变读赢费资买卖贵质购赚赔账帐钱销铺银镜钟键录链长张场块坏声处备够梦头实写专导将帮干广应当从总态战击据扩数断于无现产画尽码确离种称积竞节简类级红约纯纸细终组经结给绝统网紧线练县绩续维继义习联职脑脸与兴举旧艺号补装视亲觉览规触讯训注详误丰负财货责贴贸赛赠赶车软转轻输办进运达远适选边乡医释里里铁闭闲阳队际陈陆险随虽双杂难电静响页项顺须预领题颜愿显风飞饭养馆马验体党齐龙欢岁历历杀气决况准满汉济湾热灯营争尔墙奖独获环属岛师币带几库厂弹强径复复征庆忆怀戏户拥择担损抢换挥拨摄败敌楼标树桥机档检权欧残汇区协单严国围园图团压报垫壮伙夺奋妇妈婴孙学宝审宽层届岭厅弯彻恒悦恶爱凭懒恋摊摆扰晋暂书东条弃极荣构枪乐归壳毁冲冲泪测汤沟灭涨洁泽浓湿浏洒灾炼烦烧烂牵牺状犹狱玛异疗发发盗监盘众睁瞒础碍礼祸税稳穷笔筑签篮粮纪纷纳绍络丝综绿编缘缩纵织绕罚罗圣聪肃脉脚胆临舰庄华莱叶盖蒋荐蓝药苏兰虚虫术卫袭访询诚夸诱咨谋谓谨谱猫贡贫贪贺宾赏赖趋迹迹践军轨较载辅辆轮辑轰辞农迟迁遗邮邓郑丑钓钞钢锦锅锁镇鉴钻闪板阔闯阵阴隐鸡雾韩顶顿颇频颗额顾飘饮饰饼饿余驾驻骑骗驱惊松闹鱼鲜鸟盐麦面黄龄齿传伤价优仪侧伟俩仓储儿内册冻划剧刘创务动胜劳势励劝却参吴员启唤丧吗叹尝喷吓嘱坚执寿夹奥妆娱宁寻尸屡岗庙废汇栏铃铛你占布周游云志范向尽回台台台斗谷胡制系只灵丽凤仅雇凯别剑劲厉坛奖娘尴彷忧惧撑挤携晓栋杨横叹歼潜滤澜烟爷琐毕疯痒皱了矿窃帘筹纠扎绒绑纲绪缓绳缴罢聋肤胶脏脏舱萨借蜡蛮衬诉诈诞谅谎誉赎赵跃躯辉辖辩径递逻酝酿钮钩锐锋表锈钥闸阐陇颠饶驳腾骄骤郁鸭鹅鹰斋';
const TRAD_MAP = new Map(Array.from(TRAD_CHARS, (ch, i) => [ch, SIMP_CHARS[i]]));
const TRAD_RE = new RegExp(`[${TRAD_CHARS}]`, 'gu');
const simplify = (text) => String(text ?? '').replace(TRAD_RE, (ch) => TRAD_MAP.get(ch));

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

// 「个」后面紧跟的亿、万是数值的一部分；「三个亿万富翁」「两个万达广场」不是
const GE_SCALE_RE = /^(?:亿(?!万)|万(?![一达科能事物象里岁古众家福豪宝分千]))/u;

/** 抽取有事实意义的数字；「一个」「千万不要」「万一」「十分重要」这类非数字用法不算。 */
function extractNumbers(text) {
  const out = [];
  const probe = simplify(text);
  for (const m of probe.matchAll(NUMBER_RE)) {
    const g = m.groups;
    const after = probe.slice(m.index + m[0].length);
    const item = { raw: text.slice(m.index, m.index + m[0].length).trim(), index: m.index, length: m[0].length, unit: '', ordinal: false, percent: false };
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
        if (!g.cord && !(g.cunit === '个' && GE_SCALE_RE.test(after))) continue;
      } else if (cn.length === 1 && !g.cunit) continue;
      item.value = cnToNumber(cn);
      item.unit = g.cunit ?? '';
      item.ordinal = Boolean(g.cord);
      item.scaled = /[百千万亿]/.test(cn);
    }
    if (!Number.isFinite(item.value)) continue;
    // 「三个亿」「3个亿」里的「个」不是量词，说的就是 3 亿
    const scale = !item.ordinal && item.unit === '个' ? GE_SCALE_RE.exec(after)?.[0] : null;
    if (scale) {
      const money = /^(?:元|块钱|块)/u.exec(after.slice(1))?.[0] ?? '';
      item.value *= multiplier(scale);
      item.unit = money;
      item.scaled = true;
      item.length += 1 + money.length;
      item.raw = text.slice(m.index, m.index + item.length).trim();
    }
    out.push(item);
  }
  return out;
}

const NEGATION_EXCEPTIONS =
  /[啊哦呃嗯额唉哎]不对|特别|区别|分别|级别|类别|性别|辨别|识别|个别|告别|别人|别的|别墅|别名|无论|无线|非常|除非|非洲|是非|未来|不过|不但|不仅|不光|不断|不管|不错|不好意思|差不多|了不起|对不起|([是要能会好对行])不\1|有没有|沉没/gu;
const NEGATION_RE =
  /(?:千万|绝对|绝|从来|并|根本|一定)?(?:不是|不要|不能|不会|不用|不该|不可以|不可|不得|不想|不在|没有|没|别|不|无|非|勿|未)/gu;

function extractNegations(text) {
  const masked = simplify(text).replace(NEGATION_EXCEPTIONS, (s) => '＿'.repeat(s.length));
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
// 输入法、编辑器常把 --> 自动改成 –> —> -> →：两头都是带毫秒的完整时间码时，照样当时间行读
const FULL_TIME = '(\\d{1,3}):(\\d{1,2}):(\\d{2})[,.](\\d{1,3})';
const LOOSE_TIMING_RE = new RegExp(`^\\s*${FULL_TIME}\\s*(?:[-–—−]{1,3}>|→|⟶)\\s*${FULL_TIME}(?:\\s.*)?$`);
const LOOSE_ARROW_NOTE = '时间行的箭头不是标准的 -->（多半被输入法或编辑器自动改成了 –> 或 ->），已照常按时间码读取；导入剪辑软件前建议改回 -->';
const ANNOTATION =
  '[（(\\[【]\\s*(?:停顿|静音|空白|沉默|留白|pause|silence)\\s*(?:约|大约)?\\s*(?:(\\d+(?:\\.\\d+)?)\\s*(毫秒|秒钟|秒|ms|sec|s))?\\s*[）)\\]】]';
const ANNOTATION_RE = new RegExp(ANNOTATION, 'giu');
const ANNOTATION_ONLY_RE = new RegExp(`^\\s*${ANNOTATION}\\s*[。.]?\\s*$`, 'iu');
const SOUND_ONLY_RE = /^\s*[（(\[【♪]\s*(?:音乐|掌声|笑声|背景音乐|music|applause|laughter)?\s*[）)\]】♪]\s*$/iu;

function toMs(h, m, s, frac) {
  return ((Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number((frac ?? '0').padEnd(3, '0'));
}

function parseTiming(line) {
  const m = TIMING_RE.exec(line) ?? LOOSE_TIMING_RE.exec(line);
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
    ...(partial.speaker ? { speaker: partial.speaker } : {}),
    ...(partial.autoSplit ? { autoSplit: true } : {}),
  };
}

// 行首的说话人标记。只认机器导出里常见的写法，免得把「注意：」「第一：」当成人名
const SPEAKER_LABEL_RE =
  /^\s*((?:说话人|發言人|发言人|讲话人|Speaker)\s*[0-9A-Za-z一二三四五六七八九十]{1,3}|主持人|嘉宾|嘉賓|记者|記者|采访者|受访者|旁白)\s*[:：]/iu;
const labelSpeaker = (line) => SPEAKER_LABEL_RE.exec(line ?? '')?.[1].replace(/\s+/g, '') ?? null;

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
    const body = lines.slice(i + 1, end).map((l) => stripMarkup(l, false));
    const speaker = labelSpeaker(body.find((l) => l.trim()));
    return { ...timing, lines: body, ...(speaker ? { speaker } : {}) };
  });
}

// YouTube 自动字幕：行内带逐词时间（<00:00:00.500>），每句会在相邻几条里滚动着重复出现
const ROLL_UP_RE = /<\d{1,2}:\d{2}(?::\d{2})?\.\d{3}>/;
const ROLL_UP_NOTE = '这份 VTT 是滚动字幕（自动字幕常见：同一句会在相邻几条里重复显示），已把滚动重复的行去掉，每句只算一遍';

function parseVtt(lines, notes = []) {
  const cues = [];
  let block = [];
  const flush = () => {
    const at = block.findIndex((l) => parseTiming(l));
    if (at >= 0 && !/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(block[0])) {
      const raw = block.slice(at + 1);
      const body = raw.map((l) => stripMarkup(l, true));
      // <v 主持人> 是 VTT 自带的说话人标记
      const voice = /<v(?:\.[^\s>]*)?\s+([^>]+)>/iu.exec(raw.join('\n'))?.[1].trim();
      const speaker = voice || labelSpeaker(body.find((l) => l.trim()));
      cues.push({ ...parseTiming(block[at]), lines: body, ...(speaker ? { speaker } : {}) });
    }
    block = [];
  };
  for (const line of lines) {
    if (line.trim()) block.push(line);
    // 时间行后面紧跟着只有空格的一行，是这一条的占位行，不是条与条之间的空行
    else if (line && block.length && parseTiming(block.at(-1))) continue;
    else flush();
  }
  flush();
  if (!lines.some((l) => ROLL_UP_RE.test(l))) return cues;
  // 滚动字幕：每条的第一行是上一条的最后一行（原样再显示一遍），去掉它；剩不下新内容的过渡条整条不要
  const fresh = [];
  let lastLine = null;
  for (const cue of cues) {
    const shown = cue.lines.filter((l) => l.trim());
    const rest = shown.length && shown[0].trim() === lastLine ? shown.slice(1) : shown;
    if (shown.length) lastLine = shown.at(-1).trim();
    if (rest.length) fresh.push({ ...cue, lines: rest });
  }
  if (fresh.length < cues.length || fresh.some((c, i) => c.lines.length !== cues[i]?.lines.filter((l) => l.trim()).length)) notes.push(ROLL_UP_NOTE);
  return fresh;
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

const CLOCK_RE = new RegExp(`^\\s*${TIME}\\s*$`);
const clockMs = (value) => {
  const m = CLOCK_RE.exec(value);
  return m ? toMs(m[1], m[2], m[3], m[4]) : null;
};

// 飞书妙记这类工具导出的文字稿：文首有日期和时长、关键词，正文每段前有一行「说话人 1 00:03」。
// 这些行不是台词。只跳过格式非常确定的，拿不准的一律当正文。
const EXPORT_DATE_RE =
  /^\d{4}年\d{1,2}月\d{1,2}日\s*(?:(?:上午|下午|凌晨|中午|晚上)?\s*\d{1,2}:\d{2}(?::\d{2})?)?\s*(?:[|｜]\s*(?:\d+\s*(?:小时|小時|分钟|分鐘|秒)\s*)+)?$/u;
const EXPORT_HEADING_RE = /^(关键词|關鍵詞|文字记录|文字記錄)\s*[:：]$/u;
const CLOCK = '(?:\\d{1,2}:)?\\d{1,2}:\\d{2}';
const SPEAKER_TIME_RE = new RegExp(
  `^((?:说话人|發言人|发言人|讲话人|Speaker)\\s*[0-9A-Za-z一二三四五六七八九十]{1,3})\\s+(${CLOCK})$`,
  'iu',
);
const NAME_TIME_RE = new RegExp(`^([^\\s\\d\\p{P}]{1,12}(?:\\s[^\\s\\d\\p{P}]{1,8})?)\\s+(${CLOCK})$`, 'u');

function parseTxt(lines) {
  const rows = lines.map((l) => l.trim());
  // 实名的说话人行（老陈 00:03）容易和正文撞：要单独成段、成组出现、时间一路往后才认
  const named = [];
  rows.forEach((row, i) => {
    const m = NAME_TIME_RE.exec(row);
    if (m && !rows[i - 1] && rows[i + 1] && !NAME_TIME_RE.test(rows[i + 1])) named.push({ i, ms: clockMs(m[2]) });
  });
  const trusted = new Set(named.length >= 2 && named.every((n, k) => !k || n.ms >= named[k - 1].ms) ? named.map((n) => n.i) : []);

  const cues = [];
  let skipped = 0;
  let paragraph = 0;
  let inHead = true;
  let segment = null;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;
    const mark = SPEAKER_TIME_RE.exec(row) ?? (trusted.has(i) ? NAME_TIME_RE.exec(row) : null);
    if (mark) {
      segment = { speaker: mark[1].replace(/\s+/g, ''), aboutMs: clockMs(mark[2]) };
      skipped += 1;
      inHead = false;
      continue;
    }
    if (inHead && EXPORT_DATE_RE.test(row) && /[:|｜]/u.test(row)) {
      skipped += 1;
      continue;
    }
    const heading = inHead ? EXPORT_HEADING_RE.exec(row) : null;
    if (heading) {
      skipped += 1;
      // 关键词的内容在下一行，是一串用顿号、逗号或空格隔开的词，不是句子
      const next = rows.findIndex((r, k) => k > i && r);
      const listed =
        next > 0 &&
        /^[关關]/u.test(heading[1]) &&
        !/[。！？!?]/u.test(rows[next]) &&
        !SPEAKER_TIME_RE.test(rows[next]) &&
        !trusted.has(next) &&
        Array.from(rows[next]).length <= 120 &&
        (/[、，,;；\s]/u.test(rows[next]) || Array.from(rows[next]).length <= 12);
      if (listed) {
        skipped += 1;
        i = next;
      }
      continue;
    }
    inHead = false;
    paragraph += 1;
    const speaker = segment?.speaker ?? labelSpeaker(row);
    const about = segment && segment.aboutMs !== null ? { aboutMs: segment.aboutMs } : {};
    splitSentences(row).forEach((sentence, k) => {
      cues.push({ text: sentence, place: { paragraph, sentence: k + 1, ...about }, ...(speaker ? { speaker } : {}) });
    });
  }
  const notes = [];
  if (skipped) notes.push(`已跳过 ${skipped} 行导出信息（日期、关键词、说话人标记这类），它们不算台词`);
  if (cues.some((c) => c.place.aboutMs !== undefined)) {
    notes.push('说话人标记里的时间只到每段开头，位置写成「约 00:15 起」这样；句间停顿仍需回听原声确认');
  }
  return { cues, notes };
}

/** ASS/SSA 字幕：只取每条对白的起止时间、说话人和文字，样式与特效代码不要。 */
function parseAss(lines) {
  let cols = { start: 1, end: 2, name: 4, text: 9 };
  const cues = [];
  const seen = new Set();
  for (const line of lines) {
    const format = /^\s*Format:\s*(.+)$/iu.exec(line);
    if (format) {
      const names = format[1].split(',').map((s) => s.trim().toLowerCase());
      // 样式段也有 Format 行，带 Start 和 Text 的才是对白的列定义
      if (names.includes('start') && names.includes('end') && names.at(-1) === 'text') {
        cols = {
          start: names.indexOf('start'),
          end: names.indexOf('end'),
          name: Math.max(names.indexOf('name'), names.indexOf('actor')),
          text: names.length - 1,
        };
      }
      continue;
    }
    const row = /^\s*Dialogue:\s*(.*)$/iu.exec(line);
    if (!row) continue;
    const parts = row[1].split(',');
    if (parts.length <= cols.text) continue;
    const startMs = clockMs(parts[cols.start]);
    const endMs = clockMs(parts[cols.end]);
    const body = parts.slice(cols.text).join(',');
    if (startMs === null || endMs === null || /\{[^}]*\\p[1-9]/u.test(body)) continue; // \p1 起是绘图指令，不是字
    // 特效字幕常把同一句叠好几层，只留一份
    const key = `${startMs}|${endMs}|${body}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const speaker = cols.name >= 0 ? parts[cols.name].trim() : '';
    cues.push({
      startMs,
      endMs,
      lines: body.replace(/\\h/g, ' ').split(/\\[Nn]/).map((l) => stripMarkup(l, false)),
      ...(speaker ? { speaker } : {}),
    });
  }
  return cues.sort((a, b) => a.startMs - b.startMs);
}
const isAss = (text, lines) =>
  /^\s*\[Script Info\]/imu.test(text) || lines.some((l) => /^\s*Dialogue:\s*[^,]*,\s*\d+:\d{2}:\d{2}[.:]\d{1,3}\s*,/iu.test(l));

const LRC_TAG = '\\[(\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d{1,3})?)\\]';
const LRC_LINE_RE = new RegExp(`^\\s*((?:${LRC_TAG}\\s*)+)(.*)$`);
export const LRC_NOTE = 'LRC 每句只有开始时间：结束时间按下一句的开始算，句间有没有停顿看不出来，需回听原声确认';

/** LRC 歌词式字幕：每行只有开始时间。一句的结束只记到下一句开始，不另外估。 */
function parseLrc(lines) {
  const rows = [];
  for (const line of lines) {
    const m = LRC_LINE_RE.exec(line);
    if (!m) continue; // [ti:标题] 这类说明行
    for (const tag of m[1].matchAll(new RegExp(LRC_TAG, 'g'))) {
      const startMs = clockMs(tag[1]);
      if (startMs !== null) rows.push({ startMs, text: stripMarkup(m[3], false) });
    }
  }
  rows.sort((a, b) => a.startMs - b.startMs);
  // 没有文字的时间行是上一句的收尾标记，本身不算一条
  return rows
    .map((row, i) => ({ startMs: row.startMs, endMs: rows[i + 1]?.startMs ?? row.startMs, lines: [row.text] }))
    .filter((cue) => cue.lines[0].trim());
}

// JSON 字段名不分大小写、下划线：start_time、startTime、StartTime 是同一个
const jsonKey = (key) => key.toLowerCase().replace(/[_\-\s]/g, '');
const jsonView = (item) => new Map(Object.entries(item).map(([key, value]) => [jsonKey(key), { key, value }]));
const TEXT_KEYS = ['text', 'word', 'content', 'sentence', 'transcript', 'displaytext', 'utterance'];
const SPEAKER_KEYS = ['speaker', 'speakername', 'speakerid', 'spk', 'role'];
// [字段名, 单位]：ms 毫秒、s 秒、? 没写单位（whisper 用秒，飞书妙记、讯飞等用毫秒）
const START_NAMES = [['startms', 'ms'], ['startsec', 's'], ['start', '?'], ['starttime', '?'], ['begintime', '?'], ['begin', '?'], ['bg', '?'], ['from', '?'], ['offset', '?']];
const END_NAMES = [['endms', 'ms'], ['endsec', 's'], ['end', '?'], ['endtime', '?'], ['ed', '?'], ['to', '?']];
const DURATION_NAMES = [['durationms', 'ms'], ['duration', '?']];
const TIME_LIKE_KEY_RE = /time|start|begin|end|offset|stamp|^(?:ts|st|et|bt|bg|ed)$/i;
const CONTAINER_KEYS = 'segments utterances sentences paragraphs transcript transcripts transcription results result data body payload response output items lines cues captions subtitles words'.split(' ');
const isScalar = (v) => typeof v === 'string' || typeof v === 'number';
// 说话人只给了编号（0、1）时补成「说话人0」，报告里才看得懂
const speakerName = (v) => (v === undefined || v === '' ? '' : /^\d+$/.test(String(v)) ? `说话人${v}` : String(v).trim());

function jsonTime(view, names) {
  for (const [name, unit] of names) {
    const hit = view.get(name);
    if (!hit || hit.value === null || hit.value === '' || !isScalar(hit.value)) continue;
    if (typeof hit.value === 'string' && hit.value.includes(':')) {
      const ms = clockMs(hit.value);
      if (ms !== null) return { ms };
      continue;
    }
    const n = Number(hit.value);
    if (Number.isFinite(n) && n >= 0) return { n, unit, key: hit.key };
  }
  return null;
}

const jsonHasText = (item) =>
  typeof item === 'string'
    ? Boolean(item.trim())
    : Boolean(item) && typeof item === 'object' && !Array.isArray(item) && TEXT_KEYS.some((k) => isScalar(jsonView(item).get(k)?.value));

/** 读出一条的文字、说话人和还没换算单位的时间。 */
function jsonRow(item, speaker) {
  if (item === null || typeof item !== 'object') return { text: typeof item === 'string' ? item : '', start: null, end: null, duration: null, speaker };
  const view = jsonView(item);
  const pick = (keys) => keys.map((k) => view.get(k)?.value).find(isScalar);
  const words = view.get('words')?.value;
  return {
    text: String(pick(TEXT_KEYS) ?? ''),
    start: jsonTime(view, START_NAMES),
    end: jsonTime(view, END_NAMES),
    duration: jsonTime(view, DURATION_NAMES),
    speaker: speakerName(pick(SPEAKER_KEYS)) || speaker || '',
    words: Array.isArray(words) && words.length ? words.map((w) => jsonRow(w)) : null,
    timeLike: [...view.values()].filter((hit) => TIME_LIKE_KEY_RE.test(hit.key) && isScalar(hit.value) && hit.value !== '').map((hit) => hit.key),
  };
}

/** 在常见的嵌套结构里找转写内容：result.segments、utterances、paragraphs[].sentences 等。 */
function findJsonRows(value, depth = 0, speaker = '') {
  if (depth > 5 || value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    if (value.some((x) => typeof x === 'object' && jsonHasText(x))) return value.map((item) => ({ item, speaker }));
    const nested = value.flatMap((x) => findJsonRows(x, depth + 1, speaker) ?? []);
    return nested.length ? nested : null;
  }
  const view = jsonView(value);
  const own = speakerName(SPEAKER_KEYS.map((k) => view.get(k)?.value).find(isScalar)) || speaker;
  const keys = [...CONTAINER_KEYS.filter((k) => view.has(k)), ...[...view.keys()].filter((k) => !CONTAINER_KEYS.includes(k))];
  for (const k of keys) {
    const found = findJsonRows(view.get(k).value, depth + 1, own);
    if (found) return found;
  }
  return null;
}

/**
 * 没写单位的时间值（start、end、start_time……）按秒还是毫秒。
 * 只有数值全是整数、而且按秒算慢到每个字要说半分钟以上时才当毫秒，其余一律按秒。
 */
function guessJsonUnit(rows) {
  const flat = rows.flatMap((r) => [r, ...(r.words ?? [])]);
  const loose = flat.flatMap((r) => [r.start, r.end, r.duration]).filter((t) => t && t.unit === '?');
  if (!loose.length) return null;
  const keys = [...new Set(loose.map((t) => t.key))];
  if (loose.some((t) => !Number.isInteger(t.n))) return { unit: 's', keys, sure: true };
  const isLoose = (t) => t && t.unit === '?';
  const paces = flat.flatMap((r, i) => {
    const chars = Array.from(normalize(r.text)).length;
    const next = flat[i + 1];
    let span = null;
    if (isLoose(r.duration)) span = r.duration.n;
    else if (isLoose(r.start) && isLoose(r.end)) span = r.end.n - r.start.n;
    else if (isLoose(r.start) && isLoose(next?.start)) span = next.start.n - r.start.n;
    return chars && span > 0 ? [span / chars] : [];
  });
  paces.sort((a, b) => a - b);
  const typical = paces.length ? paces[Math.floor(paces.length / 2)] : 0;
  return { unit: typical >= 33 ? 'ms' : 's', keys, sure: false };
}

const HAS_PUNCT_RE = /[，。！？；：、!?;…,]/u;
const WORD_GAP_MS = 300;

/** 逐词结果按句末标点或明显停顿归成句，停顿因此仍以真实词间空隙计。 */
function groupWords(words, pauseMs, maxUnits, notes, splitRuns) {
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
  const textOf = (group) =>
    group.some((w) => /^\s|\s$/.test(w.text)) ? group.map((w) => w.text).join('') : joinPieces(group.map((w) => w.text));

  // 整段没有标点的逐词结果会并成几百字的一条，什么也查不出来。
  // 先在词间的小停顿处断开，还是太长就在中间一带最大的空隙处对半分，直到每条不超过两行字。
  const limit = Math.round(maxUnits * 200);
  let runOns = 0;
  const pieces = groups.flatMap((group) => {
    const text = textOf(group);
    if (!splitRuns || group.length < 2 || HAS_PUNCT_RE.test(text) || measureLineUnits(text) <= limit) return [{ group }];
    runOns += 1;
    const gapAt = (k) => (group[k].startMs !== null && group[k - 1].endMs !== null ? group[k].startMs - group[k - 1].endMs : 0);
    const widthTo = [0];
    for (const w of group) widthTo.push(widthTo.at(-1) + measureLineUnits(w.text));
    const out = [];
    const ranges = [];
    let from = 0;
    for (let k = 1; k <= group.length; k += 1) {
      if (k === group.length || gapAt(k) >= WORD_GAP_MS) {
        ranges.push([from, k]);
        from = k;
      }
    }
    const stack = ranges.reverse(); // 待处理的 [起, 止) 区间，栈顶是最靠前的一段
    while (stack.length) {
      const [lo, hi] = stack.pop();
      if (hi - lo < 2 || widthTo[hi] - widthTo[lo] <= limit) {
        out.push(group.slice(lo, hi));
        continue;
      }
      const mid = (lo + hi) / 2;
      let cut = Math.round(mid);
      for (let k = Math.ceil(lo + (hi - lo) / 4); k <= Math.floor(lo + ((hi - lo) * 3) / 4); k += 1) {
        if (k <= lo || k >= hi) continue;
        if (gapAt(k) > gapAt(cut) || (gapAt(k) === gapAt(cut) && Math.abs(k - mid) < Math.abs(cut - mid))) cut = k;
      }
      stack.push([cut, hi], [lo, cut]);
    }
    return out.map((part) => ({ group: part, autoSplit: true }));
  });
  if (runOns) {
    notes.push(
      `逐词转写里有 ${runOns} 段完全没有标点，已按词间的小停顿分成短句（每条不超过 ${fmtUnits(limit)} 个字宽）；句子边界是估的，重说和断句的结论请回听确认`,
    );
  }
  return pieces.map(({ group, autoSplit }) => ({
    text: textOf(group),
    startMs: group[0].startMs,
    endMs: group.at(-1).endMs,
    words: group,
    ...(autoSplit ? { autoSplit } : {}),
  }));
}

function parseJson(data, { pauseMs, maxUnits, splitWordRuns }, notes) {
  const list = (v) => (Array.isArray(v) && v.length ? v : null);
  const isWordList = (rows) => rows.every((x) => x && typeof x === 'object' && 'word' in x && !('text' in x));
  const root = list(data);
  const rootIsWords = Boolean(root) && isWordList(root);
  let segments = rootIsWords ? null : (root ?? list(data?.segments));
  let words = rootIsWords ? root : list(data?.words);
  let speakers = [];
  if (segments && !segments.some(jsonHasText)) segments = null;
  if (!segments && !words) {
    const found = findJsonRows(data);
    if (!found) throw new Error('JSON 里没有找到 words、segments 或数组形式的转写内容；可以改为导出 SRT 字幕，或直接把文字稿贴过来');
    const items = found.map((f) => f.item);
    if (isWordList(items)) words = items;
    else {
      segments = items;
      speakers = found.map((f) => f.speaker);
    }
  }

  const rows = (segments ?? words).map((item, i) => jsonRow(item, speakers[i]));
  const guess = guessJsonUnit(rows);
  if (guess && !guess.sure) {
    const names = guess.keys.join('、');
    notes.push(
      guess.unit === 'ms'
        ? `时间字段「${names}」没有写单位：数值全是整数，按秒算的话每个字要说半分钟以上，所以这次按毫秒解释；如果其实是秒，请把字段改名为 startSec、endSec，或导出 SRT 字幕`
        : `时间字段「${names}」没有写单位，这次按秒解释；如果其实是毫秒，请把字段改名为 startMs、endMs，或导出 SRT 字幕`,
    );
  }
  const scale = (t) => (t === null ? null : t.ms !== undefined ? t.ms : Math.round(t.n * (t.unit === 'ms' || (t.unit === '?' && guess.unit === 'ms') ? 1 : 1000)));
  const finish = (row) => {
    const startMs = scale(row.start);
    const endMs = scale(row.end) ?? (startMs !== null && row.duration ? startMs + scale(row.duration) : null);
    return { text: row.text, startMs, endMs };
  };
  const cues = rows.map((row) => ({
    ...finish(row),
    ...(row.words ? { words: row.words.map(finish) } : {}),
    ...(row.speaker ? { speaker: row.speaker } : {}),
  }));

  if (!cues.some((c) => c.startMs !== null)) {
    const unread = [...new Set(rows.flatMap((r) => r.timeLike ?? []))];
    if (unread.length) notes.push(`JSON 里有像时间的字段「${unread.join('、')}」，但认不出它的写法，这次按没有时间码处理；建议导出 SRT 字幕再体检`);
  }
  const tooLong = cues.filter((c) => c.startMs !== null && c.endMs !== null && c.endMs - c.startMs > 600_000).length;
  if (tooLong && !words) {
    notes.push(`有 ${tooLong} 条的时长超过 10 分钟，时间单位可能认错了（秒和毫秒差一千倍）；停顿和时间位置先别当真，建议导出 SRT 字幕再体检`);
  }
  return words ? groupWords(cues, pauseMs, maxUnits, notes, splitWordRuns) : cues;
}

const HOW_TO_EXPORT = '请先在剪映、飞书妙记等工具里导出 SRT 字幕，或直接把文字稿贴过来';
const notTranscript = (what) => new Error(`这不是字幕或文字稿（看起来是${what}）。体检只读文字：${HOW_TO_EXPORT}`);

/** 视频、文档等文件被当成文字读进来时满是乱码和控制符：直接说清楚，不拿乱码去体检。 */
function assertReadableText(text) {
  if (/^PK\u0003\u0004/u.test(text)) throw notTranscript(' Word、Excel 文档或压缩包');
  if (/^%PDF-/u.test(text)) throw notTranscript(' PDF 文档');
  if (/^\s*\{\\rtf/u.test(text)) throw notTranscript(' RTF 文档');
  let bad = 0;
  let total = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    total += 1;
    if (code === 0xfffd || (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code < 0xa0) || (code >= 0xe000 && code <= 0xf8ff)) bad += 1;
  }
  // 正常文字稿里偶尔夹一两个怪字符不算
  if (bad > 3 && bad * 100 > total) throw notTranscript('视频、音频、图片或其他非文字文件');
  if (/^\s*<(?:\?xml|!DOCTYPE|tt[\s>]|html[\s>]|fcpxml|xmeml|timedtext|transcript[\s>])/iu.test(text)) {
    throw new Error(`这是 XML 或网页格式的文件（比如 TTML 字幕、剪辑工程文件），暂不支持直接体检。${HOW_TO_EXPORT}`);
  }
}

// 连着多少个字没有任何标点、空格或换行断开，超过这个数就看不出句子边界
const RUN_ON_CHARS = 40;
function longestBareStretch(text) {
  let longest = 0;
  for (const piece of String(text ?? '').split(/[，。！？；：、!?;…,\s]+/u)) longest = Math.max(longest, Array.from(normalize(piece)).length);
  return longest;
}
const isRunOn = (text) => longestBareStretch(text) > RUN_ON_CHARS;

/**
 * 解析 SRT / VTT / ASS / LRC / 纯文本 / JSON。没有时间码时 hasTimestamps=false，且不推算任何秒数。
 * options.splitWordRuns：逐词 JSON 整段没有标点时，按词间停顿拆成短句（checkTranscript 默认打开，这里默认不拆）。
 */
export function parseTranscript(raw, options = {}) {
  const text = String(raw ?? '')
    .replace(/^\ufeff/, '')
    .replace(/\r\n?/g, '\n');
  if (!text.trim()) throw new Error('输入内容为空');
  assertReadableText(text);
  const lines = text.split('\n');
  const pauseMs = options.pauseMs ?? DEFAULTS.pauseMs;
  const maxUnits = options.maxUnits ?? DEFAULTS.maxUnits;
  const notes = [];

  let format = null;
  let cues = null;
  if (/^\s*[[{]/.test(text)) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      if (options.format === 'json') {
        // 不把解析器的英文原话甩给用户
        const where = /position (\d+)/.exec(error.message)?.[1];
        const cutOff = /end of JSON input|Unterminated/i.test(error.message);
        throw new Error(
          `JSON 解析失败：${cutOff ? '内容不完整，像是导出到一半就断了' : `格式不对${where ? `（大约在第 ${Number(where) + 1} 个字符附近）` : ''}`}。请重新导出一份；或者把字幕另存成 SRT / TXT 再试`,
        );
      }
    }
    if (data !== undefined) {
      format = 'json';
      cues = parseJson(data, { pauseMs, maxUnits, splitWordRuns: options.splitWordRuns === true }, notes);
    }
  } else if (options.format === 'json') {
    throw new Error('JSON 里没有字幕内容：这个文件不是以 { 或 [ 开头的转写结果。请确认导出的是带文字和时间的识别结果；或者把字幕另存成 SRT / TXT 再试');
  }
  if (!cues && /^\s*WEBVTT(?:\s|$)/.test(text)) {
    format = 'vtt';
    cues = parseVtt(lines, notes);
  }
  if (!cues && isAss(text, lines)) {
    format = 'ass';
    cues = parseAss(lines);
  }
  if (!cues && lines.some((l) => parseTiming(l))) {
    format = 'srt';
    cues = parseSrt(lines);
    if (lines.some((l) => !TIMING_RE.test(l) && LOOSE_TIMING_RE.test(l))) notes.push(LOOSE_ARROW_NOTE);
  }
  if (!cues) {
    const timed = lines.filter((l) => LRC_LINE_RE.test(l)).length;
    if (timed >= 2 && timed * 2 >= lines.filter((l) => l.trim()).length) {
      format = 'lrc';
      cues = parseLrc(lines);
      notes.push(LRC_NOTE);
    }
  }
  if (!cues) {
    format = 'txt';
    const plain = parseTxt(lines);
    cues = plain.cues;
    notes.push(...plain.notes);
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
  const runOns = result.filter((c) => c.kind === 'speech' && isRunOn(c.spoken)).length;
  if (runOns) {
    notes.push(
      `有 ${runOns} ${format === 'txt' ? '句' : '条'}连着 ${RUN_ON_CHARS} 多个字没有标点也没有分行，看不出句子边界：重说和拆卡的结论只能当线索，建议导出带时间码的 SRT 字幕，或先按句分行再体检`,
    );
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
// 截断处不能落在英文词或数字中间（「ChatCut」不能截成「Cha」，「2.5倍」不能截成「.5倍」）
const inWord = (x, y) => /[A-Za-z0-9.%]/.test(x ?? '') && /[A-Za-z0-9.%]/.test(y ?? '');
const WORD_SLACK = 12;
/** 从 chars 的第 n 个字往后挪，直到不在英文词或数字中间；最多多带 WORD_SLACK 个字。 */
function wholeWordEnd(chars, n) {
  let end = Math.min(n, chars.length);
  while (end > 0 && end < chars.length && end < n + WORD_SLACK && inWord(chars[end - 1], chars[end])) end += 1;
  return end;
}
function clip(text, n = 10) {
  const chars = Array.from(text);
  if (chars.length <= n) return text;
  const end = wholeWordEnd(chars, n);
  return end >= chars.length ? text : `${chars.slice(0, end).join('')}…`;
}

const QUOTE_MAX = 60;
const NEG_QUOTE_NEAR = 8;
const NEG_QUOTE_FAR = 12;
const NEG_QUOTE_WINDOW = 48;
/**
 * 否定词后面摘到哪里为止：剩下的半句不长就整个带上；有现成的气口（…之前、…而是）就停在气口；
 * 否则至少带五个字、停在完整的词后面（词中间、数字和英文名中间都不停）。
 */
function negationScopeEnd(sentence, from, end) {
  const stop = end + /^[^，。！？、；：,!?;]*/u.exec(sentence.slice(end, end + NEG_QUOTE_WINDOW))[0].length;
  const count = (to) => Array.from(sentence.slice(end, to)).length;
  if (stop < end + NEG_QUOTE_WINDOW && count(stop) <= NEG_QUOTE_NEAR) return stop;
  // 只看否定词后面这一小段，长段落也不会越算越慢
  const piece = simplify(sentence.slice(from, stop));
  const costs = breakCosts(piece, Infinity);
  const points = [...costs.keys()].map((p) => p + from).filter((p) => p > end).sort((a, b) => a - b);
  const natural = points.find((p) => count(p) >= 2 && count(p) <= NEG_QUOTE_FAR - 2 && (BREAK_AFTER_RE.test(piece.slice(0, p - from)) || CLAUSE_START_RE.test(piece.slice(p - from))));
  if (natural) return natural;
  const whole = points.find((p) => count(p) >= 5 && count(p) <= NEG_QUOTE_FAR && costs.get(p - from) < 30);
  if (whole) return whole;
  if (stop < end + NEG_QUOTE_WINDOW && count(stop) <= NEG_QUOTE_FAR) return stop;
  const tail = Array.from(sentence.slice(end, stop));
  return end + tail.slice(0, wholeWordEnd(tail, 5)).join('').length;
}
const QUOTE_PAD = 15;
/** 引用原句：太长时只截命中处，前后各留十几个字，省略的地方用「…」。from/to 是命中处在原句里的位置。 */
function excerpt(text, from = 0, to = text.length) {
  if (Array.from(text).length <= QUOTE_MAX) return text;
  const before = Array.from(text.slice(0, from));
  const after = Array.from(text.slice(to));
  const hit = Array.from(text.slice(from, to));
  const middle = hit.length > QUOTE_MAX ? `${hit.slice(0, 24).join('')}…${hit.slice(-24).join('')}` : hit.join('');
  let head = Math.max(0, before.length - QUOTE_PAD);
  while (head > 0 && before.length - head < QUOTE_PAD + 10 && inWord(before[head - 1], before[head])) head -= 1;
  let tail = Math.min(after.length, QUOTE_PAD);
  while (tail < after.length && tail < QUOTE_PAD + 10 && inWord(after[tail - 1], after[tail])) tail += 1;
  return `${head > 0 ? '…' : ''}${before.slice(head).join('')}${middle}${after.slice(0, tail).join('')}${tail < after.length ? '…' : ''}`;
}
/** 一句里命中太多处时只列前几个，免得把整段话又抄一遍。 */
const listQuoted = (items) => `${items.slice(0, 8).map((x) => `「${x}」`).join('')}${items.length > 8 ? `等 ${items.length} 处` : ''}`;

function cuePlace(cue) {
  if (!cue.place) return `第 ${cue.index} 条`;
  // 段落级的时间只说「约…起」，不冒充逐句时间码
  const s = Math.floor((cue.place.aboutMs ?? 0) / 1000);
  const clock = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, '0')).join(':').replace(/^00:/, '');
  const about = cue.place.aboutMs === undefined ? '' : `（约 ${clock} 起）`;
  return `第 ${cue.place.paragraph} 段第 ${cue.place.sentence} 句「${clip(cue.text)}」${about}`;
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
    label: fields.label ?? KIND_LABELS[kind],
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

const LATIN_TOKEN = "[A-Za-z0-9][A-Za-z0-9.+\\-_/&'’@:]*";
const LATIN_SPAN_RE = new RegExp(`${LATIN_TOKEN}[%％]?`, 'g');
// 用单个空格连着的几个英文词（Claude Code、Final Cut Pro）
const LATIN_RUN_RE = new RegExp(`${LATIN_TOKEN}(?: ${LATIN_TOKEN})+`, 'g');
// 拆卡时认的单位比抽数字时多：只用来保证「4685毫安时」「16英寸」「3个月」不被拆开，不影响数字核对
const SPLIT_UNIT = `(?:毫安时|毫安|千瓦时|千瓦|立方米|英寸|赫兹|公斤|千克|毫克|毫升|厘米|毫米|千米|美金|美元|欧元|日元|港币|万元|亿元|像素|分贝|人次|个亿|个万|个月|个小时|${UNIT.slice(3, -1)})`;
const NUMBER_SPAN_RE = new RegExp(
  `(?:约|近|第)?\\d(?:[\\d,.]*\\d)?(?:\\s*(?:%|％|[百千万亿]+(?!分之)))?(?:\\s*${SPLIT_UNIT})?|(?:约|近|第)?(?:百分之)?${CN_NUM}+(?:点${CN_NUM}+)?${SPLIT_UNIT}?`,
  'gu',
);
// 几个数字合起来才是一个意思：日期、满减、比例、范围
const SPAN_NUM = `(?:\\d[\\d,.]*\\d|\\d|${CN_NUM}+)`;
const COMPOUND_SPAN_RE = new RegExp(
  [
    `(?:\\d{2,4}年)?${SPAN_NUM}月${SPAN_NUM}[号日]`,
    `满${SPAN_NUM}(?:元|块)?减${SPAN_NUM}(?:元|块)?`,
    `${SPAN_NUM}比${SPAN_NUM}`,
    `${SPAN_NUM}${SPLIT_UNIT}?[到至]${SPAN_NUM}${SPLIT_UNIT}?`,
  ].join('|'),
  'gu',
);
const isNameLike = (token) => /[A-Z\d]/.test(token);
// 「999美金」「3.5%」「6个月」这种带度量单位的数已经说完整了；「50 家」「三个」后面多半还跟着它数的那个名词
const MEASURE_END_RE = new RegExp(`(?:[%％]|(?!(?:家|个|条|次|人|位|店|张|款|单|件|层|步|种|类|页|集|期|句)$)${SPLIT_UNIT})$`, 'u');
// 通用分词词典常不认识的行业词，拆卡时整词保留
const TRADE_TERMS = '门店 直营店 加盟店 加盟商 单店 复购率 复购 客单价 私域 企微 坪效 人效 房租 样片 口播 竖屏 录屏 气口 盲目 扩店 开店'.split(' ');
const TERM_SPAN_RE = new RegExp(
  [...HOMOPHONES.flat().filter((t) => /\p{Script=Han}/u.test(t)), ...TRADE_TERMS].sort((a, b) => b.length - a.length).join('|'),
  'gu',
);
const FUNCTION_CHAR_RE = /[我你他她它这那的了在把被对给跟和与就才都也很最是有要会能去来说看做让用]/u;
const BREAK_AFTER_RE = /(?:之后|以后|之前|以前|的时候|的话|当中|来说|的是)$/u;
// 另起一句的连词
const CLAUSE_START_RE = /^(?:但是|但|所以|因为|如果|而且|而是|其实|然后|结果)/u;
const BREAK_BEFORE_RE =
  /^(?:但是|但|所以|因为|如果|而且|而是|其实|然后|发现|结果|只要|只有|还是|或者|不是|千万|在|把|为了|通过|最后|一定|可以|应该|需要|才|就|却|都是|不|没|别)/u;
const ADJUNCT_RE = /^[在把对用拿按跟给为因从]/u;
// 甩在行尾最别扭的字：介词、连词、「的」「是」和单字副词——它们得跟后面的话连着读
const TRAILING_RE =
  /(?:[到在把被对给跟和与从向往为将比而或及让于的是很最就才都也不没别这那每各某哪]|(?<![不重需主必只简摘纪概提扼首次想])要|(?<![不机社开年大协学聚约体])会|(?<![不功可性技智才只职效本])能|可以|应该|只要|只有|除了|为了|通过|按照|根据)$/u;
const TRAILING_CONJ_RE = /(?:因为|所以|但是|可是|如果|虽然|然后|而且|并且|或者|还有|比如|例如|不过|那么|因此)$/u;
// 同样的字收尾、但本身是完整实词的（现在、得到、总和、认为…），停在行尾没问题
const TRAILING_OK_RE =
  /(?:[现存实内外潜所自]在|[得达收遇做想看听找拿提感迟周签报赶轮]到|[一火]把|[总温平缓柔附饱共]和|[认成行以极人]为|[对相好占同环分出价配类无评攀]比|[服随顺]从|[方导倾意走趋定去动]向|[反绝面相核配派应]对|[等属位处善终大小高低]于|[普涉顾]及|[发交递留送供]给|[即必]将|[然反]而|目的|的是|[真确总正]是|[前以交过来]往)$/u;
// 「该不该」「能不能」「有没有」这种正反问是一个整体
const A_NOT_A_RE = /(\p{Script=Han})[不没]\1/gu;
const NEG_OPEN_RE = /(?:不要|不能|不用|不该|不可以|不可|不会|别)$/u;

function breakCosts(text, max) {
  const costs = new Map();
  // 先把数字单位、英文名、行业词摘出来再分词，免得「50 家门店」被切成「家门 / 店」
  const fixed = [LATIN_SPAN_RE, NUMBER_SPAN_RE, TERM_SPAN_RE, A_NOT_A_RE].flatMap((re) => Array.from(text.matchAll(re), (m) => [m.index, m.index + m[0].length]));
  // 合起来的片段本身就超过一张卡时不硬保，免得整句拆不了
  const keepWhole = (start, end) => {
    if (end > start && measureLineUnits(text.slice(start, end)) <= max) fixed.push([start, end]);
  };
  const settled = new Set(); // 满减、比例说完的位置：后面可以直接断
  for (const m of text.matchAll(COMPOUND_SPAN_RE)) {
    keepWhole(m.index, m.index + m[0].length);
    if (/^满|比/u.test(m[0])) settled.add(m.index + m[0].length);
  }
  const looseSpaces = []; // 普通英文词之间的空格：能不断就不断
  for (const m of text.matchAll(LATIN_RUN_RE)) {
    const tokens = [];
    for (const t of m[0].matchAll(new RegExp(LATIN_TOKEN, 'g'))) tokens.push({ raw: t[0], start: m.index + t.index, end: m.index + t.index + t[0].length });
    // 「每GB 5块钱」里的 5 属于后面的「块钱」，不跟前面的英文
    if (/^[\d.,]+$/.test(tokens.at(-1).raw) && /^\p{Script=Han}/u.test(text.slice(tokens.at(-1).end))) tokens.pop();
    let from = 0;
    for (let k = 1; k <= tokens.length; k += 1) {
      if (k < tokens.length && isNameLike(tokens[k].raw) && isNameLike(tokens[k - 1].raw)) continue;
      if (k - from >= 2) keepWhole(tokens[from].start, tokens[k - 1].end);
      if (k < tokens.length) looseSpaces.push(tokens[k].start);
      from = k;
    }
  }
  fixed.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  // 直引号不分左右：第 1、3、5… 个算左引号
  const openQuotes = new Set();
  Array.from(text.matchAll(/"/g)).forEach((m, k) => {
    if (k % 2 === 0) openQuotes.add(m.index);
  });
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
    const closesQuote = next[0] === '"' && !openQuotes.has(pos);
    const opensQuote = prev.endsWith('"') && openQuotes.has(prev.length - 1);
    if (/^[\s，。！？、；：）」』》】”’…—～·,!?;:%)]/u.test(next) || /[（「『《【“‘(]$/u.test(prev) || closesQuote || opensQuote) {
      costs.delete(pos);
      continue;
    }
    let cost = costs.get(pos);
    if (/[。！？!?；;][”’」』）)]*$/u.test(prev)) cost = 0;
    else if (/[，：,:][”’」』）)]*$/u.test(prev)) cost = 1;
    else if (/[…—～]$/u.test(prev)) cost = 2;
    else if (/、$/u.test(prev)) cost = 5;
    else if (spaced && /\p{Script=Han}$/u.test(prev) && /^\p{Script=Han}/u.test(next)) cost = 2;
    // 新卡以「的、了、吗」开头最别扭，比把「的、在、所以」留在行尾还糟
    else if (/^(?:[的地得了着过吗呢吧啊呀们么嘛]|[在给到成]了|之前|之后|以前|以后|时候|来说|当中)/u.test(next)) cost = 80;
    // 连词留在行尾罚得轻一点：比拆开「千万不要盲目｜扩店」这种否定范围（12 + 15）要便宜
    else if (TRAILING_CONJ_RE.test(prev)) cost = 25;
    else if (TRAILING_RE.test(prev) && !TRAILING_OK_RE.test(prev)) cost = 40;
    else if (BREAK_AFTER_RE.test(prev) || BREAK_BEFORE_RE.test(next)) cost = 4;
    // 「营业｜额的…」「奶茶｜店的…」：单个字后面跟着「的」，多半是前一个词的词尾
    else if (cost < 30 && /\p{Script=Han}$/u.test(prev) && /^\p{Script=Han}的/u.test(next) && !FUNCTION_CHAR_RE.test(next[0])) cost = 30;
    else if (/[了着过]$/u.test(prev)) cost = 22;
    // 引号里的话尽量整句放一张：左引号前是个不错的断点
    if (cost > 3 && (/^[“「『《]/u.test(next) || (next[0] === '"' && openQuotes.has(pos))) && /[\p{L}\p{N}]$/u.test(prev)) cost = 3;
    costs.set(pos, cost);
  }
  for (const pos of looseSpaces) if (costs.has(pos)) costs.set(pos, Math.max(costs.get(pos), 22));

  const forbidInside = (start, end) => {
    for (let i = start + 1; i < end; i += 1) costs.delete(i);
  };
  for (const [start, end] of fixed) {
    forbidInside(start, end);
    // 「50 家｜门店」读着别扭，数量词尽量带上后面的名词；「999美金｜内存」「6月30号｜一共」这种说完整了的不用
    const piece = text.slice(start, end);
    const counted = /\d|百分|[一二两三四五六七八九十百千万亿]/u.test(piece) && !MEASURE_END_RE.test(piece) && !settled.has(end);
    if (piece !== '一个' && counted && /^\p{Script=Han}/u.test(text.slice(end)) && costs.get(end) === 12) costs.set(end, 22);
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
    for (let i = end + 1; i < end + scope; i += 1) {
      if (!costs.has(i)) continue;
      // 「不知道的是｜…」「不是因为难｜而是…」：否定的内容到这里已经说完
      if (BREAK_AFTER_RE.test(text.slice(0, i)) || CLAUSE_START_RE.test(text.slice(i))) break;
      costs.set(i, costs.get(i) + 15);
    }
  }
  return costs;
}

/**
 * 能整句放进一张卡的分句不从中间拆：先按句号、逗号、气口空格分，放得下的分句里面的断点一律加重罚分
 * （只有为了不留一个字的孤卡才会用到）；放不下的分句再按顿号、引号分一次，仍放不下的才照常用词间断点。
 */
function sealClauses(text, costs, max) {
  const points = [...costs.keys()].sort((a, b) => a - b);
  const base = points.map((p) => costs.get(p));
  // points[lo..hi) 是 (from, to) 里面的断点
  const seal = (lo, hi, from, to, limit) => {
    let start = from;
    let first = lo;
    for (let k = lo; k <= hi; k += 1) {
      if (k < hi && base[k] > limit) continue;
      const end = k === hi ? to : points[k];
      if (measureLineUnits(text.slice(start, end)) <= max) {
        for (let m = first; m < k; m += 1) costs.set(points[m], base[m] + SEALED_COST);
      } else if (limit < CLAUSE_INNER_COST) seal(first, k, start, end, CLAUSE_INNER_COST);
      start = end;
      first = k + 1;
    }
  };
  seal(0, points.length, 0, text.length, CLAUSE_COST);
}
const CLAUSE_COST = 2; // 句号、逗号、冒号、破折号、汉字之间的空格
const CLAUSE_INNER_COST = 5; // 顿号、左引号
const SEALED_COST = 50;
const LONELY_COST = 150;
const EDGE_CHAR_RE = new RegExp(`[\\s${CJK_PUNCT}]`, 'u');

/** 每个位置之前的累计字宽：算任意一段的宽度不用再逐字量。行首行尾的空格与中文标点不计，口径同 measureLineUnits。 */
function widthTable(source) {
  const sums = new Array(source.length + 1).fill(0);
  let at = 0;
  let total = 0;
  for (const g of graphemes(source)) {
    for (let k = 1; k < g.length; k += 1) sums[at + k] = total;
    at += g.length;
    total += graphemeUnits(g);
    sums[at] = total;
  }
  const edge = Array.from(source, (ch) => EDGE_CHAR_RE.test(ch));
  return (from, to) => {
    let [start, end] = [from, to];
    while (start < end && edge[start]) start += 1;
    while (end > start && edge[end - 1]) end -= 1;
    return sums[end] - sums[start];
  };
}

/**
 * 把超长字幕拆成多张卡。只选断点，不增删改任何字符：cards.join('') === 原文。
 * 每张卡都 <= maxUnits；若不拆断专名或数字就做不到，返回空数组交人工处理。
 * 每个分句都放得下时只在标点处断（宁可多一张卡）；分句本身超长才在分句里面断。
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

  const costs = breakCosts(simplify(source), max);
  sealClauses(source, costs, max);
  const points = [0, ...[...costs.keys()].sort((a, b) => a - b), source.length];
  const solve = (widthOf) => {
    const best = points.map(() => ({ cost: Infinity, from: -1 }));
    best[0].cost = 0;
    for (let i = 0; i < points.length - 1; i += 1) {
      if (best[i].cost === Infinity) continue;
      // 这张卡是不是从分句中间起头
      const startsMidway = i > 0 && costs.get(points[i]) > CLAUSE_COST;
      for (let j = i + 1; j < points.length; j += 1) {
        const width = widthOf(points[i], points[j]);
        if (width > max) {
          if (width > max + 300) break;
          continue;
        }
        const slack = (max - width) / max;
        // 只剩一个字的孤卡（「好,」「的。」）读起来最别扭，除非别无选择
        const card = source.slice(points[i], points[j]);
        const lonely = (card.match(/[\p{L}\p{N}]/gu) ?? []).length <= 1;
        // 一张卡里跨了句号或逗号、结尾又停在半句上：说明有现成的标点没用上
        const body = card.trimEnd();
        const cutsMidway = !/[，。！？；：、,!?;…”’」』）)"]$/u.test(body);
        let crossed = 0;
        if (cutsMidway) {
          if (/[。！？!?；;][”’」』）)"]*\s*[\p{L}\p{N}“「『"]/u.test(body)) crossed = 9;
          else if (/[，,：:][”’」』）)"]*\s*[\p{L}\p{N}“「『"]|\p{Script=Han}\s+\p{Script=Han}/u.test(body)) crossed = 3;
          // 前一句的尾巴、标点、后一句的开头挤在一张卡里：两头都是半句，读起来最碎
          if (crossed && startsMidway) crossed += 20;
        } else if (/[。！？!?；;][”’」』）)"]*\s*[\p{L}\p{N}“「『"][^。！？!?；;]*[，、：,:]$/u.test(body)) {
          // 「…别超预算；第三，」：上一句说完了，又带上下一句的开头
          crossed = 16;
        }
        // 两三个字的短卡：整个分句就这么短（「你要知道，」）没关系，从长句里掰下来的一小截才别扭
        const short = width < 300 ? (startsMidway || cutsMidway ? 20 : 8) : 0;
        const cardCost = 3 + slack * slack * 4 + short + (lonely ? LONELY_COST : 0) + crossed + (width === 0 ? 100 : 0);
        const total = best[i].cost + cardCost + (costs.get(points[j]) ?? 0);
        if (total < best[j].cost) best[j] = { cost: total, from: i };
      }
    }
    if (best.at(-1).cost === Infinity) return [];
    const cards = [];
    for (let j = points.length - 1; j > 0; j = best[j].from) cards.unshift(source.slice(points[best[j].from], points[j]));
    return cards;
  };
  // 先用累计字宽快算；结果再逐张用 measureLineUnits 核一遍，对不上就退回逐张实量
  const quick = solve(widthTable(source));
  if (quick.length && quick.every((card) => measureLineUnits(card) <= max)) return quick;
  return solve((from, to) => measureLineUnits(source.slice(from, to)));
}

const showCards = (cards) =>
  cards.map((c, i) => `${'①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'[i] ?? `(${i + 1})`} ${c.trim()}（${fmtUnits(measureLineUnits(c))}）`).join(' / ');

/** 按画面上的每一行分别量宽；context 里可带上重说与片尾结果，避免给要删的字排版。 */
export function detectLineWidth(input, options = {}, context = {}) {
  const { cues } = asTranscript(input, options);
  const maxUnits = options.maxUnits ?? DEFAULTS.maxUnits;
  const max = Math.round(maxUnits * 100);
  // 默认的 12 个字宽是按 9:16 竖屏定的；用户自己调过上限（比如横屏）就不再说「竖屏」
  const portrait = isPortrait(maxUnits);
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
            ...(portrait ? {} : { label: '单行临界' }),
          }),
        );
        return;
      }
      const afterCut = cue.lines.length === 1 ? kept.get(cue.index) : undefined;
      const target = afterCut ?? line;
      // 没有标点的长段落硬拆，会把前后两句拆进同一张卡；几十张卡的清单也没法用
      const bare = isRunOn(target);
      let cards = bare ? [] : splitCaptionUnits(target, { maxUnits });
      const unsplit = bare || cards.length > 20;
      if (unsplit) cards = [];
      let suggestion;
      if (bare) suggestion = `这一行连着 ${RUN_ON_CHARS} 多个字没有标点，看不出句子边界：先按意思断成短句（或导出带时间码的 SRT 字幕），再逐句拆卡`;
      else if (unsplit) suggestion = '这一行太长，拆出来要二十多张卡：先按意思断成几句，再逐句拆卡';
      else if (!cards.length) suggestion = '不拆断专名或数字就压不进上限，请手工换行或缩小字号，原字保留';
      else if (cards.length === 1) suggestion = `先按 ① 删掉前半句，剩余「${cards[0].trim()}」（${fmtUnits(measureLineUnits(cards[0]))}）已在上限内`;
      else suggestion = `${afterCut ? '先按 ① 删掉前半句，剩余部分' : ''}按气口原字拆成 ${cards.length} 张：${showCards(cards)}`;
      findings.push(
        makeFinding(3, 'line_overlong', TAG_TEXT, [cue], {
          quote: unsplit ? `${clip(line, 30)}（这一行共 ${Array.from(line).length} 个字）` : line,
          suggestion,
          reason: portrait
            ? `${which}约 ${fmtUnits(units)} 个字宽，超过竖屏 ${maxUnits} 个字的上限，容易缩字或撞上右侧按钮`
            : `${which}约 ${fmtUnits(units)} 个字宽，超过你设的单行 ${maxUnits} 个字宽的上限，容易缩字或排不下`,
          details: { ...details, cards, ...(afterCut ? { splitTarget: afterCut } : {}), ...(unsplit ? { needsSentenceBreak: true } : {}) },
          ...(portrait ? {} : { label: '单行超长' }),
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
    const screen = SCREEN_RE.test(simplify(first.spoken));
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
  /(?:[呃嗯啊哦唉哎额][，、,\s]*)+(?:不对不对|不对(?![称劲等外口])|不是不是|说错了|讲错了|重来|重新来|再来(?:一遍|一次))|(?:不对不对|我?(?:说|讲)错了|口误|我?重(?:来|说)(?:一遍|一次|一下)?|重新来(?:一遍|一次)?|再来(?:一遍|一次)|重录)(?=[，。！？；：、!?;,\s]|$|重来|重说|重新来|再来一|重录)/uy;
// 无标点字幕里「不对是开了13家」「不对500家」这种开头的改口，后面直接跟着更正内容
const WEAK_MARKER_RE = /(?:不对|等一下|等等)(?=[，。！？；：、!?;,\s]|$)|不对(?=是|应该|\s*\d|[零一二两三四五六七八九十百千万])/uy;
// 句中、句尾的改口：没有标点时它不会出现在分句开头
const FIX_LEAD = '应该|其实|正确|是|重新|重来|不是|\\d|[零一二两三四五六七八九十百千万]';
const MID_SURE_MARKER_RE = new RegExp(
  `(?:不对不对|我(?:刚才|刚刚|上面|前面)?(?:说|讲)错了|口误了?)(?=[，。！？；：、!?;,\\s]|$|${FIX_LEAD})`,
  'uy',
);
const MID_TAIL_MARKER_RE = /(?:(?:说|讲)错了|(?<![严卷能以头想要再得会新山])重(?:来|说)(?:一遍|一次|一下)?|重新来(?:一遍|一次)?|再来(?:一遍|一次)|重录)(?=[，。！？；：、!?;,\s]|$|重来|重说|重新来|再来一|重录)/uy;
// 「说错了重来」：标记后面还跟着的那几个「重来」不算重说的内容
const RESTART_WORDS_RE = /^(?:(?:重新来|重来|重说|再来|重录)(?:一遍|一次|一下)?)+/u;
// 「如果我说错了」「他说错了」不是本人当场改口
const NOT_SELF_FIX_RE =
  /(?:如果|要是|万一|一旦|怕|就算|即使|只要|哪里|是否|有没有|会不会|别|不要|没有?|不会|容易|可能|谁|你们?|他们?|她们?|别人|人家)(?:我们?)?$/u;
// 「唔」后面紧跟着字时是粤语的「不」（唔好、唔知），「额滴」「额们」是方言的「我」，都不是语气词
const VOCAL_FILLER_RE = /(?:[呃嗯]|唔(?!\p{Script=Han}))+/uy;
const EDGE_FILLER_RE = /(?:额+(?![度外头定滴们])|啊+(?=[，。！？、,\s]|$)|(?:那个|这个)(?=[，。！？、,\s]|$))/uy;
const AFTER_VOCAL_RE = /(?:那个|这个)(?=[，。！？、,\s]|$|我|你|他|今天|就|其实|大家|然后)/uy;

const normalize = (text) => simplify(text).replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();

/** 数字换成「数值+单位」再比较：「百分之十八」和「18%」是同一个数。 */
function canonical(raw) {
  let out = '';
  let at = 0;
  for (const n of extractNumbers(raw)) {
    out += `${normalize(raw.slice(at, n.index))}#${n.ordinal ? '第' : ''}${n.value}${n.percent ? '%' : n.unit}#`;
    at = n.index + n.length;
  }
  return out + normalize(raw.slice(at));
}

/** 把字幕切成「分句 / 语气词 / 改口标记」流，后续判断都在这条流上做。 */
function clauseStream(cues) {
  const stream = [];
  cues.forEach((cue, cuePos) => {
    if (cue.kind !== 'speech') return;
    const text = cue.spoken;
    const probe = simplify(text); // 比对用的简体副本，位置与原文一一对应
    let start = 0;
    let i = 0;
    let boundary = true;
    let delim = '';
    const flush = (end) => {
      const raw = text.slice(start, end).trim();
      const norm = normalize(raw);
      if (norm) {
        const offset = start + (text.slice(start, end).length - text.slice(start, end).trimStart().length);
        stream.push({ type: 'clause', raw, norm, canon: canonical(raw), start: offset, end, cue, cuePos, delimBefore: delim });
      }
    };
    const pushMark = (type, found) => {
      flush(i);
      const raw = text.slice(i, i + found.length);
      stream.push({ type, raw, start: i, end: i + raw.length, cue, cuePos });
      i += raw.length;
      start = i;
      boundary = true;
      delim = '';
    };
    const at = (re) => {
      re.lastIndex = i;
      return re.exec(probe)?.[0];
    };
    const midMarker = () => {
      const head = probe.slice(start, i);
      if (NOT_SELF_FIX_RE.test(head)) return undefined;
      const sure = at(MID_SURE_MARKER_RE);
      if (sure) return sure;
      // 「…重来」「…说错了」单看有歧义（卷土重来、别人说错了），要后面真的从同一处重说才算
      const tail = at(MID_TAIL_MARKER_RE);
      if (!tail) return undefined;
      const before = normalize(head);
      const next =
        normalize(text.slice(i + tail.length)).replace(RESTART_WORDS_RE, '') || normalize(cues.slice(cuePos + 1).find((c) => c.kind === 'speech')?.spoken ?? '');
      // 「失败了就重来，失败了就重来」：后一遍连「重来」也照说，说明它是台词，不是改口
      if (before && next.startsWith(before + normalize(tail))) return undefined;
      const echo = compare(before, next.slice(0, before.length + 4));
      return echo.lcp >= 3 || (echo.minLen >= 4 && echo.sim >= 0.6) ? tail : undefined;
    };
    while (i < text.length) {
      const strong = ((boundary || /[呃嗯啊哦唉哎]/u.test(text[i])) && at(STRONG_MARKER_RE)) || (!boundary && midMarker());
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
  const common = lcs(a, b);
  return {
    lcp,
    sim: common / Math.max(1, Math.min(a.length, b.length)),
    simMax: common / Math.max(1, a.length, b.length),
    cover: common / Math.max(1, a.length), // 前一句有多少字原样留在后一句里
    aLen: a.length,
    bLen: b.length,
    restOverlap: ra.length && rb.length ? lcs(ra, rb) / Math.min(ra.length, rb.length) : 0,
    minLen: Math.min(a.length, b.length),
    sameLenSwap: a.length === b.length && a.filter((c, i) => c !== b[i]).length <= 2,
  };
}

// 说到这里一定还没完：停在连词、介词、程度副词上，或只说了个主语
const HANGING_RE = /(?:因为|所以|但是|可是|如果|而且|并且|然后|或者|以及|虽然|比如|和|跟|与|把|被|从|很|最)$/u;
const DANGLING_SHORT_RE = /^(?:那|就|其实|所以|但是)?(?:我们?|你们?|他们?|今天|大家|咱们){1,3}$/u;
// 多半没说完，但也可能本身就是一句完整的短话（是的、可以、我会、听我的）
const OPEN_END_RE =
  /(?:就是|这个|那个|一个|的|(?<![现存])在|(?<!不)对|是|就|(?<![重需主必])要|(?<![机社开年])会|(?<![功可性])能|可以|(?<![思理])想|聊|讲|觉得|认为|以为)$/u;
// 后面必须接内容的动词，长句停在这里就是没说完
const NEEDS_MORE_RE = /(?:就是|一个|是|就|(?<![重需主必])要|(?<![思理])想|聊|讲|觉得|认为|以为)$/u;
// 「我说的是真的」这种「是…的」句和「是不是」「好不好」这种正反问，本身已经说完了
const CLOSED_RE = /是.{1,8}的$|(.)[不没]\1$/u;
const isHanging = (norm) => HANGING_RE.test(norm) || DANGLING_SHORT_RE.test(norm);
const isOpenEnded = (norm) => OPEN_END_RE.test(norm) && !CLOSED_RE.test(norm);
const isDangling = (norm) => isHanging(norm) || isOpenEnded(norm);

// 单独就能成句的应答词：「可以，可以不做」的前一个「可以」未必是口误
const ANSWER_RE =
  /^(?:对+|对的|对啊|是|是的|是啊|好|好的|好吧|好啊|行|行的|可以|可以的|能|会|会的|有|有的|没有|没|没错|没问题|不是|不是的|不会|不行|不能|不用|不可以|当然|确实|就是|哦|ok|okay)$/u;
// 整句就是一个加强语气的短语才算强调；「很多人觉得」「别人说」只是碰巧同字开头
const EMPHATIC_RE =
  /^(?:千万|一定(?!程度)|绝对|必须|务必|记住|记得|切记|注意(?![到力])|小心|不要|别(?![人的墅名])|很(?!多(?:人|时候|老板|朋友|同学|商家|门店|公司|客户|品牌|粉丝|小伙伴|东西|事情|地方))|太(?![阳空极])|真(?![正实])|非常|特别(?!是)|超级|最(?![近后终初早]))/u;
const EMPHATIC_OPEN_RE = /(?:觉得|认为|以为|发现|知道|看到|听到|听说|就是|的时候|说|讲|聊|问|想|是|有|在|叫|像|比|给|让|对|跟|和|把|被|从|为|用)$/u;
const SOLO_PHRASE_RE =
  /^(?:你们?|大家|咱们?)?(?:就|都|先|再|好好)?(?:听我的|听我说|信我|相信我|放心|想想|看看|试试|等一下|记一下)$|(.)一\1$/u;
const isEmphaticPhrase = (norm) => EMPHATIC_RE.test(norm) && !EMPHATIC_OPEN_RE.test(norm) && !HANGING_RE.test(norm);
// 口头衔接语，重复一遍多半只是顺口
const DISCOURSE_RE = /^(?:也?就是说|换句话说|比如说|怎么说呢|你知道吗|对吧|是吧)$/u;
const isCompleteShort = (norm) => ANSWER_RE.test(norm) || isEmphaticPhrase(norm) || SOLO_PHRASE_RE.test(norm);

// 能单独当一个词说的常用单字；其余单字后面跟着同字开头的词，基本就是卡顿
const SOLO_CHAR_RE =
  /^[来去走看听说想等停快慢买卖做吃喝要有没是对好行能会人钱水饭车房店货价量路门书茶酒菜肉鱼家国年月日天地山花草树米面油盐糖奶药病笔纸灯床桌椅手脚头脸眼嘴心爱恨怕累忙穷富贵大小多少高低长短新旧冷热早晚上下左右前后里外东南西北男女老爸妈哥姐弟妹您她它也都还又再才只不哎哇嗨喂嘿哈咦哟噢欸诶唉哦啊呀嗯]$/u;
// 可能是在报序号：「一、一定要…二、二次复购…」「A、AI 工具」
const ENUM_CHAR_RE = /^[一二三四五六七八九十甲乙丙丁a-z\d]$/u;

function firstWord(text) {
  if (!wordSegmenter) return '';
  for (const s of wordSegmenter.segment(text)) if (s.isWordLike) return s.segment;
  return '';
}

// 成对出现多半是有意对照，不是重说
const OPPOSITES = '线上/线下 上/下 大/小 多/少 高/低 前/后 买/卖 内/外 左/右 早/晚 新/旧 快/慢 好/坏 赚/亏 涨/跌 进/出 开/关 男/女 冷/热 长/短 轻/重 增/减 升/降 贵/便宜 去年/今年 今年/明年 昨天/今天 今天/明天'
  .split(' ')
  .map((pair) => pair.split('/'));
const flipsOpposite = (a, b) =>
  OPPOSITES.some(([x, y]) => [[x, y], [y, x]].some(([p, q]) => a.includes(p) && !a.includes(q) && b.includes(q) && !b.includes(p)));

const ENDS_WITH_PUNCT_RE = /[。！？!?…；;，、,]\s*$/u;

/**
 * 只隔着语气词的两句：后一句是不是把前一句重新说了一遍（删掉前一句不丢内容）。
 * 前一句没说完、或它的字按顺序都还在后一句里、或两句头尾都一样只是中间换了个说法，才算；
 * 一样长只换一两个字（做产品要用心 / 做服务要用心）、结尾换成别的内容的，可能是排比或对照。
 */
function restates(a, b, rel) {
  if (rel.lcp < 2 || rel.sameLenSwap) return false;
  if (isDangling(a) || rel.cover === 1) return true;
  const x = Array.from(a).slice(rel.lcp);
  const y = Array.from(b).slice(rel.lcp);
  let tail = 0;
  while (tail < x.length && tail < y.length && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail += 1;
  if (tail < 2) return false;
  const [mine, theirs] = [x.slice(0, x.length - tail), y.slice(0, y.length - tail)];
  return mine.length <= 1 || lcs(mine, theirs) >= 2;
}

/** 「三万，三万五」「百分之十，百分之十五」字面上是前缀，数却不是同一个。 */
function numberGrows(aRaw, bRaw) {
  const before = extractNumbers(aRaw);
  const last = before.at(-1);
  if (!last || normalize(aRaw.slice(last.index + last.length))) return false;
  const next = extractNumbers(bRaw)[before.length - 1];
  return Boolean(next) && next.value !== last.value;
}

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

/** 同单位、数值不同的一对数字；tenfold 表示只差整十倍（50/500），最容易少听一位。 */
function digitDropPair(aRaw, bRaw) {
  let other = null;
  for (const x of extractNumbers(aRaw)) {
    for (const y of extractNumbers(bRaw)) {
      if (x.ordinal || y.ordinal || !x.unit || x.unit !== y.unit || x.value === y.value || !x.value || !y.value) continue;
      const ratio = Math.max(x.value, y.value) / Math.min(x.value, y.value);
      if (/^10+$/.test(String(ratio))) return { pair: [x.raw, y.raw], tenfold: true };
      other ??= { pair: [x.raw, y.raw], tenfold: false };
    }
  }
  return other;
}

const PAIR_ANCHORS = ['有的', '有些', '有人', '要么', '一边', '或者', '也许', '既', '没有', '为了', '可以', '不要', '别'];

/** 先锁住排比、递进、对照结构，后面找重说时直接绕开。 */
function parallelGroups(stream) {
  const clauses = stream.filter((s) => s.type === 'clause');
  const groups = [];
  // 位置都先记下来：上万句的稿子里不能每次都从头找
  const at = new Map(stream.map((s, i) => [s, i]));
  const order = new Map(clauses.map((c, i) => [c, i]));
  const firstGroup = new Map(); // 分句 → 它所在的最靠前的那一组
  const strongBetween = (a, b) => stream.slice(at.get(a) + 1, at.get(b)).some((s) => s.type === 'marker');
  const add = (members, name) => {
    // 已经有一组含其中某一句：并进最靠前的那一组
    const found = members.map((m) => firstGroup.get(m)).filter((k) => k !== undefined);
    const k = found.length ? Math.min(...found) : groups.push({ set: new Set(), name }) - 1;
    for (const m of members) {
      groups[k].set.add(m);
      if (!firstGroup.has(m) || firstGroup.get(m) > k) firstGroup.set(m, k);
    }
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
          // 「不对是开了13家」是改口后的更正，不是「不是…而是…」的后半句
          if (stream[at.get(b) - 1]?.type !== 'weak_marker') add([a, b], '不是…而是…');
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
  return groups.map(({ set, name }) => ({ members: [...set].sort((x, y) => order.get(x) - order.get(y)), name }));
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

// 一组排比有几十上百句时（逐条编号的长清单），引用只列头尾
const GROUP_QUOTE_MAX = 8;
function groupQuote(members) {
  const q = (list) => list.map((c) => `「${c.raw}」`).join('');
  return members.length <= GROUP_QUOTE_MAX ? q(members) : `${q(members.slice(0, 5))}…${q(members.slice(-2))}（共 ${members.length} 句）`;
}

const KEPT_TEXT_MAX = 200;
const STUTTER_WORDS = '我们|你们|他们|这个|就是|然后|因为|所以|如果|但是|今天|其实|大家|可以|这样';
const STUTTER_RE = new RegExp(`(${STUTTER_WORDS})\\1+|([我你他这那就])\\2+(?=\\p{Script=Han})|(.{3,14}?)\\3+`, 'gu');

function inClauseStutters(clause) {
  const out = [];
  for (const m of simplify(clause.raw).matchAll(STUTTER_RE)) {
    const unit = clause.raw.slice(m.index, m.index + (m[1] ?? m[2] ?? m[3]).length);
    if (new Set(unit).size < 2 && !m[2]) continue; // 哈哈哈、888
    if (m[3] && (extractNumbers(unit).length || /^[\s\dA-Za-z一]/u.test(unit))) continue; // 一百家一百家地跑
    const emphatic = m[3] && isCompleteShort(normalize(unit)) && measureLineUnits(unit) <= EMPHASIS_MAX;
    out.push({ whole: clause.raw.slice(m.index, m.index + m[0].length), unit, emphatic, at: m.index, phrase: Boolean(m[3]) });
  }
  return out;
}

// 没有标点的长段落、按词间空隙估着断开的逐词结果：句子边界靠不住，删除建议一律请人回听
const looseBoundary = (clause) => Boolean(clause.cue.autoSplit) || Array.from(clause.norm).length > RUN_ON_CHARS;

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
      // 数字写法不同但数值相同（百分之十八 / 18%）也算同一句
      const sameValue = a.norm !== b.norm && a.canon === b.canon;
      const same = a.norm === b.norm || sameValue;
      const prefix = !same && (b.norm.startsWith(a.norm) || b.canon.startsWith(a.canon)) && !numberGrows(a.raw, b.raw);
      const short = aUnits <= EMPHASIS_MAX;
      // 剪映式字幕：一条一个短句、条尾没有标点，换条只代表停了一下
      const bare = a.cue !== b.cue && !ENDS_WITH_PUNCT_RE.test(a.cue.spoken);
      const act = (type, confidence, extra = {}) => {
        actions.push({ type, confidence, from: i, keep: j, hes, ...extra });
        if (hes.strong) hes.items.forEach((s) => usedMarkers.add(s));
      };
      // 「开了3家 / 不对是13家 / 说错了重来 / 开了13家」：一路改口到最后才说对，往前把最初那句也算进来
      const actRetake = (confidence, extra = {}) => {
        let from = i;
        let changed = [];
        for (let k = i - 1; k >= Math.max(0, j - 4) && hesitant; k -= 1) {
          const fixes = between(k, k + 1).filter((s) => s.type === 'marker' || s.type === 'weak_marker');
          if (!fixes.length) break;
          const diff = factConflict(clauses[k].raw, b.raw);
          const middle = clauses.slice(k + 1, j).map((c) => c.raw).join('，');
          if (compare(clauses[k].norm, b.norm).lcp < 4 || diff.includes('否定词') || factConflict(middle, b.raw).length) continue;
          from = k;
          changed = diff;
          fixes.forEach((s) => usedMarkers.add(s));
        }
        if (from === i) act('failed_retake', confidence, extra);
        else act('failed_retake', changed.length ? TAG_AUDIO : confidence, changed.length ? { ...extra, from, why: 'corrected', lost: changed } : { ...extra, from });
      };

      if (!adjacent) {
        // 隔着分句的重来：要么有明确改口标记，要么整段从同一句重新开始
        const strongRestart = hes.strong && rel.lcp >= 4;
        const longRepeat = aUnits > EMPHASIS_MAX && (same || prefix || (rel.lcp >= 5 && rel.restOverlap >= 0.5));
        // 中间夹着「不对500家」这类改口，后面又把整句重说：更正的内容要在后一遍里找得到
        const fixed = between(i, j).filter((s) => s.type === 'marker' || s.type === 'weak_marker');
        const changed = factConflict(a.raw, b.raw);
        const corrected =
          fixed.length > 0 &&
          rel.lcp >= 4 &&
          changed.length > 0 &&
          !changed.includes('否定词') &&
          !factConflict(clauses.slice(i + 1, j).map((c) => c.raw).join('，'), b.raw).length;
        if (!strongRestart && !longRepeat && !corrected) continue;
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
        // 连着两句以上按原顺序重说，中间多出来的那句后一遍没再讲
        let run = 0;
        while (run < span && clauses[j + run]) {
          const x = clauses[i + run];
          const y = clauses[j + run];
          const again = y.norm.startsWith(x.norm);
          if (!again && !(compare(x.norm, y.norm).sim >= 0.8 && !factConflict(x.raw, y.raw).length)) break;
          run += 1;
        }
        if (!lost.length && (block || hes.strong)) {
          act('failed_retake', hes.strong ? TAG_TEXT : TAG_AUDIO, block ? { keepEnd: j + span - 1 } : {});
          if (block) for (let k = 1; k < span; k += 1) inBlock.add(j + k);
        } else if (corrected) {
          act('failed_retake', TAG_AUDIO, { why: 'corrected', lost: changed });
          fixed.forEach((s) => usedMarkers.add(s));
        } else if (run >= 2 && run < span) {
          act('failed_retake', TAG_AUDIO, { why: 'partial', keepEnd: j + run - 1, unmatched: clauses.slice(i + run, j).map((c) => c.raw) });
          for (let k = 1; k < run; k += 1) inBlock.add(j + k);
        } else act('repeat_candidate', TAG_AUDIO, { lost, distant: true });
        break;
      }

      if (same) {
        // 中间只有一句「等一下」「不对」时，它可能就是台词（「别急，等一下，别急」），不当成明确的改口
        if (hes.strong || hes.filler) actRetake(TAG_TEXT, { sameValue });
        else if (!short) act('failed_retake', isHanging(a.norm) || (NEEDS_MORE_RE.test(a.norm) && !CLOSED_RE.test(a.norm)) ? TAG_TEXT : TAG_AUDIO, { why: 'twice', sameValue });
        else if (isHanging(a.norm)) act('failed_retake', TAG_TEXT, { why: 'twice', sameValue });
        else if (!hes.weak && (isCompleteShort(a.norm) || !isOpenEnded(a.norm))) act('emphasis_protected', TAG_TEXT);
        else act('repeat_candidate', TAG_AUDIO, { echo: true }); // 「我们要，我们要」：像卡壳，也可能是强调
        break;
      }
      if (!hesitant && a.norm.endsWith(b.norm) && b.norm.length >= 2 && bUnits <= EMPHASIS_MAX && !isDangling(b.norm)) {
        act('emphasis_protected', TAG_TEXT);
        break;
      }
      if (prefix) {
        const extra = b.norm.length - a.norm.length;
        const listed = b.delimBefore === '、' && (a.delimBefore === '、' || (clauses[j + 1]?.cue === b.cue && clauses[j + 1].delimBefore === '、'));
        if (a.norm.length === 1 && !/[我你他这那就]/u.test(a.norm)) {
          // 「销、销售额」：一个字刚出口就卡住。「水、水果、蔬菜」是并列，「来，来看这张图」是招呼
          if (ANSWER_RE.test(a.norm) || listed) continue;
          if (ENUM_CHAR_RE.test(a.norm)) {
            // 前后还有别的序号（一、…二、…）就是在分点讲；只有孤零零一个时请人回听，不敢断定是卡壳
            const numbered = clauses.slice(Math.max(0, i - 6), i + 8).some((c) => c !== a && c.norm !== a.norm && ENUM_CHAR_RE.test(c.norm));
            if (numbered) continue;
            act('failed_retake', TAG_AUDIO, { why: 'stutter' });
            break;
          }
          if (SOLO_CHAR_RE.test(a.norm)) {
            // 本身能单说的字，只有用顿号隔开、后面明显接成长词时才请人回听
            if (b.delimBefore !== '、' || extra < 2) continue;
            act('repeat_candidate', TAG_AUDIO);
          } else {
            const word = firstWord(simplify(b.raw));
            act('failed_retake', (word.length > 1 && word.startsWith(a.norm)) || hesitant ? TAG_TEXT : TAG_AUDIO, { why: 'stutter' });
          }
          break;
        }
        if (b.delimBefore === '、' && !hesitant && !isHanging(a.norm)) {
          if (listed || extra < 3) continue; // 会员、会员日、会员体系
          act('repeat_candidate', TAG_AUDIO);
          break;
        }
        // 「我觉得可以，我觉得可以不做」：后半句接着否定或反问，意思已经不是前半句了
        const turns = /^(?:不|没|别|未|吗|么)/u.test(b.norm.slice(a.norm.length));
        if (ANSWER_RE.test(a.norm) && !hes.strong) act('repeat_candidate', TAG_AUDIO, { answerLead: true });
        else if (!hesitant && short && isEmphaticPhrase(a.norm)) act('emphasis_protected', TAG_TEXT);
        else if (turns && !isHanging(a.norm) && !hes.strong) act('repeat_candidate', TAG_AUDIO, { answerLead: true });
        else if (!hesitant && short && (SOLO_PHRASE_RE.test(a.norm) || DISCOURSE_RE.test(a.norm))) act('repeat_candidate', TAG_AUDIO);
        else if (hesitant) actRetake(TAG_TEXT);
        else if (isDangling(a.norm)) act('failed_retake', TAG_TEXT, { why: 'unfinished' });
        // 「不是因为方案贵，不是因为方案贵才不买，而是…」可能是有意递进
        else if (!short) act('failed_retake', groupOf.has(b) ? TAG_AUDIO : TAG_TEXT, { why: 'unfinished' });
        else if (bare && extra >= 3 && a.norm.length >= 3 && !groupOf.has(b)) act('failed_retake', TAG_AUDIO, { why: 'unfinished' });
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
      const drop = digitDropPair(a.raw, b.raw);
      const onlyPolarity = conflict.every((k) => k === '否定词');
      // 只有正反不同时，两句得真的大半重合才算对照（「不要超过15%，超过15%就要小心」不算）
      const contrastSimilar =
        similar ||
        marked ||
        (rel.minLen >= 3 && rel.sim >= 0.6 && (!onlyPolarity || anchored || rel.simMax >= 0.6)) ||
        (rel.lcp >= 3 && !onlyPolarity);
      if (drop?.tenfold || (conflict.length && contrastSimilar)) {
        const digits = drop && (drop.tenfold || conflict.includes('数字')) ? drop.pair : null;
        act('number_or_polarity_contrast', digits || !onlyPolarity || hesitant ? TAG_AUDIO : TAG_TEXT, {
          conflict: digits && !conflict.includes('数字') ? ['数字', ...conflict] : conflict,
          digits,
          alike: contrastSimilar,
        });
        break;
      }
      // 半句重来：后一句从同一个开头把话说完整了。有对照结构、反义词成对时不算
      const fuller = rel.bLen >= rel.aLen + 2 && rel.aLen >= 4 && rel.lcp >= 2;
      if (!hesitant && fuller && !flipsOpposite(a.norm, b.norm) && !PAIR_ANCHORS.some((p) => a.norm.startsWith(p) && b.norm.startsWith(p))) {
        const incomplete = isDangling(a.norm);
        const nearPrefix = rel.lcp >= 3 && rel.aLen - rel.lcp <= 2 && rel.lcp * 10 >= rel.aLen * 7;
        const absorbed = rel.cover === 1;
        if ((incomplete || bare) && (nearPrefix || absorbed || (bare && rel.cover >= 0.75))) {
          act('failed_retake', incomplete && (nearPrefix || absorbed) ? TAG_TEXT : TAG_AUDIO, { why: 'unfinished', reworded: true });
          break;
        }
      }
      const mirrored = anchored && flipsOpposite(a.norm, b.norm); // 有的人喜欢线上，有的人更喜欢线下
      if (!hesitant && (rel.sameLenSwap || mirrored || (rel.lcp >= 3 && rel.restOverlap < 0.3)) && (anchored || rel.minLen >= 4)) {
        act('parallelism_protected', TAG_TEXT);
        break;
      }
      if (similar || marked) {
        if (hes.strong) {
          // 改口后只补了后半截（「…在杭州，啊不对，在苏州」）或接的是另一句话：整句删前一句会丢字，范围留给人耳定
          if (rel.lcp < 2 && rel.bLen < rel.aLen) continue;
          actRetake(TAG_TEXT);
        } else if (hes.filler) {
          // 只隔着一个「呃」：后一句得真的把前一句重新说完整了才算重说；句式相同、内容不同的仍可能是排比
          if (restates(a.norm, b.norm, rel) && !mirrored) actRetake(TAG_TEXT);
          else act('repeat_candidate', TAG_AUDIO, { rephrase: true });
        } else act('repeat_candidate', TAG_AUDIO); // 只有普通「不对」时，可能是自问自答，留给人耳判断
        break;
      }
      if (hes.filler && anchored) {
        act('repeat_candidate', TAG_AUDIO, { rephrase: true });
        break;
      }
      const weakRaw = hes.weak && adjacent ? hes.items.find((s) => s.type === 'weak_marker').raw : '';
      if (weakRaw.includes('不对')) {
        // 「我叫老陈，不对，我叫老张」「周三上线，不对，周四上线」：短句只换了一两个字
        const swapsWhole = rel.sameLenSwap && rel.lcp >= 1 && rel.aLen >= 3;
        // 「我们公司在杭州，不对，在苏州」：后一句只更正了前一句的结尾
        const tail = Array.from(a.norm).slice(-rel.bLen).join('');
        const fixesTail = rel.bLen >= 3 && rel.bLen < rel.aLen && tail[0] === b.norm[0] && compare(tail, b.norm).sameLenSwap;
        if (swapsWhole || fixesTail) {
          act('repeat_candidate', TAG_AUDIO, { weakFix: weakRaw, ...(swapsWhole ? {} : { fixedTail: a.raw.slice(-tail.length) }) });
          break;
        }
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
    if (action.why === 'corrected') {
      // 「50家 / 不对500家 / …500家店」：前面那条数字对比说的是同一处改口，并进这一条
      for (let k = merged.length - 1; k >= 0; k -= 1) {
        const earlier = merged[k];
        if (earlier.type !== 'number_or_polarity_contrast' || earlier.from < action.from || earlier.keep >= action.keep) continue;
        action.digits ??= earlier.digits;
        merged.splice(k, 1);
      }
    }
    merged.push(action);
  }

  const findings = [];
  for (const action of merged) {
    const a = clauses[action.from];
    const b = clauses[action.keep];
    // 整段重来但前后对不齐时，把后一遍的几条也列进范围，方便对照着听
    const span = cuesBetween(a, action.why === 'partial' ? clauses[action.keepEnd] : b, cues);
    const base = { kept: b.raw };
    const quote = a.cue === b.cue ? excerpt(a.cue.spoken, a.start, b.end) : span.map((c) => c.spoken).join(' / ');
    const loose = looseBoundary(a) || looseBoundary(b);
    // 访谈、对谈里换了人说话：重复对方的话是接话或追问，不是重说
    const [who, other] = [a.cue.speaker, b.cue.speaker];
    if (who && other && who !== other && (action.type === 'failed_retake' || action.type === 'repeat_candidate')) {
      findings.push(
        makeFinding(0, 'dialogue_echo_protected', TAG_TEXT, span, {
          quote,
          suggestion: '保留，不按重说处理',
          reason: `前后两句是不同的人说的（${who}、${other}），是对话里的接话或追问，不是重说`,
          details: { speakers: [who, other] },
        }),
      );
      continue;
    }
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
      const confidence = trailing || loose ? TAG_AUDIO : action.confidence;
      const sure = confidence === TAG_TEXT;
      const looseNote = loose ? '；这段文字没有标点，句子边界是估的，下刀前听一下' : '';
      const numbers = action.sameValue ? '两遍只是数字写法不同、数值一样；' : '';
      const reasons = {
        stutter: sure ? '一个字刚出口就卡住，接着才把整个词说出来' : '像是一个字刚出口就卡住；也可能是有意停顿，下刀前听一下',
        corrected: `说到一半改了口，后面又把整句重新说了一遍；两遍的${(action.lost ?? []).join('、')}不一样，回听确认以后一遍为准`,
        partial: '连着几句按原来的顺序又说了一遍，像是整段重来；前一遍多出来的那句后面没再讲，删之前听一下',
        unfinished: sure
          ? '前一遍只说了半句就从头重说，后一遍把话说完整了'
          : action.reworded
            ? '后一遍从同样的开头换了说法并把话说完，像是半句重来；也可能是有意递进，下刀前听一下'
            : '前一遍像是只说了半句，后一遍从头说完整了；也可能是有意重复或点题，下刀前听一下',
        twice: sure
          ? `${numbers}同样的半句话紧挨着说了两遍，属于卡壳，留一遍即可`
          : `${numbers}同一句话紧挨着说了两遍；可能是重说，也可能是有意强调，下刀前听一下`,
      };
      // 整段重说时，把后一遍的几句都列出来，别只显示第一句
      const last = clauses[action.keepEnd ?? action.keep];
      const keptWhole =
        (keptText === undefined ? undefined : excerpt(keptText, a.start, a.start + (b.end - b.start)).trim()) ??
        [b.cue.spoken.slice(b.start), ...cues.slice(b.cuePos + 1, last.cuePos + 1).filter((c) => c.kind === 'speech').map((c) => c.spoken)]
          .map((piece) => piece.trim())
          .join(' / ');
      const extraNote = action.unmatched?.length ? `；其中「${action.unmatched.join('」「')}」后一遍没有再说，要不要留请回听决定` : '';
      const digitNote = action.why === 'corrected' && action.digits ? `；「${action.digits[0]}」与「${action.digits[1]}」以原声为准` : '';
      findings.push(
        makeFinding(1, 'failed_retake', confidence, span, {
          quote,
          suggestion: `删前保后：删去「${removed}」${trailing ? `和改口的「${trailing.raw}」` : ''}，保留「${keptWhole}」${extraNote}${digitNote}`,
          reason:
            (action.why !== 'corrected' && (action.hes.strong || action.hes.filler || trailing)
              ? '前半句没说好，带着语气词或改口从同一处重说，后一遍完整'
              : reasons[action.why] ?? reasons.twice) + looseNote,
          details: {
            ...base,
            removed,
            // 几百字的整段不再原样带一份，免得每条发现都把全文抄一遍
            ...(keptText && Array.from(keptText).length <= KEPT_TEXT_MAX ? { keptText: keptText.trim() } : {}),
            ...(action.unmatched?.length ? { notRepeated: action.unmatched } : {}),
            ...(action.sameValue ? { sameValue: true } : {}),
          },
        }),
      );
    } else if (action.type === 'repeat_candidate') {
      const warn = action.lost?.length ? `；两遍的${action.lost.join('、')}不一致，不能直接删` : '';
      let suggestion = `回听「${a.raw}」和「${b.raw}」：确是重说就删前保后，是列举、点题或呼应就都保留${warn}`;
      let reason = action.rephrase ? '停顿后从同样的开头换了说法，只看文字分不清是重说还是并列' : '两处说法很接近，但只看文字不能断定是重说';
      if (action.answerLead) {
        suggestion = `回听「${a.raw}」和「${b.raw}」：前一个「${a.raw}」可能本身就是一句完整的话，后半句的意思也可能不一样；确认只是卡壳重说，才删前一个`;
        reason = `「${a.raw}」单独就能成句，只看文字分不清是应答、强调还是重说`;
      } else if (action.echo) {
        suggestion = `回听连说两遍的「${a.raw}」：是卡壳重说就只留一遍，是有意强调就都保留`;
        reason = '短短一句连说了两遍，只看文字分不清是卡壳还是强调';
      } else if (action.weakFix && action.fixedTail) {
        suggestion = `回听「${a.raw}」和「${b.raw}」：确是改口，就删掉前一句里说错的那一截和「${action.weakFix}」，以后一句为准；是自问自答就都保留`;
        reason = `后一句像是只更正了前一句的结尾，中间夹着一句「${action.weakFix}」，但只看文字分不清是改口还是自问自答`;
      } else if (action.weakFix) {
        suggestion = `回听「${a.raw}」和「${b.raw}」：确是改口就删前一句和「${action.weakFix}」、保留后一句；是自问自答或开玩笑就都保留`;
        reason = `两句只差一两个字，中间夹着一句「${action.weakFix}」，像是改口，但只看文字分不清是改口还是自问自答`;
      }
      findings.push(
        makeFinding(1, 'repeat_candidate', TAG_AUDIO, span, {
          quote,
          suggestion,
          reason,
          details: { ...base, removedCandidate: action.fixedTail ?? a.raw },
        }),
      );
    } else if (action.type === 'number_or_polarity_contrast') {
      const what = action.conflict.join('、');
      const change = action.hes.strong || action.hes.weak;
      findings.push(
        makeFinding(3, 'number_or_polarity_contrast', action.confidence, span, {
          quote,
          suggestion: change
            ? `两句都先保留，回听确认本人改口后以哪个${what}为准${action.digits ? `（「${action.digits[0]}」还是「${action.digits[1]}」）` : ''}，再决定是否删前一句`
            : `前后两句都保留，不按重说处理${action.digits ? `；「${action.digits[0]}」与「${action.digits[1]}」逐个对原声` : ''}`,
          reason: action.alike
            ? `两句很像，但${what}不同，删任何一句都可能改变意思`
            : `相邻两句里有只差一位的数字，最容易听错或剪错；删任何一句前先对原声`,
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
        quote: groupQuote(group.members),
        suggestion: '保留，不按重说处理',
        reason: `「${group.name}」是有意的句式`,
        details: { pattern: group.name },
      }),
    );
  }

  for (const clause of clauses) {
    const loose = looseBoundary(clause);
    for (const { whole, unit, emphatic, at, phrase } of inClauseStutters(clause)) {
      const quote = excerpt(clause.raw, at, at + whole.length);
      if (emphatic) {
        findings.push(
          makeFinding(0, 'emphasis_protected', TAG_TEXT, [clause.cue], {
            quote: `「${whole}」`,
            suggestion: '保留，不按重说处理',
            reason: '短而完整的重复，是有意强调',
            details: { phrase: unit },
          }),
        );
      } else if (loose && phrase) {
        // 「…有5家是亏钱的亏钱的原因是…」：没有标点时，这多半是上一句的结尾接下一句的开头
        findings.push(
          makeFinding(1, 'repeat_candidate', TAG_AUDIO, [clause.cue], {
            quote,
            suggestion: `回听连着出现两遍的「${unit}」：是卡壳重说就只留一遍；如果前一个是上一句的结尾、后一个是下一句的开头，两个都保留`,
            reason: '这段文字没有标点，看不出句子边界，只看文字分不清是卡壳还是两句话首尾相接',
            details: { kept: unit, removedCandidate: unit },
          }),
        );
      } else {
        // 「这些钱是老板的老板的钱你别动」：前一个「老板的」正好给上一句收尾，多半是两句话首尾相接
        const closesSentence = phrase && /是.{1,8}的$/u.test(normalize(clause.raw.slice(0, at + unit.length)));
        // 「可以可以没问题」：句首连说的应答词，可能是连声答应
        const answering = !clause.raw.slice(0, at).trim() && ANSWER_RE.test(normalize(unit));
        const sure = !loose && !closesSentence && !answering && (isDangling(simplify(unit)) || unit.length <= 2);
        let reason = '同一个词或半句当场连说，属于卡壳';
        if (loose) reason = '同一个词连说了两遍，多半是卡壳；但这段文字没有标点，也可能正好是两句话的交界，下刀前听一下';
        else if (closesSentence) reason = `同一个词连说了两遍，但前一个「${unit}」正好能给上一句话收尾，可能是两句话首尾相接，不一定是卡壳`;
        else if (answering) reason = `「${unit}」单独就能成句，句首连说两遍可能是卡壳，也可能是连声应答`;
        findings.push(
          makeFinding(1, 'failed_retake', sure ? TAG_TEXT : TAG_AUDIO, [clause.cue], {
            quote,
            suggestion: closesSentence || answering ? `回听「${whole}」：确是卡壳就只留一遍「${unit}」，否则都保留` : `「${whole}」只留一遍「${unit}」`,
            reason,
            details: { removed: whole.slice(0, whole.length - unit.length), kept: unit },
          }),
        );
      }
    }
  }
  for (const s of stream) {
    if (s.type !== 'marker' || usedMarkers.has(s)) continue;
    findings.push(
      makeFinding(1, 'restart_marker', TAG_AUDIO, [s.cue], {
        quote: excerpt(s.cue.spoken, s.start, s.end),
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
    const vocal = run.some((s) => /[呃嗯唔额啊]/u.test(simplify(s.raw)));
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
          quote: `${listQuoted(raws)}（${clip(text, 24)}）`,
          suggestion: '逐个对原声，听清前保持原样，不改数字',
          reason: '整十整百、百分比、金额和日期最容易少听一位，错一位意思就变了',
          details: { numbers: raws },
        }),
      );
    }

    const probe = simplify(text);
    for (const [word, likely] of HOMOPHONES) {
      const at = probe.indexOf(word);
      if (at < 0) continue;
      const heard = text.slice(at, at + word.length); // 引用稿子里的原字
      const both = probe.toLowerCase().includes(likely.toLowerCase());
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
    const shown = []; // 给人看的摘录：同样的位置，但带到完整的词为止
    let strong = false;
    for (const sentence of text.split(/(?<=[。！？!?])/u)) {
      const negations = extractNegations(sentence);
      for (const n of negations) {
        // 否定词连同后面几个字一起摘出来（用稿子里的原字）；遇到标点即止，英文词和数字要带完整
        const end = n.index + n.raw.length;
        const tail = Array.from(sentence.slice(end).replace(/[，。！？、；：,!?;][^]*$/u, ''));
        words.push((sentence.slice(n.index, end) + tail.slice(0, wholeWordEnd(tail, 5)).join('')).trim());
        shown.push(sentence.slice(n.index, negationScopeEnd(sentence, n.index, end)).trim());
      }
      if (negations.length >= 2 || negations.some((n) => /千万|绝/.test(n.raw)) || /不是.*(?:而是|是因为)/u.test(simplify(sentence))) strong = true;
    }
    if (words.length) {
      // 一段摘录已经整个包在另一段里（「没算清…」在「千万不要在没算清…」里）就不重复列
      const quotes = [...new Set(shown)].filter((q, _, all) => !all.some((other) => other !== q && other.includes(q)));
      findings.push(
        makeFinding(3, 'negation_neighborhood', TAG_AUDIO, [cue], {
          quote: `${listQuoted(quotes)}（${clip(text, 24)}）`,
          suggestion: '否定词和它否定的内容整体保留，不删字、不拆到两张卡',
          reason: strong ? '一句里有双重或强烈否定，少一个字意思就反了' : '含否定词，漏字会把意思说反',
          minor: !strong,
          weight: strong ? WEIGHTS.negation_neighborhood : 0,
          details: { negations: words, negationQuotes: quotes },
        }),
      );
    }
  }
  return findings;
}

// ───────────────────────── 片尾 ─────────────────────────

const TAIL_RE =
  /谢谢(?:大家|各位|您)?的?(?:观看|收看)|感谢(?:大家|各位|您)?的?(?:观看|收看|收听|聆听)|字幕\s*由.*(?:提供|制作|生成)|字幕(?:制作|提供|志愿者|组)|(?:字幕|翻译|校对|时间轴|听译|压制)\s*[:：]|字幕\s*by|(?:请不吝)?(?:点赞|按赞).{0,4}(?:关注|订阅|转发|分享)|订阅.{0,6}频道|独播剧场|明镜.{0,3}点点|ming\s*pao|thank\s*(?:you|s)|subtitles?\s+by|amara\.org/iu;
// 整条只有一句客套话
const TAIL_SOLO_RE = /^(?:谢谢|感谢)(?:大家|各位)$/u;
const CLOSER_RE = /今天就到这|就到这里|先到这|下期|下次|下周|下集|下回|明天见|再见|拜拜|我是|咱们/u;
const TAIL_GAP_MS = 5000;
const TAIL_SHORT_UNITS = 1200;
export const TAIL_KEEP_ADVICE =
  '建议保留：听起来是本人的收尾语。回听确认确实是本人说的即可；原声里没有这句再整卡删除 [需回听]';

function tailDuplicateCues(cues) {
  const speech = cues.filter((c) => c.kind === 'speech');
  const isEcho = (cue) => {
    const norm = normalize(cue.spoken);
    if (norm.length < 4) return false;
    const at = speech.indexOf(cue);
    return at > 0 && speech.slice(Math.max(0, at - 3), at).map((c) => normalize(c.spoken)).join('').endsWith(norm);
  };
  const last = speech.at(-1);
  // 重复的那句后面还接着正文，就是正文里的重说，不是片尾回声
  return speech.slice(-2).filter((cue) => isEcho(cue) && (cue === last || isEcho(last) || Boolean(tailMatch(simplify(last.spoken)))));
}

/** 长段落只看结尾那一小截有没有假字幕用语，开头中间出现的不算片尾。 */
function tailMatch(probe) {
  if (TAIL_SOLO_RE.test(normalize(probe))) return { 0: probe.trim(), index: probe.indexOf(probe.trim()) };
  if (Array.from(probe).length <= QUOTE_MAX) return TAIL_RE.exec(probe);
  const from = probe.length - 40;
  const m = TAIL_RE.exec(probe.slice(from));
  return m && { 0: m[0], index: m.index + from };
}

export function detectTailCandidates(input, options = {}) {
  const { cues } = asTranscript(input, options);
  const speech = cues.filter((c) => c.kind === 'speech');
  const gapBefore = (i) => {
    const prev = speech[i - 1];
    return prev && prev.endMs !== null && speech[i].startMs !== null ? speech[i].startMs - prev.endMs : null;
  };
  let from = Math.max(0, speech.length - 2);
  for (let i = Math.max(1, speech.length - 4); i < from; i += 1) {
    if (gapBefore(i) >= TAIL_GAP_MS) from = i;
  }
  // 同一句连着出现好几条时，从第一条看起
  while (from > 0 && normalize(speech[from - 1].spoken) === normalize(speech[from].spoken)) from -= 1;
  // 长空白之后只剩一两句短话：不管说的是什么，都值得回听是不是本人说的
  const lonelyFrom = [speech.length - 2, speech.length - 1].find((i) => i >= 1 && gapBefore(i) >= TAIL_GAP_MS) ?? Infinity;
  const duplicates = new Set(tailDuplicateCues(cues));

  const entries = [];
  for (let i = from; i < speech.length; i += 1) {
    const cue = speech[i];
    const prev = entries.at(-1);
    if (prev && prev.cues.at(-1) === speech[i - 1] && normalize(cue.spoken) === normalize(speech[i - 1].spoken)) {
      prev.cues.push(cue); // 连着重复的并成一条
      continue;
    }
    if (duplicates.has(cue)) {
      entries.push({ kind: 'tail_duplicate_candidate', cues: [cue], exact: i > 0 && normalize(speech[i - 1].spoken) === normalize(cue.spoken) });
      continue;
    }
    const probe = simplify(cue.spoken);
    const match = tailMatch(probe);
    const gapMs = i >= lonelyFrom ? gapBefore(lonelyFrom) : null;
    const lonely = gapMs !== null && measureLineUnits(cue.spoken) <= TAIL_SHORT_UNITS;
    if (!match && !lonely) continue;
    entries.push({ kind: 'tail_hallucination_candidate', cues: [cue], match, lonely, gapMs, closer: CLOSER_RE.test(probe) });
  }

  return entries.map((entry) => {
    const [cue] = entry.cues;
    const times = entry.cues.length;
    const again = times > 1 ? `（连着出现 ${times} 条）` : '';
    if (entry.kind === 'tail_duplicate_candidate') {
      return makeFinding(3, 'tail_duplicate_candidate', TAG_AUDIO, entry.cues, {
        quote: `${excerpt(cue.spoken)}${again}`,
        suggestion: TAIL_ADVICE,
        reason: entry.exact
          ? '和前一句台词一字不差，可能是片尾安静处的识别回声；前一句正文保留'
          : '和前面台词的结尾一字不差，可能是片尾安静处的识别回声，也可能是本人接着答了一句；前面的正文保留',
        details: { match: 'duplicate', closer: false, ...(times > 1 ? { repeats: times } : {}) },
      });
    }
    const { match, lonely, closer } = entry;
    const gap = lonely ? `前面空了 ${fmtSeconds(entry.gapMs)} 秒才出现这句短话` : '';
    let reason;
    if (match && closer) reason = '含常见假字幕用语，但同句还有真人收尾的话，更像本人致辞';
    else if (match) reason = '片尾安静处常被识别成这类客套话，但也可能真说了';
    else if (closer) reason = `${gap}，但听起来是本人的收尾语，多半不是假字幕；回听确认是本人说的就保留`;
    else reason = `${gap}，属于长空白后的孤立短句：安静的地方最容易被识别出没人说过的字，也可能是本人补的一句`;
    if (match && lonely) reason += `；${gap}`;
    if (times > 1) reason += `；同一句连着出现了 ${times} 条，更像安静处的识别幻觉`;
    return makeFinding(3, 'tail_hallucination_candidate', TAG_AUDIO, entry.cues, {
      quote: `${match ? excerpt(cue.spoken, match.index, match.index + match[0].length) : cue.spoken}${again}`,
      suggestion: closer && !match ? TAIL_KEEP_ADVICE : TAIL_ADVICE,
      reason,
      details: {
        match: match ? match[0] : 'isolated',
        closer,
        ...(lonely ? { isolated: true, gapMs: entry.gapMs } : {}),
        ...(times > 1 ? { repeats: times } : {}),
      },
    });
  });
}

// ───────────────────────── 优先复查片段 ─────────────────────────

const REVIEW_SPAN_MAX_MS = 10_000;

/**
 * 在 30 秒内的所有窗口里找加权分最高的一段；没有时间码时按连续文字圈定，不给秒数。
 * 第 ① 档里有光看文字就能定的必改项时，只在盖得住至少一条的窗口里挑：先听的那段里得有要动刀的地方。
 */
export function selectPriorityWindow(findings, input = {}) {
  const cues = asTranscript(input ?? {}, {}).cues;
  const scored = findings.filter((f) => f.weight > 0 && !f.minor);
  const isMust = (f) => f.tier === 1 && f.confidence === TAG_TEXT;
  const better = (must, score, best) => {
    const [has, had] = [must > 0, best.must > 0];
    return has !== had ? has : score > best.score;
  };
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
    let must = 0;
    let right = 0;
    let best = { score: -1, must: 0, start: 0 };
    byStart.forEach((item, left) => {
      if (left > 0) {
        score -= byStart[left - 1].f.weight;
        must -= Number(isMust(byStart[left - 1].f));
      }
      while (right < byEnd.length && byEnd[right].end <= item.start + WINDOW_MAX_MS) {
        score += byEnd[right].f.weight;
        must += Number(isMust(byEnd[right].f));
        right += 1;
      }
      if (better(must, score, best)) best = { score, must, start: item.start };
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
  const mustAt = cues.map((c) => scored.filter((f) => isMust(f) && f.cueIndexes[0] === c.index).length);
  const unitsAt = cues.map((c) => measureLineUnits(c.spoken));
  let best = { score: -1, must: 0, from: 0, to: 0, units: 0 };
  let left = 0;
  let units = 0;
  let score = 0;
  let must = 0;
  cues.forEach((_, right) => {
    units += unitsAt[right];
    score += weightAt[right];
    must += mustAt[right];
    while (left < right && units > WINDOW_TEXT_UNITS) {
      units -= unitsAt[left];
      score -= weightAt[left];
      must -= mustAt[left];
      left += 1;
    }
    if (better(must, score, best)) best = { score, must, from: left, to: right, units };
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

const TIER_MARKS = { 1: '①', 2: '②', 3: '③' };
const TIGHTEN_MS = 300;
const PAUSE_KINDS = new Set(['long_pause', 'pause_candidate']);

/** 给每条发现一个短编号（①-1、②-3），用户回一句「①-2 不改」就能对上。汇总提示类的排在同档最后。 */
function withIds(findings) {
  const next = { 1: 0, 2: 0, 3: 0 };
  const ids = new Map();
  for (const minor of [false, true]) {
    for (const f of findings) if (Boolean(f.minor) === minor) ids.set(f, `${TIER_MARKS[f.tier]}-${(next[f.tier] += 1)}`);
  }
  return findings.map((f) => ({ id: ids.get(f), ...f }));
}

const fmtTenths = (ms) => String(Number((ms / 1000).toFixed(1)));

/** 一眼结论：把三档清单压成几个数，报告和 JSON 都放在最前面。 */
function summarize(findings, input, settings) {
  const of = (kind) => findings.filter((f) => f.kind === kind);
  const tier1 = findings.filter((f) => f.tier === 1);
  const sure = tier1.filter((f) => f.confidence === TAG_TEXT);
  const gaps = findings.filter((f) => PAUSE_KINDS.has(f.kind));
  const totalMs = gaps.reduce((sum, f) => sum + f.details.gapMs, 0);
  const savableMs = gaps.reduce((sum, f) => sum + Math.max(0, f.details.gapMs - TIGHTEN_MS), 0);
  const numbers = of('number_check').reduce((sum, f) => sum + f.details.numbers.length, 0);
  const overlong = of('line_overlong').length;
  // 「建议保留」的本人收尾语不算假字幕
  const tails = findings.filter((f) => f.kind.startsWith('tail_') && f.suggestion !== TAIL_KEEP_ADVICE).length;
  let pauseLine = '停顿 0 处';
  if (!input.hasTimestamps) pauseLine = '停顿：没有时间码，看不出来';
  else if (gaps.length) pauseLine = `停顿 ${gaps.length} 处共 ${fmtTenths(totalMs)} 秒，都收紧到 ${TIGHTEN_MS / 1000} 秒最多约省 ${fmtTenths(savableMs)} 秒`;
  const headline = [
    `必改 ${sure.length} 处${tier1.length > sure.length ? `（另 ${tier1.length - sure.length} 处疑似，需回听）` : ''}`,
    pauseLine,
    `数字待核 ${numbers} 个`,
    `${isPortrait(settings.maxUnits) ? '竖屏超长' : `单行超过 ${settings.maxUnits} 个字宽的`} ${overlong} 行`,
    `片尾疑似假字幕：${tails ? `有 ${tails} 处` : '无'}`,
  ].join('｜');
  // 一眼结论里的数和下面表格对不上的地方，逐条说明口径
  const places = of('number_check').length;
  const borderline = of('line_borderline').length;
  const otherTier2 = findings.filter((f) => f.tier === 2).length - gaps.length;
  const countNotes = [];
  if (input.hasTimestamps && gaps.length && otherTier2) {
    countNotes.push(`停顿只数两条字幕之间的空白，句内疑似停顿、连续语气词这些另有 ${otherTier2} 处（列在第 ② 档），没算进停顿的处数和秒数`);
  }
  if (numbers !== places) countNotes.push(`数字按个数算，${numbers} 个数字出在 ${places} 处（第 ③ 档按处列）`);
  if (borderline) countNotes.push(`${isPortrait(settings.maxUnits) ? '竖屏' : '单行'}超长只数超过上限的行，另有 ${borderline} 行贴近上限但没超，没算进去，也不用改`);
  return {
    headline,
    countNotes,
    borderlineLines: borderline,
    numberPlaces: places,
    otherTier2,
    mustFix: sure.length,
    needListen: tier1.length - sure.length,
    tierCounts: Object.fromEntries([1, 2, 3].map((tier) => [tier, findings.filter((f) => f.tier === tier).length])),
    pauses: { count: gaps.length, totalMs, tightenToMs: TIGHTEN_MS, savableMs },
    numbersToCheck: numbers,
    overlongLines: overlong,
    tailSuspects: tails,
    // 最该先改的几处：看文字就能定的排前面
    firstFixes: [...sure, ...tier1.filter((f) => f.confidence !== TAG_TEXT)].slice(0, 3).map((f) => ({ id: f.id, confidence: f.confidence, locator: f.locator, quote: clip(f.quote, 30) })),
  };
}

export function checkTranscript(input, options = {}) {
  const settings = { pauseMs: options.pauseMs ?? DEFAULTS.pauseMs, maxUnits: options.maxUnits ?? DEFAULTS.maxUnits };
  const transcript = asTranscript(input, { ...options, ...settings, splitWordRuns: options.splitWordRuns ?? true });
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
  const findings = withIds(all.filter((f) => f.tier > 0));
  const { cues } = transcript;
  const timed = cues.filter((c) => c.startMs !== null && c.endMs !== null);
  const singles = clauseStream(cues).filter((s) => s.type === 'filler' && /[呃嗯唔额]/u.test(simplify(s.raw))).length;
  const notes = [...transcript.notes, ...pauses.notes];
  const han = cues.map((c) => c.spoken).join('').match(/\p{Script=Han}/gu) ?? [];
  if (han.length && han.filter((ch) => TRAD_MAP.has(ch)).length * 10 > han.length) {
    notes.push('这份稿子是繁体字：比对时已按简体对照着找问题，引用和拆卡用的仍是稿子里的原字');
  }
  const speakers = [...new Set(cues.map((c) => c.speaker).filter(Boolean))];
  if (speakers.length >= 2) {
    notes.push(`这份稿子里有 ${speakers.length} 个说话人（${speakers.slice(0, 4).join('、')}${speakers.length > 4 ? ' 等' : ''}）：不同的人互相重复对方的话算对话呼应，不按重说处理`);
  }
  if (singles) notes.push(`全篇「呃、嗯」类语气词共 ${singles} 处，只有连着出现的才列入第 ② 档，零星的可不剪`);
  const scope = {
    format: transcript.format,
    hasTimestamps: transcript.hasTimestamps,
    cueCount: cues.length,
    startMs: timed.length ? Math.min(...timed.map((c) => c.startMs)) : null,
    endMs: timed.length ? Math.max(...timed.map((c) => c.endMs)) : null,
    spokenUnits: cues.reduce((s, c) => s + speechUnits(c.spoken), 0) / 100,
    coverage: `已核对第 1–${cues.length} ${transcript.format === 'txt' ? '句' : '条'}，共 ${cues.length} ${transcript.format === 'txt' ? '句' : '条'}，零跳段`,
  };
  return {
    tool: 'koubo-checkup',
    version: VERSION,
    readOnly: true,
    settings,
    input: scope,
    notes,
    summary: summarize(findings, scope, settings),
    findings,
    protected: all.filter((f) => f.tier === 0),
    priorityWindow: selectPriorityWindow(findings, transcript),
  };
}

const tierTitles = (maxUnits) => [
  [1, '### ① 必改口误与失败重说'],
  [2, '### ② 建议收紧的长停顿与冗余气口'],
  [3, `### ③ 专名/数字/断句与末尾幻觉字幕核对（含${isPortrait(maxUnits) ? ' `9:16` 竖屏单行字数超长提醒' : `单行超过 ${maxUnits} 个字宽的提醒`}）`],
];
const cell = (text) =>
  String(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/\s*\n\s*/g, ' ');
const EMPTY_TIER = '本档未发现异常，可原样保留。';
const TRAILING_TAG_RE = /\s*\[(?:文本可确认|需回听|需看画面|需看画面\/回听)\]$/u;
// 建议、原因都一样的发现攒到这么多条，就并成一行清单
const GROUP_MIN = 3;
export const DEFAULT_MAX_FINDINGS = 60;

const PLACES_MAX = 30;
/** 「第 3 条、第 7 条」并成「第 3、7 条」；带原句的位置（文字稿）原样列出。太多时只列前 30 处并写明总数。 */
function joinPlaces(places) {
  const unique = [...new Set(places)];
  const head = unique.slice(0, PLACES_MAX);
  const more = unique.length > head.length ? `等共 ${unique.length} 处` : '';
  const parts = head.map((x) => /^第 (\d+) 条(后?)$/.exec(x));
  const sameKind = parts.every(Boolean) && new Set(parts.map((m) => m[2])).size === 1;
  return sameKind ? `第 ${parts.map((m) => m[1]).join('、')} 条${parts[0][2]}${more}` : `${head.join('、')}${more}`;
}
// 两条字幕之间的空白记成「第 N 条后」
const shortPlace = (f) => (f.startMs === null ? f.locator : `第 ${f.cueIndexes[0]} 条${f.cueIndexes.length === 2 && PAUSE_KINDS.has(f.kind) ? '后' : ''}`);

/**
 * 发现太多时先列哪些：第 ① 档全部在前（看文字就能定的最先），第 ② ③ 档一边一条轮着来；
 * 每档里各类问题轮流出（停顿先列最长的），汇总提示类排最后。翻页时顺序不变。
 */
function priorityOrder(pool) {
  const ranked = (tier) => {
    const list = pool.filter((f) => f.tier === tier);
    if (tier === 1) return [...list.filter((f) => f.confidence === TAG_TEXT), ...list.filter((f) => f.confidence !== TAG_TEXT)];
    const byKind = new Map();
    for (const f of list.filter((x) => !x.minor)) byKind.set(f.kind, [...(byKind.get(f.kind) ?? []), f]);
    const queues = [...byKind.entries()]
      .sort((x, y) => y[1][0].weight - x[1][0].weight)
      .map(([kind, items]) => (PAUSE_KINDS.has(kind) ? [...items].sort((x, y) => y.details.gapMs - x.details.gapMs) : items));
    const out = [];
    for (let round = 0; queues.some((q) => round < q.length); round += 1) for (const q of queues) if (round < q.length) out.push(q[round]);
    return [...out, ...list.filter((f) => f.minor)];
  };
  const [second, third] = [ranked(2), ranked(3)];
  const mixed = [];
  for (let k = 0; k < Math.max(second.length, third.length); k += 1) {
    if (k < second.length) mixed.push(second[k]);
    if (k < third.length) mixed.push(third[k]);
  }
  return [...ranked(1), ...mixed];
}

/** 按 --tier / --max-findings / --offset 取出这一页要列的发现；没列的按类别记下位置，绝不悄悄丢。 */
function pickFindings(report, options = {}) {
  const tier = options.tier ?? null;
  const offset = options.offset ?? 0;
  const limit = options.maxFindings ?? Infinity;
  const pool = report.findings.filter((f) => !tier || f.tier === tier);
  const page = new Set(priorityOrder(pool).slice(offset, offset + limit));
  const shown = pool.filter((f) => page.has(f));
  if (shown.length === pool.length) return { tier, shown, truncated: null };
  const groups = new Map();
  for (const f of pool.filter((x) => !page.has(x))) {
    const key = `${f.tier}|${f.kind}|${f.minor ? 1 : 0}`;
    if (!groups.has(key)) groups.set(key, { tier: f.tier, kind: f.kind, label: f.label, ...(f.minor ? { minor: true } : {}), count: 0, places: [] });
    const group = groups.get(key);
    group.count += 1;
    group.places.push(shortPlace(f));
  }
  const omitted = [...groups.values()].map(({ places, ...rest }) => ({ ...rest, where: joinPlaces(places) }));
  const rest = pool.length - shown.length;
  const next = offset + shown.length;
  const scope = tier ? `第 ${TIER_MARKS[tier]} 档` : '三档';
  const listed = !shown.length ? '这一页是空的（--offset 已经超过总数）' : offset ? `这里列了第 ${offset + 1}–${next} 条` : `这里列了最要紧的 ${shown.length} 条`;
  const hint = [
    `${scope}一共 ${pool.length} 条发现，${listed}，还有 ${rest} 条没展开（按类别记在 omitted 里，写着条数和位置）。`,
    next < pool.length ? `接着看：加 --offset ${next}；` : '',
    tier ? '' : '只看某一档：加 --tier 1、2 或 3；',
    `一次看全：加 --max-findings all。`,
    '向用户汇报时要说明还有多少条没展开，不要当成没有。',
  ].join('');
  return { tier, shown, truncated: { total: pool.length, shown: shown.length, offset, omitted, hint } };
}

const LONG_TEXT_MAX = 600;
const LONG_TEXT_HEAD = 160;
const LONG_TEXT_TAIL = 80;
/** 单条内容长得离谱（上千字的连说、整段重复）时，报告里只留头尾并写明略去多少字；checkTranscript() 的返回值里仍是全文。 */
function trimLong(text) {
  if (typeof text !== 'string' || text.length <= LONG_TEXT_MAX) return text;
  const chars = Array.from(text);
  if (chars.length <= LONG_TEXT_MAX) return text;
  return `${chars.slice(0, LONG_TEXT_HEAD).join('')}…（中间略去 ${chars.length - LONG_TEXT_HEAD - LONG_TEXT_TAIL} 个字）…${chars.slice(-LONG_TEXT_TAIL).join('')}`;
}
function trimLongDeep(value) {
  if (typeof value === 'string') return trimLong(value);
  if (Array.isArray(value)) {
    const next = value.map(trimLongDeep);
    return next.some((v, i) => v !== value[i]) ? next : value;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).map(([k, v]) => [k, trimLongDeep(v)]);
    return entries.some(([k, v]) => v !== value[k]) ? Object.fromEntries(entries) : value;
  }
  return value;
}
// 发现分页时，「不建议剪」的也只带前面这么多处
const PROTECTED_PAGE = 20;

const LEAN_QUOTE_MAX = 40;
/** 超长行的拆卡结果里已经有整句原文，几十个字的长行就不在引用里再全文抄一遍。 */
const leanQuote = (f) =>
  f.kind === 'line_overlong' && f.details?.cards?.length && Array.from(f.quote).length > LEAN_QUOTE_MAX
    ? `${clip(f.quote, 20)}（这一行共 ${Array.from(f.quote).length} 个字，整句见拆卡结果）`
    : f.quote;

/**
 * 命令行 --json 用的紧凑写法，给上下文有限的大模型读：不缩进，结论和优先片段放最前，
 * 发现太多时只列最要紧的一页并在 truncated 里交代其余。checkTranscript() 的返回值本身不受影响。
 * options: { tier, maxFindings, offset }
 */
export function serializeReport(report, options = {}) {
  const { tier, shown, truncated } = pickFindings(report, options);
  const { summary, priorityWindow, findings, protected: all, ...rest } = report;
  // 发现要分页的长稿，「不建议剪」的也只带前面一部分，并在 truncated 里写明总数
  const kept = truncated && all.length > PROTECTED_PAGE ? all.slice(0, PROTECTED_PAGE) : all;
  const cut = kept.length < all.length;
  return JSON.stringify({
    summary,
    priorityWindow,
    ...(truncated
      ? {
          truncated: cut
            ? { ...truncated, protected: { total: all.length, shown: kept.length }, hint: `${truncated.hint}「不建议剪」的 ${all.length} 处这里只带了前 ${kept.length} 处，加 --max-findings all 全带上。` }
            : truncated,
        }
      : {}),
    ...(tier ? { filter: { tier } } : {}),
    findings: shown.map((f) => trimLongDeep(leanQuote(f) === f.quote ? f : { ...f, quote: leanQuote(f) })),
    // 「不建议剪」的只需要知道是哪句、为什么
    protected: kept.map((f) => ({ kind: f.kind, label: f.label, cueIndexes: f.cueIndexes, locator: f.locator, quote: trimLong(f.quote), reason: f.reason })),
    ...rest,
  });
}

const clock = (ms) => {
  const s = Math.floor(ms / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${s >= 3600 ? `${pad(Math.floor(s / 3600))}:` : ''}${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
};
const reasonCell = (f) => `${f.confidence} ${f.label}：${cell(trimLong(f.reason))}`;
// 把握标记只在「原因」开头写一次
const adviceCell = (f) => cell(trimLong(f.suggestion.replace(TRAILING_TAG_RE, '')));

/** 并成一行的清单里，每一处只写编号、位置和最要紧的那点信息。 */
function listEntry(f) {
  if (PAUSE_KINDS.has(f.kind)) return `${f.id} ${f.locator}，空 ${fmtSeconds(f.details.gapMs)} 秒`;
  const place = f.startMs !== null && f.cueIndexes.length === 1 ? `第 ${f.cueIndexes[0]} 条（${clock(f.startMs)}）` : f.locator;
  const what = f.details?.numbers ?? f.details?.negationQuotes ?? f.details?.negations;
  return `${f.id} ${place}${what ? listQuoted(what) : `：${clip(f.quote, 20)}`}`;
}

function tierRows(list, maxUnits) {
  const rows = [];
  const major = list.filter((f) => !f.minor);
  const keyOf = (f) => [f.kind, f.confidence, f.suggestion, f.reason].join('\u0000');
  const groups = new Map();
  for (const f of major) groups.set(keyOf(f), [...(groups.get(keyOf(f)) ?? []), f]);
  const listed = new Set();
  for (const f of major) {
    const group = groups.get(keyOf(f));
    if (group.length < GROUP_MIN) {
      rows.push(`| ${f.id} | ${cell(f.locator)} | ${cell(trimLong(leanQuote(f)))} | ${adviceCell(f)} | ${reasonCell(f)} |`);
    } else if (!listed.has(group)) {
      listed.add(group);
      rows.push(`| ${f.id} 等 ${group.length} 处 | 逐处见右 | ${cell(group.map(listEntry).join('；'))} | ${adviceCell(f)} | ${reasonCell(f)} |`);
    }
  }
  const minorRow = (kind, title, suggestion) => {
    const items = list.filter((f) => f.minor && f.kind === kind);
    if (items.length) rows.push(`| — | ${cell(joinPlaces(items.map(shortPlace)))} | ${title} | ${suggestion} | ${items[0].confidence} 汇总提示，不必逐条改 |`);
  };
  minorRow('negation_neighborhood', '含「不、没、别」等否定词', '改字幕或下刀时保持原样，别漏字');
  minorRow('line_borderline', `单行贴近 ${maxUnits} 个字宽的上限（没超，不计入上面的超长行数）`, '可保留，手机预览贴边再拆');
  return rows;
}

/** 第 ① 档里看文字就能定的一条，写成一句「删去…，保留…」；拿不准怎么写就不收。 */
function fixSentence(f) {
  const when = f.startMs === null || f.endMs === null ? '' : `${fmtTime(f.startMs)} – ${fmtTime(f.endMs)}：`;
  if (f.suggestion.startsWith('删前保后：')) return `${when}${trimLong(f.suggestion.slice('删前保后：'.length))}`;
  const { removed, kept } = f.details ?? {};
  return removed && kept ? `${when}在「${trimLong(f.quote)}」这句里，删去重复的「${trimLong(removed)}」，保留一遍「${kept}」` : null;
}

/** options: { tier, maxFindings, offset }，都不给就把全部发现列出来。 */
export function renderMarkdown(report, options = {}) {
  const { input, notes, settings, priorityWindow: win } = report;
  const all = report.findings.every((f) => f.id) ? report.findings : withIds(report.findings);
  const full = { ...report, findings: all };
  const summary = report.summary ?? summarize(all, input, settings);
  const { tier, shown, truncated } = pickFindings(full, options);
  const drillDown = Boolean(tier) || (options.offset ?? 0) > 0;
  const out = ['## 只读口播体检报告', ''];
  const range = input.startMs === null ? '无时间码' : `${fmtTime(input.startMs)} – ${fmtTime(input.endMs)}`;
  out.push(`**本次体检范围**：${input.format.toUpperCase()}，${range}，约 ${Math.round(input.spokenUnits)} 字；${input.coverage}。`);
  out.push('', `**一眼结论**：${summary.headline}。`);
  if (summary.countNotes?.length) out.push('', `**计数口径**：${summary.countNotes.join('；')}。`);
  // 片子本身就不到 30 秒（或文字不到一屏）时，优先片段就是全片
  const scored = all.filter((f) => f.weight > 0 && !f.minor);
  const whole =
    Boolean(win) &&
    (win.basis === 'timecode'
      ? input.startMs !== null && win.startMs <= input.startMs && win.endMs >= input.endMs
      : win.findings.length === scored.length && input.spokenUnits * 100 <= WINDOW_TEXT_UNITS);
  // 窗口里的条目只有类别和位置，靠这两样对回编号
  const inWindow = (win?.findings ?? []).map((w) => all.find((f) => f.kind === w.kind && f.locator === w.locator)).filter(Boolean);
  const windowSkipsFixes = summary.firstFixes.length > 0 && !whole && !inWindow.some((f) => f.tier === 1);
  // 清单长、或者优先片段没盖到第 ① 档时，把最该先改的几处提到最前面
  if (summary.firstFixes.length && (windowSkipsFixes || all.length > 20)) {
    out.push('', `**最该先改**：${summary.firstFixes.map((f) => `${f.id} ${cell(f.locator)}「${cell(f.quote)}」${f.confidence === TAG_TEXT ? '' : '（需回听）'}`).join('；')}。`);
  }
  if (truncated) {
    const scope = tier ? `第 ${TIER_MARKS[tier]} 档` : '三档';
    const listed = !truncated.shown ? '这一页是空的（`--offset` 已经超过总数）' : truncated.offset ? `下面列了第 ${truncated.offset + 1}–${truncated.offset + truncated.shown} 条` : `下面列了最要紧的 ${truncated.shown} 条`;
    out.push('', `> ${scope}一共 ${truncated.total} 条发现，${listed}；没展开的 ${truncated.total - truncated.shown} 条在「没展开的发现」里记了类别和位置。`);
  } else if (tier) out.push('', `> 这一页只看第 ${TIER_MARKS[tier]} 档。`);
  if (notes.length) out.push('', ...notes.map((n) => `- ${n}`));
  for (const [level, title] of tierTitles(settings.maxUnits)) {
    if (tier && tier !== level) continue;
    out.push('', title, '');
    const list = shown.filter((f) => f.tier === level);
    if (!list.length) {
      const hidden = truncated?.omitted.filter((g) => g.tier === level).reduce((sum, g) => sum + g.count, 0);
      out.push(hidden ? `这一页没有展开本档的 ${hidden} 条，见「没展开的发现」。` : EMPTY_TIER);
      continue;
    }
    out.push('| 编号 | 位置 | 原句或现象 | 建议怎么改 | 原因 |', '| --- | --- | --- | --- | --- |', ...tierRows(list, settings.maxUnits));
  }
  if (truncated) {
    const next = truncated.offset + truncated.shown;
    out.push('', '### 没展开的发现', '');
    for (const g of truncated.omitted) out.push(`- 第 ${TIER_MARKS[g.tier]} 档 · ${g.label}${g.minor ? '（汇总提示）' : ''} ${g.count} 条：${cell(g.where)}`);
    out.push('', `${next < truncated.total ? `接着看加 \`--offset ${next}\`，` : ''}${tier ? '' : '只看某一档加 `--tier 1|2|3`，'}一次看全加 \`--max-findings all\`。`);
  }
  if (drillDown) return `${out.join('\n')}\n`;

  if (report.protected.length) {
    out.push('', '**已识别为有意表达，不建议剪：**', '');
    const kept = truncated && report.protected.length > PROTECTED_PAGE ? report.protected.slice(0, PROTECTED_PAGE) : report.protected;
    for (const f of kept) out.push(`- ${cell(f.locator)}：${cell(trimLong(f.quote))}，${f.label}，${f.reason}。`);
    if (kept.length < report.protected.length) out.push(`- 另有 ${report.protected.length - kept.length} 处同样不建议剪，这里没有逐条列；加 \`--max-findings all\` 列全。`);
  }
  out.push('', '### 优先复查片段建议（20–30 秒）', '');
  if (!win) {
    out.push('没有可复查的台词。');
  } else {
    // 上面的表已经是全部内容时，不再把它抄一遍
    if (win.basis === 'timecode' && whole) {
      out.push(`- **先听哪一段**：全片只有 ${fmtSeconds(input.endMs - input.startMs)} 秒（${fmtTime(input.startMs)} – ${fmtTime(input.endMs)}），不用另挑片段，按上面三档的顺序直接听完。`);
    } else if (win.basis === 'timecode') {
      out.push(`- **先听哪一段**：${fmtTime(win.startMs)} – ${fmtTime(win.endMs)}（${fmtSeconds(win.endMs - win.startMs)} 秒）。`);
    } else if (whole) {
      out.push('- **先听哪一段**：全文不长，不用另挑片段，按上面三档的顺序从头听一遍。没有时间码，实际时长以原声为准。');
    } else {
      out.push(`- **先听哪一段**：从${win.from}到${win.to}。没有时间码，这里按连续文字圈定，实际时长以原声为准。`);
    }
    if (!win.findings.length) {
      out.push('- 没有需要优先核对的疑点，抽听开头确认声音和字幕对得上即可。');
    } else if (!whole) {
      const idOf = (w) => all.find((f) => f.kind === w.kind && f.locator === w.locator)?.id ?? cell(w.locator);
      const byLabel = new Map();
      for (const w of win.findings) byLabel.set(w.label, [...(byLabel.get(w.label) ?? []), idOf(w)]);
      out.push(`- **这一段集中了**：${[...byLabel.entries()].map(([label, ids]) => `${label} ${ids.join('、')}`).join('；')}。`);
      if (windowSkipsFixes) out.push('- 这一段里没有第 ① 档的重说；要动刀的地方先看开头「最该先改」的几处。');
    }
  }
  // 发现分了页时，清单只列这一页展开的那些，免得上百条把报告撑爆
  const sureFix = (f) => f.tier === 1 && f.confidence === TAG_TEXT;
  const fixes = (truncated ? shown : all).filter(sureFix).map(fixSentence).filter(Boolean);
  const fixTotal = truncated ? all.filter(sureFix).map(fixSentence).filter(Boolean).length : fixes.length;
  if (fixes.length) {
    const scope =
      fixes.length < fixTotal
        ? `第 ① 档里看文字就能确定的一共 ${fixTotal} 处，这里先列本页展开的 ${fixes.length} 处；其余 ${fixTotal - fixes.length} 处没列出来，加 \`--max-findings all\` 一次列全。列出来的`
        : `只收了第 ① 档里看文字就能确定的 ${fixes.length} 处，`;
    out.push(
      '',
      '### 可直接交给剪辑助手的执行清单',
      '',
      `${scope}可以整段复制给剪辑助手。执行前先看 20–60 秒样片，确认没剪错再扩到全片；标着「需回听」的不在这里，听过再定。`,
      '',
      ...fixes.map((line, i) => `${i + 1}. ${line}`),
    );
    if (fixes.some((line) => line.includes(' / '))) out.push('', '（引号里的「 / 」表示换了一条字幕。）');
  }
  return `${out.join('\n')}\n`;
}

// ───────────────────────── 命令行 ─────────────────────────

const USAGE =
  '用法：node scripts/koubo-checkup.mjs <文件.srt|vtt|ass|lrc|txt|json|-> [--format markdown|json] [--json] [--pause-ms 800] [--max-units 12] [--tier 1|2|3] [--max-findings 60|all] [--offset 0]';
const HELP = `${USAGE}

  <文件> 或 -          字幕或文字稿；写 - 表示从标准输入读（直接贴文字时用）
  --json               输出给程序和大模型读的紧凑 JSON（同 --format json）；不加就是 Markdown 报告
  --pause-ms 800       两条字幕之间空出多少毫秒算停顿
  --max-units 12       单行字宽上限。默认 12 是按 9:16 竖屏定的；横屏可以调大：16:9 常用 18–20，按你的字号调整
  --tier 1|2|3         只看某一档
  --max-findings ${DEFAULT_MAX_FINDINGS}    最多列出多少条发现（默认 ${DEFAULT_MAX_FINDINGS}，写 all 全部列出）。超出的不会丢：会写明还有几条、是哪几类、在什么位置
  --offset 0           跳过前面多少条，配合 --max-findings 往后翻页
  -h, --help           显示这段说明

只读：不改你的文件，不联网，结果只打印在屏幕上。`;

const MIN_MAX_UNITS = 4;

function parseArgs(argv) {
  const args = { format: 'markdown', pauseMs: DEFAULTS.pauseMs, maxUnits: DEFAULTS.maxUnits, tier: null, maxFindings: DEFAULT_MAX_FINDINGS, offset: 0, file: null, help: false };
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
    else if (arg === '--max-units') {
      args.maxUnits = positive(arg, queue.shift(), false);
      if (args.maxUnits < MIN_MAX_UNITS) throw new Error(`--max-units 不能小于 ${MIN_MAX_UNITS}：一行连 ${MIN_MAX_UNITS} 个字都放不下就没法排字幕了（竖屏默认 12，横屏常用 18–20）`);
    }
    else if (arg === '--tier') {
      const raw = queue.shift();
      if (!['1', '2', '3'].includes(raw)) throw new Error('--tier 只能是 1、2 或 3');
      args.tier = Number(raw);
    } else if (arg === '--max-findings') {
      const raw = queue.shift();
      args.maxFindings = /^all$/i.test(raw ?? '') ? Infinity : positive(`${arg}（或写 all）`, raw, true);
    } else if (arg === '--offset') {
      const raw = queue.shift();
      if (!/^\d+$/.test(raw ?? '')) throw new Error('--offset 需要一个不小于 0 的整数');
      args.offset = Number(raw);
    } else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg !== '-' && arg.startsWith('-')) throw new Error(`不认识的参数：${arg}`);
    else if (args.file) throw new Error('一次只能体检一个文件');
    else args.file = arg;
  }
  return args;
}

// 文件头几个字节就能认出来的非文字文件：[偏移, 字节, 给用户看的说法]
const FILE_SIGNATURES = [
  [0, [0x50, 0x4b, 0x03, 0x04], ' Word、Excel 文档或压缩包'],
  [0, [0xd0, 0xcf, 0x11, 0xe0], '老版 Word 或 Excel 文档'],
  [0, [0x25, 0x50, 0x44, 0x46, 0x2d], ' PDF 文档'],
  [4, [0x66, 0x74, 0x79, 0x70], '视频或音频文件'], // mp4、mov、m4a
  [0, [0x1a, 0x45, 0xdf, 0xa3], '视频文件'], // mkv、webm
  [0, [0x52, 0x49, 0x46, 0x46], '音频或视频文件'], // wav、avi
  [0, [0x49, 0x44, 0x33], '音频文件'], // mp3
  [0, [0x4f, 0x67, 0x67, 0x53], '音频文件'],
  [0, [0x66, 0x4c, 0x61, 0x43], '音频文件'],
  [0, [0x89, 0x50, 0x4e, 0x47], '图片'],
  [0, [0xff, 0xd8, 0xff], '图片'],
  [0, [0x47, 0x49, 0x46, 0x38], '图片'],
];

function decode(buffer) {
  const known = FILE_SIGNATURES.find(([at, bytes]) => bytes.every((b, i) => buffer[at + i] === b));
  if (known) throw notTranscript(known[2]);
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer);
  // 没带文件头标记的 UTF-16：数字、换行这些字符有一个字节是 0，而且总在同一侧
  const zeros = [0, 0];
  buffer.forEach((b, i) => {
    if (b === 0) zeros[i % 2] += 1;
  });
  if (buffer.length % 2 === 0 && zeros[1] * 40 > buffer.length && zeros[0] === 0) return new TextDecoder('utf-16le').decode(buffer);
  if (buffer.length % 2 === 0 && zeros[0] * 40 > buffer.length && zeros[1] === 0) return new TextDecoder('utf-16be').decode(buffer);
  // 文字文件里几乎不会有控制字节；视频、图片这类文件里到处都是
  let control = 0;
  for (const b of buffer) if (b < 0x09 || b === 0x0b || b === 0x0c || (b > 0x0d && b < 0x20)) control += 1;
  if (control > 3 && control * 100 > buffer.length) throw notTranscript('视频、音频、图片或其他非文字文件');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    const text = new TextDecoder('gb18030').decode(buffer); // 老剪辑软件导出的中文字幕常见
    const broken = text.split('\ufffd').length - 1;
    if (broken * 100 > text.length) {
      throw new Error('文件的文字编码认不出来，读出来是乱码。请在原软件里另存为 UTF-8 编码的 SRT 或 TXT，或直接把文字稿贴过来');
    }
    return text;
  }
}

/** 读文件出的错翻成人话；其余报错本来就是中文说明，原样给出。 */
function explainError(error, file) {
  const what = {
    ENOENT: `找不到文件：${file}。请检查路径和文件名有没有写错；文字是直接贴过来的话，把文件名换成 - 从标准输入传入`,
    EISDIR: `给的是一个文件夹：${file}。请指定里面具体的字幕或文字稿文件，比如 .srt、.vtt、.txt`,
    EACCES: `没有权限读这个文件：${file}。请检查文件权限，或把内容复制出来，用 - 从标准输入传入`,
    EPERM: `没有权限读这个文件：${file}。请检查文件权限，或把内容复制出来，用 - 从标准输入传入`,
  }[error?.code];
  return what ?? error.message;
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
    process.stdout.write(`${HELP}\n`);
    return;
  }
  try {
    const text = decode(await readInput(args.file));
    const report = checkTranscript(text, {
      pauseMs: args.pauseMs,
      maxUnits: args.maxUnits,
      ...(/\.json$/i.test(args.file) ? { format: 'json' } : {}),
    });
    const page = { tier: args.tier, maxFindings: args.maxFindings, offset: args.offset };
    process.stdout.write(args.format === 'json' ? `${serializeReport(report, page)}\n` : renderMarkdown(report, page));
  } catch (error) {
    process.stderr.write(`体检失败：${explainError(error, args.file)}\n`);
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
