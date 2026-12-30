// Localized sales-script flowchart (issue #4236).
//
// The issue attached the flowchart only in Russian. Every language's SVG is
// generated from the single layout below, so the translated diagrams cannot
// drift from the original geometry: with the Russian strings, `buildSalesScriptSvg('ru')`
// reproduces the original attachment byte for byte (checked by
// tests/test-sales-script-diagrams.mjs). Run scripts/render-sales-script-diagrams.mjs
// to rewrite the SVG files and their 2400 × 2400 PNG renders.

import { crc32 } from 'node:zlib';

export const SALES_SCRIPT_LANGUAGES = ['en', 'zh', 'hi', 'ru'];
export const SALES_SCRIPT_ASSET_DIR = 'docs/assets/sales-script';
export const SALES_SCRIPT_ORIGINAL_SVG = 'docs/case-studies/issue-4236/evidence/sales-1200.svg';
export const SALES_SCRIPT_SIZE = 1200;
export const SALES_SCRIPT_PNG_SCALE = 2;

export const salesScriptAssetName = (language, extension) => `sales-script.${language}.${extension}`;

// Latin and Cyrillic keep the original DejaVu Sans stack. Chinese and Hindi start with
// fonts that cover their scripts so viewers do not fall back to an arbitrary font.
const FONT_FAMILIES = {
  en: 'DejaVu Sans, sans-serif',
  ru: 'DejaVu Sans, sans-serif',
  zh: 'Noto Sans SC, Noto Sans CJK SC, Source Han Sans SC, PingFang SC, Microsoft YaHei, WenQuanYi Zen Hei, sans-serif',
  hi: 'Noto Sans Devanagari, Nirmala UI, Mangal, Kohinoor Devanagari, DejaVu Sans, sans-serif',
};

