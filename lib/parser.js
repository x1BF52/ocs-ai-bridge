'use strict';

const LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const normText = (x) => String(x).replace(/[\s。．.，,；;：:、"'“”‘’()（）【】\[\]]/g, '').toLowerCase();

function stripOptionPrefixes(arr) {
  if (!arr.length) return [];
  // 逗号形式（A, xxx）容易和代码/数学选项（a, b, c）冲突，仅在至少两项以大写字母顺序开头时才剥离
  const hasCommaLabels =
    arr.length >= 2 &&
    /^[A-H]\s*[,，]\s*/.test(arr[0]) &&
    /^[A-H]\s*[,，]\s*/.test(arr[1]) &&
    arr[0][0] !== arr[1][0];
  const re = hasCommaLabels ? /^[A-Za-z][.、,，:：)）\]]\s*/ : /^[A-Za-z][.、:：)）\]]\s*/;
  return arr.map((x) => x.replace(re, '').trim()).filter(Boolean);
}

function parseOptions(v) {
  if (v === undefined || v === null) return [];
  let arr = [];
  if (Array.isArray(v)) {
    arr = v.map((x) => String(x).trim()).filter(Boolean);
  } else {
    const s = String(v).trim();
    if (!s || s === '[]' || s === 'undefined' || s === 'null') return [];
    if (s.startsWith('[')) {
      try {
        const j = JSON.parse(s);
        if (Array.isArray(j)) arr = j.map((x) => String(x).trim()).filter(Boolean);
      } catch (_) {}
    }
    if (!arr.length) {
      arr = s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      if (arr.length < 2) {
        arr = s.split(/\s{2,}|[|｜]/).map((x) => x.trim()).filter(Boolean);
      }
      if (arr.length < 2) {
        const marks = s.match(/(^|[\s,，;；])([A-H])[.、,，:：)）]/g);
        if (marks && marks.length > 1) {
          arr = s
            .split(/(?=(?:^|[\s,，;；])[A-H][.、,，:：)）])/)
            .map((x) => x.replace(/^[\s,，;；]+/, '').trim())
            .filter(Boolean);
        }
      }
    }
  }
  return stripOptionPrefixes(arr);
}

// OCS 5.1+ 图片题：images 是 data:image/...;base64 数组（最多 6 张，单张 ≤3MB）
function normalizeImage(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (/^data:image\//i.test(s) || /^https?:\/\//i.test(s)) return s;
  // 裸 base64：补上 data URL 头
  if (s.length > 100 && /^[A-Za-z0-9+/=\s]+$/.test(s)) {
    return 'data:image/png;base64,' + s.replace(/\s/g, '');
  }
  return '';
}

function parseImages(v) {
  let arr = [];
  if (Array.isArray(v)) arr = v;
  else if (typeof v === 'string' && v.trim()) {
    const s = v.trim();
    if (s.startsWith('[')) {
      try {
        const j = JSON.parse(s);
        if (Array.isArray(j)) arr = j;
      } catch (_) {}
    }
    if (!arr.length) arr = [s];
  }
  return arr.map(normalizeImage).filter(Boolean).slice(0, 6);
}

function normType(t, options) {
  const s = String(t || '').toLowerCase();
  if (/multi|多选/.test(s)) return 'multiple';
  if (/judge|judgement|judgment|truefalse|\btf\b|判断/.test(s)) return 'judgement';
  if (/complet|fill|blank|填空|简答/.test(s)) return 'completion';
  if (/single|单选|choice/.test(s)) return 'single';
  return options && options.length ? 'single' : 'completion';
}

// 去掉推理模型的思考过程（含未闭合的截断 <think>）
function stripThink(text) {
  return String(text || '')
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/^[\s\S]*<\/think(?:ing)?>/i, '')
    .replace(/<think(?:ing)?>[\s\S]*$/i, '')
    .trim();
}

