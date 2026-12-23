/**
 * R50: book volumes (series order).
 *
 * The admin can upload the volumes of a book in any order (6, 1, 3, 2 ...). The Store always shows
 * one series in reading order 1, 2, 3 ... The volume number comes from, in this order:
 *   1. what the admin typed (Series + Volume in the upload form),
 *   2. the book file itself: EPUB `belongs-to-collection` + `group-position`, calibre:series_index,
 *      FB2 <sequence number="">,
 *   3. the title or the file name: "Vol. 3", "Volume III", "Book 3", "Part 3", "#3", "3 of 6",
 *      "جلد 3", "حصہ دوم", "الجزء ٣", "第3巻", "v03" ...,
 *   4. a bare number at the end ("Naruto 03") — only when another book with the same name exists,
 *      so titles like "Fahrenheit 451" or "Catch-22" are never treated as volumes.
 */

export interface VolumeInfo {
  series: string;
  no: number;
}

export type VolumeSource = 'admin' | 'file' | 'title' | 'filename';

const WORD_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20,
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
};

// Urdu / Persian / Arabic ordinal words
const URDU_NUMBERS: Record<string, number> = {
  'اول': 1, 'اوّل': 1, 'دوم': 2, 'سوم': 3, 'چہارم': 4, 'چهارم': 4, 'پنجم': 5, 'ششم': 6, 'ہفتم': 7, 'هفتم': 7,
  'ہشتم': 8, 'هشتم': 8, 'نہم': 9, 'نهم': 9, 'دہم': 10, 'دهم': 10,
  'الأول': 1, 'الاول': 1, 'الثاني': 2, 'الثالث': 3, 'الرابع': 4, 'الخامس': 5, 'السادس': 6, 'السابع': 7,
  'الثامن': 8, 'التاسع': 9, 'العاشر': 10,
  'ایک': 1, 'دو': 2, 'تین': 3, 'چار': 4, 'پانچ': 5, 'چھ': 6, 'سات': 7, 'آٹھ': 8, 'نو': 9, 'دس': 10,
};

const CJK_DIGITS: Record<string, number> = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };

/** Arabic-Indic / Persian / full-width digits → ASCII */
function asciiDigits(s: string): string {
  return s
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\uFF10-\uFF19]/g, (d) => String(d.charCodeAt(0) - 0xff10));
}

function romanToInt(s: string): number {
  const r = s.toUpperCase();
  if (!/^M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/.test(r) || !r) return NaN;
  const v: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let n = 0;
  for (let i = 0; i < r.length; i++) {
    const cur = v[r[i]];
    const next = v[r[i + 1]] || 0;
    n += cur < next ? -cur : cur;
  }
  return n;
}

function cjkToInt(s: string): number {
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  const m = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/.exec(s);
  if (m) return (m[1] ? CJK_DIGITS[m[1]] : 1) * 10 + (m[2] ? CJK_DIGITS[m[2]] : 0);
  return s.length === 1 && CJK_DIGITS[s] ? CJK_DIGITS[s] : NaN;
}

function parseNumberToken(tok: string): number {
  const t = asciiDigits(tok.trim()).replace(/^0+(?=\d)/, '');
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  const w = WORD_NUMBERS[t.toLowerCase()];
  if (w) return w;
  if (URDU_NUMBERS[tok.trim()]) return URDU_NUMBERS[tok.trim()];
  return romanToInt(t);
}

/** Clean the series name that is left after the volume part was cut out of a title. */
function cleanSeries(s: string): string {
  let t = s.replace(/\(\s*\)|\[\s*\]|\{\s*\}/g, ' ');
  // a bracket left alone after the volume part was cut out ("Dune (3 of 6)" → "Dune )")
  for (const [o, c] of [['(', ')'], ['[', ']'], ['{', '}']]) {
    if (t.split(o).length !== t.split(c).length) t = t.split(o).join(' ').split(c).join(' ');
  }
  return t
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:,.|_#/]+|[\s\-–—:,.|_#/(\[]+$/g, '')
    .trim();
}

const NUM = String.raw`(\d{1,4}(?:\.\d)?|[\u0660-\u0669\u06F0-\u06F9]{1,4}|[ivxlcdm]{1,7}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)`;
const KEYWORDS = String.raw`(?:volume|vol|vols|book|bk|part|pt|tome|tomo|band|bd|livre|libro|jild|juz|episode|ep|issue|no|number|nr|#)`;

