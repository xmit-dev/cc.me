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
