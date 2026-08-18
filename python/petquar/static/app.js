async function main() {
  const res = await fetch("/api/metadata");
  const meta = await res.json();

  renderSummary(meta);
  renderFileLayout(meta);
  setupFeedbackLink(meta);
  setupGotoButtons();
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

main().catch((err) => {
  document.getElementById("file-summary").textContent = `error: ${err}`;
  console.error(err);
});

// ---- inspector drawer: closes on its own X button; the guide note explains
// how to find the schema and that the diagram is clickable (there's no
// permanent Inspector/Schema card to hint at either anymore). It shows on
// every load -- the X only hides it for the current page view, not forever.
document.getElementById("inspector-close").addEventListener("click", closeInspectorDrawer);

const guideNote = document.getElementById("guide-note");
document.getElementById("guide-dismiss").addEventListener("click", () => {
  guideNote.hidden = true;
});
guideNote.hidden = false;

// ---- jump to beginning / FileMetadata: mainly useful once a file has
// thousands of row groups and scrolling there by hand is tedious. Each
// button only shows while its destination is actually out of view -- no
// point offering "go to top" when you're already looking at the top.
function setupGotoButtons() {
  const topBtn = document.getElementById("goto-top");
  const endBtn = document.getElementById("goto-end");
  const beginEdge = document.getElementById("file-begin-edge");
  const metadataBlock = document.getElementById("file-metadata-block");

  topBtn.addEventListener("click", () => {
    beginEdge?.scrollIntoView({ behavior: "smooth", block: "center" });
  });
  endBtn.addEventListener("click", () => {
    metadataBlock?.scrollIntoView({ behavior: "smooth", block: "center" });
  });

  if (beginEdge) {
    new IntersectionObserver(([entry]) => {
      topBtn.hidden = entry.isIntersecting;
    }).observe(beginEdge);
  }
  if (metadataBlock) {
    new IntersectionObserver(([entry]) => {
      endBtn.hidden = entry.isIntersecting;
    }).observe(metadataBlock);
  }
}