// Each box lists its lines; one or two lines fit the 80 px boxes.
export const SALES_SCRIPT_TEXT = {
  ru: {
    kicker: 'СКРИПТ ПРОДАЖ  /  GITHUB',
    title: 'От знакомства до приглашения',
    subtitle: 'Сначала реальная задача и результат — затем доступ к чату.',
    stage1: 'ЗНАКОМСТВО',
    stage2: 'ДЕМОНСТРАЦИЯ И ПРИГЛАШЕНИЕ',
    yes: 'Да',
    no: 'Нет',
    hello: ['Привет → Привет'],
    friends: ['Будем дружить?'],
    role: ['Ты программист /', 'руководитель?'],
    github: ['Ты есть на GitHub?'],
    account: ['Создашь аккаунт', 'на GitHub?'],
    issue: ['У тебя есть issue', 'на GitHub?'],
    work: ['Выполняем задачу,', 'создаём Pull Request'],
    result: ['Устраивает результат', 'в этом Pull Request?'],
    selfService: ['Хочешь сам запускать', 'задачи в нашем чате?'],
    invite: ['Вот твоя пригласительная', 'ссылка на чат!'],
    otherNo: 'ЕСЛИ ОТВЕТ «НЕТ» НА ДРУГИХ ЭТАПАХ',
    fallbacks: [
      ['Будем дружить?', 'Завершить диалог'],
      ['Программист / руководитель?', 'Уточнить род деятельности'],
      ['Нет аккаунта / issue', 'Помочь создать'],
      ['Результат PR не устраивает', 'Исправить и показать снова'],
      ['Не хочет запускать задачи', 'Вернуться к вопросу позже'],
    ],
    alt: 'Схема скрипта продаж: от приветствия до личного приглашения в чат',
  },
  en: {
    kicker: 'SALES SCRIPT  /  GITHUB',
    title: 'From hello to invitation',
    subtitle: 'A real task and its result first — then chat access.',
    stage1: 'INTRODUCTION',
    stage2: 'DEMO AND INVITATION',
    yes: 'Yes',
    no: 'No',
    hello: ['Hi → Hi'],
    friends: ['Shall we keep in touch?'],
    role: ['Are you a developer /', 'team lead?'],
    github: ['Are you on GitHub?'],
    account: ['Will you create', 'a GitHub account?'],
    issue: ['Do you have an issue', 'on GitHub?'],
    work: ['We solve the task and', 'open a pull request'],
    result: ['Happy with the result', 'of this pull request?'],
    selfService: ['Want to run tasks', 'yourself in our chat?'],
    invite: ['Here is your chat', 'invitation link!'],
    otherNo: 'IF THE ANSWER IS “NO” AT OTHER STAGES',
    fallbacks: [
      ['Shall we keep in touch?', 'End the conversation'],
      ['Developer / team lead?', 'Ask what they do'],
      ['No account / issue', 'Help create one'],
      ['PR result not good enough', 'Fix it and show again'],
      ['Not ready to run tasks', 'Bring it up again later'],
    ],
    alt: 'Sales script flowchart: from a greeting to a private chat invitation',
  },
  zh: {
    kicker: '销售话术  /  GITHUB',
    title: '从初次交流到发出邀请',
    subtitle: '先用真实任务展示成果，再开放聊天权限。',
    stage1: '初次交流',
    stage2: '演示与邀请',
    yes: '是',
    no: '否',
    hello: ['你好 → 你好'],
    friends: ['愿意保持联系吗？'],
    role: ['你是开发者 /', '团队负责人吗？'],
    github: ['你在用 GitHub 吗？'],
    account: ['要注册一个', 'GitHub 账号吗？'],
    issue: ['你在 GitHub 上', '有 Issue 吗？'],
    work: ['我们完成任务，', '创建拉取请求'],
    result: ['这个拉取请求的结果', '让你满意吗？'],
    selfService: ['想在我们的聊天群里', '自己启动任务吗？'],
    invite: ['这是你的', '聊天群邀请链接！'],
    otherNo: '如果在其他阶段回答“否”',
    fallbacks: [
      ['愿意保持联系吗？', '结束对话'],
      ['开发者 / 团队负责人？', '了解对方的工作'],
      ['没有账号 / Issue', '帮对方创建'],
      ['对拉取请求的结果不满意', '修改后再次展示'],
      ['暂时不想自己启动任务', '以后再提'],
    ],
    alt: '销售话术流程图：从打招呼到私下发送聊天群邀请',
  },
  hi: {
    kicker: 'बिक्री स्क्रिप्ट  /  GITHUB',
    title: 'परिचय से निमंत्रण तक',
    subtitle: 'पहले असली काम और उसका नतीजा — फिर चैट की पहुँच।',
    stage1: 'परिचय',
    stage2: 'डेमो और निमंत्रण',
    yes: 'हाँ',
    no: 'नहीं',
    hello: ['नमस्ते → नमस्ते'],
    friends: ['क्या संपर्क में रहेंगे?'],
    role: ['क्या आप डेवलपर /', 'टीम लीडर हैं?'],
    github: ['क्या आप GitHub पर हैं?'],
    account: ['क्या आप GitHub पर', 'खाता बनाएँगे?'],
    issue: ['क्या आपके पास GitHub', 'पर कोई इश्यू है?'],
    work: ['हम काम पूरा करके', 'पुल रिक्वेस्ट बनाते हैं'],
    result: ['क्या इस पुल रिक्वेस्ट का', 'नतीजा ठीक है?'],
    selfService: ['क्या आप हमारी चैट में', 'खुद काम शुरू करेंगे?'],
    invite: ['यह रहा आपका', 'चैट निमंत्रण लिंक!'],
    otherNo: 'अगर दूसरे चरणों पर जवाब “नहीं” हो',
    fallbacks: [
      ['क्या संपर्क में रहेंगे?', 'बातचीत समाप्त करें'],
      ['डेवलपर / टीम लीडर?', 'उनका काम पूछें'],
      ['खाता / इश्यू नहीं है', 'बनाने में मदद करें'],
      ['PR का नतीजा ठीक नहीं', 'सुधारकर फिर दिखाएँ'],
      ['अभी खुद काम नहीं चलाना', 'बाद में फिर पूछें'],
    ],
    alt: 'बिक्री स्क्रिप्ट का आरेख: अभिवादन से निजी चैट निमंत्रण तक',
  },
};

const COLORS = {
  background: '#F5F7FA',
  green: '#168063',
  amber: '#B56B27',
  muted: '#526B83',
  ink: '#172B3B',
  border: '#CAD5DF',
};

const BOX_STYLES = {
  plain: { fill: '#FFFFFF', stroke: COLORS.border, ink: COLORS.ink, size: 24 },
  amber: { fill: '#FFF5E8', stroke: '#E8B77D', ink: '#854811', size: 24 },
  work: { fill: '#E9F0FC', stroke: '#AFC4E4', ink: '#284B76', size: 24 },
  invite: { fill: '#12664F', stroke: '#12664F', ink: '#FFFFFF', size: 25 },
};

