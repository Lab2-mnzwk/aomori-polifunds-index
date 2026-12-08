#!/usr/bin/env node
/**
 * 青森県選挙管理委員会「令和7年分 政治資金収支報告書」公式Excel（現存4区分・全748団体）および
 * 定期公表HTMLから、静的サイト用 JSON (site/data/reports_r07.json) を生成するスクリプト。
 *
 * 依存パッケージなし（Node.js 標準モジュールのみ）。
 * 使い方:
 *   node scripts/build_data.mjs           # cache/r07 から生成
 *   node scripts/build_data.mjs --fetch   # 県選管サイトから再取得して生成
 *   --allow-excel-date-change            # 概要ページの更新日をExcel基準日に採用
 *   --allow-count-change                 # 各区分1件以上であれば期待件数との差を許可
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const CACHE_ROOT = path.join(ROOT, "cache");
const CACHE_DIR = path.join(CACHE_ROOT, "r07");
const FETCH_META_FILE = "_fetch_meta.json";
const TAGS_CONFIG_PATH = path.join(ROOT, "config", "org_tags.json");
const OUTPUT_PATH = path.join(ROOT, "site", "data", "reports_r07.json");

const BASE_URL = "https://www.pref.aomori.lg.jp/soshiki/senkan/";
const OFFICIAL_EXCEL_PUBLISHED_DATE = "2026-11-25";
const EXPECTED_ORGANIZATION_COUNT = 748;

const EXCEL_FILES = [
  "files2/R07-01seito-toukastu.xlsx",
  "files2/R07-02kokkai-toukastu.xlsx",
  "files2/R07-03shikin-toukastu.xlsx",
  "files2/R07-04sonota-toukastu.xlsx",
  "files2/R07-01seito-uchiwake.xlsx",
  "files2/R07-02kokkai-uchiwake.xlsx",
  "files2/R07-03shikin-uchiwake.xlsx",
  "files2/R07-04sonoyta-uchiwake.xlsx",
];

// R7_teiki.html 内の公明党・国民民主党リンクは `_01.html` (404) を指しているが、
// 実体ページ `07_komeito.html` / `07_kokuminminsyu.html` は HTTP 200 で公開されている。
const HTML_PAGES = [
  { file: "07_jiyuuminsyutou.html" },
  { file: "07_komeito.html", fallbackCandidates: ["07_komeito_01.html"] },
  { file: "07_kokuminminsyu.html", fallbackCandidates: ["07_kokuminminsyu_01.html"] },
  { file: "07_nihonkyosanto.html" },
  { file: "07_rikkenminsyu.html" },
  { file: "07_Sanseito.html" },
  { file: "07_syaminto.html" },
  { file: "07_kokkaikenkei.html" },
  { file: "07_shikinkanri.html" },
  { file: "07_sonota.html" },
];

const CATEGORY_SPECS = [
  {
    category: "政党の支部",
    idPrefix: "seito",
    expectedCount: 125,
    toukatsuFile: "R07-01seito-toukastu.xlsx",
    uchiwakeFile: "R07-01seito-uchiwake.xlsx",
    preferredPages: [
      "07_jiyuuminsyutou.html",
      "07_komeito.html",
      "07_kokuminminsyu.html",
      "07_nihonkyosanto.html",
      "07_rikkenminsyu.html",
      "07_Sanseito.html",
      "07_syaminto.html",
    ],
  },
  {
    category: "国会議員関係政治団体（政党の支部を除く）",
    idPrefix: "kokkai",
    expectedCount: 12,
    toukatsuFile: "R07-02kokkai-toukastu.xlsx",
    uchiwakeFile: "R07-02kokkai-uchiwake.xlsx",
    preferredPages: ["07_kokkaikenkei.html"],
  },
  {
    category: "資金管理団体（国会議員関係政治団体を除く）",
    idPrefix: "shikin",
    expectedCount: 78,
    toukatsuFile: "R07-03shikin-toukastu.xlsx",
    uchiwakeFile: "R07-03shikin-uchiwake.xlsx",
    preferredPages: ["07_shikinkanri.html"],
  },
  {
    category: "その他の政治団体",
    idPrefix: "sonota",
    expectedCount: 533,
    toukatsuFile: "R07-04sonota-toukastu.xlsx",
    uchiwakeFile: "R07-04sonoyta-uchiwake.xlsx",
    preferredPages: ["07_sonota.html"],
  },
];

const CATEGORY_ORDER = CATEGORY_SPECS.map((c) => c.category);

const PARTY_PREFIXES = [
  "自由民主党",
  "立憲民主党",
  "公明党",
  "日本共産党",
  "国民民主党",
  "社会民主党",
  "参政党",
  "日本維新の会",
  "れいわ新選組",
];

// 公式Excel表記と県選管HTMLリンク表記の差分（誤字・異体字・かな漢字差）を明示管理
const VERIFIED_PDF_NAME_ALIASES = {
  自由民主党青森県港湾支部: "自由民主党青森県湾港支部",
  自由民主党鯵ヶ沢町支部: "自由民主党鰺ヶ沢町支部",
  明るい清潔な青森市政をつくる会: "明るい清潔な青森市政を作る会",
  "言いたい事が言える政党－公平プログラム－": "言いたいことが言える政党―公平プログラムー",
  "平川を豊かに、あかるく": "平川を豊かに、明るく",
};

// 公式Excelの公職名の明らかな誤記を正規化（元表記も保持）
const OFFICE_NORMALIZATION = {
  衆議員議員: "衆議院議員",
};

// ---------- Mechanical deterministic region rules ----------
// 県選管「青森県の衆議院小選挙区の区割り」: suugiin_kuwariH29.html
const HOUSE_DISTRICTS = [
  {
    re: /青森県?(?:衆議院(?:小選挙区)?)?第(?:[一1]選挙区|1区)(?:総)?支部$/,
    tag: "青森第1区",
    regions: ["東青", "下北", "上北"],
    aliases: ["青森1区", "青森市", "むつ市", "平内町", "今別町", "蓬田村", "外ヶ浜町", "野辺地町",
      "横浜町", "六ケ所村", "六ヶ所村", "大間町", "東通村", "風間浦村", "佐井村"],
  },
  {
    re: /青森県?(?:衆議院(?:小選挙区)?)?第(?:[二2]選挙区|2区)(?:総)?支部$/,
    tag: "青森第2区",
    regions: ["三八", "上北"],
    aliases: ["青森2区", "八戸市", "十和田市", "三沢市", "七戸町", "六戸町", "東北町", "おいらせ町",
      "三戸町", "五戸町", "田子町", "南部町", "階上町", "新郷村"],
  },
  {
    re: /青森県?(?:衆議院(?:小選挙区)?)?第(?:[三3]選挙区|3区)(?:総)?支部$/,
    tag: "青森第3区",
    regions: ["中南", "西北"],
    aliases: ["青森3区", "弘前市", "黒石市", "五所川原市", "つがる市", "平川市", "鰺ヶ沢町", "鯵ヶ沢町",
      "深浦町", "西目屋村", "藤崎町", "大鰐町", "田舎館村", "板柳町", "鶴田町", "中泊町"],
  },
];

const PARTY_LOCAL_REGION_RULES = [
  { re: /東青地区委員会/, regions: ["東青"], tag: "東青地区", aliases: ["東青"] },
  { re: /津軽地区委員会/, regions: ["中南", "西北"], tag: "津軽地区", aliases: ["津軽"] },
  { re: /上十三地区委員会/, regions: ["上北"], tag: "上十三地区", aliases: ["上十三", "十和田市", "三沢市", "上北郡"] },
  { re: /下北地区委員会/, regions: ["下北"], tag: "下北地区", aliases: ["下北", "むつ市"] },
  { re: /三八地区委員会/, regions: ["三八"], tag: "三八地区", aliases: ["三八", "八戸市", "三戸郡"] },
];

// 現行40市町村・8郡（行政単位接尾辞付きのため全区分で人名と誤認しない）
const MUNICIPALITY_RULES = [
  // 東青
  { kw: "青森市", region: "東青", tag: "青森市" },
  { kw: "平内町", region: "東青", tag: "平内町" },
  { kw: "今別町", region: "東青", tag: "今別町" },
  { kw: "蓬田村", region: "東青", tag: "蓬田村" },
  { kw: "外ヶ浜町", region: "東青", tag: "外ヶ浜町" },
  { kw: "東津軽郡", region: "東青", tag: "東津軽郡" },
  // 中南
  { kw: "弘前市", region: "中南", tag: "弘前市" },
  { kw: "黒石市", region: "中南", tag: "黒石市" },
  { kw: "平川市", region: "中南", tag: "平川市" },
  { kw: "西目屋村", region: "中南", tag: "西目屋村" },
  { kw: "藤崎町", region: "中南", tag: "藤崎町" },
  { kw: "大鰐町", region: "中南", tag: "大鰐町" },
  { kw: "田舎館村", region: "中南", tag: "田舎館村" },
  { kw: "中津軽郡", region: "中南", tag: "中津軽郡" },
  { kw: "南津軽郡", region: "中南", tag: "南津軽郡" },
  // 西北
  { kw: "五所川原市", region: "西北", tag: "五所川原市" },
  { kw: "つがる市", region: "西北", tag: "つがる市" },
  { kw: "鰺ヶ沢町", region: "西北", tag: "鰺ヶ沢町" },
  { kw: "鯵ヶ沢町", region: "西北", tag: "鰺ヶ沢町", aliases: ["鰺ヶ沢町"] },
  { kw: "深浦町", region: "西北", tag: "深浦町" },
  { kw: "板柳町", region: "西北", tag: "板柳町" },
  { kw: "鶴田町", region: "西北", tag: "鶴田町" },
  { kw: "中泊町", region: "西北", tag: "中泊町" },
  { kw: "西津軽郡", region: "西北", tag: "西津軽郡" },
  { kw: "北津軽郡", region: "西北", tag: "北津軽郡" },
  // 上北
  { kw: "十和田市", region: "上北", tag: "十和田市" },
  { kw: "三沢市", region: "上北", tag: "三沢市" },
  { kw: "野辺地町", region: "上北", tag: "野辺地町" },
  { kw: "七戸町", region: "上北", tag: "七戸町" },
  { kw: "六戸町", region: "上北", tag: "六戸町" },
  { kw: "横浜町", region: "上北", tag: "横浜町" },
  { kw: "東北町", region: "上北", tag: "東北町" },
  { kw: "六ヶ所村", region: "上北", tag: "六ヶ所村" },
  { kw: "六ケ所村", region: "上北", tag: "六ヶ所村", aliases: ["六ヶ所村"] },
  { kw: "おいらせ町", region: "上北", tag: "おいらせ町" },
  { kw: "上北郡", region: "上北", tag: "上北郡" },
  // 下北
  { kw: "むつ市", region: "下北", tag: "むつ市" },
  { kw: "大間町", region: "下北", tag: "大間町" },
  { kw: "東通村", region: "下北", tag: "東通村" },
  { kw: "風間浦村", region: "下北", tag: "風間浦村" },
  { kw: "佐井村", region: "下北", tag: "佐井村" },
  { kw: "下北郡", region: "下北", tag: "下北郡" },
  // 三八
  { kw: "八戸市", region: "三八", tag: "八戸市" },
  { kw: "三戸町", region: "三八", tag: "三戸町" },
  { kw: "五戸町", region: "三八", tag: "五戸町" },
  { kw: "田子町", region: "三八", tag: "田子町" },
  { kw: "南部町", region: "三八", tag: "南部町" },
  { kw: "階上町", region: "三八", tag: "階上町" },
  { kw: "新郷村", region: "三八", tag: "新郷村" },
  { kw: "三戸郡", region: "三八", tag: "三戸郡" },
];

// 「〇〇支部」形式の旧町村・町名支部（政党の支部にのみ適用）
const BRANCH_SUFFIX_MUNI_RULES = [
  { kw: "浪岡支部", region: "東青", tag: "青森市（旧浪岡町）", aliases: ["青森市", "浪岡"] },
  { kw: "平内支部", region: "東青", tag: "平内町", aliases: ["平内町"] },
  { kw: "蓬田支部", region: "東青", tag: "蓬田村", aliases: ["蓬田村"] },
  { kw: "蟹田支部", region: "東青", tag: "外ヶ浜町（旧蟹田町）", aliases: ["外ヶ浜町", "蟹田"] },
  { kw: "平舘支部", region: "東青", tag: "外ヶ浜町（旧平舘村）", aliases: ["外ヶ浜町", "平舘"] },
  { kw: "三厩支部", region: "東青", tag: "外ヶ浜町（旧三厩村）", aliases: ["外ヶ浜町", "三厩"] },
  { kw: "岩木支部", region: "中南", tag: "弘前市（旧岩木町）", aliases: ["弘前市", "岩木"] },
  { kw: "相馬支部", region: "中南", tag: "弘前市（旧相馬村）", aliases: ["弘前市", "相馬"] },
  { kw: "平賀支部", region: "中南", tag: "平川市（旧平賀町）", aliases: ["平川市", "平賀"] },
  { kw: "尾上支部", region: "中南", tag: "平川市（旧尾上町）", aliases: ["平川市", "尾上"] },
  { kw: "碇ヶ関支部", region: "中南", tag: "平川市（旧碇ヶ関村）", aliases: ["平川市", "碇ヶ関"] },
  { kw: "木造支部", region: "西北", tag: "つがる市（旧木造町）", aliases: ["つがる市", "木造"] },
  { kw: "森田支部", region: "西北", tag: "つがる市（旧森田村）", aliases: ["つがる市", "森田"] },
  { kw: "柏支部", region: "西北", tag: "つがる市（旧柏村）", aliases: ["つがる市", "柏"] },
  { kw: "稲垣支部", region: "西北", tag: "つがる市（旧稲垣村）", aliases: ["つがる市", "稲垣"] },
  { kw: "車力支部", region: "西北", tag: "つがる市（旧車力村）", aliases: ["つがる市", "車力"] },
  { kw: "岩崎支部", region: "西北", tag: "深浦町（旧岩崎村）", aliases: ["深浦町", "岩崎"] },
  { kw: "天間林支部", region: "上北", tag: "七戸町（旧天間林村）", aliases: ["七戸町", "天間林"] },
  { kw: "上北支部", region: "上北", tag: "東北町（旧上北町）", aliases: ["東北町", "上北"] },
  { kw: "下田支部", region: "上北", tag: "おいらせ町（旧下田町）", aliases: ["おいらせ町", "下田"] },
  { kw: "百石支部", region: "上北", tag: "おいらせ町（旧百石町）", aliases: ["おいらせ町", "百石"] },
  { kw: "川内町支部", region: "下北", tag: "むつ市（旧川内町）", aliases: ["むつ市", "川内"] },
  { kw: "大畑町支部", region: "下北", tag: "むつ市（旧大畑町）", aliases: ["むつ市", "大畑"] },
  { kw: "脇野沢支部", region: "下北", tag: "むつ市（旧脇野沢村）", aliases: ["むつ市", "脇野沢"] },
  { kw: "南郷支部", region: "三八", tag: "八戸市（旧南郷村）", aliases: ["八戸市", "南郷"] },
  { kw: "倉石支部", region: "三八", tag: "五戸町（旧倉石村）", aliases: ["五戸町", "倉石"] },
  { kw: "名川支部", region: "三八", tag: "南部町（旧名川町）", aliases: ["南部町", "名川"] },
  { kw: "福地支部", region: "三八", tag: "南部町（旧福地村）", aliases: ["南部町", "福地"] },
];

function extractPartyName(category, orgName) {
  if (category !== "政党の支部") return null;
  for (const prefix of PARTY_PREFIXES) {
    if (orgName.startsWith(prefix)) return prefix;
  }
  return null;
}

function decodeHtmlEntities(str) {
  return String(str ?? "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function normalizeMatchKey(str) {
  return decodeHtmlEntities(str)
    .replace(/[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu, "")
    .normalize("NFKC")
    .replace(/[－―ー‐−]/g, "-")
    .replace(/\s+/g, "")
    .trim();
}

function normalizePersonName(str) {
  return String(str ?? "")
    .replace(/[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu, "")
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .trim();
}

// ---------- Optional fetch ----------
const ANCHOR_PATTERN = /<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>([^<]*)/gi;

function officialPath(href, base = BASE_URL) {
  const url = new URL(href, base);
  if (url.username || url.password || !url.href.startsWith(BASE_URL)) {
    throw new Error(`Unexpected official URL: ${url.href}`);
  }
  return url.href.slice(BASE_URL.length);
}

function teikiPageLinks(html) {
  const links = new Map();
  for (const [, doubleQuoted, singleQuoted] of html.matchAll(ANCHOR_PATTERN)) {
    const url = new URL(decodeHtmlEntities(doubleQuoted ?? singleQuoted), BASE_URL);
    if (!url.href.startsWith(BASE_URL)) continue;
    const relative = url.pathname.slice(new URL(BASE_URL).pathname.length);
    const stem = relative.replace(/(?:_\d+)?\.html$/i, "").toLowerCase();
    const spec = HTML_PAGES.find(({ file }) => file.toLowerCase() === `${stem}.html`);
    if (spec) {
      if (!links.has(spec.file)) links.set(spec.file, new Set());
      links.get(spec.file).add(relative);
    }
  }
  return links;
}

async function fetchOfficialFile(relative, allowMissing = false) {
  try {
    const response = await fetch(new URL(relative, BASE_URL), { signal: AbortSignal.timeout(30_000) });
    const source = { requested: relative, url: response.url, status: response.status };
    if (allowMissing && [404, 410].includes(response.status)) {
      await response.body?.cancel();
      return { source, bytes: null };
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    source.page = officialPath(response.url);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0) throw new Error("empty response");
    return { source, bytes };
  } catch (error) {
    throw new Error(`Failed to fetch ${relative}: ${error.cause?.code || error.message}`, { cause: error });
  }
}

function removeTemporaryCache(dir) {
  const target = path.resolve(dir);
  if (path.dirname(target) !== CACHE_ROOT || !/^\.r07-(fetch|backup)-/.test(path.basename(target))) {
    throw new Error(`Unexpected temporary cache path: ${target}`);
  }
  fs.rmSync(target, { recursive: true, force: true });
}

async function fetchOfficialCache() {
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  const staging = fs.mkdtempSync(path.join(CACHE_ROOT, ".r07-fetch-"));
  try {
    fs.mkdirSync(path.join(staging, "excel"));
    fs.mkdirSync(path.join(staging, "pages"));
    const pages = {};
    const excel = {};
    for (const file of ["gaiyou7.html", "R7_teiki.html"]) {
      const { source, bytes } = await fetchOfficialFile(file);
      fs.writeFileSync(path.join(staging, file), bytes);
      pages[file] = source;
    }
    for (const file of EXCEL_FILES) {
      const { source, bytes } = await fetchOfficialFile(file);
      fs.writeFileSync(path.join(staging, "excel", path.basename(file)), bytes);
      excel[file] = source;
    }

    const topLinks = teikiPageLinks(fs.readFileSync(path.join(staging, "R7_teiki.html"), "utf8"));
    for (const { file, fallbackCandidates = [] } of HTML_PAGES) {
      const fromTop = topLinks.get(file) || new Set();
      const attempts = [];
      let selected;
      for (const candidate of new Set([file, ...fromTop, ...fallbackCandidates])) {
        if (selected && !fromTop.has(candidate)) continue;
        const result = await fetchOfficialFile(candidate, true);
        attempts.push(result.source);
        if (result.bytes && !selected) selected = result;
      }
      if (!selected) throw new Error(`Official list page unavailable: ${file}`);
      fs.writeFileSync(path.join(staging, "pages", file), selected.bytes);
      pages[file] = { ...selected.source, attempts };
    }
    const metadata = { fetchedAt: new Date().toISOString().slice(0, 10), pages, excel };
    fs.writeFileSync(path.join(staging, FETCH_META_FILE), JSON.stringify(metadata, null, 2) + "\n");
    return staging;
  } catch (error) {
    removeTemporaryCache(staging);
    throw error;
  }
}

function publishFetchedCache(staging, temporaryOutput) {
  const backup = fs.mkdtempSync(path.join(CACHE_ROOT, ".r07-backup-"));
  const previous = path.join(backup, "r07");
  let promoted = false;
  let needsRecovery = false;
  try {
    if (fs.existsSync(CACHE_DIR)) fs.renameSync(CACHE_DIR, previous);
    fs.renameSync(staging, CACHE_DIR);
    promoted = true;
    fs.renameSync(temporaryOutput, OUTPUT_PATH);
  } catch (error) {
    try {
      if (promoted) fs.renameSync(CACHE_DIR, staging);
      if (fs.existsSync(previous)) fs.renameSync(previous, CACHE_DIR);
    } catch (restoreError) {
      needsRecovery = true;
      throw new Error(`Could not restore the previous cache from ${previous}`, { cause: restoreError });
    }
    throw error;
  } finally {
    if (!needsRecovery) removeTemporaryCache(backup);
  }
}

// ---------- Zero-dependency XLSX parser ----------
function readZip(filePath) {
  const buf = fs.readFileSync(filePath);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error(`Invalid xlsx/zip: ${filePath}`);
  const cdEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const files = {};
  let offset = cdOffset;
  for (let i = 0; i < cdEntries; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const compression = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString("utf8", offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;

    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compData = buf.subarray(dataStart, dataStart + compSize);

    if (compression === 0) files[name] = compData;
    else if (compression === 8) files[name] = zlib.inflateRawSync(compData);
  }
  return files;
}

function decodeXml(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  const strings = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml)) !== null) {
    const body = m[1].replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, "");
    let text = "";
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tRe.exec(body)) !== null) text += decodeXml(tm[1]);
    strings.push(text);
  }
  return strings;
}

function parseSheet(xml, sharedStrings) {
  const rows = [];
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rm;
  while ((rm = rowRe.exec(xml)) !== null) {
    const rowRef = /\br="(\d+)"/.exec(rm[1]);
    if (!rowRef || rm[2] === undefined) continue;
    const rowNum = Number(rowRef[1]);
    const cells = {};
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(rm[2])) !== null) {
      const attrs = cm[1] || "";
      const body = cm[2] || "";
      const refM = /\br="([A-Z]+)(\d+)"/.exec(attrs);
      if (!refM) continue;
      const col = refM[1];
      const typeM = /\bt="([^"]+)"/.exec(attrs);
      const type = typeM ? typeM[1] : "";

      let val = "";
      if (type === "s") {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
        if (vm && /^\d+$/.test(vm[1]) && sharedStrings[Number(vm[1])] !== undefined) {
          val = sharedStrings[Number(vm[1])];
        } else {
          throw new Error(`Invalid shared string reference at ${refM[0]}`);
        }
      } else if (type === "inlineStr") {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tm;
        while ((tm = tRe.exec(body)) !== null) val += decodeXml(tm[1]);
      } else if (type === "str" || type === "b" || type === "e") {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
        val = vm ? decodeXml(vm[1]) : "";
      } else {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
        if (vm && vm[1].trim() !== "") {
          const n = Number(vm[1]);
          val = Number.isFinite(n) ? n : vm[1];
        }
      }
      if (val !== "") cells[col] = val;
    }
    rows.push({ rowNum, cells });
  }
  return rows;
}

function parseFirstSheet(filePath) {
  const files = readZip(filePath);
  const wbXml = files["xl/workbook.xml"].toString("utf8");
  const relsXml = files["xl/_rels/workbook.xml.rels"].toString("utf8");
  const ssXml = files["xl/sharedStrings.xml"] ? files["xl/sharedStrings.xml"].toString("utf8") : null;
  const sharedStrings = parseSharedStrings(ssXml);

  const rels = {};
  for (const m of relsXml.matchAll(/<Relationship\b([^>]+)\/?>/g)) {
    const idM = /\bId="([^"]+)"/.exec(m[1]);
    const targetM = /\bTarget="([^"]+)"/.exec(m[1]);
    if (idM && targetM) rels[idM[1]] = targetM[1];
  }
  const sheetM = /<sheet\b([^>]+)\/?>/.exec(wbXml);
  const ridM = /\br:id="([^"]+)"/.exec(sheetM[1]);
  const target = rels[ridM[1]];
  const fullTarget = target.startsWith("/") ? target.slice(1) : target.startsWith("xl/") ? target : `xl/${target}`;
  const date1904 = /<workbookPr\b[^>]*\bdate1904="(?:1|true)"/.test(wbXml);
  return { rows: parseSheet(files[fullTarget].toString("utf8"), sharedStrings), date1904 };
}

function excelSerialToISO(value, date1904, location) {
  const serial = Math.floor(value);
  if (!Number.isFinite(value) || serial < (date1904 ? 0 : 1) || (!date1904 && serial === 60)) {
    throw new Error(`Invalid Excel date at ${location}: ${JSON.stringify(value)}`);
  }
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, serial < 60 ? 31 : 30);
  const date = new Date(epoch + serial * 86400000);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999) {
    throw new Error(`Excel date out of range at ${location}: ${value}`);
  }
  return date.toISOString().slice(0, 10);
}

function japaneseDate(text) {
  const match = /(?:令和\s*(元|\d{1,2})|(\d{4}))\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(text.normalize("NFKC"));
  if (!match) return null;
  const [, reiwa, gregorian, month, day] = match;
  const year = reiwa ? 2018 + (reiwa === "元" ? 1 : Number(reiwa)) : Number(gregorian);
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso) return null;
  return { iso, label: match[0] };
}

function excelInteger(value, location, allowBlank = false) {
  if (allowBlank && value === undefined) return 0;
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Expected an Excel integer at ${location}: ${JSON.stringify(value) ?? "blank"}`);
  }
  return value;
}

// ---------- Extract Toukatsu ----------
const ORG_COLS = ["H", "I", "J", "K", "L", "M", "N", "O", "P", "Q"];
const REQUIRED_TOTAL_ROWS = new Map([
  ["収入総額", "incomeTotal"],
  ["前年繰越額", "carryOver"],
  ["本年収入額", "currentIncome"],
  ["支出総額", "expenseTotal"],
]);

function loadToukatsuList(cacheDir, filename) {
  const { rows, date1904 } = parseFirstSheet(path.join(cacheDir, "excel", filename));
  const blockStarts = [];
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i].cells.C || "").includes("政治団体の名称")) blockStarts.push(i);
  }

  const list = [];
  for (let bi = 0; bi < blockStarts.length; bi++) {
    const startIdx = blockStarts[bi];
    const endIdx = bi + 1 < blockStarts.length ? blockStarts[bi + 1] : rows.length;
    const blockRows = rows.slice(startIdx, endIdx);
    const nameRow = blockRows[0].cells;

    for (const col of ORG_COLS) {
      const rawName = nameRow[col];
      // Unused organization columns can contain a numeric zero in the official template.
      if (rawName === undefined || rawName === "" || rawName === 0) continue;
      if (typeof rawName !== "string" || !rawName.trim()) {
        throw new Error(`Invalid organization name at ${filename}:${col}${blockRows[0].rowNum}`);
      }
      const name = rawName.trim();

      const rec = {
        excelName: name,
        kokkaiType: null,
        candidateName: null,
        candidateOffice: null,
        shikinHolder: null,
        shikinOffice: null,
        reportDate: null,
        summary: {
          incomeTotal: 0,
          carryOver: 0,
          currentIncome: 0,
          expenseTotal: 0,
        },
        incomeBreakdown: {
          duesAmount: 0,
          duesMembers: 0,
          donationTotal: 0,
          donationIndividual: 0,
          donationCorp: 0,
          donationPolitical: 0,
          business: 0,
          loan: 0,
          grants: 0,
          other: 0,
        },
        expenseBreakdown: {
          operating: {
            total: 0,
            personnel: 0,
            utilities: 0,
            supplies: 0,
            office: 0,
          },
          political: {
            total: 0,
            organization: 0,
            election: 0,
            businessTotal: 0,
            publication: 0,
            propaganda: 0,
            party: 0,
            otherBusiness: 0,
            research: 0,
            grants: 0,
            grantsToOrg: 0,
            other: 0,
          },
        },
      };

      const seenRequiredRows = new Set();

      for (const r of blockRows) {
        const a = r.cells.A !== undefined ? String(r.cells.A).trim() : "";
        const lbl = [r.cells.C, r.cells.D, r.cells.E, r.cells.F, r.cells.G]
          .filter((x) => x !== undefined)
          .map(String)
          .join("")
          .replace(/\s+/g, "");
        const v = r.cells[col];
        const location = `${filename}:${col}${r.rowNum} (${name}, ${lbl || `A=${a}`})`;
        const num = (value) => excelInteger(value, location);
        if (lbl === "報告年月日" || REQUIRED_TOTAL_ROWS.has(lbl)) {
          if (seenRequiredRows.has(lbl)) throw new Error(`Duplicate required row at ${location}`);
          seenRequiredRows.add(lbl);
          if (lbl === "報告年月日") {
            rec.reportDate = excelSerialToISO(v, date1904, location);
          } else {
            // The official sheets leave zero carryovers and current-year income cells blank.
            const allowBlank = lbl === "前年繰越額" || lbl === "本年収入額";
            rec.summary[REQUIRED_TOTAL_ROWS.get(lbl)] = excelInteger(v, location, allowBlank);
          }
          continue;
        }
        if (v === undefined) continue;

        // Metadata header rows: always handle & stop fall-through (prevents stray A=4/5 in header rows from bleeding into totals)
        if (lbl.includes("政治団体の名称")) {
          continue;
        } else if (lbl.includes("国会議員関係政治団体の区分")) {
          if (typeof v === "string" && v.trim()) rec.kokkaiType = v.trim();
        } else if (lbl.includes("国会議員関係団体")) {
          continue;
        } else if (lbl.includes("公職の候補者の氏名")) {
          if (typeof v === "string" && v.trim()) rec.candidateName = v.trim();
        } else if (lbl.includes("公職の候補者に係る公職の種類")) {
          if (typeof v === "string" && v.trim()) rec.candidateOffice = v.trim();
        } else if (lbl.includes("資金管理団体の届出をした者の氏名")) {
          if (typeof v === "string" && v.trim()) rec.shikinHolder = v.trim();
        } else if (lbl.includes("資金管理団体の届出に係る公職の種類")) {
          if (typeof v === "string" && v.trim()) rec.shikinOffice = v.trim();
        } else if (lbl.includes("資金管理団体の指定の期間")) {
          continue;
        } else if (a === "10" && lbl.includes("金額")) {
          rec.incomeBreakdown.duesAmount = num(v);
        } else if (a === "10" && lbl.includes("員数")) {
          rec.incomeBreakdown.duesMembers = num(v);
        } else if (a === "11") {
          rec.incomeBreakdown.donationTotal = num(v);
        } else if (a === "13") {
          rec.incomeBreakdown.donationIndividual = num(v);
        } else if (a === "15") {
          rec.incomeBreakdown.donationCorp = num(v);
        } else if (a === "16") {
          rec.incomeBreakdown.donationPolitical = num(v);
        } else if (a === "19") {
          rec.incomeBreakdown.business = num(v);
        } else if (a === "20") {
          rec.incomeBreakdown.loan = num(v);
        } else if (a === "21" && lbl.includes("本部又は支部")) {
          // 結合セル（上段 A=21「本部又は支部から供与された」／下段「交付金に係る収入」）の上段セルのみ参照
          rec.incomeBreakdown.grants = num(v);
        } else if (a === "22") {
          rec.incomeBreakdown.other = num(v);
        } else if (a === "25") {
          rec.expenseBreakdown.operating.total = num(v);
        } else if (a === "26") {
          rec.expenseBreakdown.operating.personnel = num(v);
        } else if (a === "27") {
          rec.expenseBreakdown.operating.utilities = num(v);
        } else if (a === "28") {
          rec.expenseBreakdown.operating.supplies = num(v);
        } else if (a === "29") {
          rec.expenseBreakdown.operating.office = num(v);
        } else if (a === "30") {
          rec.expenseBreakdown.political.total = num(v);
        } else if (a === "31" && /うち本部又は支部に対して|供与した交付金に係る支出/.test(lbl)) {
          rec.expenseBreakdown.political.grantsToOrg = num(v);
        } else if (a === "32") {
          rec.expenseBreakdown.political.organization = num(v);
        } else if (a === "33") {
          rec.expenseBreakdown.political.election = num(v);
        } else if (a === "34") {
          rec.expenseBreakdown.political.businessTotal = num(v);
        } else if (a === "35") {
          rec.expenseBreakdown.political.publication = num(v);
        } else if (a === "36") {
          rec.expenseBreakdown.political.propaganda = num(v);
        } else if (a === "37") {
          rec.expenseBreakdown.political.party = num(v);
        } else if (a === "38") {
          rec.expenseBreakdown.political.otherBusiness = num(v);
        } else if (a === "39") {
          rec.expenseBreakdown.political.research = num(v);
        } else if (a === "40") {
          rec.expenseBreakdown.political.grants = num(v);
        } else if (a === "41") {
          rec.expenseBreakdown.political.other = num(v);
        }
      }

      for (const required of ["報告年月日", ...REQUIRED_TOTAL_ROWS.keys()]) {
        if (!seenRequiredRows.has(required)) {
          throw new Error(`Missing required row ${required} in ${filename} for ${name} (${col}${blockRows[0].rowNum})`);
        }
      }

      list.push(rec);
    }
  }
  return list;
}

// ---------- Verify all 7 arithmetic identities ----------
function verifyToukatsuMath(rec) {
  const s = rec.summary;
  const ib = rec.incomeBreakdown;
  const eb = rec.expenseBreakdown;
  const errors = [];

  if (s.incomeTotal !== s.carryOver + s.currentIncome) {
    errors.push(`収入総額(${s.incomeTotal}) !== 前年繰越(${s.carryOver}) + 本年収入(${s.currentIncome})`);
  }
  const incSum = ib.duesAmount + ib.donationTotal + ib.business + ib.loan + ib.grants + ib.other;
  if (s.currentIncome !== incSum) {
    errors.push(`本年収入(${s.currentIncome}) !== 内訳計(${incSum})`);
  }
  const donSum = ib.donationIndividual + ib.donationCorp + ib.donationPolitical;
  if (ib.donationTotal !== donSum) {
    errors.push(`寄附計(${ib.donationTotal}) !== 内訳計(${donSum})`);
  }
  const opSum = eb.operating.personnel + eb.operating.utilities + eb.operating.supplies + eb.operating.office;
  if (eb.operating.total !== opSum) {
    errors.push(`経常経費計(${eb.operating.total}) !== 内訳計(${opSum})`);
  }
  const bizSum =
    eb.political.publication +
    eb.political.propaganda +
    eb.political.party +
    eb.political.otherBusiness;
  if (eb.political.businessTotal !== bizSum) {
    errors.push(`事業費計(${eb.political.businessTotal}) !== 内訳計(${bizSum})`);
  }
  const polSum =
    eb.political.organization +
    eb.political.election +
    eb.political.businessTotal +
    eb.political.research +
    eb.political.grants +
    eb.political.other;
  if (eb.political.total !== polSum) {
    errors.push(`政治活動費計(${eb.political.total}) !== 内訳計(${polSum})`);
  }
  if (s.expenseTotal !== eb.operating.total + eb.political.total) {
    errors.push(`支出総額(${s.expenseTotal}) !== 経常経費(${eb.operating.total}) + 政治活動費(${eb.political.total})`);
  }

  if (errors.length > 0) {
    throw new Error(`Math verification failed for ${rec.excelName}: ${errors.join("; ")}`);
  }
}

// ---------- Extract Uchiwake ----------
function emptyDetails() {
  return {
    donations: [],
    businessIncome: [],
    grants: [],
    otherIncome: [],
    partySummaries: [],
    partyReceipts: [],
    assets: [],
  };
}

const UCHIWAKE_SECTIONS = new Map([
  ["寄附の内訳", "donations"],
  ["事業収入の内訳", "businessIncome"],
  ["本部又は支部から供与された交付金に係る収入", "grants"],
  ["その他の収入の内訳", "otherIncome"],
  ["特定パーティーの概要", "partySummaries"],
  ["政治資金パーティーの対価に係る収入の内訳", "partyReceipts"],
  ["土地", "land"],
  ["建物", "buildings"],
  ["動産", "movables"],
  ["預金又は貯金", "deposits"],
  ["借入金", "loans"],
]);

function loadUchiwakeMap(cacheDir, filename) {
  const { rows, date1904 } = parseFirstSheet(path.join(cacheDir, "excel", filename));
  const byOrg = new Map();

  let section = "";
  let curOrg = "";
  let curB = "";

  const ensureOrg = (name) => {
    if (!byOrg.has(name)) byOrg.set(name, emptyDetails());
    return byOrg.get(name);
  };

  for (const r of rows) {
    const a = r.cells.A !== undefined ? String(r.cells.A).trim() : "";
    const b = r.cells.B !== undefined ? String(r.cells.B).trim() : "";
    const c = r.cells.C !== undefined ? String(r.cells.C).trim() : "";
    const d = r.cells.D;
    const e = r.cells.E;
    const integer = (column, allowBlank = false) => excelInteger(r.cells[column], `${filename}:${column}${r.rowNum}`, allowBlank);
    const acquisitionDate = () => typeof e === "number"
      ? excelSerialToISO(e, date1904, `${filename}:E${r.rowNum}`)
      : String(e ?? "").trim();

    if (/^[（(]/.test(a)) {
      const sectionLabel = a.replace(/^[（(][^）)]+[）)]\s*/, "");
      section = UCHIWAKE_SECTIONS.get(sectionLabel);
      if (!section) throw new Error(`Unknown detail section at ${filename}:A${r.rowNum}: ${a}`);
      curOrg = "";
      curB = "";
      continue;
    }
    // 「イ　資産」などの大見出し行・列見出し行を除外
    if (/^[アイウエオ]\s+/.test(a)) {
      section = "";
      curOrg = "";
      curB = "";
      continue;
    }
    if (a.includes("団体の名称")) {
      curOrg = "";
      curB = "";
      continue;
    }
    if (!a && !b && !c && d === undefined && e === undefined) continue;

    if (a) {
      curOrg = a;
      curB = "";
    }
    if (b) curB = b;
    if (!curOrg || !section) throw new Error(`Detail row without a section or organization at ${filename}:A${r.rowNum}`);

    const bucket = ensureOrg(curOrg);

    if (section === "donations") {
      bucket.donations.push({
        donorType: curB,
        donorName: c,
        amount: integer("D"),
        address: e !== undefined ? String(e).trim() : "",
      });
    } else if (section === "businessIncome") {
      bucket.businessIncome.push({
        kind: b || curB,
        amount: integer("E"),
      });
    } else if (section === "grants") {
      bucket.grants.push({
        sourceOrg: b || curB,
        amount: integer("E"),
      });
    } else if (section === "otherIncome") {
      bucket.otherIncome.push({
        summary: b || curB,
        amount: integer("E"),
      });
    } else if (section === "partySummaries") {
      bucket.partySummaries.push({
        name: b || curB,
        amount: integer("C"),
        payers: integer("D", true),
        venue: e !== undefined ? String(e).trim() : "",
      });
    } else if (section === "partyReceipts") {
      bucket.partyReceipts.push({
        payerType: curB,
        payerName: c,
        amount: integer("D"),
        address: e !== undefined ? String(e).trim() : "",
      });
    } else if (section === "land" || section === "buildings") {
      bucket.assets.push({
        assetType: section === "land" ? "土地" : "建物",
        location: b || curB,
        areaSqm: c !== "" ? Number(c) || c : null,
        acquisitionPrice: integer("D"),
        acquisitionDate: acquisitionDate(),
      });
    } else if (section === "movables") {
      bucket.assets.push({
        assetType: "動産",
        item: b || curB,
        quantity: c,
        acquisitionPrice: integer("D"),
        acquisitionDate: acquisitionDate(),
      });
    } else if (section === "deposits") {
      bucket.assets.push({
        assetType: "預金又は貯金",
        balance: integer("B"),
      });
    } else if (section === "loans") {
      bucket.assets.push({
        assetType: "借入金",
        lender: b || curB,
        balance: integer("E"),
      });
    }
  }
  return byOrg;
}

