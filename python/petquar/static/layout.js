// Renders the physical file-layout diagram as proportionally-sized HTML
// blocks (not SVG): a row group's height reflects its total byte size, and
// each column chunk's width within its row group reflects its own
// compressed size (flexbox `flex-grow` does the proportional math natively).
//
// Clicking any block -- magic number, row group, column chunk, or the
// FileMetadata footer -- pins a plain-language explanation + the raw facts
// into the Inspector panel. This is a teaching tool first: every block
// should tell a newbie *what it is*, not just show a number.

const TYPE_COLORS = {
  BOOLEAN: "var(--series-1)",
  INT32: "var(--series-2)",
  INT64: "var(--series-3)",
  INT96: "var(--series-4)",
  FLOAT: "var(--series-5)",
  DOUBLE: "var(--series-6)",
  BYTE_ARRAY: "var(--series-7)",
  FIXED_LEN_BYTE_ARRAY: "var(--series-8)",
};

const COMPRESSION_EXPLAIN = {
  UNCOMPRESSED: "This chunk is stored as-is, with no compression applied.",
  SNAPPY: "Snappy trades a smaller compression ratio for very fast decompression -- a common default.",
  GZIP: "Gzip compresses harder than Snappy but is slower to read back.",
  ZSTD: "Zstandard gives strong compression with fast decompression -- a modern, popular choice.",
  LZ4: "LZ4 favors decompression speed over compression ratio.",
  LZO: "LZO is an older fast-decompression codec.",
  BROTLI: "Brotli compresses harder than gzip, at the cost of speed.",
};

const PAGE_TYPE_EXPLAIN = {
  DATA_PAGE: "holds actual column values (plus definition/repetition levels for nested/optional fields)",
  DATA_PAGE_V2: "the newer data page layout: levels and values are split into separately-compressible sections",
  DICTIONARY_PAGE: "holds the distinct values referenced by dictionary-encoded pages in this chunk",
  INDEX_PAGE: "an older, mostly unused page-level index format (superseded by the column/offset index)",
};

const ENCODING_EXPLAIN = {
  PLAIN: "values stored back-to-back with no transformation",
  RLE: "run-length encoding: repeated values are stored once with a count",
  RLE_DICTIONARY: "dictionary encoding: distinct values are stored once and referenced by a small integer index",
  PLAIN_DICTIONARY: "an older dictionary-encoding variant",
  DELTA_BINARY_PACKED: "stores the difference between consecutive values, good for sorted/incrementing data",
  DELTA_LENGTH_BYTE_ARRAY: "stores string/byte lengths delta-encoded, then the raw bytes",
  DELTA_BYTE_ARRAY: "delta-encodes the shared prefix between consecutive strings",
  BYTE_STREAM_SPLIT: "splits each value's bytes into separate streams, helping compress floats",
};

// Plain-language definitions for jargon a beginner hasn't met yet. The first
// mention of each term in an explain paragraph gets a dotted-underline
// tooltip; later mentions across the same session are left alone so the
// text doesn't get cluttered.
const GLOSSARY = {
  "row group": "A batch of rows stored together as one physical unit inside the file.",
  "column chunk": "One column's worth of data for a single row group.",
  "footer": "An index at the end of the file that lists where everything lives.",
  "magic number": "A fixed byte sequence at the start/end of a file that identifies its format.",
  "statistics": "Per-chunk min/max/null-count summaries a reader can check without reading the data itself.",
  "compression": "Shrinking stored bytes so the file takes up less space on disk.",
  "encoding": "How values are turned into bytes, before compression is applied on top.",
  "bloom filter": "A small structure that can quickly rule out \"this value definitely isn't in here\".",
  "page": "The smallest chunk of a column a reader decompresses at once.",
  "thrift": "A compact binary format Parquet uses to encode its footer and page headers.",
};
const GLOSSARY_RE = new RegExp(`\\b(${Object.keys(GLOSSARY).sort((a, b) => b.length - a.length).join("|")})\\b`, "gi");

function explainNodes(text) {
  const used = new Set();
  const nodes = [];
  let lastIndex = 0;
  for (const match of text.matchAll(GLOSSARY_RE)) {
    const term = match[0];
    const key = term.toLowerCase();
    if (match.index > lastIndex) nodes.push(document.createTextNode(text.slice(lastIndex, match.index)));
    if (!used.has(key)) {
      used.add(key);
      nodes.push(el("span", { class: "term", "data-tip": GLOSSARY[key] }, [document.createTextNode(term)]));
    } else {
      nodes.push(document.createTextNode(term));
    }
    lastIndex = match.index + term.length;
  }
  if (lastIndex < text.length) nodes.push(document.createTextNode(text.slice(lastIndex)));
  return nodes;
}

