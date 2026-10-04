import React, { useEffect, useMemo, useRef, useState } from "react";
import AeIcon from "../AeIcon";

const EMPTY_FORM = { title: "", description: "", instructions: "" };

export default function AddToProjectModal({
  isOpen,
  sessionTitle = "",
  projects = [],
  onClose,
  onAddToExisting,
  onCreateAndAdd,
  saving = false,
}) {
  const [view, setView] = useState("pick");
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [search, setSearch] = useState("");
  const [form, setForm] = useState(EMPTY_FORM);
  const titleRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return;
    setView("pick");
    setSelectedProjectId("");
    setSearch("");
    setForm(EMPTY_FORM);
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && view === "create") {
      setTimeout(() => titleRef.current?.focus(), 0);
    }
  }, [isOpen, view]);

  const filteredProjects = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) => p.title.toLowerCase().includes(q));
  }, [projects, search]);

  if (!isOpen) return null;

  const handleCreateSubmit = (e) => {
    e.preventDefault();
    const title = form.title.trim();
    if (!title || saving) return;
    onCreateAndAdd({
      title,
      description: form.description.trim(),
      instructions: form.instructions.trim(),
    });
  };

  const handleAddExisting = () => {
    if (!selectedProjectId || saving) return;
    onAddToExisting(selectedProjectId);
  };

  return (
    <div
      className="ae-add-project-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="ae-add-project-modal" role="dialog" aria-labelledby="ae-add-project-title">
        <div className="ae-add-project-modal-header">
          {view === "create" ? (
            <button
              type="button"
              className="ae-add-project-back-btn"
              onClick={() => setView("pick")}
              disabled={saving}
              aria-label="Back"
            >
              ←
            </button>
          ) : (
            <span className="ae-add-project-header-spacer" />
          )}
          <h3 id="ae-add-project-title">
            {view === "create" ? "Create new project" : "Add to project"}
          </h3>
          <button
            type="button"
            className="ae-add-project-close-btn"
            onClick={onClose}
            disabled={saving}
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {view === "pick" ? (
          <>
            {sessionTitle ? (
              <p className="ae-add-project-session-preview" title={sessionTitle}>
                Session: {sessionTitle.length > 72 ? `${sessionTitle.slice(0, 72)}…` : sessionTitle}
              </p>
            ) : null}

            <div className="ae-add-project-section">
              <div className="ae-add-project-section-label">New project</div>
              <button
                type="button"
                className="ae-add-project-create-btn"
                onClick={() => setView("create")}
                disabled={saving}
              >
                <AeIcon name="plus" size={14} />
                <span>Create new project</span>
              </button>
            </div>

            <div className="ae-add-project-section">
              <div className="ae-add-project-section-row">
                <div className="ae-add-project-section-label">Existing project</div>
                <div className="ae-add-project-search-wrap">
                  <AeIcon name="search" size={14} />
                  <input
                    type="text"
                    placeholder="Search projects…"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    disabled={saving}
                  />
                </div>
              </div>

              <div className="ae-add-project-list">
                {filteredProjects.length === 0 ? (
                  <div className="ae-add-project-empty">
                    {projects.length === 0 ? "No projects yet" : "No matching projects"}
                  </div>
                ) : (
                  filteredProjects.map((project) => (
                    <button
                      key={project.id}
                      type="button"
                      className={`ae-add-project-list-item ${selectedProjectId === project.id ? "ae-add-project-list-item-active" : ""}`}
                      onClick={() => setSelectedProjectId(project.id)}
                      disabled={saving}
                    >
                      <AeIcon name="folder" size={16} />
                      <span>{project.title}</span>
                    </button>
                  ))
                )}
              </div>
            </div>

            <div className="ae-add-project-modal-footer">
              <button type="button" className="ae-add-project-cancel-btn" onClick={onClose} disabled={saving}>
                Cancel
              </button>
              <button
                type="button"
                className="ae-add-project-submit-btn"
                onClick={handleAddExisting}
                disabled={!selectedProjectId || saving}
              >
                {saving ? "Adding…" : "Add"}
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={handleCreateSubmit} className="ae-create-project-form">
            <label className="ae-create-project-field">
              <span>Title</span>
              <input
                ref={titleRef}
                type="text"
                maxLength={80}
                placeholder="Name this project"
                value={form.title}
                onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                disabled={saving}
                required
              />
            </label>
            <label className="ae-create-project-field">
              <span>
                Description <em>(optional)</em>
              </span>
              <textarea
                maxLength={1000}
                placeholder="Describe what this project is for"
                value={form.description}
                onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                disabled={saving}
                rows={3}
              />
              <span className="ae-create-project-counter">{form.description.length} / 1000</span>
            </label>
            <label className="ae-create-project-field">
              <span>
                Instructions <em>(optional)</em>
              </span>
              <textarea
                maxLength={8000}
                placeholder="Custom instructions for the agent in this project"
                value={form.instructions}
                onChange={(e) => setForm((f) => ({ ...f, instructions: e.target.value }))}
                disabled={saving}
                rows={4}
              />
              <span className="ae-create-project-counter">{form.instructions.length} / 8000</span>
            </label>
            <div className="ae-add-project-modal-footer">
              <button type="button" className="ae-add-project-cancel-btn" onClick={onClose} disabled={saving}>
                Cancel
              </button>
              <button
                type="submit"
                className="ae-add-project-submit-btn"
                disabled={!form.title.trim() || saving}
              >
                {saving ? "Creating…" : "Add"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
