/**
 * Lossless session <-> store-row codec.
 *
 * Store rows (Milvus VarChar document) have a size limit, so a long chat thread cannot live
 * in one row. The old compaction cut the oldest answer to 200 chars
 * ("… [truncated]") or dropped whole turns, and the widget then replaced the
 * full local answer with that cut copy on the next sync.
 *
 * Here a thread is split across several rows instead. Every row's document is
 * a valid JSON array of messages (so readers that JSON.parse a single row keep
 * working). A message that alone exceeds the limit is split into fragments
 * ({ id, __frag, __fragCount, ...answer slice }) that unpack() joins again.
 */

export const SESSION_DOC_MAX_BYTES = 14000;
export const SESSION_PART_TYPE = "user_session_part";

const bytes = (v) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");

export function sessionPartId(sessionId, index) {
  return `${sessionId}::p${index}`;
}

/** Split one oversized message into fragments that each fit in maxBytes. */
function fragmentMessage(msg, maxBytes) {
  const answer = String(msg.answer || "");
  const { answer: _drop, ...rest } = msg;
  const head = { ...rest, answer: "" };
  // Room left for answer text once the non-answer fields are in the fragment.
  // Escaped JSON can grow (quotes, newlines, unicode), so size by bytes of the
  // serialized slice, not by character count.
  const frags = [];
  let pos = 0;
  let first = true;
  while (pos < answer.length || first) {
    const base = first ? head : { id: msg.id, answer: "" };
    const overhead = bytes({ ...base, __frag: 9999, __fragCount: 9999 }) + 16;
    let budget = Math.max(256, maxBytes - overhead);
    let end = Math.min(answer.length, pos + budget);
    // shrink until the serialized fragment fits (multi-byte / escaped chars)
    while (end > pos && bytes({ ...base, answer: answer.slice(pos, end), __frag: 0, __fragCount: 0 }) > maxBytes - 4) {
      end = pos + Math.floor((end - pos) * 0.85);
    }
    if (end <= pos && pos < answer.length) end = pos + 1;
    // never split a UTF-16 surrogate pair
    const code = answer.charCodeAt(end - 1);
    if (end < answer.length && end - 1 > pos && code >= 0xd800 && code <= 0xdbff) end -= 1;
    frags.push({ ...base, answer: answer.slice(pos, end) });
    pos = end;
    first = false;
  }
  return frags.map((f, i) => ({ ...f, __frag: i, __fragCount: frags.length }));
}

/**
 * Pack messages into JSON-array documents, each <= maxBytes. Order is kept.
 * Always returns at least one document ("[]" for an empty thread).
 */
export function packSessionMessages(messages = [], maxBytes = SESSION_DOC_MAX_BYTES) {
  const units = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m) continue;
    if (bytes([m]) <= maxBytes) units.push(m);
    else units.push(...fragmentMessage(m, maxBytes));
  }
  const docs = [];
  let cur = [];
  let curBytes = 2; // "[]"
  for (const u of units) {
    const ub = bytes(u) + (cur.length ? 1 : 0); // comma
    if (cur.length && curBytes + ub > maxBytes) {
      docs.push(JSON.stringify(cur));
      cur = [];
      curBytes = 2;
    }
    cur.push(u);
    curBytes += bytes(u) + (cur.length > 1 ? 1 : 0);
  }
  docs.push(JSON.stringify(cur));
  return docs;
}

/** Join documents (in part order) back into the original message list. */
export function unpackSessionDocuments(docs = []) {
  const out = [];
  const fragsById = new Map();
  for (const doc of docs) {
    let arr = [];
    try {
      arr = typeof doc === "string" ? JSON.parse(doc || "[]") : Array.isArray(doc) ? doc : [];
    } catch {
      arr = [];
    }
    if (!Array.isArray(arr)) continue;
    for (const m of arr) {
      if (!m || typeof m !== "object") continue;
      if (typeof m.__frag !== "number") {
        out.push(m);
        continue;
      }
      const key = String(m.id ?? "");
      let slot = fragsById.get(key);
      if (!slot) {
        slot = { parts: [], at: out.length };
        fragsById.set(key, slot);
        out.push(null); // placeholder keeps the message in thread order
      }
      slot.parts[m.__frag] = m;
    }
  }
  for (const { parts, at } of fragsById.values()) {
    const present = parts.filter(Boolean);
    const head = present.find((p) => p.__frag === 0) || present[0] || {};
    const { __frag, __fragCount, ...msg } = head;
    msg.answer = present.map((p) => String(p.answer || "")).join("");
    out[at] = msg;
  }
  return out.filter(Boolean);
}