const PATTERNS: Array<{ re: RegExp; group: number }> = [
  // "Vol. 3", "Volume III", "Book 3", "Part-2", "#4", "v03", "Tome 2"
  { re: new RegExp(String.raw`(?:^|[\s(\[{_\-–—:,.])${KEYWORDS}\.?\s*[-:#.]?\s*${NUM}(?=$|[\s)\]}_\-–—:,.!?])`, 'i'), group: 1 },
  // "v03", "v3" (digits only after a bare v)
  { re: /(?:^|[\s(\[{_\-–—:,.])v\.?\s*(\d{1,4})(?=$|[\s)\]}_\-–—:,.!?])/i, group: 1 },
  // "3 of 6", "(3/6)"
  { re: /(?:^|[\s(\[{_\-–—:,])(\d{1,3})\s*(?:of|\/)\s*\d{1,3}(?=$|[\s)\]}_\-–—:,.])/i, group: 1 },
  // Urdu / Persian: "جلد 3", "جلد سوم", "حصہ دوم", "حصّہ 2", "جز ۳", "پارہ 3", "شمارہ 4", "دفتر 2"
  {
    re: /(?:جلد|حصہ|حصّہ|حصه|جز|جزو|پارہ|پاره|شمارہ|شماره|دفتر|کتاب)\s*[:\-–]?\s*([\u0660-\u0669\u06F0-\u06F9\d]{1,4}|[\u0600-\u06FF]{2,8})/,
    group: 1,
  },
  // Arabic: "المجلد 3", "الجزء الثالث", "ج ٣"
  { re: /(?:المجلد|مجلد|الجزء|جزء|ج)\s*[:\-–]?\s*([\u0660-\u0669\u06F0-\u06F9\d]{1,4}|ال[\u0600-\u06FF]{3,8})/, group: 1 },
  // Japanese / Chinese: "第3巻", "3巻", "第三卷", "第3部"
  { re: /第?\s*([\d\uFF10-\uFF19]{1,4}|[一二三四五六七八九十]{1,3})\s*[巻卷部冊册集]/, group: 1 },
];

/**
 * Finds a volume number written in a title or file name. Returns the number and the title without
 * the volume part (the series name), or null.
 */
export function detectVolumeInText(raw: string): VolumeInfo | null {
  if (!raw) return null;
  const text = raw.replace(/\.(epub|pdf|mobi|azw3?|prc|fb2|fbz|cbz|txt|zip)$/i, '').replace(/[_]+/g, ' ').trim();
  for (const { re, group } of PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const tok = m[group];
    let n = /[一二三四五六七八九十]/.test(tok) || /[\uFF10-\uFF19]/.test(tok) ? cjkToInt(asciiDigits(tok)) : parseNumberToken(tok);
    if (!Number.isFinite(n) || n <= 0 || n > 9999) continue;
    const series = cleanSeries(text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length));
    return { series: series || cleanSeries(text.slice(0, m.index)) || text, no: Math.round(n * 10) / 10 };
  }
  return null;
}