function tryParseObj(s) {
  try {
    const j = JSON.parse(s);
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch (_) {
    return null;
  }
}

function extractJson(text) {
  if (!text) return null;
  const t = stripThink(text);
  if (!t) return null;

  // 1) 优先从最后一个代码块中解析（避免解释文字里的示例块）
  const fences = [...t.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fences.length - 1; i >= 0; i--) {
    const j = tryParseObj(fences[i][1].trim());
    if (j) return j;
  }

  // 2) 整段文本就是 JSON
  let j = tryParseObj(t);
  if (j) return j;

  // 3) 从后往前找含 answer 的扁平对象，避免推理文字里的花括号干扰
  const flat = t.match(/\{[^{}]*\}/g) || [];
  for (let i = flat.length - 1; i >= 0; i--) {
    j = tryParseObj(flat[i]);
    if (j && ('answer' in j || 'answers' in j || 'result' in j)) return j;
  }

  // 4) 兜底：最外层花括号
  const s = t.indexOf('{');
  const e = t.lastIndexOf('}');
  if (s > -1 && e > s) return tryParseObj(t.slice(s, e + 1));
  return null;
}

// 从模型原始回复中取出答案字段；拿不到合法 JSON 时尽量兜底
function pickAnswer(rawText) {
  const obj = extractJson(rawText);
  if (obj) {
    const a = obj.answer ?? obj.answers ?? obj.result;
    if (a !== undefined && a !== null && a !== '') return a;
  }
  const t = stripThink(rawText);
  if (!t) return null;

  // 截断或轻微畸形的 JSON 数组：{"answer": ["A", "C"]
  const arrMatch = t.match(/["']?(?:answer|answers|result)["']?\s*[:：]\s*(\[[^\]]*\])/i);
  if (arrMatch) {
    try {
      const arr = JSON.parse(arrMatch[1]);
      if (Array.isArray(arr) && arr.length) return arr;
    } catch (_) {}
  }

  // 截断或轻微畸形的 JSON 字符串：{"answer": "A"
  const strMatch = t.match(/["']?(?:answer|answers|result)["']?\s*[:：]\s*["“]([^"”\n}]+)["”]?/i);
  if (strMatch && strMatch[1].trim()) return strMatch[1].trim();

  const bareMatch = t.match(/["']?(?:answer|answers|result)["']?\s*[:：]\s*([^"'“”\[\]{}\n,]+)/i);
  if (bareMatch && bareMatch[1].trim()) return bareMatch[1].trim();

  // 很短的纯文本回复（例如直接回了 "A" 或 "正确"）也接受
  if (t.length <= 120 && !/[{}]/.test(t)) return t;
  return null;
}

function lettersToAnswer(letters, type, n) {
  const limit = n || 8;
  const uniq = [...new Set(letters)].filter((c) => {
    const idx = LABELS.indexOf(c);
    return idx > -1 && idx < limit;
  });
  if (!uniq.length) return null;
  if (type === 'single') return uniq[0];
  return uniq.sort().join('#');
}

function matchExactOptions(s, type, options) {
  const n = options.length;
  if (!n) return null;
  const normOpts = options.map(normText);
  const parts = type === 'multiple' ? s.split(/[#\n;；|]/).map((p) => p.trim()).filter(Boolean) : [s];
  if (!parts.length) return null;
  const hits = [];
  for (const p of parts) {
    const stripped = p.replace(/^[A-Za-z][.、:：)）\]]\s*/, '').trim();
    const i = normOpts.indexOf(normText(p));
    const j = i > -1 ? i : normOpts.indexOf(normText(stripped));
    if (j > -1) hits.push(LABELS[j]);
  }
  if (hits.length === parts.length) return lettersToAnswer(hits, type, n);
  return null;
}

function normalizeChoice(raw, type, options) {
  const n = options.length;
  const s = String(raw)
    .trim()
    .replace(/^(?:正确)?(?:答案|答|answer|choice)\s*(?:是|为)?\s*[:：]?\s*/i, '');
  const up = s.toUpperCase();

  // 1) 单个选项字母：A / a.
  if (/^[A-Z][.。]?$/.test(up)) {
    const r = lettersToAnswer([up[0]], type, n);
    if (r) return r;
  }

  // 2) 多选带分隔符的纯字母：A#C / A,C / A、C / A C / A和C
  if (type === 'multiple' && /^[A-Z](?:\s*[#,，、;；/|和与及\s]\s*[A-Z])+[.。]?$/.test(up)) {
    const r = lettersToAnswer(up.match(/[A-Z]/g), type, n);
    if (r) return r;
  }

  // 3) 与选项原文完全一致（放在无分隔多字母之前，避免把选项 "DC" / "BAD" 拆成字母）
  const exact = matchExactOptions(s, type, options);
  if (exact) return exact;

  // 4) 多选连写纯字母：AC / ABD（要求无重复字母，排除 ADD 等英文词）
  if (type === 'multiple' && /^[A-Z]{2,8}[.。]?$/.test(up)) {
    const chars = up.replace(/[.。]$/, '').split('');
    if (new Set(chars).size === chars.length) {
      const r = lettersToAnswer(chars, type, n);
      if (r && r.split('#').length === chars.length) return r;
    }
  }

  // 5) 回复里包含某个选项原文（优先于零散字母提取，避免选项内的英文单词 "a" 或 "A类" 误判）
  if (n) {
    const ns = normText(s);
    const hits = [];
    options.forEach((o, i) => {
      const no = normText(o);
      if (no && no.length >= 2 && ns.includes(no)) hits.push({ i, len: no.length });
    });
    if (hits.length) {
      if (type === 'single') return LABELS[hits.sort((a, b) => b.len - a.len)[0].i];
      return lettersToAnswer(hits.map((h) => LABELS[h.i]), type, n);
    }
  }

  // 6) 独立出现的大写选项字母，如 "选 A 和 C"、"A. xxx"（保留原大小写，不误伤英文冠词 "a" 和单词 "TCP"）
  const iso = s.match(/(?<![A-Za-z])[A-Z](?![A-Za-z])/g);
  if (iso) {
    const r = lettersToAnswer(iso, type, n);
    if (r) return r;
  }

  // 7) 用数字表示选项：1 / 第2项
  const num = s.match(/(?:^|[^\d])([1-9])(?:[^\d]|$)/);
  if (num && (!n || Number(num[1]) <= n)) return LABELS[Number(num[1]) - 1];

  return String(raw).trim();
}

function normalizeJudgement(raw, options) {
  let s = String(raw)
    .trim()
    .replace(/^(?:正确)?(?:答案|答|answer)\s*(?:是|为)?\s*[:：]?\s*/i, '')
    .replace(/[。.!！]$/, '');
  // 回的是选项字母且有选项：先按实际选项顺序换成原文
  if (/^[A-Za-z]$/.test(s) && options && options.length) {
    const i = LABELS.indexOf(s.toUpperCase());
    if (i > -1 && i < options.length) s = options[i];
  }
  if (/^(对|正确|是|√|✓|✔|true|t|yes|y|a|right|correct)$/i.test(s)) return '正确';
  if (/^(错|错误|否|×|✗|✘|x|false|f|no|n|b|wrong|incorrect)$/i.test(s)) return '错误';
  if (/错误|不对|不正确|不成立|false/i.test(s)) return '错误';
  if (/正确|对的|成立|true/i.test(s)) return '正确';
  return s;
}

function stripOuterQuotes(s) {
  const pairs = [
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['‘', '’'],
  ];
  let out = s;
  for (const [l, r] of pairs) {
    if (out.length >= 2 && out.startsWith(l) && out.endsWith(r)) {
      out = out.slice(1, -1).trim();
    }
  }
  return out;
}

function normalizeAnswer(raw, type, options = []) {
  if (Array.isArray(raw)) {
    if (type === 'single' || type === 'multiple') {
      const parts = raw.map((x) => normalizeChoice(x, 'single', options));
      if (type === 'single') return parts[0] || '';
      if (parts.every((p) => /^[A-Z]$/.test(p))) return [...new Set(parts)].sort().join('#');
      return parts.join('#');
    }
    if (type === 'judgement') return normalizeJudgement(raw[0] ?? '', options);
    return raw.map((x) => String(x).trim()).filter(Boolean).join('#');
  }
  if (type === 'judgement') return normalizeJudgement(raw, options);
  if (type === 'single' || type === 'multiple') return normalizeChoice(raw, type, options);

  let s = String(raw).trim();
  const m = s.match(/^(?:正确)?(?:答案|答)\s*[:：]\s*(.+)$/s);
  if (m) s = m[1].trim();
  return stripOuterQuotes(s);
}

module.exports = {
  LABELS,
  parseOptions,
  parseImages,
  normType,
  stripThink,
  extractJson,
  pickAnswer,
  normalizeAnswer,
};