function explainP(text, className = "inspector-explain") {
  return el("p", { class: className }, explainNodes(text));
}

function formatBytes(n) {
  if (n == null) return "n/a";
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else node.setAttribute(k, v);
  }
  for (const child of children) node.appendChild(child);
  return node;
}

function makeInteractive(node, label) {
  node.tabIndex = 0;
  node.setAttribute("role", "button");
  if (label) node.setAttribute("aria-label", label);
  node.addEventListener("keydown", (evt) => {
    if (evt.key === "Enter" || evt.key === " ") {
      evt.preventDefault();
      node.click();
    }
  });
  return node;
}

let selectedBlock = null;
const pageHeaderCache = new Map();

function selectBlock(domEl, render) {
  if (selectedBlock) selectedBlock.classList.remove("selected");
  domEl.classList.add("selected");
  selectedBlock = domEl;
  const content = document.getElementById("inspector-content");
  content.innerHTML = "";
  content.classList.remove("inspector-empty");
  render(content);
  openInspectorDrawer();
}

const INSPECTOR_W = "380px";

function openInspectorDrawer() {
  const drawer = document.getElementById("inspector-drawer");
  drawer.classList.add("open");
  drawer.setAttribute("aria-hidden", "false");
  document.documentElement.style.setProperty("--inspector-w", INSPECTOR_W);
  dismissNudge();
}

function closeInspectorDrawer() {
  const drawer = document.getElementById("inspector-drawer");
  drawer.classList.remove("open");
  drawer.setAttribute("aria-hidden", "true");
  document.documentElement.style.setProperty("--inspector-w", "0px");
}

function dismissNudge() {
  const note = document.getElementById("guide-note");
  if (note) note.hidden = true;
}

function fact(k, v) {
  return el("li", {}, [el("span", { class: "k", text: k }), el("span", { class: "v", text: v })]);
}

function inspectorHeader(container, title, subtitle) {
  container.appendChild(el("p", { class: "inspector-title", text: title }));
  if (subtitle) container.appendChild(el("p", { class: "inspector-subtitle", text: subtitle }));
}

function inspectMagicNumber(container) {
  inspectorHeader(container, "Magic number — \"PAR1\"");
  container.appendChild(
    explainP(
      "Every Parquet file starts and ends with the 4 bytes \"PAR1\" (its magic number). It's how a reader confirms " +
        "the file is really Parquet, and it's why the footer can be found without scanning the whole file: a reader " +
        "jumps to the last 8 bytes, reads the footer length written just before the trailing \"PAR1\", then seeks " +
        "straight to the footer.",
    ),
  );
}

function inspectFileMetadata(container, meta) {
  const rgBytes = (meta.row_groups || []).reduce((s, rg) => s + (rg.total_compressed_size || 0), 0);
  const footerEstimate = Math.max(0, (meta.file_size || 0) - rgBytes - 8);
  inspectorHeader(container, "FileMetadata (the footer)");
  container.appendChild(
    explainP(
      "The footer is a thrift-encoded index of the whole file: the schema, and for every row group and column " +
        "chunk, where it lives and what its min/max/null-count statistics are. petquar only reads this footer -- " +
        "never your actual row data -- which is why it can visualize huge files instantly.",
    ),
  );
  const facts = el("ul", { class: "inspector-facts" });
  facts.appendChild(fact("estimated size", `~${formatBytes(footerEstimate)}`));
  facts.appendChild(fact("created by", meta.created_by ?? "unknown"));
  facts.appendChild(fact("format version", String(meta.version)));
  facts.appendChild(fact("row groups", String(meta.num_row_groups)));
  container.appendChild(facts);

  container.appendChild(
    detailsSection("Schema", (d) => {
      d.appendChild(
        el("p", {
          class: "inspector-explain",
          text: "The shape of your data: every column, its type, and whether it can be null.",
        }),
      );
      const tree = el("div", { class: "schema-tree" });
      const ul = el("ul");
      // The top-level schema node is a synthetic wrapper (always named
      // "schema") -- skip it and render its fields directly.
      for (const field of meta.schema?.fields || []) {
        ul.appendChild(schemaNodeEl(field));
      }
      tree.appendChild(ul);
      d.appendChild(tree);
    }),
  );
}

