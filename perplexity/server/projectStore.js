/** @typedef {import("chromadb").Collection} ChromaCollection */

/** @type {ChromaCollection | null} */
let projectsCollection = null;

/** @type {Map<string, Map<string, object>>} userId -> projectId -> project */
const inMemoryProjects = new Map();

function parseProjectDocument(doc) {
  if (!doc || typeof doc !== "string") {
    return { description: "", summary: "", instructions: "", sessionIds: [] };
  }
  try {
    const parsed = JSON.parse(doc);
    const sessionIds = Array.isArray(parsed.sessionIds)
      ? parsed.sessionIds.filter((id) => typeof id === "string" && id.trim())
      : [];
    return {
      description: typeof parsed.description === "string" ? parsed.description : "",
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      instructions: typeof parsed.instructions === "string" ? parsed.instructions : "",
      sessionIds,
    };
  } catch {
    return { description: "", summary: "", instructions: "", sessionIds: [] };
  }
}

function formatProject(id, userId, meta, doc) {
  const fields = parseProjectDocument(doc);
  return {
    id,
    userId: meta.userId || userId,
    title: meta.title || "Untitled project",
    description: fields.description,
    summary: fields.summary,
    instructions: fields.instructions,
    sessionIds: fields.sessionIds,
    createdAt: meta.createdAt ? Number(meta.createdAt) : Date.now(),
    updatedAt: meta.updatedAt ? Number(meta.updatedAt) : undefined,
  };
}

export function initProjectStore(collection) {
  projectsCollection = collection || null;
}

export async function getUserProjects(userId) {
  if (projectsCollection) {
    try {
      const res = await projectsCollection.get({
        where: { userId },
      });
      if (res?.ids?.length) {
        const items = res.ids.map((id, index) => {
          const meta = res.metadatas[index] || {};
          if (meta.type && meta.type !== "user_project") return null;
          return formatProject(id, userId, meta, res.documents[index]);
        }).filter(Boolean);
        items.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
        return items;
      }
    } catch (e) {
      console.warn("[projectStore] Chroma get projects warning:", e.message);
    }
  }

  const userMap = inMemoryProjects.get(userId) || new Map();
  const items = Array.from(userMap.values());
  items.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
  return items;
}

export async function saveProject(userId, projectData, getEmbedding) {
  const projectId =
    projectData.id || `proj_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const title = (projectData.title || "Untitled project").trim();
  const createdAt = projectData.createdAt || Date.now();
  const updatedAt = Date.now();
  const description = (projectData.description || "").trim();
  const summary = (projectData.summary || "").trim();
  const instructions = (projectData.instructions || "").trim();
  const sessionIds = Array.isArray(projectData.sessionIds)
    ? [...new Set(projectData.sessionIds.filter((id) => typeof id === "string" && id.trim()))]
    : [];

  const formatted = {
    id: projectId,
    userId,
    title,
    description,
    summary,
    instructions,
    sessionIds,
    createdAt,
    updatedAt,
  };

  let userMap = inMemoryProjects.get(userId);
  if (!userMap) {
    userMap = new Map();
    inMemoryProjects.set(userId, userMap);
  }
  userMap.set(projectId, formatted);

  if (projectsCollection && getEmbedding) {
    try {
      const embedText = [title, description, summary, instructions]
        .filter(Boolean)
        .join("\n")
        .substring(0, 4000);
      const embedding = await getEmbedding(embedText || title);
      const payload = JSON.stringify({ description, summary, instructions, sessionIds });

      await projectsCollection.upsert({
        ids: [projectId],
        embeddings: [embedding],
        metadatas: [
          {
            type: "user_project",
            userId,
            title: title.substring(0, 200),
            createdAt: String(createdAt),
            updatedAt: String(updatedAt),
          },
        ],
        documents: [payload],
      });
      console.log(`[projectStore] Saved project ${projectId} to ChromaDB.`);
    } catch (e) {
      console.error("[projectStore] Chroma upsert project error:", e.message);
    }
  }

  return formatted;
}

export async function deleteUserProject(userId, projectId) {
  const userMap = inMemoryProjects.get(userId);
  if (userMap) {
    userMap.delete(projectId);
  }

  if (projectsCollection) {
    try {
      await projectsCollection.delete({ ids: [projectId] });
    } catch (e) {
      console.error("[projectStore] Chroma delete project error:", e.message);
    }
  }
}
