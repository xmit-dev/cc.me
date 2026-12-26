import { VersionVector } from "./loro-1.21.3/loro.js";
import { renderMarkdown } from "./markdown.js";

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
    result.push({
      frontiers: doc.vvToFrontiers(vv),
      timestamp: change.timestamp,
      message: change.message || "Edited outline",
    });
  }
  vv.free();
  return result;
}

function preview(items) {
  const list = document.createElement("ul");
  for (const item of items) {
    const li = document.createElement("li");
    const content = document.createElement("div");
    content.dir = "auto";
    content.className = "content";
    content.append(renderMarkdown(item.meta.text || ""));
    li.append(content);
    if (item.children.length) li.append(preview(item.children));
    list.append(li);
  }
  return list;
}

export function showHistory(doc, download) {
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
    $("#snapshot > ul").replaceWith(preview(items));
    $("#snapshot > p").hidden = items.length > 0;
    $("#snapshot").scrollTop = 0;
    $("#download-version").onclick = () => download(name, items);
  }

  slider.oninput = () => show(slider.valueAsNumber);
  $("#earlier").onclick = () => show(slider.valueAsNumber - 1);
  $("#later").onclick = () => show(slider.valueAsNumber + 1);
  dialog.onclose = () => {
    copy.free();
    $("#snapshot > ul").replaceChildren();
    $("#snapshot h3").textContent = "";
    slider.oninput = $("#earlier").onclick = $("#later").onclick = $("#download-version").onclick = null;
    dialog.onclose = null;
  };
  show(last);
  dialog.showModal();
}
