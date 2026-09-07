import React, { useEffect, useRef } from "react";

export default function MoveToProjectModal({
  isOpen,
  turnQuery = "",
  onClose,
  onConfirm,
  saving = false,
}) {
  const inputRef = useRef(null);
  const [projectName, setProjectName] = React.useState("");

  useEffect(() => {
    if (isOpen) {
      setProjectName("");
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleSubmit = (e) => {
    e.preventDefault();
    const trimmed = projectName.trim();
    if (!trimmed || saving) return;
    onConfirm(trimmed);
  };

  return (
    <div
      className="ae-rename-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="ae-rename-modal-card ae-move-project-modal" role="dialog" aria-labelledby="ae-move-project-title">
        <h3 id="ae-move-project-title">Move to Project</h3>
        <p className="ae-move-project-lead">
          Name this conversation as a project. Your current session will be renamed — no duplicate will be created.
        </p>
        {turnQuery ? (
          <p className="ae-move-project-query" title={turnQuery}>
            “{turnQuery.length > 80 ? `${turnQuery.slice(0, 80)}…` : turnQuery}”
          </p>
        ) : null}
        <form onSubmit={handleSubmit}>
          <input
            ref={inputRef}
            type="text"
            maxLength={80}
            placeholder="Project name…"
            value={projectName}
            onChange={(e) => setProjectName(e.target.value)}
            disabled={saving}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !saving) {
                e.preventDefault();
                onClose();
              }
            }}
          />
          <div className="ae-rename-modal-actions">
            <button type="button" onClick={onClose} disabled={saving}>
              Cancel
            </button>
            <button
              type="submit"
              className="ae-rename-modal-save"
              disabled={!projectName.trim() || saving}
            >
              {saving ? "Saving…" : "Name Project"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
