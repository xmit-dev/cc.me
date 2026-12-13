// A dedicated worker can append to an origin-private file in place. Flushing
// a checkpoint never requires a copy of the bytes that came before it.
let writer;
let offset;
self.onmessage = async ({ data }) => {
  try {
    if (data.open) {
      // Older open tabs may still send a handle. New downloads pass the key
      // so the worker can open its own handle without cloning one.
      let handle = data.open;
      if (typeof handle === "string") {
        const root = await navigator.storage.getDirectory();
        const directory = await root.getDirectoryHandle(data.directory);
        handle = await directory.getFileHandle(handle);
      }
      writer = await handle.createSyncAccessHandle();
      offset = data.offset;
      writer.truncate(offset);
    } else if (data.block) {
      const bytes = new Uint8Array(data.block instanceof Blob ? await data.block.arrayBuffer() : data.block);
      let used = 0;
      while (used < bytes.length) {
        const count = writer.write(bytes.subarray(used), { at: offset });
        if (!count) throw new Error("The disk could not accept more data.");
        offset += count;
        used += count;
      }
    } else if (data.flush) {
      writer.flush();
    } else if (data.close) {
      writer.flush();
      writer.close();
    }
    self.postMessage({ ok: true });
  } catch (error) { self.postMessage({ name: error.name, message: error.message }); }
};