const LEFT = { x: 56, width: 390 };
const RIGHT = { x: 650, width: 494 };
const BOX_HEIGHT = 80;

// Every box with its key in SALES_SCRIPT_TEXT, column and top edge.
export const SALES_SCRIPT_BOXES = [
  { key: 'hello', column: LEFT, y: 240, style: 'plain' },
  { key: 'friends', column: LEFT, y: 364, style: 'plain' },
  { key: 'role', column: LEFT, y: 488, style: 'plain' },
  { key: 'github', column: LEFT, y: 612, style: 'plain' },
  { key: 'account', column: LEFT, y: 756, style: 'amber' },
  { key: 'issue', column: RIGHT, y: 240, style: 'plain' },
  { key: 'work', column: RIGHT, y: 364, style: 'work' },
  { key: 'result', column: RIGHT, y: 488, style: 'plain' },
  { key: 'selfService', column: RIGHT, y: 612, style: 'plain' },
  { key: 'invite', column: RIGHT, y: 756, style: 'invite' },
];

// Footer columns: [x, right edge available for text].
export const SALES_SCRIPT_FALLBACK_SLOTS = [
  { x: 82, y: 972, maxX: 430 },
  { x: 82, y: 1046, maxX: 430 },
  { x: 450, y: 972, maxX: 806 },
  { x: 450, y: 1046, maxX: 806 },
  { x: 826, y: 972, maxX: 1118 },
];

export function escapeXml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function textElement(font, { x, y, size, weight, fill, anchor = 'start', value, role }) {
  // data-fit marks text the render script measures against its container.
  const fit = role ? ` data-fit="${role}"` : '';
  return `<text x="${x}" y="${y}" font-family="${font}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}"${fit}>${escapeXml(value)}</text>`;
}

function marker(id, fill) {
  return `<defs><marker id="${id}" markerWidth="10" markerHeight="10" refX="8" refY="5" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0 L9 5 L0 10Z" fill="${fill}"/></marker></defs>`;
}

function arrow(d, stroke, markerId) {
  return `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="2.5" stroke-linejoin="round" marker-end="url(#${markerId})"/>`;
}

function box(font, text, { key, column, y, style }, withFit) {
  const lines = text[key];
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > 2) {
    throw new Error(`Sales script box "${key}" needs one or two lines`);
  }
  const s = BOX_STYLES[style];
  const center = (column.x + column.width / 2).toFixed(1);
  const offsets = lines.length === 1 ? [48] : [32.5, 63.5];
  const out = [`<rect x="${column.x}" y="${y}" width="${column.width}" height="${BOX_HEIGHT}" rx="20" fill="${s.fill}" stroke="${s.stroke}" stroke-width="2"/>`];
  lines.forEach((value, index) => {
    out.push(textElement(font, { x: center, y: (y + offsets[index]).toFixed(1), size: s.size, weight: 700, fill: s.ink, anchor: 'middle', value, role: withFit ? `box:${column.x}:${y}:${column.width}` : null }));
  });
  return out;
}

/**
 * Builds the flowchart SVG for one language.
 * @param {string} language one of SALES_SCRIPT_LANGUAGES
 * @param {{ fitMarkers?: boolean }} [options] fitMarkers adds data-fit attributes for the overflow check
 */