/**
 * Group raw store get() rows into sessions. Main rows (type user_session or
 * legacy rows without parts) carry partCount; part rows carry sessionId +
 * partIndex. Returns Map(sessionId -> { id, meta, messages }).
 */
export function assembleSessionRows(res, { isMainRow } = {}) {
  const ids = res?.ids || [];
  const mains = new Map();
  const parts = new Map();
  ids.forEach((id, i) => {
    const meta = res.metadatas?.[i] || {};
    const doc = res.documents?.[i];
    if (meta.type === SESSION_PART_TYPE) {
      const sid = String(meta.sessionId || "");
      if (!sid) return;
      if (!parts.has(sid)) parts.set(sid, []);
      parts.get(sid).push({ index: Number(meta.partIndex) || 0, doc });
      return;
    }
    if (isMainRow && !isMainRow(meta, id)) return;
    mains.set(id, { meta, doc });
  });
  const out = new Map();
  for (const [id, { meta, doc }] of mains) {
    const partCount = Number(meta.partCount) || 1;
    const extra = (parts.get(id) || [])
      .filter((p) => p.index >= 1 && p.index < partCount)
      .sort((a, b) => a.index - b.index)
      .map((p) => p.doc);
    out.set(id, { id, meta, messages: unpackSessionDocuments([doc, ...extra]) });
  }
  return out;
}

/**
 * Upsert a thread as one main row + N-1 part rows, then remove part rows left
 * over from a previously longer encoding. mainMetadata is written as-is plus
 * partCount; part rows get type/sessionId/partIndex/userId.
 */
export async function upsertSessionDocuments(collection, {
  sessionId,
  userId,
  embedding,
  mainMetadata,
  messages,
  maxBytes = SESSION_DOC_MAX_BYTES,
  extraPartMetadata = {},
}) {
  const docs = packSessionMessages(messages, maxBytes);
  const ids = [sessionId];
  const metadatas = [{ ...mainMetadata, partCount: docs.length }];
  for (let i = 1; i < docs.length; i++) {
    ids.push(sessionPartId(sessionId, i));
    metadatas.push({
      type: SESSION_PART_TYPE,
      sessionId,
      userId: String(userId),
      partIndex: i,
      ...extraPartMetadata,
    });
  }
  await collection.upsert({
    ids,
    embeddings: ids.map(() => embedding),
    metadatas,
    documents: docs,
  });
  try {
    await collection.delete({
      where: {
        $and: [
          { type: SESSION_PART_TYPE },
          { sessionId },
          { partIndex: { $gte: docs.length } },
        ],
      },
    });
  } catch (e) {
    console.warn(`[sessionDocCodec] stale part cleanup for ${sessionId}:`, e.message);
  }
  return { partCount: docs.length, firstDocument: docs[0] };
}

/**
 * collection.get() for every matching row, paged so a user with many long
 * threads (many part rows) is never cut off by a per-call result cap.
 */
export async function getAllSessionRows(collection, where, pageSize = 300) {
  const out = { ids: [], metadatas: [], documents: [] };
  for (let offset = 0; ; offset += pageSize) {
    const res = await collection.get({ where, limit: pageSize, offset });
    const ids = res?.ids || [];
    out.ids.push(...ids);
    out.metadatas.push(...(res.metadatas || ids.map(() => ({}))));
    out.documents.push(...(res.documents || ids.map(() => null)));
    if (ids.length < pageSize) break;
  }
  return out;
}

/** Delete a thread's main row and all of its part rows. */
export async function deleteSessionDocuments(collection, sessionId) {
  await collection.delete({ ids: [sessionId] });
  try {
    await collection.delete({ where: { $and: [{ type: SESSION_PART_TYPE }, { sessionId }] } });
  } catch (e) {
    console.warn(`[sessionDocCodec] part delete for ${sessionId}:`, e.message);
  }
}