/** "Naruto 03" → { series: "Naruto", no: 3 } — only used when another book shares that name. */
function trailingNumber(raw: string): VolumeInfo | null {
  const text = raw.replace(/\.(epub|pdf|mobi|azw3?|prc|fb2|fbz|cbz|txt|zip)$/i, '').replace(/[_]+/g, ' ').trim();
  const m = /^(.*?\D)[\s\-–—#:.]*\(?(\d{1,3})\)?$/.exec(asciiDigits(text));
  if (!m) return null;
  const series = cleanSeries(m[1]);
  const n = Number(m[2]);
  if (!series || series.length < 2 || !n) return null;
  return { series, no: n };
}

export function seriesKey(name: string): string {
  return (name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^(the|a|an)\s+/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export interface Orderable {
  id?: string;
  /** device library books have no id: their key / hash is used */
  key?: string;
  hash?: string;
  title: string;
  series?: string;
  seriesNo?: number | null;
  fileName?: string;
}

/**
 * The series name and volume number of every book of a list, using what the admin typed first and
 * the title / file name otherwise. Bare trailing numbers count only when 2+ books share the name.
 */
export function volumeMap<T extends Orderable>(list: T[]): Map<string, VolumeInfo> {
  const out = new Map<string, VolumeInfo>();
  const pending: Array<{ b: T; t: VolumeInfo }> = [];
  for (const b of list) {
    const typedSeries = (b.series || '').trim();
    const typedNo = typeof b.seriesNo === 'number' && b.seriesNo > 0 ? b.seriesNo : null;
    const found = detectVolumeInText(b.title) || (b.fileName ? detectVolumeInText(b.fileName) : null);
    if (typedSeries || typedNo != null) {
      const no = typedNo ?? found?.no ?? null;
      const series = typedSeries || found?.series || b.title;
      if (no != null) out.set(oid(b), { series, no });
      else if (typedSeries) out.set(oid(b), { series, no: Number.POSITIVE_INFINITY });
      continue;
    }
    if (found) {
      out.set(oid(b), found);
      continue;
    }
    const t = trailingNumber(b.title) || (b.fileName ? trailingNumber(b.fileName) : null);
    if (t) pending.push({ b, t });
  }
  if (pending.length) {
    const count = new Map<string, number>();
    const known = new Set(Array.from(out.values()).map((v) => seriesKey(v.series)));
    for (const { t } of pending) count.set(seriesKey(t.series), (count.get(seriesKey(t.series)) || 0) + 1);
    for (const { b, t } of pending) {
      const k = seriesKey(t.series);
      if ((count.get(k) || 0) >= 2 || known.has(k)) out.set(oid(b), t);
    }
  }
  return out;
}

function oid(b: Orderable): string {
  return b.id || b.key || b.hash || b.title;
}

const collator = typeof Intl !== 'undefined' ? new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }) : null;
export function naturalCompare(a: string, b: string): number {
  return collator ? collator.compare(a, b) : a.localeCompare(b);
}

/**
 * Keeps the list's own order (newest first, a category's order ...) but puts the volumes of one
 * series together, in reading order 1, 2, 3 ..., at the place of the series' first book in the list.
 */
export function orderVolumes<T extends Orderable>(list: T[], map: Map<string, VolumeInfo> = volumeMap(list)): T[] {
  const groups = new Map<string, T[]>();
  for (const b of list) {
    const v = map.get(oid(b));
    if (!v) continue;
    const k = seriesKey(v.series);
    if (!k) continue;
    const g = groups.get(k);
    if (g) g.push(b);
    else groups.set(k, [b]);
  }
  const done = new Set<string>();
  const out: T[] = [];
  for (const b of list) {
    const v = map.get(oid(b));
    const k = v ? seriesKey(v.series) : '';
    const g = k ? groups.get(k) : undefined;
    if (!g || g.length < 2) {
      out.push(b);
      continue;
    }
    if (done.has(k)) continue;
    done.add(k);
    out.push(
      ...g.slice().sort((x, y) => {
        const nx = map.get(oid(x))!.no;
        const ny = map.get(oid(y))!.no;
        if (nx !== ny) return nx < ny ? -1 : 1;
        return naturalCompare(x.title, y.title);
      })
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// Series information stored inside the book file
// ---------------------------------------------------------------------------
function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&')
    .trim();
}

function attr(tag: string, name: string): string {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return m ? decodeXml(m[2] ?? m[3] ?? '') : '';
}

/** Series name + number written in the OPF of an EPUB (EPUB 3 collection or calibre meta). */
export function seriesFromOpf(opf: string): VolumeInfo | null {
  // EPUB 3: <meta property="belongs-to-collection" id="c1">Name</meta> + <meta refines="#c1" property="group-position">3</meta>
  const colls = Array.from(opf.matchAll(/<meta\b([^>]*\bproperty\s*=\s*["']belongs-to-collection["'][^>]*)>([^<]*)<\/meta>/gi));
  for (const c of colls) {
    const id = attr(c[1], 'id');
    const name = decodeXml(c[2]);
    if (!id || !name) continue;
    const refines = Array.from(opf.matchAll(/<meta\b([^>]*)>([^<]*)<\/meta>/gi)).filter((m) => attr(m[1], 'refines') === `#${id}`);
    const type = refines.find((m) => attr(m[1], 'property') === 'collection-type');
    const pos = refines.find((m) => attr(m[1], 'property') === 'group-position');
    const no = pos ? parseFloat(decodeXml(pos[2])) : NaN;
    if (type && decodeXml(type[2]) !== 'series' && colls.length > 1) continue;
    if (Number.isFinite(no) && no > 0) return { series: name.slice(0, 200), no };
  }
  // calibre: <meta name="calibre:series" content="Name"/> <meta name="calibre:series_index" content="3"/>
  const metas = Array.from(opf.matchAll(/<meta\b[^>]*>/gi)).map((m) => m[0]);
  const s = metas.find((t) => attr(t, 'name') === 'calibre:series');
  const i = metas.find((t) => attr(t, 'name') === 'calibre:series_index');
  const no = i ? parseFloat(attr(i, 'content')) : NaN;
  if (s && attr(s, 'content') && Number.isFinite(no) && no > 0) return { series: attr(s, 'content').slice(0, 200), no };
  return null;
}

/** FB2: <sequence name="Name" number="3"/> */
export function seriesFromFb2(xml: string): VolumeInfo | null {
  const head = xml.slice(0, 200000);
  const m = /<(?:\w+:)?sequence\b[^>]*>/i.exec(head);
  if (!m) return null;
  const name = attr(m[0], 'name');
  const no = parseFloat(attr(m[0], 'number'));
  return name && Number.isFinite(no) && no > 0 ? { series: name.slice(0, 200), no } : null;
}

export async function readSeriesFromFile(file: Blob, format: string): Promise<VolumeInfo | null> {
  try {
    if (format === 'epub') {
      const { default: JSZip } = await import('jszip');
      const zip = await JSZip.loadAsync(file);
      const container = await zip.file('META-INF/container.xml')?.async('string');
      const path = container ? /full-path\s*=\s*["']([^"']+)["']/i.exec(container)?.[1] : undefined;
      const opfFile = path ? zip.file(path) : Object.values(zip.files).find((f) => /\.opf$/i.test(f.name));
      const opf = await opfFile?.async('string');
      return opf ? seriesFromOpf(opf) : null;
    }
    if (format === 'fb2') {
      const head = await file.slice(0, 200000).text();
      return seriesFromFb2(head);
    }
  } catch {
    // unreadable file: fall back to the title / file name
  }
  return null;
}

/**
 * Upload form: volume of a newly picked file. The file's own series data wins, then the title, then
 * the file name, then a bare trailing number when the Store already has a book of that series.
 */
export async function detectVolumeForUpload(
  file: File,
  format: string,
  title: string,
  existing: Orderable[]
): Promise<(VolumeInfo & { source: VolumeSource }) | null> {
  const found = await detectVolumeRaw(file, format, title, existing);
  if (!found) return null;
  // use the store's own spelling of a series it already has ("shadow kingdom" → "Shadow Kingdom");
  // a new all-lowercase name from a file name gets capital letters
  const k = seriesKey(found.series);
  const same = existing.map((b) => b.series || '').concat(Array.from(volumeMap(existing).values()).map((v) => v.series)).find((n) => n && seriesKey(n) === k);
  let series = same || found.series;
  if (!same && series === series.toLowerCase() && /[a-z]/.test(series)) series = series.replace(/(^|[\s\-_'(])([a-z])/g, (_m, p1: string, c: string) => p1 + c.toUpperCase());
  return { ...found, series };
}

async function detectVolumeRaw(
  file: File,
  format: string,
  title: string,
  existing: Orderable[]
): Promise<(VolumeInfo & { source: VolumeSource }) | null> {
  const inFile = await readSeriesFromFile(file, format);
  if (inFile) return { ...inFile, source: 'file' };
  const t = detectVolumeInText(title);
  if (t) return { ...t, source: 'title' };
  const f = detectVolumeInText(file.name);
  if (f) return { ...f, source: 'filename' };
  const known = volumeMap(existing);
  const names = new Set([...Array.from(known.values()).map((v) => seriesKey(v.series)), ...existing.map((b) => seriesKey(b.series || ''))].filter(Boolean));
  for (const [src, text] of [['title', title], ['filename', file.name]] as const) {
    const tn = trailingNumber(text);
    if (tn && names.has(seriesKey(tn.series))) return { ...tn, source: src };
  }
  return null;
}
