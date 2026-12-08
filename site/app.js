(function () {
  "use strict";

  const DATA_URL = "data/reports_r07.json";
  const OFFICE_NONE = "__none__";
  const REGION_UNSET = "__unset__";

  const OFFICE_ORDER = [
    "衆議院議員",
    "参議院議員",
    "県知事",
    "県議会議員",
    "市長",
    "市議会議員",
    "町長",
    "村長",
    OFFICE_NONE,
  ];

  const state = {
    meta: null,
    organizations: [],
    orgById: new Map(),
    query: "",
    category: "all",
    region: "all",
    office: "all",
    party: "all",
    flagCorrection: false,
    flagUchiwake: false,
    flagCurrentIncome: false,
    page: 1,
    pageSize: 30,
    expandedIds: new Set(),
    highlightId: null,
    highlightTimer: null,
    brokenListPages: null,
    lastFiltered: [],
    isComposing: false,
  };

  const els = {
    scopeBanner: document.getElementById("scope-banner-text"),
    searchInput: document.getElementById("search-input"),
    clearFilters: document.getElementById("clear-filters"),
    filterAxes: document.getElementById("filter-axes"),
    flagCorrection: document.getElementById("flag-correction"),
    flagUchiwake: document.getElementById("flag-uchiwake"),
    flagCurrentIncome: document.getElementById("flag-current-income"),
    resultsCount: document.getElementById("results-count"),
    pageSizeSelect: document.getElementById("page-size-select"),
    paginationTop: document.getElementById("pagination-top"),
    paginationBottom: document.getElementById("pagination-bottom"),
    orgList: document.getElementById("org-list"),
    expandAllBtn: document.getElementById("expand-all-btn"),
    collapseAllBtn: document.getElementById("collapse-all-btn"),
    filterPanel: document.getElementById("filter-panel"),
    filterToggle: document.getElementById("filter-toggle"),
    guideBrokenLinkNote: document.getElementById("guide-broken-link-note"),
    contactBox: document.getElementById("contact-box"),
  };

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatYen(amount) {
    const n = Number(amount) || 0;
    return `${n.toLocaleString("ja-JP")}円`;
  }

  function formatDateJp(isoDate) {
    if (!isoDate) return "—";
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
    if (!m) return isoDate;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (y >= 2019) {
      const r = y - 2018;
      return `${y}年${mo}月${d}日（令和${r}年${mo}月${d}日）`;
    }
    return `${y}年${mo}月${d}日`;
  }

  function formatShortDateJp(isoDate) {
    if (!isoDate) return "—";
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
    if (!m) return isoDate;
    return `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日`;
  }

  // 検索の照合にだけ使う異体字の統一表（画面の表示は公式表記のまま）
  const VARIANT_CHARS = {
    髙: "高", "\uFA11": "崎", 嵜: "崎", 櫻: "桜", 鰺: "鯵", 齊: "斉", 齋: "斉", 斎: "斉",
    邊: "辺", 邉: "辺", 廣: "広", 澤: "沢", 濱: "浜", 濵: "浜", 眞: "真", 惠: "恵",
    德: "徳", 瀨: "瀬", 嶋: "島", 嶌: "島", 國: "国", 榮: "栄", 實: "実", 瀧: "滝",
    "\u{20BB7}": "吉", ヶ: "ケ", ヵ: "カ",
  };
  const VARIANT_RE = new RegExp(`[${Object.keys(VARIANT_CHARS).join("")}]`, "gu");

  function normalizeText(str) {
    return String(str ?? "")
      .replace(/[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu, "")
      .normalize("NFKC")
      .replace(VARIANT_RE, (ch) => VARIANT_CHARS[ch])
      .replace(/[\u30A1-\u30F6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  // 個人の氏名・住所は検索対象にしない。区分が団体・法人と明記された行だけを対象にする
  function isOrganizationPayer(type) {
    const t = String(type ?? "");
    return /団体|法人/.test(t) && !t.includes("個人");
  }

  // "YYYY-MM-DD" または日時文字列を、日本時間の "YYYY-MM-DD" にする
  function toJstDate(value) {
    const s = String(value ?? "");
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const t = Date.parse(s);
    if (Number.isNaN(t)) return "";
    return new Date(t + 9 * 3600 * 1000).toISOString().slice(0, 10);
  }

  function getDataDate() {
    const m = state.meta || {};
    const fetched = toJstDate(m.fetchedAt);
    if (fetched) return { date: fetched, label: "データ取得日" };
    return { date: toJstDate(m.generatedAt), label: "データ生成日" };
  }

  function asOfText() {
    const { date } = getDataDate();
    return date ? `${formatShortDateJp(date)}時点` : "";
  }

  function pageFileName(value) {
    return String(value ?? "").split(/[?#]/)[0].split("/").pop();
  }

  // meta.teikiBrokenLinks（文字列またはオブジェクトの配列）を一覧ページ名の集合にする。未設定なら null
  function buildBrokenListPages(meta) {
    if (!Array.isArray(meta?.teikiBrokenLinks)) return null;
    const pages = new Set();
    for (const entry of meta.teikiBrokenLinks) {
      const values = typeof entry === "string" ? [entry] : Object.values(entry || {});
      for (const v of values) {
        if (typeof v !== "string" || !/\.html/.test(v)) continue;
        const name = pageFileName(v);
        pages.add(name);
        pages.add(name.replace(/_01(?=\.html$)/, ""));
      }
    }
    return pages;
  }

  function hasBrokenTeikiLink(org) {
    if (state.brokenListPages) {
      return state.brokenListPages.has(pageFileName(org.sources?.listPage));
    }
    return Boolean(org.sources?.directOfficialListNote);
  }

  function correctionType(corr) {
    if (["post-excel-revision", "pre-publish-rename", "other-revision"].includes(corr.type)) {
      return corr.type;
    }
    return corr.afterExcelPublish ? "post-excel-revision" : "pre-publish-rename";
  }

  function prefersReducedMotion() {
    return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  }

  function scrollToElement(el, { instant = false } = {}) {
    el.scrollIntoView({ behavior: instant || prefersReducedMotion() ? "auto" : "smooth", block: "start" });
  }

  function focusOrgHeading(id) {
    document.getElementById(`heading-${id}`)?.focus({ preventScroll: true });
  }

  function resolveOrgSources(org) {
    const base = state.meta?.sourceBaseUrl || "https://www.pref.aomori.lg.jp/soshiki/senkan/";
    const catSrc = state.meta?.categorySources?.[org.category] || {};
    const s = org.sources || {};
    const toukatsuExcelName = s.toukatsuExcelName || catSrc.toukatsuExcelName || "";
    const uchiwakeExcelName = s.uchiwakeExcelName || catSrc.uchiwakeExcelName || "";
    const listPage = s.listPage || "R7_teiki.html";

    return {
      pdfUrl: s.pdfPath ? base + s.pdfPath : s.pdfUrl || null,
      pdfSize: s.pdfSize || null,
      pdfLinkText: s.pdfLinkText || org.name,
      listPageUrl: s.listPageUrl || base + listPage,
      additionalListPages: (s.additionalListPages || []).map((p) =>
        p.startsWith("http") ? p : base + p
      ),
      toukatsuExcelName,
      toukatsuExcelUrl: s.toukatsuExcelUrl || (toukatsuExcelName ? `${base}files2/${toukatsuExcelName}` : ""),
      uchiwakeExcelName,
      uchiwakeExcelUrl: s.uchiwakeExcelUrl || (uchiwakeExcelName ? `${base}files2/${uchiwakeExcelName}` : ""),
      directOfficialListNote: hasBrokenTeikiLink(org),
      pdfUnavailableFallback: Boolean(s.pdfUnavailableFallback),
    };
  }

  function buildSearchHaystack(org) {
    const d = org.details || {};
    const parts = [
      org.name,
      org.kana,
      org.category,
      org.office,
      org.officeRaw,
      org.party,
      org.kokkaiRelation,
      org.relatedOfficial?.name,
      org.relatedOfficial?.name?.replace(/\s+/g, ""),
      org.relatedOfficial?.office,
      org.renamedTo,
      org.sources?.pdfLinkText,
      ...(org.auxTags?.regions || []),
      ...(org.auxTags?.areaTags || []),
      ...(org.auxTags?.searchAliases || []),
      ...(org.relatedOrgs || []).map((r) => r.name),
      ...(org.corrections || []).map((c) => `${c.label} ${c.officialNotice}`),
      ...(d.donations || [])
        .filter((x) => isOrganizationPayer(x.donorType))
        .map((x) => `${x.donorType} ${x.donorName} ${x.address}`),
      ...(d.businessIncome || []).map((x) => x.kind),
      ...(d.grants || []).map((x) => x.sourceOrg),
      ...(d.otherIncome || []).map((x) => x.summary),
      ...(d.partySummaries || []).map((x) => `${x.name} ${x.venue}`),
      ...(d.partyReceipts || [])
        .filter((x) => isOrganizationPayer(x.payerType))
        .map((x) => `${x.payerType} ${x.payerName} ${x.address}`),
      ...(d.assets || []).map((x) => `${x.assetType} ${x.location || ""} ${x.item || ""} ${x.lender || ""}`),
    ];
    return normalizeText(parts.filter(Boolean).join(" "));
  }

  function getFilteredOrgs() {
    const tokens = normalizeText(state.query)
      .split(" ")
      .filter(Boolean);

    return state.organizations.filter((org) => {
      if (state.category !== "all" && org.category !== state.category) {
        return false;
      }
      if (state.region !== "all") {
        const regions = org.auxTags?.regions || [];
        if (state.region === REGION_UNSET) {
          if (regions.length > 0) return false;
        } else if (!regions.includes(state.region)) {
          return false;
        }
      }
      if (state.office !== "all") {
        const orgOffice = org.office || OFFICE_NONE;
        if (orgOffice !== state.office) return false;
      }
      if (state.party !== "all") {
        if (org.party !== state.party) return false;
      }
      if (state.flagCorrection && !org.flags?.hasCorrection) {
        return false;
      }
      if (state.flagUchiwake && !org.flags?.hasUchiwake) {
        return false;
      }
      if (state.flagCurrentIncome && !org.flags?.hasCurrentIncome) {
        return false;
      }
      if (tokens.length > 0) {
        for (const token of tokens) {
          if (!org._haystack.includes(token)) return false;
        }
      }
      return true;
    });
  }

  function getAxisOptions() {
    const categoryCounts = new Map();
    const regionCounts = new Map();
    const officeCounts = new Map();
    const partyCounts = new Map();
    let unsetRegionCount = 0;

    for (const org of state.organizations) {
      categoryCounts.set(org.category, (categoryCounts.get(org.category) || 0) + 1);

      const regs = org.auxTags?.regions || [];
      if (regs.length === 0) {
        unsetRegionCount++;
      } else {
        for (const r of regs) {
          regionCounts.set(r, (regionCounts.get(r) || 0) + 1);
        }
      }

      const offKey = org.office || OFFICE_NONE;
      officeCounts.set(offKey, (officeCounts.get(offKey) || 0) + 1);

      if (org.party) {
        partyCounts.set(org.party, (partyCounts.get(org.party) || 0) + 1);
      }
    }

    const catOrder = state.meta?.categoryOrder || Array.from(categoryCounts.keys());
    const categories = [
      { key: "all", label: "すべて", count: state.organizations.length },
      ...catOrder
        .filter((k) => categoryCounts.has(k))
        .map((k) => ({ key: k, label: k, count: categoryCounts.get(k) })),
    ];

    const regionDefs = state.meta?.regions || [];
    const regions = [
      { key: "all", label: "全地域", count: state.organizations.length },
      ...regionDefs
        .filter((r) => regionCounts.has(r.key))
        .map((r) => ({ key: r.key, label: r.label, count: regionCounts.get(r.key) })),
    ];
    if (unsetRegionCount > 0) {
      regions.push({
        key: REGION_UNSET,
        label: "地域未設定",
        count: unsetRegionCount,
      });
    }

    const officeKeys = Array.from(officeCounts.keys()).sort((a, b) => {
      const ia = OFFICE_ORDER.indexOf(a);
      const ib = OFFICE_ORDER.indexOf(b);
      if (ia === -1 && ib === -1) return a.localeCompare(b, "ja");
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    });
    const offices = [
      { key: "all", label: "すべて", count: state.organizations.length },
      ...officeKeys.map((k) => ({
        key: k,
        label: k === OFFICE_NONE ? "記載なし（政党の支部・その他等）" : k,
        shortLabel: k === OFFICE_NONE ? "記載なし" : k,
        count: officeCounts.get(k),
      })),
    ];

    const parties = [
      { key: "all", label: "指定なし", count: state.organizations.length },
      ...Array.from(partyCounts.entries())
        .sort((a, b) => a[0].localeCompare(b[0], "ja"))
        .map(([k, count]) => ({ key: k, label: k, count })),
    ];

    return { categories, regions, offices, parties, unsetRegionCount };
  }

  function renderChipGroup(axis, options, currentVal) {
    return `
      <div class="chip-group" role="group" aria-labelledby="filter-label-${escapeHtml(axis)}">
        ${options
          .map(
            (opt) => `
          <button
            type="button"
            class="chip-btn"
            data-axis="${escapeHtml(axis)}"
            data-value="${escapeHtml(opt.key)}"
            aria-pressed="${String(currentVal === opt.key)}"
          >
            ${escapeHtml(opt.shortLabel || opt.label)}<span class="chip-count">(${opt.count})</span>
          </button>`
          )
          .join("")}
      </div>`;
  }

  function renderSelectControl(id, axis, label, subNote, options, currentVal) {
    return `
      <div class="select-field">
        <label for="${escapeHtml(id)}" class="filter-label">
          ${escapeHtml(label)}
          ${subNote ? `<span class="filter-subnote">${escapeHtml(subNote)}</span>` : ""}
        </label>
        <select id="${escapeHtml(id)}" class="filter-select" data-axis="${escapeHtml(axis)}">
          ${options
            .map(
              (opt) => `
            <option value="${escapeHtml(opt.key)}"${currentVal === opt.key ? " selected" : ""}>
              ${escapeHtml(opt.label)}（${opt.count}件）
            </option>`
            )
            .join("")}
        </select>
      </div>`;
  }

  function renderFilterAxes() {
    const { categories, regions, offices, parties, unsetRegionCount } = getAxisOptions();

    const categoryBlock = `
      <div class="filter-block">
        <span class="filter-label" id="filter-label-category">政治団体の区分 <span class="filter-subnote">公式Excel</span></span>
        ${renderChipGroup("category", categories, state.category)}
      </div>`;

    const regionBlock = `
      <div class="filter-block">
        <span class="filter-label" id="filter-label-region">地域（県内6区分・全県・未設定） <span class="filter-subnote">検索補助タグ・広域団体は複数地域に該当</span></span>
        ${renderChipGroup("region", regions, state.region)}
        <p class="filter-region-note">※公式Excelに所在地欄がないため、外部辞書登録分および名称・公式項目から確実に判定できる市町村・選挙区・全県団体のみ地域を付与しています。未確認の${unsetRegionCount}団体は推測せず「地域未設定」としています。「全県」も確認できた一部の団体のみです。特定の地域を選ぶと「全県」の団体は表示対象から外れます。</p>
      </div>`;

    const secondaryHtml = `
      <div class="filter-select-grid">
        ${renderSelectControl(
          "select-office",
          "office",
          "公職の種類",
          "公式Excel・届出時",
          offices,
          state.office
        )}
        ${renderSelectControl(
          "select-party",
          "party",
          "政党名",
          "公式Excel・政党の支部のみ",
          parties,
          state.party
        )}
      </div>`;

    els.filterAxes.innerHTML = categoryBlock + regionBlock + secondaryHtml;

    els.filterAxes.querySelectorAll("button[data-axis]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const axis = btn.getAttribute("data-axis");
        const val = btn.getAttribute("data-value") || "all";
        if (!axis) return;
        state[axis] = val;
        state.page = 1;
        renderFilterAxes();
        renderList();
        // 再描画で失われたフォーカスを、同じ条件のチップへ戻す
        Array.from(els.filterAxes.querySelectorAll("button[data-axis]"))
          .find((b) => b.getAttribute("data-axis") === axis && b.getAttribute("data-value") === val)
          ?.focus({ preventScroll: true });
      });
    });

    els.filterAxes.querySelectorAll("select[data-axis]").forEach((sel) => {
      sel.addEventListener("change", () => {
        const axis = sel.getAttribute("data-axis");
        if (!axis) return;
        state[axis] = sel.value || "all";
        state.page = 1;
        renderList();
      });
    });
  }

  function renderScopeBanner() {
    const m = state.meta;
    if (!m) return;
    const totalCorr = state.organizations.filter((o) => o.flags?.hasCorrection).length;
    const postCorr = state.organizations.filter((o) => o.flags?.hasPostExcelCorrection).length;
    els.scopeBanner.innerHTML = [
      `<strong>対象：${escapeHtml(m.targetYear)}</strong>（${escapeHtml(m.scopeNote)}／訂正履歴あり${totalCorr}団体［うち公表後訂正${postCorr}団体］）`,
      `／ 定期公表・公式Excel基準日：${escapeHtml(formatDateJp(m.excelPublishedDate))}`,
      `／ 定期公表ページ更新日：${escapeHtml(formatShortDateJp(m.teikiUpdatedDate))}`,
      getDataDate().date
        ? `／ ${getDataDate().label}：${escapeHtml(formatShortDateJp(getDataDate().date))}`
        : "",
    ].join(" ");
  }

  function renderGuideBrokenLinkNote() {
    if (!els.guideBrokenLinkNote) return;
    const affected = state.organizations.filter((o) => o._sources.directOfficialListNote);
    if (affected.length === 0) {
      els.guideBrokenLinkNote.textContent = "";
      return;
    }
    const parties = Array.from(new Set(affected.map((o) => o.party).filter(Boolean)));
    const target = parties.length > 0 ? parties.join("・") : "一部の団体";
    const asOf = asOfText();
    els.guideBrokenLinkNote.textContent = `なお、県選管の定期公表トップページから${target}の一覧ページへのリンクは404となっているため${
      asOf ? `（${asOf}）` : ""
    }、県選管サイト上で公開されている実体の一覧ページおよび各団体の公式PDFへ直接リンクしています。`;
  }

  // index.html の data-form-url / data-repo-url に https のURLを設定すると、フッターにリンクを表示する
  function initContactLinks() {
    const box = els.contactBox;
    if (!box) return;
    for (const [key, attr, label] of [
      ["form", "data-form-url", "訂正・お問い合わせフォーム"],
      ["repo", "data-repo-url", "GitHubリポジトリ（公開ソース・不具合の報告）"],
    ]) {
      const url = (box.getAttribute(attr) || "").trim();
      const slot = box.querySelector(`[data-contact-slot="${key}"]`);
      if (!slot || !url.startsWith("https://")) continue;
      const link = document.createElement("a");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = `${label} ↗`;
      slot.replaceChildren(link);
    }
  }

  function renderBreakdownRow(label, amount, options = {}) {
    const { isSub = false, isTotal = false, extra = "" } = options;
    const n = Number(amount) || 0;
    const cls = [
      isSub ? "sub-item" : "",
      isTotal ? "row-total" : "",
      !isTotal && n === 0 ? "is-zero" : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `
      <tr${cls ? ` class="${cls}"` : ""}>
        <th scope="row">${escapeHtml(label)}${extra ? ` <span class="text-muted">${escapeHtml(extra)}</span>` : ""}</th>
        <td class="num">${escapeHtml(formatYen(n))}</td>
      </tr>`;
  }

  function renderUchiwakeSections(org) {
    const d = org.details || {};
    const blocks = [];

    if (d.donations && d.donations.length > 0) {
      blocks.push(`
        <div>
          <h3 class="detail-section-title">寄附の内訳（内訳表Excel）</h3>
          <div class="table-wrap">
            <table class="ledger-table">
              <thead>
                <tr>
                  <th scope="col">区分</th>
                  <th scope="col">寄附者の氏名等</th>
                  <th scope="col">住所</th>
                  <th scope="col" class="num">金額</th>
                </tr>
              </thead>
              <tbody>
                ${d.donations
                  .map(
                    (row) => `
                  <tr>
                    <td>${escapeHtml(row.donorType)}</td>
                    <td>${escapeHtml(row.donorName)}</td>
                    <td>${escapeHtml(row.address)}</td>
                    <td class="num">${escapeHtml(formatYen(row.amount))}</td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
          <p class="detail-note">※政治資金規正法上、一定額を超える寄附などが個別明細として記載されるため、明細の合計は統括表の寄附総額と一致しない場合があります。詳しくは公式PDFをご参照ください。</p>
        </div>`);
    }

    if (d.grants && d.grants.length > 0) {
      blocks.push(`
        <div>
          <h3 class="detail-section-title">本部又は支部から供与された交付金に係る収入（内訳表Excel）</h3>
          <div class="table-wrap">
            <table class="ledger-table">
              <thead>
                <tr>
                  <th scope="col">交付元（公式表記：交付先）</th>
                  <th scope="col" class="num">金額</th>
                </tr>
              </thead>
              <tbody>
                ${d.grants
                  .map(
                    (row) => `
                  <tr>
                    <td>${escapeHtml(row.sourceOrg)}</td>
                    <td class="num">${escapeHtml(formatYen(row.amount))}</td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>`);
    }

    if (d.businessIncome && d.businessIncome.length > 0) {
      blocks.push(`
        <div>
          <h3 class="detail-section-title">事業収入の内訳（内訳表Excel）</h3>
          <div class="table-wrap">
            <table class="ledger-table">
              <thead>
                <tr>
                  <th scope="col">事業の種類</th>
                  <th scope="col" class="num">金額</th>
                </tr>
              </thead>
              <tbody>
                ${d.businessIncome
                  .map(
                    (row) => `
                  <tr>
                    <td>${escapeHtml(row.kind)}</td>
                    <td class="num">${escapeHtml(formatYen(row.amount))}</td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>`);
    }

    if (d.partySummaries && d.partySummaries.length > 0) {
      blocks.push(`
        <div>
          <h3 class="detail-section-title">特定パーティーの概要（内訳表Excel）</h3>
          <div class="table-wrap">
            <table class="ledger-table">
              <thead>
                <tr>
                  <th scope="col">パーティーの名称</th>
                  <th scope="col">開催場所</th>
                  <th scope="col" class="num">支払者数</th>
                  <th scope="col" class="num">対価収入金額</th>
                </tr>
              </thead>
              <tbody>
                ${d.partySummaries
                  .map(
                    (row) => `
                  <tr>
                    <td>${escapeHtml(row.name)}</td>
                    <td>${escapeHtml(row.venue || "—")}</td>
                    <td class="num">${escapeHtml(row.payers ? `${Number(row.payers).toLocaleString("ja-JP")}人` : "—")}</td>
                    <td class="num">${escapeHtml(formatYen(row.amount))}</td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>`);
    }

    if (d.partyReceipts && d.partyReceipts.length > 0) {
      blocks.push(`
        <div>
          <h3 class="detail-section-title">政治資金パーティーの対価に係る収入の内訳（内訳表Excel）</h3>
          <div class="table-wrap">
            <table class="ledger-table">
              <thead>
                <tr>
                  <th scope="col">区分</th>
                  <th scope="col">支払者の氏名等</th>
                  <th scope="col">住所</th>
                  <th scope="col" class="num">金額</th>
                </tr>
              </thead>
              <tbody>
                ${d.partyReceipts
                  .map(
                    (row) => `
                  <tr>
                    <td>${escapeHtml(row.payerType)}</td>
                    <td>${escapeHtml(row.payerName)}</td>
                    <td>${escapeHtml(row.address)}</td>
                    <td class="num">${escapeHtml(formatYen(row.amount))}</td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>`);
    }

    if (d.otherIncome && d.otherIncome.length > 0) {
      blocks.push(`
        <div>
          <h3 class="detail-section-title">その他の収入の内訳（内訳表Excel）</h3>
          <div class="table-wrap">
            <table class="ledger-table">
              <thead>
                <tr>
                  <th scope="col">摘要</th>
                  <th scope="col" class="num">金額</th>
                </tr>
              </thead>
              <tbody>
                ${d.otherIncome
                  .map(
                    (row) => `
                  <tr>
                    <td>${escapeHtml(row.summary)}</td>
                    <td class="num">${escapeHtml(formatYen(row.amount))}</td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>`);
    }

    if (d.assets && d.assets.length > 0) {
      blocks.push(`
        <div>
          <h3 class="detail-section-title">資産等の内訳（内訳表Excel）</h3>
          <div class="table-wrap">
            <table class="ledger-table">
              <thead>
                <tr>
                  <th scope="col">資産の区分</th>
                  <th scope="col">所在地・内容</th>
                  <th scope="col" class="num">面積等</th>
                  <th scope="col">取得年月日</th>
                  <th scope="col" class="num">取得の価格等</th>
                </tr>
              </thead>
              <tbody>
                ${d.assets
                  .map(
                    (row) => `
                  <tr>
                    <td>${escapeHtml(row.assetType)}</td>
                    <td>${escapeHtml(row.location || row.item || row.lender || "—")}</td>
                    <td class="num">${row.areaSqm != null ? `${escapeHtml(row.areaSqm)}㎡` : escapeHtml(row.quantity || "—")}</td>
                    <td>${escapeHtml(formatShortDateJp(row.acquisitionDate))}</td>
                    <td class="num">${escapeHtml(formatYen(row.acquisitionPrice ?? row.balance ?? 0))}</td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>`);
    }

    if (blocks.length === 0) {
      return `
        <div>
          <h3 class="detail-section-title">寄附等の内訳（内訳表Excel）</h3>
          <p class="detail-empty">公式の「寄附等の内訳」Excelには、この団体の個別記載はありません（詳細・領収書等は公式PDFをご確認ください）。</p>
        </div>`;
    }
    return blocks.join("");
  }

  const LINK_SOURCE_INFO = {
    dictionary: { short: "補助辞書", title: "検索補助辞書（config/org_tags.json）に基づくリンクです" },
    "official-name": { short: "氏名一致", title: "公式Excelに記載された氏名の一致に基づくリンクです" },
  };
  const LINK_SOURCE_UNKNOWN = "公式Excelの氏名一致、または検索補助辞書に基づくリンクです";

  function renderRelatedOrgsBox(org, compact = false) {
    if (!org.relatedOrgs || org.relatedOrgs.length === 0) return "";
    const linksHtml = org.relatedOrgs
      .map((rel) => {
        const info = Object.hasOwn(LINK_SOURCE_INFO, rel.linkSource) ? LINK_SOURCE_INFO[rel.linkSource] : null;
        return `
        <button
          type="button"
          class="related-org-link"
          data-jump-org="${escapeHtml(rel.id)}"
          title="${escapeHtml(info ? info.title : LINK_SOURCE_UNKNOWN)}"
        >
          ${escapeHtml(rel.name)}<span class="related-org-cat">（${escapeHtml(rel.category)}${
            info ? `・${escapeHtml(info.short)}` : ""
          }）</span>
        </button>`;
      })
      .join("");

    const label = "同じ氏名の届出者・候補者に関する団体（一部のみ）";

    if (compact) {
      return `
        <div class="related-orgs-inline" role="group" aria-label="${label}">
          <span class="related-orgs-label">${label}：</span>
          <div class="related-orgs-list">${linksHtml}</div>
        </div>`;
    }

    return `
      <div class="related-orgs-box">
        <p class="related-orgs-box-title">${label}</p>
        <div class="related-orgs-list">${linksHtml}</div>
        <p class="related-orgs-note">※関連リンクは、公式Excelの氏名一致または検索補助辞書で確認できた一部のみです。関連リンクがないことは、関連団体が存在しないことを意味しません。</p>
        <p class="related-orgs-note">※1人の政治家に複数団体が存在する場合、団体間の寄附・交付金移動により単純合算すると重複計上になるおそれがあります。</p>
      </div>`;
  }

  // aria-controls の参照先が常に存在するよう、閉じた状態でも空の枠を置く
  function renderDetailShell(org, isExpanded) {
    return `<div class="org-detail-panel" id="detail-${escapeHtml(org.id)}"${isExpanded ? "" : " hidden"}>${
      isExpanded ? renderDetailContent(org) : ""
    }</div>`;
  }

  function renderDetailContent(org) {
    const inc = org.incomeBreakdown || {};
    const op = org.expenseBreakdown?.operating || {};
    const pol = org.expenseBreakdown?.political || {};
    const src = org._sources;
    const corrections = org.corrections || [];
    const latestCorr = corrections.length > 0 ? corrections[corrections.length - 1] : null;
    const pdfLabel = latestCorr
      ? `公式PDFを開く（${latestCorr.label}${src.pdfSize ? `・${src.pdfSize}` : ""}）`
      : `公式PDFを開く${src.pdfSize ? `（${src.pdfSize}）` : ""}`;
    const hasLinkTextDiff =
      src.pdfLinkText &&
      src.pdfLinkText !== org.name &&
      !src.pdfLinkText.startsWith(org.name);

    return `
        <div class="detail-grid-two">
          <div>
            <h3 class="detail-section-title">本年収入の内訳（統括表Excel）</h3>
            <div class="table-wrap">
              <table class="ledger-table">
                <tbody>
                  ${renderBreakdownRow(
                    "個人の負担する党費・会費",
                    inc.duesAmount,
                    inc.duesMembers ? { extra: `（${Number(inc.duesMembers).toLocaleString("ja-JP")}人）` } : {}
                  )}
                  ${renderBreakdownRow("寄附 計", inc.donationTotal)}
                  ${renderBreakdownRow("個人からの寄附", inc.donationIndividual, { isSub: true })}
                  ${renderBreakdownRow("法人その他の団体からの寄附", inc.donationCorp, { isSub: true })}
                  ${renderBreakdownRow("政治団体からの寄附", inc.donationPolitical, { isSub: true })}
                  ${renderBreakdownRow("事業収入", inc.business)}
                  ${renderBreakdownRow("借入金", inc.loan)}
                  ${renderBreakdownRow("本部又は支部からの交付金", inc.grants)}
                  ${renderBreakdownRow("その他の収入", inc.other)}
                  ${renderBreakdownRow("本年収入額 合計", org.summary.currentIncome, { isTotal: true })}
                </tbody>
              </table>
            </div>
          </div>

          <div>
            <h3 class="detail-section-title">支出の内訳（統括表Excel）</h3>
            <div class="table-wrap">
              <table class="ledger-table">
                <tbody>
                  ${renderBreakdownRow("経常経費 計", op.total, { isTotal: true })}
                  ${renderBreakdownRow("人件費", op.personnel, { isSub: true })}
                  ${renderBreakdownRow("光熱水費", op.utilities, { isSub: true })}
                  ${renderBreakdownRow("備品・消耗品費", op.supplies, { isSub: true })}
                  ${renderBreakdownRow("事務所費", op.office, { isSub: true })}
                  ${renderBreakdownRow("政治活動費 計", pol.total, { isTotal: true })}
                  ${renderBreakdownRow("組織活動費", pol.organization, { isSub: true })}
                  ${renderBreakdownRow("選挙関係費", pol.election, { isSub: true })}
                  ${renderBreakdownRow("機関紙誌の発行その他の事業費", pol.businessTotal, { isSub: true })}
                  ${pol.publication ? renderBreakdownRow("└ 機関紙誌の発行事業費", pol.publication, { isSub: true }) : ""}
                  ${pol.propaganda ? renderBreakdownRow("└ 宣伝事業費", pol.propaganda, { isSub: true }) : ""}
                  ${pol.party ? renderBreakdownRow("└ 政治資金パーティー開催事業費", pol.party, { isSub: true }) : ""}
                  ${pol.otherBusiness ? renderBreakdownRow("└ その他の事業費", pol.otherBusiness, { isSub: true }) : ""}
                  ${renderBreakdownRow("調査研究費", pol.research, { isSub: true })}
                  ${renderBreakdownRow("寄附・交付金", pol.grants, { isSub: true })}
                  ${Number(pol.grantsToOrg) > 0 ? renderBreakdownRow("└ うち本部又は支部に対して供与した交付金に係る支出", pol.grantsToOrg, { isSub: true }) : ""}
                  ${renderBreakdownRow("その他の経費", pol.other, { isSub: true })}
                  ${renderBreakdownRow("支出総額", org.summary.expenseTotal, { isTotal: true })}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        ${renderUchiwakeSections(org)}

        ${renderRelatedOrgsBox(org, false)}

        <div class="detail-source-box">
          <p>この団体の一次資料・公式データ（青森県選挙管理委員会）</p>
          <ul class="detail-source-list">
            <li>
              ${
                src.pdfUrl
                  ? `<a href="${escapeHtml(src.pdfUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(pdfLabel)} ↗</a>`
                  : `<a href="${escapeHtml(src.listPageUrl)}" target="_blank" rel="noopener noreferrer">県選管の定期公表ページでPDFを確認 ↗</a> <span class="text-muted">（個別PDFリンク取得不可時のフォールバック）</span>`
              }
              ${hasLinkTextDiff ? ` <span class="text-muted">（県選管一覧ページの表記：「${escapeHtml(src.pdfLinkText)}」）</span>` : ""}
            </li>
            <li>
              <a href="${escapeHtml(src.listPageUrl)}" target="_blank" rel="noopener noreferrer">県選管の区分別PDF一覧ページを開く ↗</a>
              ${src.additionalListPages.length > 0 ? `（<a href="${escapeHtml(src.additionalListPages[0])}" target="_blank" rel="noopener noreferrer">再掲ページ ↗</a>）` : ""}
              ${src.directOfficialListNote ? ` <span class="text-muted">※定期公表トップ側のリンクが404のため県選管の実体ページへ直接リンクしています${asOfText() ? `（${escapeHtml(asOfText())}）` : ""}</span>` : ""}
            </li>
            <li>
              公式Excel（${escapeHtml(formatShortDateJp(state.meta.excelPublishedDate))}公表）：
              <a href="${escapeHtml(src.toukatsuExcelUrl)}" target="_blank" rel="noopener noreferrer">統括表 (${escapeHtml(src.toukatsuExcelName)}) ↗</a>
              ／
              <a href="${escapeHtml(src.uchiwakeExcelUrl)}" target="_blank" rel="noopener noreferrer">寄附等の内訳 (${escapeHtml(src.uchiwakeExcelName)}) ↗</a>
            </li>
          </ul>
        </div>`;
  }

  function renderCorrectionAlerts(org) {
    const corrections = org.corrections || [];
    if (corrections.length === 0) return "";
    const base = state.meta?.sourceBaseUrl || "https://www.pref.aomori.lg.jp/soshiki/senkan/";
    const src = org._sources;

    const excelDate = escapeHtml(formatShortDateJp(state.meta.excelPublishedDate));
    const pdfHref = escapeHtml(src.pdfUrl || src.listPageUrl);

    return corrections
      .map((corr) => {
        const corrSourceUrl = escapeHtml(corr.sourceUrl || base + (corr.sourcePage || "R7_teiki.html"));
        const type = correctionType(corr);
        const date = escapeHtml(formatDateJp(corr.date));
        const notice = escapeHtml(corr.officialNotice);

        // 訂正通知の「〇〇中「団体名」」の区分が、収録区分（公式Excel）と違う場合は明記する
        const noticeCategory = /^(.+?)中「/.exec(corr.officialNotice || "")?.[1];
        const categoryNote =
          noticeCategory && !org.category.startsWith(noticeCategory)
            ? `<p>※県選管の訂正通知では「${escapeHtml(noticeCategory)}」の区分で掲載されていますが、本サイトでは公式Excelの区分「${escapeHtml(org.category)}」に収録しています。</p>`
            : "";

        if (type === "post-excel-revision") {
          return `
            <div class="correction-alert" role="note">
              <p><strong>訂正情報（${date}・公式Excel公表後）：</strong>${notice}</p>
              <p>※下の数値は <strong>${excelDate}公表の公式Excel時点</strong> の値です。訂正後の最新内容は必ず <a href="${pdfHref}" target="_blank" rel="noopener noreferrer">公式PDF（訂正後）↗</a> および <a href="${corrSourceUrl}" target="_blank" rel="noopener noreferrer">県選管の訂正履歴ページ ↗</a> でご確認ください。</p>
              ${categoryNote}
            </div>`;
        }
        if (type === "pre-publish-rename") {
          return `
          <div class="correction-alert is-prepublish" role="note">
            <p><strong>訂正情報（${date}・定期公表前の名称訂正）：</strong>${notice}</p>
            <p>※定期公表（${excelDate}）前に政治団体の名称が訂正されています。このカードの見出しは公式Excelの団体名です。最新表記・詳細は <a href="${pdfHref}" target="_blank" rel="noopener noreferrer">公式PDF ↗</a> をご確認ください。</p>
            ${categoryNote}
          </div>`;
        }
        return `
          <div class="correction-alert is-prepublish" role="note">
            <p><strong>訂正情報（${date}）：</strong>${notice}</p>
            <p>※下の数値は公式Excelの値です。訂正の内容は <a href="${pdfHref}" target="_blank" rel="noopener noreferrer">公式PDF ↗</a> および <a href="${corrSourceUrl}" target="_blank" rel="noopener noreferrer">県選管の掲載ページ ↗</a> でご確認ください。</p>
            ${categoryNote}
          </div>`;
      })
      .join("");
  }

  function renderOrgCard(org) {
    const isExpanded = state.expandedIds.has(org.id);
    const isHighlighted = state.highlightId === org.id;
    const corrections = org.corrections || [];
    const hasCorrection = corrections.length > 0;
    const hasPostCorrection = Boolean(org.flags?.hasPostExcelCorrection);
    const latestCorr = hasCorrection ? corrections[corrections.length - 1] : null;
    const uchiwakeCount = org.flags?.uchiwakeCount ?? 0;
    const src = org._sources;

    const officialText = org.relatedOfficial
      ? `${org.relatedOfficial.isShikinKanri ? "資金管理団体届出者" : "公職の候補者"}：${org.relatedOfficial.name}${
          org.relatedOfficial.office
            ? `（公職の種類：${org.relatedOfficial.office}${org.officeRaw ? `／Excel表記：${org.officeRaw}` : ""}）`
            : ""
        }`
      : null;

    const pdfButtonLabel = !src.pdfUrl
      ? "県選管ページで確認"
      : latestCorr
        ? `公式PDF（${formatShortDateJp(latestCorr.date)}訂正）`
        : `公式PDF${src.pdfSize ? `（${src.pdfSize}）` : ""}`;

    const tagSourceTitle =
      org.auxTags?.tagSource === "dictionary"
        ? "外部辞書（config/org_tags.json）による検索補助タグ"
        : "団体名・公式項目から機械判定した検索補助タグ";

    const areaBadges = (org.auxTags?.areaTags || [])
      .map(
        (tag) =>
          `<span class="badge badge-aux" title="${escapeHtml(tagSourceTitle)}">${escapeHtml(tag)}</span>`
      )
      .join("");

    const isRegionUnset = (org.auxTags?.regions || []).length === 0;

    return `
      <article class="org-card${hasPostCorrection ? " has-correction" : ""}${isHighlighted ? " is-highlighted" : ""}" id="org-${escapeHtml(org.id)}">
        <div class="org-card-header">
          <div>
            <div class="org-badges">
              <span class="badge badge-category">${escapeHtml(org.category)}</span>
              ${org.office ? `<span class="badge badge-official">公職の種類（届出）：${escapeHtml(org.office)}</span>` : ""}
              ${org.party ? `<span class="badge badge-official">${escapeHtml(org.party)}</span>` : ""}
              ${org.kokkaiRelation ? `<span class="badge">国会議員関係政治団体</span>` : ""}
              ${areaBadges}
              ${
                latestCorr
                  ? `<span class="badge badge-correction${correctionType(latestCorr) === "post-excel-revision" ? "" : " is-prepublish"}">${escapeHtml(latestCorr.label)}</span>`
                  : ""
              }
            </div>
            <h2 class="org-name" id="heading-${escapeHtml(org.id)}" tabindex="-1">${escapeHtml(org.name)}</h2>
            ${
              org.renamedTo
                ? `<p class="org-renamed">訂正後の名称：<strong>${escapeHtml(org.renamedTo)}</strong>${
                    org.renamedDate ? `（${escapeHtml(formatShortDateJp(org.renamedDate))}訂正）` : ""
                  }</p>`
                : ""
            }
            <p class="org-meta">
              ${officialText ? `<span>${escapeHtml(officialText)}</span>` : ""}
              <span>報告年月日：${escapeHtml(formatShortDateJp(org.reportDate))}</span>
              <span>内訳表Excel記載：${uchiwakeCount}件</span>
              ${isRegionUnset ? `<span>地域タグ：未設定</span>` : ""}
            </p>
          </div>
          <a
            href="${escapeHtml(src.pdfUrl || src.listPageUrl)}"
            target="_blank"
            rel="noopener noreferrer"
            class="pdf-primary-link${src.pdfUrl ? "" : " pdf-fallback-link"}"
          >
            ${escapeHtml(pdfButtonLabel)} <span aria-hidden="true">↗</span>
          </a>
        </div>

        ${renderRelatedOrgsBox(org, true)}

        ${renderCorrectionAlerts(org)}

        <div class="summary-grid" aria-label="収支サマリー（公式Excel統括表）">
          <div class="summary-cell">
            <span class="summary-label">収入総額</span>
            <span class="summary-value">${escapeHtml(formatYen(org.summary.incomeTotal))}</span>
          </div>
          <div class="summary-cell">
            <span class="summary-label">前年繰越額</span>
            <span class="summary-value">${escapeHtml(formatYen(org.summary.carryOver))}</span>
          </div>
          <div class="summary-cell">
            <span class="summary-label">本年収入額</span>
            <span class="summary-value">${escapeHtml(formatYen(org.summary.currentIncome))}</span>
          </div>
          <div class="summary-cell">
            <span class="summary-label">支出総額</span>
            <span class="summary-value">${escapeHtml(formatYen(org.summary.expenseTotal))}</span>
          </div>
        </div>
        <p class="summary-caption">
          出典：青森県選管 統括表Excel（${escapeHtml(src.toukatsuExcelName)}／${escapeHtml(formatShortDateJp(state.meta.excelPublishedDate))}公表）
        </p>

        <div class="card-actions">
          <button
            type="button"
            class="detail-toggle-btn"
            data-toggle-id="${escapeHtml(org.id)}"
            aria-expanded="${String(isExpanded)}"
            aria-controls="detail-${escapeHtml(org.id)}"
          >
            ${isExpanded ? "内訳を閉じる ▴" : "収支・寄附等の内訳を見る ▾"}
          </button>

          <div class="card-source-inline">
            ${
              src.pdfUrl
                ? `<a href="${escapeHtml(src.pdfUrl)}" target="_blank" rel="noopener noreferrer">公式PDF ↗</a>`
                : ""
            }
            <a href="${escapeHtml(src.listPageUrl)}" target="_blank" rel="noopener noreferrer">県選管一覧ページ ↗</a>
            <a href="${escapeHtml(src.toukatsuExcelUrl)}" target="_blank" rel="noopener noreferrer">統括表Excel ↗</a>
          </div>
        </div>

        ${renderDetailShell(org, isExpanded)}
      </article>`;
  }

  function buildPageNumbers(currentPage, totalPages) {
    if (totalPages <= 7) {
      return Array.from({ length: totalPages }, (_, i) => i + 1);
    }
    const pages = [1];
    const start = Math.max(2, currentPage - 1);
    const end = Math.min(totalPages - 1, currentPage + 1);
    if (start > 2) pages.push("...");
    for (let p = start; p <= end; p++) pages.push(p);
    if (end < totalPages - 1) pages.push("...");
    pages.push(totalPages);
    return pages;
  }

  function renderPaginationBar(container, currentPage, totalPages) {
    if (totalPages <= 1) {
      container.hidden = true;
      container.innerHTML = "";
      return;
    }
    container.hidden = false;
    const items = buildPageNumbers(currentPage, totalPages);
    container.innerHTML = [
      `<button type="button" class="page-btn" data-page="${currentPage - 1}"${currentPage <= 1 ? " disabled" : ""}>前へ</button>`,
      ...items.map((item) =>
        item === "..."
          ? `<span class="page-ellipsis" aria-hidden="true">…</span>`
          : `<button type="button" class="page-btn" data-page="${item}"${item === currentPage ? ' aria-current="page"' : ""}>${item}</button>`
      ),
      `<button type="button" class="page-btn" data-page="${currentPage + 1}"${currentPage >= totalPages ? " disabled" : ""}>次へ</button>`,
    ].join("");
  }

  function resetAllFilters() {
    state.query = "";
    state.category = "all";
    state.region = "all";
    state.office = "all";
    state.party = "all";
    state.flagCorrection = false;
    state.flagUchiwake = false;
    state.flagCurrentIncome = false;
    state.page = 1;
    els.searchInput.value = "";
    els.flagCorrection.checked = false;
    els.flagUchiwake.checked = false;
    els.flagCurrentIncome.checked = false;
    renderFilterAxes();
  }

  function updateFilterToggle() {
    if (!els.filterToggle) return;
    const count = [
      state.category !== "all",
      state.region !== "all",
      state.office !== "all",
      state.party !== "all",
      state.flagCorrection,
      state.flagUchiwake,
      state.flagCurrentIncome,
    ].filter(Boolean).length;
    const isOpen = els.filterPanel.classList.contains("is-open");
    els.filterToggle.setAttribute("aria-expanded", String(isOpen));
    els.filterToggle.textContent = `絞り込み条件を${isOpen ? "閉じる" : "表示"}${
      count > 0 ? `（${count}件適用中）` : ""
    } ${isOpen ? "▴" : "▾"}`;
  }

  function jumpToOrg(targetId, { instant = false } = {}) {
    if (!state.orgById.has(targetId)) return;
    let filtered = getFilteredOrgs();
    let idx = filtered.findIndex((o) => o.id === targetId);
    if (idx === -1) {
      resetAllFilters();
      filtered = getFilteredOrgs();
      idx = filtered.findIndex((o) => o.id === targetId);
    }
    if (idx === -1) return;

    state.page = Math.floor(idx / state.pageSize) + 1;
    state.expandedIds.add(targetId);
    state.highlightId = targetId;
    renderList();

    const targetEl = document.getElementById(`org-${targetId}`);
    if (targetEl) {
      history.replaceState(null, "", `#org-${targetId}`);
      focusOrgHeading(targetId);
      scrollToElement(targetEl, { instant });
    }
    clearTimeout(state.highlightTimer);
    state.highlightTimer = setTimeout(() => {
      state.highlightId = null;
      document.getElementById(`org-${targetId}`)?.classList.remove("is-highlighted");
    }, 2400);
  }

  // "#org-<id>" 以外のハッシュは無視する（任意の文字列をセレクタとして評価しない）
  function openOrgFromHash(options) {
    if (!location.hash.startsWith("#org-")) return;
    jumpToOrg(location.hash.slice("#org-".length), options);
  }

  function toggleSingleCard(id, btnEl) {
    const org = state.orgById.get(id);
    const panel = document.getElementById(`detail-${id}`);
    if (!org || !panel) return;

    const willExpand = !state.expandedIds.has(id);
    if (willExpand) {
      state.expandedIds.add(id);
      panel.innerHTML = renderDetailContent(org);
    } else {
      state.expandedIds.delete(id);
      panel.innerHTML = "";
    }
    panel.hidden = !willExpand;
    if (btnEl) {
      btnEl.setAttribute("aria-expanded", String(willExpand));
      btnEl.textContent = willExpand ? "内訳を閉じる ▴" : "収支・寄附等の内訳を見る ▾";
    }
  }

  function renderList(options = {}) {
    const { scrollToTop = false } = options;
    const filtered = getFilteredOrgs();
    state.lastFiltered = filtered;

    const hasActiveFilter =
      state.query.trim() !== "" ||
      state.category !== "all" ||
      state.region !== "all" ||
      state.office !== "all" ||
      state.party !== "all" ||
      state.flagCorrection ||
      state.flagUchiwake ||
      state.flagCurrentIncome;

    els.clearFilters.hidden = !hasActiveFilter;
    updateFilterToggle();

    const totalPages = Math.max(1, Math.ceil(filtered.length / state.pageSize));
    if (state.page > totalPages) state.page = totalPages;
    if (state.page < 1) state.page = 1;

    const startIdx = (state.page - 1) * state.pageSize;
    const endIdx = Math.min(startIdx + state.pageSize, filtered.length);
    const pageItems = filtered.slice(startIdx, endIdx);

    if (filtered.length === 0) {
      els.resultsCount.textContent = `該当団体：0件（全${state.organizations.length}件中）`;
      renderPaginationBar(els.paginationTop, 1, 1);
      renderPaginationBar(els.paginationBottom, 1, 1);
      els.orgList.innerHTML = `
        <div class="empty-state">
          <p>条件に一致する団体が見つかりませんでした。キーワードや絞り込み条件を変更してお試しください。</p>
        </div>`;
      return;
    }

    const rangeText = `${startIdx + 1}〜${endIdx}件目を表示`;
    els.resultsCount.textContent =
      filtered.length === state.organizations.length
        ? `収録団体：${filtered.length}件（${rangeText}）`
        : `該当団体：${filtered.length}件（${rangeText}／全${state.organizations.length}件中）`;

    renderPaginationBar(els.paginationTop, state.page, totalPages);
    renderPaginationBar(els.paginationBottom, state.page, totalPages);
    els.orgList.innerHTML = pageItems.map(renderOrgCard).join("");

    if (scrollToTop) {
      // ページ移動後は、移動先の最初の団体見出しへフォーカスを移す
      focusOrgHeading(pageItems[0].id);
      const toolbar = document.querySelector(".results-toolbar");
      if (toolbar) scrollToElement(toolbar);
    }
  }

  function bindEvents() {
    let searchTimer = null;
    const applySearch = () => {
      state.query = els.searchInput.value;
      state.page = 1;
      renderList();
    };

    els.searchInput.addEventListener("compositionstart", () => {
      state.isComposing = true;
    });
    els.searchInput.addEventListener("compositionend", () => {
      state.isComposing = false;
      clearTimeout(searchTimer);
      applySearch();
    });
    els.searchInput.addEventListener("input", () => {
      if (state.isComposing) return;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(applySearch, 100);
    });

    els.flagCorrection.addEventListener("change", () => {
      state.flagCorrection = els.flagCorrection.checked;
      state.page = 1;
      renderList();
    });

    els.flagUchiwake.addEventListener("change", () => {
      state.flagUchiwake = els.flagUchiwake.checked;
      state.page = 1;
      renderList();
    });

    els.flagCurrentIncome.addEventListener("change", () => {
      state.flagCurrentIncome = els.flagCurrentIncome.checked;
      state.page = 1;
      renderList();
    });

    els.clearFilters.addEventListener("click", () => {
      resetAllFilters();
      renderList();
      // ボタン自体が非表示になるため、検索欄へフォーカスを移す
      els.searchInput.focus();
    });

    els.filterToggle?.addEventListener("click", () => {
      els.filterPanel.classList.toggle("is-open");
      updateFilterToggle();
    });

    window.addEventListener("hashchange", () => {
      if (state.meta) openOrgFromHash();
    });

    els.pageSizeSelect.addEventListener("change", () => {
      const n = Number(els.pageSizeSelect.value);
      if (n === 30 || n === 50 || n === 100) {
        state.pageSize = n;
        state.page = 1;
        renderList();
      }
    });

    // Expand only items on the current page to keep DOM lightweight
    els.expandAllBtn.addEventListener("click", () => {
      const startIdx = (state.page - 1) * state.pageSize;
      const pageItems = state.lastFiltered.slice(startIdx, startIdx + state.pageSize);
      for (const org of pageItems) state.expandedIds.add(org.id);
      renderList();
    });

    els.collapseAllBtn.addEventListener("click", () => {
      state.expandedIds.clear();
      renderList();
    });

    // Event delegation for pagination bars
    const onPaginationClick = (e) => {
      const btn = e.target.closest("button[data-page]");
      if (!btn || btn.disabled) return;
      const nextPage = Number(btn.getAttribute("data-page"));
      if (Number.isFinite(nextPage) && nextPage !== state.page) {
        state.page = nextPage;
        renderList({ scrollToTop: true });
      }
    };
    els.paginationTop.addEventListener("click", onPaginationClick);
    els.paginationBottom.addEventListener("click", onPaginationClick);

    // Event delegation for org cards (instant single-card toggle & related-org jump)
    els.orgList.addEventListener("click", (e) => {
      const toggleBtn = e.target.closest("button[data-toggle-id]");
      if (toggleBtn) {
        const id = toggleBtn.getAttribute("data-toggle-id");
        if (id) toggleSingleCard(id, toggleBtn);
        return;
      }
      const jumpBtn = e.target.closest("button[data-jump-org]");
      if (jumpBtn) {
        const targetId = jumpBtn.getAttribute("data-jump-org");
        if (targetId) jumpToOrg(targetId);
      }
    });
  }

  async function init() {
    initContactLinks();
    bindEvents();
    try {
      const res = await fetch(DATA_URL, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.meta = data.meta;
      state.brokenListPages = buildBrokenListPages(data.meta);
      state.orgById.clear();
      state.organizations = (data.organizations || []).map((org) => {
        const enriched = {
          ...org,
          _sources: resolveOrgSources(org),
          _haystack: buildSearchHaystack(org),
        };
        state.orgById.set(enriched.id, enriched);
        return enriched;
      });

      renderScopeBanner();
      renderGuideBrokenLinkNote();
      renderFilterAxes();
      renderList();
      openOrgFromHash({ instant: true });
    } catch (err) {
      els.scopeBanner.textContent =
        "データの読み込みに失敗しました。ローカルHTTPサーバー経由で開いているか確認してください。";
      els.orgList.innerHTML = `<div class="empty-state" role="alert"><p>読み込みエラー：${escapeHtml(err.message)}</p></div>`;
    }
  }

  init();
})();
