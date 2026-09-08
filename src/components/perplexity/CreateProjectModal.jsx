import React, { useEffect, useRef, useState } from "react";
import AeIcon from "../AeIcon";

const EMPTY_FORM = { title: "", description: "" };

export default function CreateProjectModal({
  isOpen,
  onClose,
  onCreate,
  saving = false,
}) {
  const [form, setForm] = useState(EMPTY_FORM);
  const titleRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return;
    setForm(EMPTY_FORM);
    setTimeout(() => titleRef.current?.focus(), 0);
  }, [isOpen]);

  if (!isOpen) return null;

  const handleSubmit = (e) => {
    e.preventDefault();
    const title = form.title.trim();
    if (!title || saving) return;
    onCreate({
      title,
      description: form.description.trim(),
    });
  };

  return (
    <div
      className="ae-add-project-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="ae-add-project-modal ae-create-project-modal" role="dialog" aria-labelledby="ae-create-project-title">
        <div className="ae-add-project-modal-header">
          <span className="ae-add-project-header-spacer" />
          <h3 id="ae-create-project-title">Create a new project</h3>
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

        <p className="ae-create-project-intro">
          Projects keep related sessions and instructions together so context carries across your work.
        </p>

        <form onSubmit={handleSubmit} className="ae-create-project-form">
          <label className="ae-create-project-field">
            <span>Title</span>
            <div className="ae-create-project-title-row">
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
              <span className="ae-create-project-folder-icon" aria-hidden="true">
                <AeIcon name="folder" size={16} />
              </span>
            </div>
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
              rows={4}
            />
            <span className="ae-create-project-counter">{form.description.length} / 1000</span>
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
              {saving ? "Creating…" : "Create"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
