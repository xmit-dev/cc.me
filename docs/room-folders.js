// Capture the handles synchronously in the drop event. Browsers clear the
// drag data store once that event has returned.
export function droppedFiles(transfer, onError) {
  const roots = Array.from(transfer.items || []).filter(item => item.kind === "file").map(item => ({
    handle: item.getAsFileSystemHandle?.().catch(() => null),
    entry: item.webkitGetAsEntry?.(),
    file: item.getAsFile(),
  }));
  const plain = Array.from(transfer.files || []);
  return (async function* () {
    if (!roots.length) { yield* pickedFiles(plain); return; }
    for (const root of roots) {
      try {
        const handle = await root.handle;
        if (handle) yield* walkHandle(handle, "", onError);
        else if (root.entry) yield* walkEntry(root.entry, "", onError);
        else if (root.file) yield { file: root.file, path: root.file.name };
        else onError();
      } catch { onError(); }
    }
  })();
}

export function* pickedFiles(files) {
  for (const file of files) yield { file, path: file.webkitRelativePath || file.name };
}

async function* walkHandle(handle, parent, onError) {
  const path = parent + handle.name;
  if (handle.kind === "file") {
    yield { file: await handle.getFile(), path };
    return;
  }
  for await (const child of handle.values()) {
    try { yield* walkHandle(child, path + "/", onError); } catch { onError(); }
  }
}

async function* walkEntry(entry, parent, onError) {
  const path = parent + entry.name;
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    yield { file, path };
    return;
  }
  const reader = entry.createReader();
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return;
    for (const child of batch) {
      try { yield* walkEntry(child, path + "/", onError); } catch { onError(); }
    }
  }
}

// Keep room for a file extension and a collision suffix within 255 UTF-8 bytes.
const encoder = new TextEncoder();
const nameBuffer = new Uint8Array(240);
function safeName(raw, folder) {
  const name = raw.normalize().replace(/[\\/:*?"<>|\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, "_").trim().replace(/[. ]+$/, "");
  const dot = name.lastIndexOf(".");
  const extension = !folder && dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
  const base = name.slice(0, name.length - extension.length);
  const { read } = encoder.encodeInto(base, nameBuffer.subarray(encoder.encode(extension).length));
  let stem = read === base.length ? base : base.slice(0, read).replace(/[. ]+$/, "");
  if (/^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(stem)) stem = "_" + stem;
  return [stem || "download", extension];
}

async function exists(directory, name) {
  try { await directory.getFileHandle(name); return true; }
  catch (error) {
    if (error.name === "TypeMismatchError") return true; // An existing directory.
    if (error.name === "NotFoundError") return false;
    throw error;
  }
}

// Allocate one batch sequentially. A ZIP uses the same names without disk access.
// Avoid merging with existing folders, and reuse each renamed folder for siblings.
export function downloadDestination(directory) {
  const folders = new Map(), next = new Map();
  async function allocate(parent, raw, folder) {
    const [base, extension] = safeName(raw, folder);
    const prefix = parent.path ? parent.path + "/" : "";
    const key = (prefix + base + extension).toLowerCase();
    for (let i = next.get(key) || 0; ; i++) {
      const name = base + (i ? " (" + i + ")" : "") + extension;
      const path = prefix + name;
      if (next.has(path.toLowerCase()) || (parent.handle && await exists(parent.handle, name))) continue;
      const handle = folder ? await parent.handle?.getDirectoryHandle(name, { create: true })
        : await parent.handle?.getFileHandle(name, { create: true });
      next.set(path.toLowerCase(), 1);
      next.set(key, i + 1);
      return { path, handle };
    }
  }

  return async ({ path, name }) => {
    const parts = (path || name).split(/[\\/]/);
    const leaf = parts.pop() || name;
    // Flatten absolute, traversing or excessively deep paths to a safe filename.
    if (parts.length > 15 || parts.some(p => !p || p === "." || p === ".." || /^[a-z]:/i.test(p))) parts.length = 0;
    let parent = { path: "", handle: directory }, source = "";
    for (const part of parts) {
      source += part + "/";
      if (!folders.has(source)) folders.set(source, await allocate(parent, part, true));
      parent = folders.get(source);
    }
    return allocate(parent, leaf, false);
  };
}
