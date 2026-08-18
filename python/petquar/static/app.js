async function main() {
  const res = await fetch("/api/metadata");
  const meta = await res.json();

  renderSummary(meta);
  renderSchema(meta.schema);
  renderFileLayout(meta);
  setupFeedbackLink(meta);
}

// Pre-fill the feedback issue with the current file's stats so reports
// arrive with useful debugging context instead of a blank textbox.
function setupFeedbackLink(meta) {
  const link = document.getElementById("feedback-link");
  const body =
    `**What happened / what you expected:**\n\n\n` +
    `---\n` +
    `_Auto-filled context:_\n` +
    `- petquar version: (fill in \`petquar --version\` if available)\n` +
    `- File: \`${meta.path.split("/").pop()}\`\n` +
    `- Rows: ${meta.num_rows.toLocaleString()}\n` +
    `- Row groups: ${meta.num_row_groups}\n` +
    `- Created by: ${meta.created_by ?? "unknown"}\n`;
  link.href = `${link.href}?body=${encodeURIComponent(body)}`;
}

function renderSummary(meta) {
  const container = document.getElementById("file-summary");
  container.innerHTML = "";
  container.appendChild(el("span", { class: "summary-filename", text: meta.path.split("/").pop() }));
  container.appendChild(
    el("span", {
      class: "summary-meta",
      text:
        `${meta.num_rows.toLocaleString()} rows · ${meta.num_row_groups} row groups · ` +
        `created by ${meta.created_by ?? "unknown"}`,
    }),
  );
}

function renderSchema(node) {
  const root = document.getElementById("schema-tree");
  root.innerHTML = "";
  // The top-level node is a synthetic wrapper (always named "schema") --
  // skip it and render its fields directly so there's no pointless extra level.
  const ul = document.createElement("ul");
  for (const field of node.fields || []) {
    ul.appendChild(schemaNodeEl(field));
  }
  root.appendChild(ul);
}

function schemaNodeEl(node) {
  const li = document.createElement("li");
  const nameSpan = document.createElement("span");
  nameSpan.className = "field-name";
  nameSpan.textContent = node.name;
  li.appendChild(nameSpan);

  const typeSpan = document.createElement("span");
  typeSpan.className = "field-type";
  typeSpan.textContent =
    node.kind === "primitive"
      ? node.logical_type ?? node.converted_type ?? node.physical_type
      : `${node.repetition ?? ""} group`;
  li.appendChild(typeSpan);

  if (node.kind === "group" && node.fields) {
    const ul = document.createElement("ul");
    for (const field of node.fields) {
      ul.appendChild(schemaNodeEl(field));
    }
    li.appendChild(ul);
  }
  return li;
}

main().catch((err) => {
  document.getElementById("file-summary").textContent = `error: ${err}`;
  console.error(err);
});

// ---- collapsible schema / inspector panels: collapsing one gives the file
// map the freed space (it's the grid's 1fr track), independent of the other.
function setupPanelCollapse(panelId, cssVar, expandedWidth, storageKey, onExpand) {
  const panel = document.getElementById(panelId);
  const toggle = panel.querySelector(".panel-toggle");
  const root = document.documentElement.style;

  const apply = (collapsed) => {
    panel.classList.toggle("collapsed", collapsed);
    toggle.setAttribute("aria-expanded", String(!collapsed));
    if (collapsed) {
      root.setProperty(cssVar, "40px");
    } else if (onExpand) {
      // Some panels have their own idea of "expanded" width (e.g. the
      // Inspector grows wider still while an advanced-details section is
      // open) -- defer to that instead of stomping it back to the base width.
      onExpand();
    } else {
      root.setProperty(cssVar, expandedWidth);
    }
  };

  apply(localStorage.getItem(storageKey) === "1");

  const toggleCollapse = () => {
    const collapsed = !panel.classList.contains("collapsed");
    apply(collapsed);
    localStorage.setItem(storageKey, collapsed ? "1" : "0");
  };

  panel.addEventListener("click", (evt) => {
    if (panel.classList.contains("collapsed") || evt.target.closest(".panel-toggle")) toggleCollapse();
  });
  toggle.addEventListener("keydown", (evt) => {
    if (evt.key === "Enter" || evt.key === " ") {
      evt.preventDefault();
      toggleCollapse();
    }
  });
}

setupPanelCollapse("schema-panel", "--schema-w", "230px", "petquar-schema-collapsed");
setupPanelCollapse("inspector-panel", "--inspector-w", "360px", "petquar-inspector-collapsed", () => syncInspectorWidth());