function mergeDetails(list) {
  const merged = emptyDetails();
  for (const d of list) {
    if (!d) continue;
    for (const k of Object.keys(merged)) {
      if (d[k]?.length) merged[k].push(...d[k]);
    }
  }
  return merged;
}

function verifyDetailsTotals(rec, details) {
  const limits = [
    ["donations", rec.incomeBreakdown.donationTotal],
    ["businessIncome", rec.incomeBreakdown.business],
    ["grants", rec.incomeBreakdown.grants],
    ["otherIncome", rec.incomeBreakdown.other],
  ];
  for (const [key, limit] of limits) {
    const sum = details[key].reduce((total, row) => total + row.amount, 0);
    if (!Number.isSafeInteger(sum) || sum > limit) {
      throw new Error(`Detail total exceeds summary for ${rec.excelName} (${key}): ${sum} > ${limit}`);
    }
  }
}

function compactNonZeroObj(obj) {
  const out = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "number" && v !== 0) {
      out[k] = v;
      hasAny = true;
    }
  }
  return hasAny ? out : null;
}

function compactExpenseBreakdown(eb) {
  const op = compactNonZeroObj(eb.operating);
  const pol = compactNonZeroObj(eb.political);
  if (!op && !pol) return null;
  const out = {};
  if (op) out.operating = op;
  if (pol) out.political = pol;
  return out;
}