function schemaNodeEl(node) {
  const li = el("li");
  li.appendChild(el("span", { class: "field-name", text: node.name }));
  li.appendChild(
    el("span", {
      class: "field-type",
      text: node.kind === "primitive" ? node.logical_type ?? node.converted_type ?? node.physical_type : `${node.repetition ?? ""} group`,
    }),
  );
  if (node.kind === "group" && node.fields) {
    const ul = el("ul");
    for (const field of node.fields) ul.appendChild(schemaNodeEl(field));
    li.appendChild(ul);
  }
  return li;
}

function inspectRowGroup(container, rg) {
  inspectorHeader(container, `Row group ${rg.index}`, `${rg.columns.length} column chunks`);
  container.appendChild(
    explainP(
      "A row group is a horizontal slice of the table: a fixed batch of rows, stored together, with every " +
        "column chunk holding just that column's data for those rows. Splitting a file into row groups lets " +
        "readers process (or skip) a chunk of rows at a time instead of loading the entire file.",
    ),
  );
  const facts = el("ul", { class: "inspector-facts" });
  facts.appendChild(fact("rows", rg.num_rows.toLocaleString()));
  facts.appendChild(fact("size on disk", formatBytes(rg.total_compressed_size)));
  facts.appendChild(fact("uncompressed size", formatBytes(rg.total_byte_size)));
  facts.appendChild(fact("columns", String(rg.columns.length)));
  container.appendChild(facts);
}

function typeBadge(type) {
  const color = TYPE_COLORS[type] ?? "var(--border-strong)";
  return el("span", { class: "type-badge", style: `--type-color: ${color};`, text: type });
}

function inspectColumnChunk(container, col) {
  container.appendChild(
    el("p", { class: "inspector-title" }, [document.createTextNode(col.path), typeBadge(col.physical_type)]),
  );

  const compressionNote = COMPRESSION_EXPLAIN[col.compression] ?? "";
  const savedPct = col.uncompressed_size > 0 ? (1 - col.compressed_size / col.uncompressed_size) * 100 : 0;
  const compressionTerm = compressionNote
    ? el("span", { class: "term", "data-tip": compressionNote }, [document.createTextNode(col.compression)])
    : document.createTextNode(col.compression);

  const p = el("p", { class: "inspector-explain" });
  p.appendChild(document.createTextNode(`This column chunk holds all the values of "${col.path}" for this row group. `));
  p.appendChild(compressionTerm);
  p.appendChild(
    document.createTextNode(
      ` compression shrank it from ${formatBytes(col.uncompressed_size)} to ${formatBytes(col.compressed_size)} (${savedPct.toFixed(0)}% smaller).`,
    ),
  );
  container.appendChild(p);

  const stats = col.statistics;
  const facts = el("ul", { class: "inspector-facts" });
  facts.appendChild(fact("values", col.num_values.toLocaleString()));
  facts.appendChild(fact("compressed", formatBytes(col.compressed_size)));
  facts.appendChild(fact("uncompressed", formatBytes(col.uncompressed_size)));
  facts.appendChild(fact("ratio", `${col.compression_ratio.toFixed(2)}x`));
  facts.appendChild(fact("null count", stats?.null_count ?? "n/a"));
  container.appendChild(facts);

  if (col.encodings?.length) {
    const encodingText = col.encodings
      .map((e) => `${e}${ENCODING_EXPLAIN[e] ? ` (${ENCODING_EXPLAIN[e]})` : ""}`)
      .join("; ");
    container.appendChild(
      detailsSection("Encodings", (d) => d.appendChild(explainP(`Encodings used: ${encodingText}.`))),
    );
  }

  container.appendChild(
    detailsSection("Column features", (d) => {
      const f = el("ul", { class: "inspector-facts" });
      f.appendChild(fact("bloom filter", col.has_bloom_filter ? "yes" : "no"));
      f.appendChild(fact("column index", col.has_column_index ? "yes" : "no"));
      d.appendChild(f);
    }),
  );

  if (stats) {
    container.appendChild(
      detailsSection("Full statistics", (d) => d.appendChild(explainP(`Stored for pushdown filtering: ${stats.summary}.`))),
    );
  }

  appendPagesSection(container, col);
}