export function buildSalesScriptSvg(language, { fitMarkers = false } = {}) {
  const text = SALES_SCRIPT_TEXT[language];
  if (!text) throw new Error(`Unsupported sales script language: ${language}`);
  const font = FONT_FAMILIES[language];
  const t = options => textElement(font, options);
  const fit = role => (fitMarkers ? role : null);
  const boxes = Object.fromEntries(SALES_SCRIPT_BOXES.map(b => [b.key, b]));
  const draw = key => box(font, text, boxes[key], fitMarkers);
  const yes = (x, y) => t({ x, y, size: 19, weight: 700, fill: COLORS.green, anchor: 'middle', value: text.yes, role: fit('label') });
  const fullWidth = 'line:56:1144';

  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SALES_SCRIPT_SIZE}" height="${SALES_SCRIPT_SIZE}" viewBox="0 0 ${SALES_SCRIPT_SIZE} ${SALES_SCRIPT_SIZE}">`,
    `<rect width="${SALES_SCRIPT_SIZE}" height="${SALES_SCRIPT_SIZE}" fill="${COLORS.background}"/>`,
    marker('g', COLORS.green),
    marker('a', COLORS.amber),
    marker('b', COLORS.muted),
    t({ x: 56, y: 58, size: 19, weight: 700, fill: COLORS.green, value: text.kicker, role: fit(fullWidth) }),
    t({ x: 56, y: 116, size: 49, weight: 700, fill: COLORS.ink, value: text.title, role: fit(fullWidth) }),
    t({ x: 56, y: 155, size: 23, weight: 400, fill: COLORS.muted, value: text.subtitle, role: fit(fullWidth) }),
    t({ x: 56, y: 211, size: 20, weight: 700, fill: COLORS.green, value: '01' }),
    t({ x: 99, y: 211, size: 17, weight: 700, fill: COLORS.muted, value: text.stage1, role: fit('line:99:630') }),
    t({ x: 650, y: 211, size: 20, weight: 700, fill: COLORS.green, value: '02' }),
    t({ x: 693, y: 211, size: 17, weight: 700, fill: COLORS.muted, value: text.stage2, role: fit('line:693:1144') }),
    ...draw('hello'),
    ...draw('friends'),
    ...draw('role'),
    ...draw('github'),
    arrow('M251 320 V364', COLORS.green, 'g'),
    arrow('M251 444 V488', COLORS.green, 'g'),
    arrow('M251 568 V612', COLORS.green, 'g'),
    yes(280, 474),
    yes(280, 598),
    ...draw('account'),
    arrow('M251 692 V756', COLORS.amber, 'a'),
    t({ x: 281, y: 730, size: 19, weight: 700, fill: '#A65C20', anchor: 'middle', value: text.no, role: fit('label') }),
    arrow('M56 796 H30 V652 H56', COLORS.green, 'g'),
    yes(77, 725),
    ...draw('issue'),
    ...draw('work'),
    ...draw('result'),
    ...draw('selfService'),
    ...draw('invite'),
    arrow('M897 320 V364', COLORS.green, 'g'),
    arrow('M897 444 V488', COLORS.green, 'g'),
    arrow('M897 568 V612', COLORS.green, 'g'),
    arrow('M897 692 V756', COLORS.green, 'g'),
    yes(926, 350),
    yes(926, 598),
    yes(926, 730),
    arrow('M446 652 H548 V280 H650', COLORS.green, 'g'),
    yes(487, 640),
    '<rect x="56" y="892" width="1088" height="248" rx="20" fill="#FFFFFF" stroke="#CAD5DF" stroke-width="2"/>',
    t({ x: 82, y: 932, size: 19, weight: 700, fill: COLORS.muted, value: text.otherNo, role: fit('line:82:1118') }),
  ];

  if (text.fallbacks.length !== SALES_SCRIPT_FALLBACK_SLOTS.length) {
    throw new Error(`Sales script "${language}" needs ${SALES_SCRIPT_FALLBACK_SLOTS.length} fallback entries`);
  }
  text.fallbacks.forEach(([title, action], index) => {
    const slot = SALES_SCRIPT_FALLBACK_SLOTS[index];
    const role = fit(`line:${slot.x}:${slot.maxX}`);
    out.push(t({ x: slot.x, y: slot.y, size: 17, weight: 700, fill: '#854811', value: title, role }));
    out.push(t({ x: slot.x, y: slot.y + 29, size: 17, weight: 400, fill: COLORS.muted, value: action, role }));
  });

  out.push('</svg>');
  return out.join('\n');
}

// Reads width and height from a PNG IHDR chunk.
export function readPngSize(buffer) {
  const signature = '89504e470d0a1a0a';
  if (buffer.length < 24 || buffer.subarray(0, 8).toString('hex') !== signature || buffer.subarray(12, 16).toString('latin1') !== 'IHDR') {
    throw new Error('Not a PNG file');
  }
  // IHDR survives many interrupted writes. Require intact chunks through
  // the final IEND before making a new screenshot part of the manifest.
  let hasData = false;
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const size = buffer.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > buffer.length || (offset === 8 && size !== 13) || crc32(buffer.subarray(offset + 4, end)) !== buffer.readUInt32BE(end)) break;
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (type === 'IDAT' && size) hasData = true;
    if (type === 'IEND') {
      if (!hasData || size || end + 4 !== buffer.length) break;
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    offset = end + 4;
  }
  throw new Error('Incomplete or corrupt PNG');
}