function compactDetails(details) {
  const out = {};
  let count = 0;
  for (const [k, arr] of Object.entries(details)) {
    if (arr && arr.length > 0) {
      out[k] = arr;
      count += arr.length;
    }
  }
  return { compact: count > 0 ? out : null, count };
}

// ---------- Parse official HTML pages for PDF URLs & corrections ----------
const REVISION_PATTERN = /(?:一部\s*)?(?:訂正|改訂|修正)/;

function makeCorrection(date, label, notice, sourcePage, excelPublishedDate, isRename = false) {
  const afterExcelPublish = date >= excelPublishedDate;
  return {
    date,
    label,
    officialNotice: notice,
    sourcePage,
    afterExcelPublish,
    type: afterExcelPublish ? "post-excel-revision" : isRename ? "pre-publish-rename" : "other-revision",
  };
}

function htmlText(html) {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

function parseOfficialPages(cacheDir, allowExcelDateChange) {
  const overviewFile = path.join(cacheDir, "gaiyou7.html");
  const teikiFile = path.join(cacheDir, "R7_teiki.html");
  const overviewHtml = fs.readFileSync(overviewFile, "utf8");
  const teikiHtml = fs.readFileSync(teikiFile, "utf8");
  const excelPublishedDate = pageUpdatedDate(overviewHtml, "gaiyou7.html");
  const teikiUpdatedDate = pageUpdatedDate(teikiHtml, "R7_teiki.html");
  if (excelPublishedDate !== OFFICIAL_EXCEL_PUBLISHED_DATE && !allowExcelDateChange) {
    throw new Error(
      "gaiyou7.html updated date " + excelPublishedDate + " differs from " + OFFICIAL_EXCEL_PUBLISHED_DATE +
      "; use --allow-excel-date-change only after confirming the Excel date"
    );
  }

  const fetchMetaPath = path.join(cacheDir, FETCH_META_FILE);
  const fetchMeta = fs.existsSync(fetchMetaPath) ? JSON.parse(fs.readFileSync(fetchMetaPath, "utf8")) : null;
  const cacheInputs = [
    overviewFile, teikiFile,
    ...EXCEL_FILES.map((file) => path.join(cacheDir, "excel", path.basename(file))),
    ...HTML_PAGES.map(({ file }) => path.join(cacheDir, "pages", file)),
  ];
  const lastCacheWrite = Math.max(...cacheInputs.map((file) => fs.statSync(file).mtimeMs));
  const fetchedAt = fetchMeta?.fetchedAt ?? new Date(lastCacheWrite).toISOString().slice(0, 10);
  const topLinks = teikiPageLinks(teikiHtml);
  const teikiBrokenLinks = new Set();

  const topCorrectionsByOrg = new Map();
  for (const [, body] of teikiHtml.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    const notice = htmlText(body);
    const revision = notice.match(REVISION_PATTERN);
    if (!revision) continue;
    const date = japaneseDate(notice);
    const names = [...notice.matchAll(/「([^」]+)」/g)].map(([, name]) => name.trim());
    if (names.length === 0 || !date) throw new Error("Unparsed correction notice on R7_teiki.html: " + notice);
    for (const name of names) {
      const key = normalizeMatchKey(name);
      if (!topCorrectionsByOrg.has(key)) topCorrectionsByOrg.set(key, []);
      const notices = topCorrectionsByOrg.get(key);
      if (notices.some((entry) => entry.correction.date === date.iso && entry.correction.officialNotice === notice)) continue;
      const correction = makeCorrection(date.iso, `${date.label} ${revision[0]}あり`, notice, "R7_teiki.html", excelPublishedDate);
      notices.push({ name, correction });
    }
  }

  const pdfLinksByOrg = new Map();
  const inlinePostEntries = [];
  const registerPdf = (name, entry) => {
    if (!pdfLinksByOrg.has(name)) pdfLinksByOrg.set(name, []);
    pdfLinksByOrg.get(name).push(entry);
  };
  const sizePattern = /[\[［]\s*(\d+(?:\.\d+)?)\s*(KB|MB)\s*[\]］]/i;

  for (const { file } of HTML_PAGES) {
    const pageFetch = fetchMeta?.pages?.[file];
    const listPage = officialPath(pageFetch?.page || file);
    const html = fs.readFileSync(path.join(cacheDir, "pages", file), "utf8");
    for (const topLink of topLinks.get(file) || []) {
      const attempt = pageFetch?.attempts?.find(({ requested }) => requested === topLink);
      if (attempt ? [404, 410].includes(attempt.status) : topLink !== listPage) {
        teikiBrokenLinks.add(file);
      }
    }

    for (const [, doubleQuoted, singleQuoted, body, afterAnchor] of html.matchAll(ANCHOR_PATTERN)) {
      const href = new URL(decodeHtmlEntities(doubleQuoted ?? singleQuoted), new URL(listPage, BASE_URL));
      if (!/\.pdf$/i.test(href.pathname)) continue;
      const pdfPath = officialPath(href);
      const anchorText = htmlText(body);
      const sizeMatch = sizePattern.exec(anchorText);
      const rawText = anchorText.replace(sizePattern, "").trim();
      const inlineMatch = /[（(]([^）)]*(?:訂正|改訂|修正)[^）)]*)[）)]/.exec(rawText);
      const baseName = (inlineMatch ? rawText.replace(inlineMatch[0], "") : rawText).trim();
      const trailing = htmlText(afterAnchor);
      const entry = {
        pageFile: file,
        listPage,
        pdfPath,
        pdfSize: sizeMatch ? sizeMatch[1] + sizeMatch[2].toUpperCase() : null,
        linkText: rawText,
        baseName,
        inlineCorrection: null,
        rename: null,
      };

      if (inlineMatch) {
        const date = japaneseDate(inlineMatch[1]);
        if (!date) throw new Error("Missing inline correction date on " + file + ": " + rawText);
        entry.inlineCorrection = makeCorrection(date.iso, inlineMatch[1], rawText, listPage, excelPublishedDate);
      }

      const previousName = /訂正前の名称[：:]\s*([^）)]+)/.exec(trailing)?.[1]?.trim();
      if (previousName) {
        const date = japaneseDate(trailing);
        if (!date) throw new Error("Missing name correction date on " + file + ": " + trailing);
        const correction = makeCorrection(
          date.iso, date.label + " 名称訂正あり", baseName + " " + trailing, listPage, excelPublishedDate, true
        );
        entry.rename = { oldName: previousName, newName: baseName, correction };
        if (previousName !== baseName) registerPdf(previousName, entry);
      }

      if (entry.inlineCorrection?.afterExcelPublish || entry.rename?.correction.afterExcelPublish) {
        inlinePostEntries.push(entry);
      }
      registerPdf(baseName, entry);
    }
  }

  return { excelPublishedDate, teikiUpdatedDate, fetchedAt, teikiBrokenLinks, topCorrectionsByOrg, inlinePostEntries, pdfLinksByOrg };
}