// A collapsed section widens the Inspector panel instead of growing tall --
// see syncInspectorWidth, wired up to every .advanced-details's toggle event.
function detailsSection(summaryText, build) {
  const details = el("details", { class: "advanced-details" }, [el("summary", { text: summaryText })]);
  build(details);
  return details;
}

// Renders the page-strip + click-to-inspect detail pane for a set of pages,
// whether they came from the file's column/offset index (rows/min/max/null
// available per page) or were reconstructed by walking headers directly
// (only what each page header itself carries: type/encoding/num_values).
function renderPageStrip(container, col, pages) {
  const color = TYPE_COLORS[col.physical_type] ?? "var(--border-strong)";
  const strip = el("div", { class: "page-strip" });
  const detail = el("div", { class: "page-detail" });

  const showPage = async (page, block) => {
    strip.querySelectorAll(".page-block").forEach((b) => b.classList.remove("selected"));
    block.classList.add("selected");
    detail.innerHTML = "";

    const facts = el("ul", { class: "inspector-facts" });
    facts.appendChild(fact("page", `#${page.index}`));
    if (page.num_rows != null) {
      facts.appendChild(fact("rows", page.num_rows.toLocaleString()));
      facts.appendChild(fact("first row", page.first_row_index.toLocaleString()));
    } else if (page.num_values != null) {
      facts.appendChild(fact("values", page.num_values.toLocaleString()));
    }
    facts.appendChild(fact("compressed size", formatBytes(page.compressed_size)));
    if ("min" in page) facts.appendChild(fact("min", page.min ?? "n/a"));
    if ("max" in page) facts.appendChild(fact("max", page.max ?? "n/a"));
    if ("null_count" in page) facts.appendChild(fact("null count", page.null_count ?? "n/a"));
    detail.appendChild(facts);

    const headerNote = el("p", { class: "inspector-explain page-header-note", text: "Loading page header…" });
    detail.appendChild(headerNote);

    try {
      if (!pageHeaderCache.has(page.offset)) {
        const res = await fetch(`/api/page-header?offset=${page.offset}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        pageHeaderCache.set(page.offset, await res.json());
      }
      const header = pageHeaderCache.get(page.offset);
      if (detail.contains(headerNote)) detail.removeChild(headerNote);

      detail.appendChild(el("h3", { text: "Page header" }));
      const typeExplain = PAGE_TYPE_EXPLAIN[header.page_type] ?? "";
      detail.appendChild(
        el("p", {
          class: "inspector-explain",
          text: `This page's ${header.header_size}-byte Thrift header says it's a ${header.page_type}${typeExplain ? ` -- ${typeExplain}` : ""}, encoded with ${header.encoding}${ENCODING_EXPLAIN[header.encoding] ? ` (${ENCODING_EXPLAIN[header.encoding]})` : ""}.`,
        }),
      );
      const headerFacts = el("ul", { class: "inspector-facts" });
      headerFacts.appendChild(fact("page type", header.page_type));
      headerFacts.appendChild(fact("encoding", header.encoding));
      headerFacts.appendChild(fact("num values", header.num_values?.toLocaleString?.() ?? String(header.num_values)));
      headerFacts.appendChild(fact("uncompressed", formatBytes(header.uncompressed_page_size)));
      headerFacts.appendChild(fact("compressed", formatBytes(header.compressed_page_size)));
      headerFacts.appendChild(fact("header size", `${header.header_size} B`));
      if (header.definition_level_encoding) headerFacts.appendChild(fact("def-level encoding", header.definition_level_encoding));
      if (header.repetition_level_encoding) headerFacts.appendChild(fact("rep-level encoding", header.repetition_level_encoding));
      if (header.num_nulls != null) headerFacts.appendChild(fact("nulls (v2)", header.num_nulls));
      detail.appendChild(headerFacts);
    } catch (err) {
      headerNote.textContent = `Couldn't load page header: ${err}`;
    }
  };

  pages.forEach((page) => {
    const sizeLabel = formatBytes(page.compressed_size);
    const label =
      page.num_rows != null
        ? `Page ${page.index} — ${sizeLabel}, ${page.num_rows.toLocaleString()} rows`
        : `Page ${page.index} — ${sizeLabel}${page.page_type ? `, ${page.page_type}` : ""}`;
    const block = el("div", {
      class: "block page-block",
      style: `flex: ${Math.max(page.compressed_size, 1)} 0 0; background: color-mix(in srgb, ${color} 55%, var(--surface-1));`,
      title: label,
    });
    makeInteractive(block, label);
    block.addEventListener("click", () => showPage(page, block));
    strip.appendChild(block);
  });

  container.appendChild(strip);
  container.appendChild(detail);
  showPage(pages[0], strip.firstChild);
}

function appendPagesSection(container, col) {
  if (col.pages != null && col.pages.length > 0) {
    const pageCountLabel = col.pages.length === 1 ? "1 page" : `${col.pages.length} pages`;
    const pagesDetails = detailsSection(`Pages — ${pageCountLabel}`, (d) => {
      d.appendChild(
        el("p", {
          class: "inspector-explain",
          text: "A page is the smallest unit a reader decompresses at once. Width = page size on disk.",
        }),
      );
    });
    container.appendChild(pagesDetails);
    renderPageStrip(pagesDetails, col, col.pages);
    return;
  }
  if (col.pages != null) return; // index present but reports zero pages -- nothing to show

  const startOffset = col.dictionary_page_offset ?? col.data_page_offset;
  if (startOffset == null) {
    container.appendChild(
      el("p", {
        class: "inspector-explain",
        text: "This file wasn't written with a page index, and no page offset is available to reconstruct pages either.",
      }),
    );
    return;
  }

  // No index: reconstruct the page list by walking headers directly, lazily
  // -- only once this section is actually opened, and only the small header
  // prefixes are read, never the page data.
  const preloadNote = el("p", {
    class: "inspector-explain",
    text: "This file wasn't written with a page index. Expanding this reads each page's header directly (never the page data) to reconstruct the list.",
  });
  const pagesDetails = detailsSection("Pages", (d) => d.appendChild(preloadNote));
  container.appendChild(pagesDetails);

  let loaded = false;
  pagesDetails.addEventListener("toggle", async () => {
    if (!pagesDetails.open || loaded) return;
    loaded = true;
    const loadingNote = el("p", { class: "inspector-explain", text: "Reading page headers…" });
    pagesDetails.replaceChild(loadingNote, preloadNote);
    try {
      const res = await fetch(`/api/walk-pages?start_offset=${startOffset}&total_compressed_size=${col.compressed_size}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { pages } = await res.json();
      pagesDetails.removeChild(loadingNote);
      if (!pages.length) {
        pagesDetails.appendChild(el("p", { class: "inspector-explain", text: "No pages found." }));
        return;
      }
      const summary = pagesDetails.querySelector("summary");
      if (summary) summary.textContent = `Pages — ${pages.length === 1 ? "1 page" : `${pages.length} pages`} (reconstructed)`;
      renderPageStrip(pagesDetails, col, pages);
    } catch (err) {
      loadingNote.textContent = `Couldn't reconstruct pages: ${err}`;
    }
  });
}

function buildMagicBlock(label) {
  const block = el("div", { class: "block magic-block", title: "Click to learn about the magic number" }, [
    el("span", { text: label }),
  ]);
  makeInteractive(block, `Magic number ${label} — click to learn about it`);
  block.addEventListener("click", () => selectBlock(block, (c) => inspectMagicNumber(c)));
  return block;
}

// A full-width strip for the magic number, matching the row-group-header
// layout grammar (title left, meta right) instead of a small centered pill
// that looked lost next to the wide row-group cards.
function buildFileEdge(block, edgeLabel, magicOnRight = false) {
  const label = el("span", { class: "file-edge-label", text: edgeLabel });
  const children = magicOnRight ? [label, block] : [block, label];
  return el("div", { class: "file-edge" }, children);
}

function buildColumnChunkBlock(col) {
  const label = `${col.path} (${col.physical_type}) — ${formatBytes(col.compressed_size)}`;
  const tooltip = el("div", { class: "chunk-tooltip" }, [
    el("span", { class: "chunk-tooltip-name", text: col.path }),
    typeBadge(col.physical_type),
    el("span", { class: "chunk-tooltip-size", text: formatBytes(col.compressed_size) }),
  ]);
  const block = el("div", {
    class: "block chunk-block",
    style: `flex: ${Math.max(col.compressed_size, 1)} 0 0;`,
  }, [el("span", { text: col.path }), tooltip]);
  makeInteractive(block, label);
  block.addEventListener("click", (evt) => {
    evt.stopPropagation();
    selectBlock(block, (c) => inspectColumnChunk(c, col));
  });
  return block;
}

function buildRowGroupBlock(rg, maxRGBytes, isFirst) {
  const proportion = maxRGBytes ? rg.total_compressed_size / maxRGBytes : 0;
  const stripHeight = Math.round(40 + proportion * 160);
  const revealDelay = Math.min(rg.index * 0.05, 0.4);

  const toggleIcon = el("span", { class: "row-group-toggle", text: isFirst ? "▾" : "▸" });
  const header = el("div", { class: "row-group-header" }, [
    el("span", { class: "row-group-title" }, [
      toggleIcon,
      document.createTextNode(` Row group ${rg.index}`),
    ]),
    el("span", {
      class: "row-group-stats",
      text: `${rg.num_rows.toLocaleString()} rows · ${formatBytes(rg.total_compressed_size)}`,
    }),
  ]);

  // Building every column chunk's DOM node for every row group up front is
  // fine for a handful of row groups, but files with thousands of them (e.g.
  // TPC-H scale factors) turn into tens of thousands of nodes -- most of it
  // hidden behind the collapsed state. Defer building a strip's contents
  // until the row group is actually expanded.
  const strip = el("div", { class: "chunk-strip", style: `height:${stripHeight}px` });
  let stripBuilt = false;
  const ensureStripBuilt = () => {
    if (stripBuilt) return;
    stripBuilt = true;
    rg.columns.forEach((col) => strip.appendChild(buildColumnChunkBlock(col)));
  };
  if (isFirst) ensureStripBuilt();

  const block = el("div", {
    class: `block row-group-block${isFirst ? "" : " collapsed"}`,
    style: `animation-delay: ${revealDelay}s`,
  }, [header, strip]);
  const label = `Row group ${rg.index} — ${rg.num_rows.toLocaleString()} rows, ${formatBytes(rg.total_compressed_size)}`;

  // Two distinct actions were sharing one click target (toggling the strip
  // AND opening the Inspector at once), which read as unpredictable -- one
  // click doing two unrelated things with no way to do just one. Split them:
  // the chevron is the only thing that toggles; the rest of the header (and
  // the block generally) just inspects, matching how everything else here
  // (magic numbers, FileMetadata, column chunks) is a plain click-to-inspect
  // target with no side effect on layout.
  makeInteractive(toggleIcon, `${collapsedLabel(!isFirst)} row group ${rg.index}`);
  toggleIcon.addEventListener("click", (evt) => {
    evt.stopPropagation();
    const collapsed = block.classList.toggle("collapsed");
    toggleIcon.textContent = collapsed ? "▸" : "▾";
    toggleIcon.setAttribute("aria-label", `${collapsedLabel(collapsed)} row group ${rg.index}`);
    if (!collapsed) ensureStripBuilt();
  });

  makeInteractive(header, `${label} — click to inspect`);
  block.addEventListener("click", () => selectBlock(block, (c) => inspectRowGroup(c, rg)));
  return block;
}

function collapsedLabel(currentlyCollapsed) {
  return currentlyCollapsed ? "Expand" : "Collapse";
}

function buildFileMetadataBlock(meta) {
  const footerNote = "Schema + row group / column chunk index + statistics";
  const block = el("div", { class: "block file-metadata-block", id: "file-metadata-block" }, [
    el("div", { text: "FileMetadata" }),
    el("div", { style: "font-weight:400; font-size:11px; margin-top:4px; color:var(--text-muted)", text: footerNote }),
  ]);
  makeInteractive(block, `FileMetadata — ${footerNote}`);
  block.addEventListener("click", () => selectBlock(block, (c) => inspectFileMetadata(c, meta)));
  return block;
}

function renderFileLayout(meta) {
  const container = document.getElementById("file-layout");
  container.innerHTML = "";
  selectedBlock = null;

  const rowGroups = meta.row_groups || [];

  const maxRGBytes = Math.max(...rowGroups.map((rg) => rg.total_compressed_size || 0), 1);

  const beginEdge = buildFileEdge(buildMagicBlock("PAR1"), "Beginning of file", true);
  beginEdge.id = "file-begin-edge";
  container.appendChild(beginEdge);

  rowGroups.forEach((rg, i) => {
    container.appendChild(buildRowGroupBlock(rg, maxRGBytes, i === 0));
  });

  const footerBlock = buildFileMetadataBlock(meta);
  container.appendChild(footerBlock);

  const endEdge = buildFileEdge(buildMagicBlock("PAR1"), "End of file");
  endEdge.id = "file-end-edge";
  container.appendChild(endEdge);
}
