import { VersionVector } from "./loro-1.21.3/loro.js";
import { isParagraph, renderMarkdown } from "./markdown.js";
import { identityChange } from "./identity.js";
import { highlight } from "./contributors.js";

const $ = selector => document.querySelector(selector);
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

// A single change's dependencies can omit concurrent edits. Build each
// revision from all peers' progress in causal order, even after offline work.
function versions(doc) {
  const changes = [...doc.getAllChanges().values()].flat()
    .sort((a, b) => a.lamport - b.lamport || a.peer.localeCompare(b.peer));
  const result = [{ frontiers: [], message: "Blank outline" }];
  const vv = new VersionVector();
  for (const change of changes) {
    vv.setEnd({ peer: change.peer, counter: change.counter + change.length });
    if (change.message === identityChange) continue;
    result.push({
      frontiers: doc.vvToFrontiers(vv),
      timestamp: change.timestamp,
      message: change.message || "Edited outline",
    });
  }
  vv.free();
  return result;
}

function preview(items, tree, contributors) {
  const list = document.createElement("ul");
  for (const item of items) {
    const li = document.createElement("li");
    if (isParagraph(item)) {
      li.className = "plain";
      li.role = "none";
    }
    const content = document.createElement("div");
    content.dir = "auto";
    content.className = "content";
    const text = tree.getNodeByID(item.id).data.get("text");
    const source = item.meta.text || "";
    content.append(renderMarkdown(source));
    highlight(content, source, contributors.runs(text), contributors);
    li.append(content);
    if (item.children.length) li.append(preview(item.children, tree, contributors));
    list.append(li);
  }
  return list;
}

export function showHistory(doc, download, contributors) {
  // Checkout only on a private copy. The live document keeps receiving edits.
  const copy = doc.fork();
  const revisions = versions(copy);
  const dialog = $("#history");
  const slider = $("#version");
  const last = revisions.length - 1;
  slider.max = last;
  slider.disabled = !last;

  function show(index) {
    slider.value = index;
    const { message, timestamp, frontiers } = revisions[index];
    copy.checkout(frontiers);
    const name = copy.getText("title").toString().trim() || "Untitled outline";
    const items = copy.getTree("outline").toJSON();
    const label = last ? `Version ${index + 1} of ${last + 1}` : "No edits yet";
    const time = new Date(timestamp * 1000);
    const dated = timestamp > 0 && Number.isFinite(time.getTime());
    $("#change").textContent = message;
    $("#when").textContent = dated ? label + " · " + date.format(time) : label;
    slider.ariaValueText = label + " · " + message;
    $("#earlier").disabled = index === 0;
    $("#later").disabled = index === last;
    $("#snapshot h3").textContent = name;
    highlight($("#snapshot h3"), copy.getText("title").toString(), contributors.runs(copy.getText("title")), contributors);
    $("#snapshot > ul").replaceWith(preview(items, copy.getTree("outline"), contributors));
    $("#snapshot > p").hidden = items.length > 0;
    $("#snapshot").scrollTop = 0;
    $("#download-version").onclick = () => download(name, items);
    $("#download-version-wiki").onclick = () => download(name, items, true);
  }

  slider.oninput = () => show(slider.valueAsNumber);
  $("#earlier").onclick = () => show(slider.valueAsNumber - 1);
  $("#later").onclick = () => show(slider.valueAsNumber + 1);
  dialog.onclose = () => {
    copy.free();
    $("#snapshot > ul").replaceChildren();
    $("#snapshot h3").textContent = "";
    slider.oninput = $("#earlier").onclick = $("#later").onclick = $("#download-version").onclick = null;
    $("#download-version-wiki").onclick = null;
    dialog.onclose = null;
  };
  show(last);
  dialog.showModal();
}