function pageUpdatedDate(html, page) {
  const text = /更新日付\s*[：:]\s*([^<]+)/.exec(html)?.[1] || "";
  const date = japaneseDate(text);
  if (!date) throw new Error("Missing or invalid updated date on " + page);
  return date.iso;
}

function matchOrgCorrections(pageInfo, orgName, primaryPdf, candidates, matchedTop, matchedInline) {
  const names = new Set([orgName, primaryPdf.baseName, primaryPdf.rename?.oldName].filter(Boolean).map(normalizeMatchKey));
  const top = [...names].flatMap((name) => pageInfo.topCorrectionsByOrg.get(name) || []);
  for (const entry of top) {
    if (matchedTop.has(entry)) throw new Error("Correction notice matches several organizations: " + entry.name);
    matchedTop.add(entry);
  }

  const local = [];
  for (const entry of new Set([primaryPdf, ...candidates])) {
    if (entry.pdfPath !== primaryPdf.pdfPath) continue;
    local.push(...[entry.inlineCorrection, entry.rename?.correction].filter(Boolean));
    matchedInline.add(entry);
  }
  const postDates = (items) => [...new Set(items.filter((item) => item.afterExcelPublish).map((item) => item.date))].sort();
  const topCorrections = top.map(({ correction }) => correction);
  const topDates = postDates(topCorrections);
  const inlineDates = postDates(local);
  if (topDates.join() !== inlineDates.join()) {
    throw new Error("Post-Excel correction mismatch for " + orgName + ": top [" + topDates + "], PDF list [" + inlineDates + "]");
  }

  const corrections = new Map();
  for (const corr of local) {
    const key = corr.date + ":" + corr.type;
    if (!corrections.has(key)) corrections.set(key, corr);
  }
  for (const corr of topCorrections) {
    corrections.set(corr.date + ":" + corr.type, corr);
  }
  return [...corrections.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function findPdfCandidates(pdfLinksByOrg, orgName) {
  const exact = pdfLinksByOrg.get(orgName);
  if (exact && exact.length > 0) {
    const isRename = exact.some((entry) => entry.rename?.oldName === orgName);
    return { candidates: exact, matchMode: isRename ? "name-correction" : "exact" };
  }

  const normalizedCandidates = (name) => {
    const key = normalizeMatchKey(name);
    const entries = [...pdfLinksByOrg].filter(([label]) => normalizeMatchKey(label) === key);
    return [...new Set(entries.flatMap(([, candidates]) => candidates))];
  };
  const normalized = normalizedCandidates(orgName);
  if (normalized.length > 0) return { candidates: normalized, matchMode: "normalized" };

  const stripped = orgName.replace(/（[^）]*）$/, "").trim();
  if (stripped && stripped !== orgName) {
    const candidates = normalizedCandidates(stripped);
    if (candidates.length > 0) return { candidates, matchMode: "stripped-parenthesis" };
  }

  const alias = VERIFIED_PDF_NAME_ALIASES[orgName];
  if (alias) {
    const candidates = normalizedCandidates(alias);
    if (candidates.length > 0) return { candidates, matchMode: "verified-alias" };
  }

  return { candidates: [], matchMode: "none" };
}

function makeStableId(idPrefix, category, excelName) {
  const digest = createHash("sha256").update(category + "\0" + excelName).digest("hex");
  return `${idPrefix}-${digest.slice(0, 12)}`;
}

function classifyMechanicalRegion(category, orgName, normalizedOffice, district) {
  const regions = new Set();
  const areaTags = new Set();
  const aliases = new Set();
  const partyBranch = category === "政党の支部";
  const party = extractPartyName(category, orgName);
  const branchName = party ? orgName.slice(party.length).replace(/^青森県/, "") : "";
  const municipalityNames = branchName.normalize("NFKC")
    .replace(/(?:第[一二三四五六七八九十\d]+)?(?:総)?支部$/, "").split("・");

  if (partyBranch) {
    if (district) {
      district.regions.forEach((region) => regions.add(region));
      areaTags.add(district.tag);
    }
    for (const r of PARTY_LOCAL_REGION_RULES) {
      if (r.re.test(orgName)) {
        r.regions.forEach((x) => regions.add(x));
        areaTags.add(r.tag);
        (r.aliases || []).forEach((a) => aliases.add(a));
      }
    }
  }

  for (const r of MUNICIPALITY_RULES) {
    const isMunicipality = partyBranch ? municipalityNames.includes(r.kw) : orgName.includes(r.kw);
    if (isMunicipality) {
      regions.add(r.region);
      areaTags.add(r.tag);
      (r.aliases || []).forEach((a) => aliases.add(a));
    }
  }

  if (partyBranch) {
    for (const r of BRANCH_SUFFIX_MUNI_RULES) {
      if (branchName === r.kw) {
        regions.add(r.region);
        areaTags.add(r.tag);
        r.aliases.forEach((a) => aliases.add(a));
      }
    }
  }

  const prefectureWide = partyBranch &&
    /青森県(?:本部|支部連合会|総支部連合会|連合|委員会)$|青森県参議院選挙区/.test(orgName);
  if (regions.size === 0 && (prefectureWide || normalizedOffice === "県知事")) {
    regions.add("全県");
    areaTags.add("全県");
  }

  return {
    regions: Array.from(regions),
    areaTags: Array.from(areaTags),
    aliases: Array.from(aliases),
    tagSource: regions.size > 0 ? "auto" : "none",
  };
}

// ---------- Main ----------
function buildData(cacheDir, { allowExcelDateChange, allowCountChange }) {
  const tagsConfig = JSON.parse(fs.readFileSync(TAGS_CONFIG_PATH, "utf8"));
  const personDict = tagsConfig.persons || {};
  const orgTagDict = tagsConfig.organizations || {};

  const pageInfo = parseOfficialPages(cacheDir, allowExcelDateChange);

  const usedIds = new Set();
  const dictionaryIds = new Set(Object.values(orgTagDict).map(({ id }) => id).filter(Boolean));

  const matchModeCounts = {};
  const missingPdfOrgs = [];
  const organizations = [];
  const uchiwakeMatchedKeysByCat = new Map();
  const matchedTopCorrections = new Set();
  const matchedInlineCorrections = new Set();
  const matchedPdfPaths = new Map();
  const districtById = new Map();
  const categoryCounts = {};

  // Pass 1: Extract all 748 organizations across all 4 existing categories
  for (const spec of CATEGORY_SPECS) {
    const toukatsuList = loadToukatsuList(cacheDir, spec.toukatsuFile);
    if (toukatsuList.length === 0 || (!allowCountChange && toukatsuList.length !== spec.expectedCount)) {
      throw new Error(`Organization count for ${spec.category}: expected ${spec.expectedCount}, got ${toukatsuList.length}`);
    }
    categoryCounts[spec.category] = toukatsuList.length;
    const uchiwakeMap = loadUchiwakeMap(cacheDir, spec.uchiwakeFile);
    const matchedUchiKeys = new Set();
    uchiwakeMatchedKeysByCat.set(spec.category, { map: uchiwakeMap, matched: matchedUchiKeys });

    for (const rec of toukatsuList) {
      // Strict 7-identity arithmetic verification
      verifyToukatsuMath(rec);

      const { candidates: pdfCandidates, matchMode } = findPdfCandidates(pageInfo.pdfLinksByOrg, rec.excelName);
      matchModeCounts[matchMode] = (matchModeCounts[matchMode] || 0) + 1;

      const preferredPdfs = pdfCandidates.filter((entry) => spec.preferredPages.includes(entry.pageFile));
      const eligiblePdfs = preferredPdfs.length > 0 ? preferredPdfs : pdfCandidates;
      const primaryPdf = eligiblePdfs[0];

      if (!primaryPdf) {
        missingPdfOrgs.push({ category: spec.category, name: rec.excelName });
        continue;
      }
      if (new Set(eligiblePdfs.map(({ pdfPath }) => pdfPath)).size > 1) {
        throw new Error(`Conflicting PDF matches for ${rec.excelName}: ${eligiblePdfs.map((entry) => entry.pdfPath).join(", ")}`);
      }
      if (matchedPdfPaths.has(primaryPdf.pdfPath)) {
        throw new Error(`PDF matched more than once: ${primaryPdf.pdfPath} (${matchedPdfPaths.get(primaryPdf.pdfPath)}, ${rec.excelName})`);
      }
      matchedPdfPaths.set(primaryPdf.pdfPath, rec.excelName);

      const corrList = matchOrgCorrections(
        pageInfo, rec.excelName, primaryPdf, pdfCandidates, matchedTopCorrections, matchedInlineCorrections
      );

      // Details can be split between the names before and after a correction.
      const renameInfo = primaryPdf.rename || pdfCandidates.find((entry) => entry.pdfPath === primaryPdf.pdfPath && entry.rename)?.rename;
      const detailNames = new Set([rec.excelName, renameInfo?.oldName, renameInfo?.newName]);
      const detailBuckets = [];
      for (const name of detailNames) {
        if (!uchiwakeMap.has(name)) continue;
        if (matchedUchiKeys.has(name)) throw new Error(`Detail name matches more than one organization in ${spec.category}: ${name}`);
        detailBuckets.push(uchiwakeMap.get(name));
        matchedUchiKeys.add(name);
      }
      const mergedDetails = mergeDetails(detailBuckets);
      verifyDetailsTotals(rec, mergedDetails);
      const { compact: compactDetailObj, count: uchiwakeCount } = compactDetails(mergedDetails);

      const relatedOfficialName = rec.candidateName || rec.shikinHolder || null;
      const rawOffice = rec.candidateOffice || rec.shikinOffice || null;
      const normalizedOffice = rawOffice ? OFFICE_NORMALIZATION[rawOffice] || rawOffice : null;
      const party = extractPartyName(spec.category, rec.excelName);
      const nameForRegion = renameInfo?.newName || rec.excelName;
      const district = party ? HOUSE_DISTRICTS.find((rule) => rule.re.test(nameForRegion.normalize("NFKC"))) : null;

      // Region tags: dictionary takes priority; otherwise 100% deterministic mechanical rules
      const tagEntry = orgTagDict[rec.excelName] || null;
      let regions = [];
      let areaTags = [];
      let tagSource = "none";
      let personId = null;
      let personLabel = null;
      let kana = "";
      const aliasSet = new Set();

      if (tagEntry) {
        regions = [...(tagEntry.regions || [])];
        areaTags = [...(tagEntry.areaTags || [])];
        tagSource = "dictionary";
        personId = tagEntry.personId || null;
        const pInfo = personId ? personDict[personId] || null : null;
        personLabel = pInfo ? pInfo.name : null;
        kana = tagEntry.kana || "";
        for (const a of tagEntry.searchAliases || []) aliasSet.add(a);
        if (pInfo) {
          aliasSet.add(pInfo.name);
          for (const a of pInfo.aliases || []) aliasSet.add(a);
        }
      } else {
        const mech = classifyMechanicalRegion(spec.category, nameForRegion, normalizedOffice, district);
        regions = mech.regions;
        areaTags = mech.areaTags;
        tagSource = mech.tagSource;
        for (const a of mech.aliases) aliasSet.add(a);
      }
      const aliasDistrict = district || HOUSE_DISTRICTS.find((rule) => areaTags.includes(rule.tag));
      for (const alias of aliasDistrict?.aliases || []) aliasSet.add(alias);

      for (const name of [renameInfo?.oldName, renameInfo?.newName, primaryPdf.baseName]) {
        if (name && name !== rec.excelName) aliasSet.add(name);
      }
      const id = tagEntry?.id || makeStableId(spec.idPrefix, spec.category, rec.excelName);
      if (!/^[\da-z_-]+$/i.test(id) || usedIds.has(id) || (!tagEntry?.id && dictionaryIds.has(id))) {
        throw new Error(`Invalid or duplicate organization ID for ${rec.excelName}: ${id}`);
      }
      usedIds.add(id);
      if (district) districtById.set(id, district);

      const additionalListPages = [...new Set(pdfCandidates
        .filter((entry) => entry.pdfPath === primaryPdf.pdfPath && entry.listPage !== primaryPdf.listPage)
        .map((entry) => entry.listPage))];

      const compactIncome = compactNonZeroObj(rec.incomeBreakdown);
      const compactExpense = compactExpenseBreakdown(rec.expenseBreakdown);

      const orgObj = {
        id,
        name: rec.excelName,
        category: spec.category,
        reportDate: rec.reportDate,
        summary: rec.summary,
        ...(compactIncome ? { incomeBreakdown: compactIncome } : {}),
        ...(compactExpense ? { expenseBreakdown: compactExpense } : {}),
        flags: {
          hasCorrection: corrList.length > 0,
          hasPostExcelCorrection: corrList.some((c) => c.afterExcelPublish),
          hasUchiwake: uchiwakeCount > 0,
          hasCurrentIncome: rec.summary.currentIncome > 0,
          uchiwakeCount,
        },
        auxTags: {
          regions,
          areaTags,
          tagSource,
        },
        sources: {
          pdfPath: primaryPdf.pdfPath,
          pdfSize: primaryPdf.pdfSize,
          listPage: primaryPdf.listPage,
          ...(primaryPdf.linkText !== rec.excelName ? { pdfLinkText: primaryPdf.linkText } : {}),
          ...(additionalListPages.length > 0 ? { additionalListPages } : {}),
          ...(pageInfo.teikiBrokenLinks.has(primaryPdf.pageFile) ? { directOfficialListNote: true } : {}),
        },
      };

      if (kana) orgObj.kana = kana;
      if (normalizedOffice) orgObj.office = normalizedOffice;
      if (rawOffice && rawOffice !== normalizedOffice) orgObj.officeRaw = rawOffice;
      if (party) orgObj.party = party;
      if (rec.kokkaiType) orgObj.kokkaiRelation = rec.kokkaiType;
      if (relatedOfficialName) {
        orgObj.relatedOfficial = {
          name: relatedOfficialName,
          office: normalizedOffice,
          isShikinKanri: Boolean(rec.shikinHolder),
        };
      }
      if (personId) orgObj.auxTags.personId = personId;
      if (personLabel) orgObj.auxTags.personLabel = personLabel;
      if (aliasSet.size > 0) orgObj.auxTags.searchAliases = Array.from(aliasSet);
      if (corrList.length > 0) orgObj.corrections = corrList;
      if (renameInfo) {
        orgObj.renamedTo = renameInfo.newName;
        orgObj.renamedDate = renameInfo.correction.date;
      }
      if (compactDetailObj) orgObj.details = compactDetailObj;

      organizations.push(orgObj);
    }
  }

  if (missingPdfOrgs.length > 0) {
    throw new Error(`Unmatched PDFs (${missingPdfOrgs.length}): ${JSON.stringify(missingPdfOrgs)}`);
  }
  if (!allowCountChange && organizations.length !== EXPECTED_ORGANIZATION_COUNT) {
    throw new Error(`Total organization count: expected ${EXPECTED_ORGANIZATION_COUNT}, got ${organizations.length}`);
  }
  const unmatchedTop = [...pageInfo.topCorrectionsByOrg.values()].flat().filter((entry) => !matchedTopCorrections.has(entry));
  if (unmatchedTop.length > 0) {
    throw new Error(`Unmatched top-page correction notices: ${unmatchedTop.map(({ name }) => name).join(", ")}`);
  }
  const unmatchedInline = pageInfo.inlinePostEntries.filter((entry) => !matchedInlineCorrections.has(entry));
  if (unmatchedInline.length > 0) {
    throw new Error(`Unmatched post-Excel inline corrections: ${unmatchedInline.map(({ linkText }) => linkText).join(", ")}`);
  }

  // Pass 2: Inherit only an unambiguous House district backed by an explicit branch name.
  const districtByHolder = new Map();
  for (const org of organizations) {
    const district = districtById.get(org.id);
    if (!district || !org.relatedOfficial?.name || org.office !== "衆議院議員") continue;
    const key = normalizePersonName(org.relatedOfficial.name);
    if (!districtByHolder.has(key)) districtByHolder.set(key, new Set());
    districtByHolder.get(key).add(district);
  }
  let inheritedCount = 0;
  for (const org of organizations) {
    if (org.auxTags.tagSource !== "none" || org.office !== "衆議院議員" || !org.relatedOfficial?.name) continue;
    const districts = districtByHolder.get(normalizePersonName(org.relatedOfficial.name));
    if (districts?.size !== 1) continue;
    const [district] = districts;
    org.auxTags.regions = [...district.regions];
    org.auxTags.areaTags = [district.tag];
    org.auxTags.searchAliases = [...new Set([...(org.auxTags.searchAliases || []), ...district.aliases])];
    org.auxTags.tagSource = "auto";
    inheritedCount++;
  }

  // Pass 3: Populate mutual relatedOrgs using BOTH dictionary personId AND official Excel holder name
  const groupKeyByOrg = new Map();
  const holderToGroupKey = new Map();
  for (const org of organizations) {
    if (org.auxTags.personId && org.relatedOfficial?.name) {
      holderToGroupKey.set(normalizePersonName(org.relatedOfficial.name), `dict:${org.auxTags.personId}`);
    }
  }
  for (const org of organizations) {
    if (org.auxTags.personId) {
      groupKeyByOrg.set(org.id, `dict:${org.auxTags.personId}`);
    } else if (org.relatedOfficial?.name) {
      const hKey = normalizePersonName(org.relatedOfficial.name);
      groupKeyByOrg.set(org.id, holderToGroupKey.get(hKey) || `official:${hKey}`);
    }
  }

  const byGroup = new Map();
  for (const org of organizations) {
    const gk = groupKeyByOrg.get(org.id);
    if (!gk) continue;
    if (!byGroup.has(gk)) byGroup.set(gk, []);
    byGroup.get(gk).push(org);
  }
  for (const group of byGroup.values()) {
    if (group.length < 2) continue;
    for (const org of group) {
      const holder = normalizePersonName(org.relatedOfficial?.name);
      org.relatedOrgs = group
        .filter((other) => other.id !== org.id)
        .map((other) => {
          const sameDictionaryId = org.auxTags.personId && org.auxTags.personId === other.auxTags.personId;
          const sameOfficialName = holder && holder === normalizePersonName(other.relatedOfficial?.name);
          return {
            id: other.id,
            name: other.name,
            category: other.category,
            linkSource: !sameDictionaryId && sameOfficialName ? "official-name" : "dictionary",
          };
        });
    }
  }

  // Audit uchiwake orphans (must be 0!)
  const uchiwakeOrphans = [];
  for (const [cat, { map, matched }] of uchiwakeMatchedKeysByCat.entries()) {
    for (const k of map.keys()) {
      if (!matched.has(k)) uchiwakeOrphans.push({ cat, k });
    }
  }
  if (uchiwakeOrphans.length > 0) {
    throw new Error(`Unmatched uchiwake entries found: ${JSON.stringify(uchiwakeOrphans)}`);
  }

  const categorySources = {};
  for (const spec of CATEGORY_SPECS) {
    categorySources[spec.category] = {
      toukatsuExcelName: spec.toukatsuFile,
      uchiwakeExcelName: spec.uchiwakeFile,
    };
  }

  const tagCounts = { dictionary: 0, auto: 0, none: 0 };
  for (const o of organizations) tagCounts[o.auxTags.tagSource]++;
  const postCorrCount = organizations.filter((o) => o.flags.hasPostExcelCorrection).length;
  const totalCorrCount = organizations.filter((o) => o.flags.hasCorrection).length;

  const output = {
    meta: {
      title: "青森県 政治資金収支報告書 索引（令和7年分）",
      targetYear: "令和7年分（2025年）",
      scopeNote: `現存4区分・全${organizations.length}団体（政党の支部・国会議員関係・資金管理団体・その他の政治団体）を全件収録`,
      sourceAuthority: "青森県選挙管理委員会",
      sourceBaseUrl: BASE_URL,
      regularPublishedDate: OFFICIAL_EXCEL_PUBLISHED_DATE,
      excelPublishedDate: pageInfo.excelPublishedDate,
      teikiUpdatedDate: pageInfo.teikiUpdatedDate,
      fetchedAt: pageInfo.fetchedAt,
      teikiBrokenLinks: [...pageInfo.teikiBrokenLinks],
      generatedAt: new Date().toISOString().slice(0, 10),
      categoryOrder: CATEGORY_ORDER,
      categorySources,
      regions: tagsConfig._meta?.regions || [],
      sourcePages: {
        summaryUrl: BASE_URL + "gaiyou7.html",
        reportsUrl: BASE_URL + "R7_teiki.html",
      },
    },
    organizations,
  };

  return {
    output, categoryCounts, matchModeCounts, totalCorrCount, postCorrCount, tagCounts, inheritedCount,
    linkedGroupCount: [...byGroup.values()].filter((group) => group.length >= 2).length,
    grantsToOrgCount: organizations.filter((org) => org.expenseBreakdown?.political?.grantsToOrg !== undefined).length,
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const options = {
    allowExcelDateChange: args.has("--allow-excel-date-change"),
    allowCountChange: args.has("--allow-count-change"),
  };
  const staging = args.has("--fetch") ? await fetchOfficialCache() : null;
  const lockDir = path.join(CACHE_ROOT, ".r07-build-lock");
  let locked = false;
  const temporaryOutput = `${OUTPUT_PATH}.${randomUUID()}.tmp`;
  let build;
  let jsonStr;
  try {
    fs.mkdirSync(CACHE_ROOT, { recursive: true });
    try {
      fs.mkdirSync(lockDir);
      locked = true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      throw new Error(`Another r07 build holds ${lockDir}`, { cause: error });
    }
    build = buildData(staging || CACHE_DIR, options);
    jsonStr = JSON.stringify(build.output);
    fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
    fs.writeFileSync(temporaryOutput, jsonStr + "\n", { encoding: "utf8", flag: "wx" });
    if (staging) publishFetchedCache(staging, temporaryOutput);
    else fs.renameSync(temporaryOutput, OUTPUT_PATH);
  } finally {
    try {
      fs.rmSync(temporaryOutput, { force: true });
      if (staging) removeTemporaryCache(staging);
    } finally {
      if (locked) fs.rmdirSync(lockDir);
    }
  }

  const {
    output, categoryCounts, matchModeCounts, totalCorrCount, postCorrCount, tagCounts, inheritedCount,
    linkedGroupCount, grantsToOrgCount,
  } = build;
  const sizeKb = (Buffer.byteLength(jsonStr, "utf8") / 1024).toFixed(1);
  const gzipKb = (zlib.gzipSync(jsonStr).length / 1024).toFixed(1);

  console.log(`Generated ${OUTPUT_PATH}`);
  console.log(`  Organizations: ${output.organizations.length} (7-identity math checks: 100% PASS, 0 errors)`, categoryCounts);
  console.log("  PDF match modes:", matchModeCounts, "Missing PDFs: 0");
  console.log("  Uchiwake orphans: 0; detail totals verified");
  console.log(`  Corrections: ${totalCorrCount} total (${postCorrCount} post-Excel); top/list dates verified`);
  console.log(`  Region tagging: dictionary=${tagCounts.dictionary}, auto=${tagCounts.auto} (incl. ${inheritedCount} same-holder inherited), unset=${tagCounts.none}`);
  console.log(`  Mutual related-org groups: ${linkedGroupCount}`);
  console.log(`  Organizations with grantsToOrg: ${grantsToOrgCount}`);
  console.log(`  JSON size: ${sizeKb} KB raw (${gzipKb} KB gzipped)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
